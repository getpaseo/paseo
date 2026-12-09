import {
  DiffOpcode,
  materializeDiffFile,
  type DiffBegin,
  type DiffBody,
  type DiffBodies,
  type DiffEnd,
  type DiffFrame,
  type DiffManifest,
} from "@getpaseo/protocol/binary-frames/diff";
import type { ParsedDiffFile } from "@getpaseo/protocol/messages";
import type { DiffState } from "./index.js";

interface PendingDiff {
  begin: DiffBegin;
  bodies: Map<string, DiffBody>;
  bodyCandidates: string[];
  bodyPaths?: Set<string>;
  entryPaths: Set<string> | null;
  entriesCopied?: boolean;
  omitted?: Set<string>;
}

/** Owns revision assembly. End, rather than a local body count, commits the snapshot. */
export class DiffStream {
  private pending: PendingDiff | null = null;
  private committed: Extract<DiffState, { phase: "ready" }> | null = null;
  constructor(private publish: (state: DiffState) => void) {}
  receive(frame: DiffFrame): void {
    if (frame.opcode === DiffOpcode.Begin) {
      if (frame.baseRevision !== 0 && frame.baseRevision !== this.committed?.revision)
        throw new Error("Unknown diff base revision");
      const entryPaths = new Set<string>();
      const bodyCandidates: string[] = [];
      for (const entry of frame.entries) {
        entryPaths.add(entry.path);
        if (entry.body) bodyCandidates.push(entry.path);
      }
      if (entryPaths.size !== frame.entries.length) throw new Error("Duplicate diff entry");
      this.pending = { begin: frame, bodies: new Map(), entryPaths, bodyCandidates };
      if (!this.committed)
        this.publish({
          phase: "loading",
          revision: frame.revision,
          entries: frame.entries.map(({ body: _body, ...entry }) => entry),
        });
      return;
    }
    const pending = this.pending;
    if (!pending || frame.revision !== pending.begin.revision) return;
    if (frame.opcode === DiffOpcode.Manifest) return this.appendManifest(pending, frame);
    if (frame.opcode === DiffOpcode.Bodies) return this.appendBodies(pending, frame);
    this.pending = null;
    this.complete(pending, frame);
  }

  private appendManifest(pending: PendingDiff, frame: DiffManifest): void {
    if (frame.entries.length > 0) {
      const { entryPaths, bodyCandidates } = pending;
      if (!entryPaths) throw new Error("Unexpected diff entry chunk");
      if (!pending.entriesCopied) {
        pending.begin = { ...pending.begin, entries: [...pending.begin.entries] };
        pending.entriesCopied = true;
      }
      for (const entry of frame.entries) {
        if (entryPaths.has(entry.path)) throw new Error("Duplicate diff entry");
        entryPaths.add(entry.path);
        if (entry.body) bodyCandidates.push(entry.path);
        pending.begin.entries.push(entry);
      }
    }
    if (frame.omitted.length > 0) {
      pending.entryPaths = null;
      pending.omitted ??= new Set();
      for (const path of frame.omitted) pending.omitted.add(path);
    }
  }

  private appendBodies(pending: PendingDiff, frame: DiffBodies): void {
    pending.entryPaths = null;
    const bodyPaths = (pending.bodyPaths ??= new Set(pending.bodyCandidates));
    pending.bodyCandidates.length = 0;
    for (const body of frame.files) {
      if (pending.bodies.has(body.path)) throw new Error("Duplicate diff body");
      if (!bodyPaths.has(body.path)) throw new Error("Unexpected diff body");
      pending.bodies.set(body.path, body);
    }
  }

