import { runGitCommand, type GitCommandOptions } from "../../utils/run-git-command.js";
import { parseDiff } from "../utils/diff-highlighter.js";
import type { ListedFile } from "./git.js";

interface Patch {
  stdout: string;
  truncated: boolean;
}

// Acquire one bounded page lazily. Highlighting and delivery remain per file.
export class Patches {
  private files: ListedFile[];
  private pending = new Map<string, Promise<Map<string, Patch>>>();
  constructor(
    private args: string[],
    private options: GitCommandOptions,
    files: ListedFile[],
  ) {
    this.files = files.filter((file) => file.source.kind === "tracked" && file.entry.body);
  }
  select(paths: ReadonlySet<string>): void {
    this.files = this.files.filter((file) => paths.has(file.entry.path));
  }
  async read(file: ListedFile, maxBytes: number): Promise<Patch> {
    const existing = this.pending.get(file.entry.path);
    if (existing) return (await existing).get(file.entry.path) ?? { stdout: "", truncated: false };
    const renamed = file.entry.oldPath !== null;
    const candidates = this.files.filter(
      (candidate) => (candidate.entry.oldPath !== null) === renamed,
    );
    const index = candidates.indexOf(file);
    const page = renamed || index < 0 ? [file] : candidates.slice(index, index + 64);
    this.pending.clear();
    const reading = this.load(page, maxBytes);
    for (const candidate of page) this.pending.set(candidate.entry.path, reading);
    return (await reading).get(file.entry.path) ?? { stdout: "", truncated: false };
  }

  private async load(files: ListedFile[], maxBytes: number): Promise<Map<string, Patch>> {
    const paths = [
      ...new Set(
        files.flatMap((file) =>
          file.entry.oldPath === null ? [file.entry.path] : [file.entry.oldPath, file.entry.path],
        ),
      ),
    ];
    const result = await runGitCommand(
      [
        ...this.args,
        ...(files[0].entry.oldPath !== null ? ["--diff-filter=RC"] : []),
        "--patch",
        "--",
        ...paths.map((path) => `:(literal)${path}`),
      ],
      {
        ...this.options,
        acceptExitCodes: [0, 1],
        maxOutputBytes: (files.length === 1 ? maxBytes : 8 * maxBytes) + 1,
      },
    );
    if (files.length === 1) return new Map([[files[0].entry.path, result]]);
    if (result.truncated) {
      const middle = Math.ceil(files.length / 2);
      return new Map([
        ...(await this.load(files.slice(0, middle), maxBytes)),
        ...(await this.load(files.slice(middle), maxBytes)),
      ]);
    }
    return splitGitPatchSections(result.stdout, maxBytes);
  }
}

const NL_DIFF_GIT_PREFIX = "\ndiff --git ";

function exceedsUtf8ByteLimit(text: string, maxBytes: number): boolean {
  if (text.length > maxBytes) return true;
  if (text.length * 3 <= maxBytes) return false;
  return Buffer.byteLength(text) > maxBytes;
}

export function splitGitPatchSections(rawStdout: string, maxBytes: number): Map<string, Patch> {
  const patches = new Map<string, Patch>();
  const len = rawStdout.length;
  let sectionStart = 0;

  while (sectionStart < len) {
    const nextSep = rawStdout.indexOf(NL_DIFF_GIT_PREFIX, sectionStart);
    const sectionEnd = nextSep === -1 ? len : nextSep + 1;
    const hunkStart = rawStdout.indexOf("\n@@ ", sectionStart);
    const headerEnd = hunkStart !== -1 && hunkStart < sectionEnd ? hunkStart : sectionEnd;
    const parsed = parseDiff(rawStdout.slice(sectionStart, headerEnd))[0];
    if (!parsed) throw new Error("Git returned an invalid patch header");

    const section = rawStdout.slice(sectionStart, sectionEnd);
    const existing = patches.get(parsed.path);
    const stdout = existing ? existing.stdout + section : section;
    patches.set(parsed.path, { stdout, truncated: exceedsUtf8ByteLimit(stdout, maxBytes) });

    sectionStart = sectionEnd;
  }

  return patches;
}