  private complete(pending: PendingDiff, frame: DiffEnd): void {
    if (frame.error) {
      this.committed = null;
      this.publish({ phase: "error", revision: frame.revision, error: frame.error });
      return;
    }
    const previous = this.committed?.files;
    let previousByPath: Map<string, ParsedDiffFile> | undefined;
    const entries = pending.begin.entries;
    let files: ParsedDiffFile[] | undefined;
    pending.entryPaths = null;
    pending.bodyCandidates.length = 0;
    const omitted = collectOmitted(pending.omitted, frame.omitted);
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const atIndex = previous?.[index];
      const old =
        atIndex?.path === entry.path
          ? atIndex
          : previous && (previousByPath ??= indexFilesByPath(previous)).get(entry.path);
      const file = resolveEntry(pending, entry, old, Boolean(omitted?.delete(entry.path)));
      if (!files && file !== atIndex) files = previous?.slice(0, index) ?? [];
      files?.push(file);
    }
    if (omitted?.size) throw new Error("Unknown omitted diff path");
    if (!files) {
      files = previous ?? [];
      if (files.length > entries.length) files = files.slice(0, entries.length);
    }
    const { revision, baseSha, headSha, mergeBaseSha } = pending.begin;
    this.committed = {
      phase: "ready",
      revision,
      resolved: { baseSha, headSha, mergeBaseSha },
      files,
      diffTooLarge: frame.diffTooLarge,
    };
    this.publish(this.committed);
  }
}

function collectOmitted(
  pendingOmitted: Set<string> | undefined,
  frameOmitted: readonly string[],
): Set<string> | undefined {
  if (frameOmitted.length === 0) return pendingOmitted;
  const omitted = pendingOmitted ?? new Set<string>();
  for (let i = 0; i < frameOmitted.length; i++) omitted.add(frameOmitted[i]!);
  return omitted;
}

function indexFilesByPath(files: readonly ParsedDiffFile[]): Map<string, ParsedDiffFile> {
  const byPath = new Map<string, ParsedDiffFile>();
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    byPath.set(file.path, file);
  }
  return byPath;
}

function resolveEntry(
  pending: PendingDiff,
  entry: DiffBegin["entries"][number],
  old: ParsedDiffFile | undefined,
  isOmitted: boolean,
): ParsedDiffFile {
  const body = pending.bodies.get(entry.path);
  if (entry.content === "text" && !isOmitted && entry.body && !body)
    throw new Error(`Missing diff body: ${entry.path}`);

  if (entry.content === "text" && !entry.body && !isOmitted) {
    if (!old || pending.begin.baseRevision === 0)
      throw new Error(`Missing inherited diff: ${entry.path}`);
    if (
      old.oldPath === (entry.oldPath ?? undefined) &&
      old.isNew === (entry.change === "added") &&
      old.isDeleted === (entry.change === "deleted") &&
      old.additions === entry.additions &&
      old.deletions === entry.deletions
    ) {
      return old;
    }
    return { ...materializeDiffFile(entry, null, false), hunks: old.hunks, status: old.status };
  }

  const file = materializeDiffFile(entry, body ?? null, isOmitted);
  return old && sameFile(old, file) ? old : file;
}

export function sameFile(a: ParsedDiffFile, b: ParsedDiffFile): boolean {
  if (a === b) return true;
  if (
    a.path !== b.path ||
    a.oldPath !== b.oldPath ||
    a.isNew !== b.isNew ||
    a.isDeleted !== b.isDeleted ||
    a.additions !== b.additions ||
    a.deletions !== b.deletions ||
    a.status !== b.status
  )
    return false;
  return sameHunks(a.hunks, b.hunks);
}

function sameHunks(a: ParsedDiffFile["hunks"], b: ParsedDiffFile["hunks"]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ah = a[i]!;
    const bh = b[i]!;
    if (ah === bh) continue;
    if (
      ah.oldStart !== bh.oldStart ||
      ah.oldCount !== bh.oldCount ||
      ah.newStart !== bh.newStart ||
      ah.newCount !== bh.newCount ||
      !sameLines(ah.lines, bh.lines)
    ) {
      return false;
    }
  }
  return true;
}

function sameLines(
  a: ParsedDiffFile["hunks"][number]["lines"],
  b: ParsedDiffFile["hunks"][number]["lines"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const al = a[i]!;
    const bl = b[i]!;
    if (al === bl) continue;
    if (al.type !== bl.type || al.content !== bl.content || !sameTokens(al.tokens, bl.tokens)) {
      return false;
    }
  }
  return true;
}

function sameTokens(
  a: ParsedDiffFile["hunks"][number]["lines"][number]["tokens"],
  b: ParsedDiffFile["hunks"][number]["lines"][number]["tokens"],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const at = a[i]!;
    const bt = b[i]!;
    if (at === bt) continue;
    if (at.text !== bt.text || at.style !== bt.style) return false;
  }
  return true;
}
