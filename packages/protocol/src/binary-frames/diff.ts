import type { ParsedDiffFile } from "../messages.js";

// Opcodes 0x40–0x4f are reserved for diff revisions. Plugins own 0x20–0x2f.
export const DiffOpcode = { Begin: 0x40, Bodies: 0x41, End: 0x42, Manifest: 0x43 } as const;
export const DIFF_HIGHLIGHT_STYLES = [
  null,
  "keyword",
  "comment",
  "string",
  "number",
  "literal",
  "function",
  "definition",
  "class",
  "type",
  "tag",
  "attribute",
  "property",
  "variable",
  "operator",
  "punctuation",
  "regexp",
  "escape",
  "meta",
  "heading",
  "link",
  "diffAddition",
  "diffDeletion",
] as const;
const CHANGES = ["added", "modified", "deleted", "renamed"] as const;
const CONTENTS = ["text", "binary"] as const;
const KINDS = ["context", "add", "remove", "header"] as const;
const ERRORS = [
  null,
  "NOT_GIT_REPO",
  "REF_NOT_FOUND",
  "INVALID_COMPARE",
  "TOO_MANY_SUBSCRIPTIONS",
  "UNKNOWN",
] as const;
const HIGHLIGHT_STYLE_TABLE: Record<string, number> = Object.create(null);
for (let i = 1; i < DIFF_HIGHLIGHT_STYLES.length; i++) {
  HIGHLIGHT_STYLE_TABLE[DIFF_HIGHLIGHT_STYLES[i] as string] = i;
}

function changeIndex(change: string): number {
  if (change === "modified") return 1;
  if (change === "added") return 0;
  if (change === "deleted") return 2;
  if (change === "renamed") return 3;
  return -1;
}
function contentIndex(content: string): number {
  if (content === "text") return 0;
  if (content === "binary") return 1;
  return -1;
}
function kindIndex(kind: string): number {
  if (kind === "context") return 0;
  if (kind === "add") return 1;
  if (kind === "remove") return 2;
  if (kind === "header") return 3;
  return -1;
}
const ERRORS_INDEX = new Map<string | null, number>(ERRORS.map((value, index) => [value, index]));

interface FastBufferView {
  utf8Write(str: string, offset: number): number;
  latin1Slice(start: number, end: number): string;
}
interface FastBufferConstructor {
  from(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): FastBufferView;
  prototype?: { utf8Write?: unknown; latin1Slice?: unknown };
}
const globalBuffer =
  typeof globalThis !== "undefined"
    ? (globalThis as unknown as { Buffer?: FastBufferConstructor }).Buffer
    : undefined;
const FastBuffer: FastBufferConstructor | null =
  globalBuffer !== undefined &&
  typeof globalBuffer.from === "function" &&
  typeof globalBuffer.prototype?.utf8Write === "function" &&
  typeof globalBuffer.prototype?.latin1Slice === "function"
    ? globalBuffer
    : null;

export interface DiffEntry {
  path: string;
  oldPath: string | null;
  change: (typeof CHANGES)[number];
  content: (typeof CONTENTS)[number];
  additions: number;
  deletions: number;
  body: boolean;
}
export interface DiffRun {
  style: string | null;
  length: number;
}
export interface DiffStreamLine {
  type: (typeof KINDS)[number];
  content: string;
  runs?: DiffRun[];
}
export interface DiffStreamHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffStreamLine[];
}
export interface DiffBody {
  path: string;
  hunks: DiffStreamHunk[];
}
export interface DiffBegin {
  opcode: typeof DiffOpcode.Begin;
  slot: number;
  revision: number;
  baseRevision: number;
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  entries: DiffEntry[];
}
export interface DiffBodies {
  opcode: typeof DiffOpcode.Bodies;
  slot: number;
  revision: number;
  files: DiffBody[];
}
export interface DiffEnd {
  opcode: typeof DiffOpcode.End;
  slot: number;
  revision: number;
  diffTooLarge: boolean;
  omitted: string[];
  error: { code: NonNullable<(typeof ERRORS)[number]>; message: string } | null;
}
export interface DiffManifest {
  opcode: typeof DiffOpcode.Manifest;
  slot: number;
  revision: number;
  entries: DiffEntry[];
  omitted: string[];
}
export type DiffFrame = DiffBegin | DiffBodies | DiffEnd | DiffManifest;
export class InvalidDiffFrameError extends Error {}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function varintSize(value: number): number {
  if (value < 0x80) return 1;
  if (value < 0x4000) return 2;
  if (value < 0x200000) return 3;
  if (value < 0x10000000) return 4;
  if (value < 0x800000000) return 5;
  if (value < 0x40000000000) return 6;
  if (value < 0x2000000000000) return 7;
  return 8;
}

const SCRATCH_WRITER_INITIAL_CAPACITY = 64 * 1024;
const SCRATCH_WRITER_MAX_CAPACITY = 4 * 1024 * 1024;

class Writer {
  private bytes: Uint8Array;
  private buf: FastBufferView | null;
  private length = 0;

  constructor(initialCapacity = 256) {
    this.bytes = new Uint8Array(initialCapacity);
    this.buf = FastBuffer
      ? FastBuffer.from(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength)
      : null;
  }

  get size(): number {
    return this.length;
  }

  reset(): void {
    this.length = 0;
  }

  trim(maxCapacity: number): void {
    this.length = 0;
    if (this.bytes.length > maxCapacity) {
      this.bytes = new Uint8Array(SCRATCH_WRITER_INITIAL_CAPACITY);
      this.buf = FastBuffer
        ? FastBuffer.from(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength)
        : null;
    }
  }

  private reserve(additional: number): void {
    const required = this.length + additional;
    if (required <= this.bytes.length) return;
    const buffer = new Uint8Array(Math.max(required, this.bytes.length * 2));
    buffer.set(this.bytes.subarray(0, this.length));
    this.bytes = buffer;
    this.buf = FastBuffer
      ? FastBuffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength)
      : null;
  }
  byte(value: number): void {
    if ((value & 0xff) !== value) throw new InvalidDiffFrameError("Invalid byte");
    if (this.length >= this.bytes.length) this.reserve(1);
    this.bytes[this.length++] = value;
  }
  uint(value: number): void {
    if ((value & 0x7f) === value) {
      if (this.length >= this.bytes.length) this.reserve(1);
      this.bytes[this.length++] = value;
      return;
    }
    if ((value & 0x7fffffff) === value) {
      if (this.length + 5 > this.bytes.length) this.reserve(5);
      const bytes = this.bytes;
      let offset = this.length;
      while (value >= 128) {
        bytes[offset++] = (value & 0x7f) | 0x80;
        value >>>= 7;
      }
      bytes[offset++] = value;
      this.length = offset;
      return;
    }
    if (!Number.isSafeInteger(value) || value < 0)
      throw new InvalidDiffFrameError("Invalid unsigned integer");
    if (this.length + 8 > this.bytes.length) this.reserve(8);
    const bytes = this.bytes;
    let offset = this.length;
    while (value >= 128) {
      const next = value % 128;
      value = Math.floor(value / 128);
      bytes[offset++] = next | 0x80;
    }
    bytes[offset++] = value;
    this.length = offset;
  }
  str(value: string): void {
    const len = value.length;
    if (len === 0) {
      if (this.length >= this.bytes.length) this.reserve(1);
      this.bytes[this.length++] = 0;
      return;
    }

    const start = this.length;
    if (len === 1) {
      const code = value.charCodeAt(0);
      if (code < 128) {
        if (start + 2 > this.bytes.length) this.reserve(2);
        this.bytes[start] = 1;
        this.bytes[start + 1] = code;
        this.length = start + 2;
        return;
      }
    }

    if (this.buf !== null) {
      const prefixLen = len < 0x80 ? 1 : varintSize(len);
      const maxBytes = prefixLen + len * 3 + 1;
      if (start + maxBytes > this.bytes.length) this.reserve(maxBytes);
      const dataStart = start + prefixLen;
      const written = this.buf.utf8Write(value, dataStart);
      const actualPrefixLen = written < 0x80 ? 1 : varintSize(written);
      if (actualPrefixLen > prefixLen) {
        this.bytes.copyWithin(start + actualPrefixLen, dataStart, dataStart + written);
      }
      if (actualPrefixLen === 1) {
        this.bytes[start] = written;
      } else {
        this.length = start;
        this.uint(written);
      }
      this.length = start + actualPrefixLen + written;
      return;
    }

    return this.strFallback(value, start);
  }
  private strFallback(value: string, start: number): void {
    const len = value.length;
    if (len <= 48) {
      if (start + 1 + len > this.bytes.length) this.reserve(1 + len);
      const bytes = this.bytes;
      bytes[start] = len;
      const dataStart = start + 1;
      let i = 0;
      for (; i < len; i++) {
        const code = value.charCodeAt(i);
        if (code >= 128) break;
        bytes[dataStart + i] = code;
      }
      if (i === len) {
        this.length = dataStart + len;
        return;
      }
      this.length = dataStart + i;
      const remaining = len - i;
      const needed = remaining * 3 + 1;
      if (this.length + needed > this.bytes.length) this.reserve(needed);
      const suffix = i === 0 ? value : value.slice(i);
      const { written } = textEncoder.encodeInto(suffix, this.bytes.subarray(dataStart + i));
      const utf8Len = i + written;
      const actualPrefixLen = varintSize(utf8Len);
      if (actualPrefixLen > 1) {
        this.bytes.copyWithin(start + actualPrefixLen, dataStart, dataStart + utf8Len);
      }
      this.length = start;
      this.uint(utf8Len);
      this.length = start + actualPrefixLen + utf8Len;
      return;
    }

    const prefixLen = varintSize(len);
    const maxBytes = prefixLen + len * 3 + 1;
    if (start + maxBytes > this.bytes.length) this.reserve(maxBytes);
    const dataStart = start + prefixLen;
    const { written } = textEncoder.encodeInto(value, this.bytes.subarray(dataStart));
    const actualPrefixLen = varintSize(written);
    if (actualPrefixLen > prefixLen) {
      this.bytes.copyWithin(start + actualPrefixLen, dataStart, dataStart + written);
    }
    this.length = start;
    this.uint(written);
    this.length = start + actualPrefixLen + written;
  }
  writeRuns(runs: readonly DiffRun[], contentLength: number): void {
    const runCount = runs.length;
    this.uint(runCount);
    if (this.length + runCount * 2 > this.bytes.length) this.reserve(runCount * 2);
    let bytes = this.bytes;
    let offset = this.length;
    let totalLength = 0;
    for (let i = 0; i < runCount; i++) {
      const run = runs[i];
      const runLen = run.length;
      const style = run.style;
      const styleByte = style === null ? 0 : (HIGHLIGHT_STYLE_TABLE[style] ?? 0);
      if ((runLen & 0x7f) === runLen && runLen !== 0) {
        totalLength += runLen;
        bytes[offset++] = styleByte;
        bytes[offset++] = runLen;
      } else {
        if (
          !((runLen | 0) === runLen && runLen > 0) &&
          (!Number.isSafeInteger(runLen) || runLen <= 0)
        ) {
          throw new InvalidDiffFrameError("Invalid run length");
        }
        totalLength += runLen;
        this.length = offset;
        this.byte(styleByte);
        this.uint(runLen);
        const remaining = runCount - i - 1;
        if (this.length + remaining * 2 > this.bytes.length) this.reserve(remaining * 2);
        bytes = this.bytes;
        offset = this.length;
      }
    }
    this.length = offset;
    if (totalLength !== contentLength) throw new InvalidDiffFrameError("Runs do not cover line");
  }
  finish(): Uint8Array {
    return this.bytes.slice(0, this.length);
  }
}

const scratchWriter = new Writer(SCRATCH_WRITER_INITIAL_CAPACITY);

class Reader {
  private offset = 0;
  private readonly latin1Buf: FastBufferView | null;
  constructor(private bytes: Uint8Array) {
    this.latin1Buf = FastBuffer
      ? FastBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : null;
  }
  byte(): number {
    if (this.offset >= this.bytes.length) throw new InvalidDiffFrameError("Truncated diff frame");
    return this.bytes[this.offset++];
  }
  uint(): number {
    const bytes = this.bytes;
    const len = bytes.length;
    let offset = this.offset;
    if (offset >= len) throw new InvalidDiffFrameError("Truncated diff frame");
    const b0 = bytes[offset++];
    if (b0 < 128) {
      this.offset = offset;
      return b0;
    }
    if (offset >= len) throw new InvalidDiffFrameError("Truncated diff frame");
    const b1 = bytes[offset++];
    if (b1 < 128) {
      this.offset = offset;
      return (b0 & 127) | (b1 << 7);
    }
    let value = (b0 & 127) | ((b1 & 127) << 7);
    let factor = 16384;
    for (let index = 2; index < 8; index++) {
      if (offset >= len) throw new InvalidDiffFrameError("Truncated diff frame");
      const byte = bytes[offset++];
      value += (byte & 127) * factor;
      if (value > Number.MAX_SAFE_INTEGER) throw new InvalidDiffFrameError("Integer overflow");
      if (byte < 128) {
        this.offset = offset;
        return value;
      }
      factor *= 128;
    }
    throw new InvalidDiffFrameError("Invalid varint");
  }
  count(): number {
    const value = this.uint();
    if (value > this.bytes.length - this.offset)
      throw new InvalidDiffFrameError("Count exceeds frame");
    return value;
  }
  str(): string {
    const size = this.count();
    if (size === 0) return "";
    const bytes = this.bytes;
    const start = this.offset;
    const end = start + size;
    this.offset = end;
    if (size <= 4) {
      const b0 = bytes[start];
      if (size === 1) {
        if (b0 < 128) return String.fromCharCode(b0);
      } else if (size === 2) {
        const b1 = bytes[start + 1];
        if ((b0 | b1) < 128) return String.fromCharCode(b0, b1);
      } else if (size === 3) {
        const b1 = bytes[start + 1];
        const b2 = bytes[start + 2];
        if ((b0 | b1 | b2) < 128) return String.fromCharCode(b0, b1, b2);
      } else {
        const b1 = bytes[start + 1];
        const b2 = bytes[start + 2];
        const b3 = bytes[start + 3];
        if ((b0 | b1 | b2 | b3) < 128) return String.fromCharCode(b0, b1, b2, b3);
      }
    } else if (this.latin1Buf !== null && size <= 256) {
      let i = start;
      const end4 = end - 3;
      let isAscii = true;
      for (; i < end4; i += 4) {
        if ((bytes[i] | bytes[i + 1] | bytes[i + 2] | bytes[i + 3]) >= 128) {
          isAscii = false;
          break;
        }
      }
      if (isAscii) {
        for (; i < end; i++) {
          if (bytes[i] >= 128) {
            isAscii = false;
            break;
          }
        }
        if (isAscii) return this.latin1Buf.latin1Slice(start, end);
      }
    }
    try {
      return textDecoder.decode(bytes.subarray(start, end));
    } catch {
      throw new InvalidDiffFrameError("Invalid UTF-8");
    }
  }
  readRuns(count: number, contentLength: number): DiffRun[] {
    const bytes = this.bytes;
    const len = bytes.length;
    const styles = DIFF_HIGHLIGHT_STYLES;
    const stylesLen = styles.length;
    let offset = this.offset;
    const runs: DiffRun[] = [];
    let totalLength = 0;
    for (let i = 0; i < count; i++) {
      if (offset + 2 <= len) {
        const styleIndex = bytes[offset];
        const b0 = bytes[offset + 1];
        if (b0 < 128) {
          offset += 2;
          if (b0 === 0) throw new InvalidDiffFrameError("Invalid run length");
          totalLength += b0;
          runs.push({
            style: styleIndex < stylesLen ? styles[styleIndex] : null,
            length: b0,
          });
          continue;
        }
      }
      this.offset = offset;
      const styleIndex = this.byte();
      const runLen = this.uint();
      offset = this.offset;
      if (runLen === 0) throw new InvalidDiffFrameError("Invalid run length");
      totalLength += runLen;
      runs.push({
        style: styleIndex < stylesLen ? styles[styleIndex] : null,
        length: runLen,
      });
    }
    this.offset = offset;
    if (totalLength !== contentLength) throw new InvalidDiffFrameError("Runs do not cover line");
    return runs;
  }
  done(): void {
    if (this.offset !== this.bytes.length) throw new InvalidDiffFrameError("Trailing bytes");
  }
}
function enumAt<T>(values: readonly T[], index: number): T {
  if (index >= values.length) throw new InvalidDiffFrameError("Unknown enum value");
  return values[index];
}
function writeLine(writer: Writer, line: DiffStreamLine): void {
  const runs = line.runs;
  const kind = kindIndex(line.type);
  if (!runs) {
    writer.byte(kind);
    writer.str(line.content);
    writer.byte(0);
    return;
  }
  writer.byte(kind | 128);
  writer.str(line.content);
  writer.writeRuns(runs, line.content.length);
}
function readLine(reader: Reader): DiffStreamLine {
  const flags = reader.byte();
  const type = enumAt(KINDS, flags & 127);
  const content = reader.str();
  const count = reader.count();
  if (!(flags & 128)) {
    if (count !== 0) throw new InvalidDiffFrameError("Runs without flag");
    return { type, content };
  }
  const runs = reader.readRuns(count, content.length);
  return { type, content, runs };
}
function writeEntry(writer: Writer, entry: DiffEntry): void {
  if (entry.content === "binary" && entry.body)
    throw new InvalidDiffFrameError("Binary entry has a body");
  writer.str(entry.path);
  if (entry.oldPath) writer.str(entry.oldPath);
  else writer.byte(0);
  writer.byte(changeIndex(entry.change));
  writer.byte(contentIndex(entry.content));
  writer.uint(entry.additions);
  writer.uint(entry.deletions);
  writer.byte(entry.body ? 1 : 0);
}

function writeEntries(writer: Writer, entries: readonly DiffEntry[]): void {
  const count = entries.length;
  writer.uint(count);
  for (let i = 0; i < count; i++) writeEntry(writer, entries[i]);
}

function writeBodies(writer: Writer, files: readonly DiffBody[]): void {
  writer.uint(files.length);
  for (let f = 0; f < files.length; f++) {
    const file = files[f];
    writer.str(file.path);
    const hunks = file.hunks;
    writer.uint(hunks.length);
    for (let h = 0; h < hunks.length; h++) {
      const hunk = hunks[h];
      writer.uint(hunk.oldStart);
      writer.uint(hunk.oldCount);
      writer.uint(hunk.newStart);
      writer.uint(hunk.newCount);
      const lines = hunk.lines;
      writer.uint(lines.length);
      for (let l = 0; l < lines.length; l++) writeLine(writer, lines[l]);
    }
  }
}

function readEntries(reader: Reader): DiffEntry[] {
  const count = reader.count();
  const entries: DiffEntry[] = [];
  for (let index = 0; index < count; index++) {
    const path = reader.str();
    const oldPath = reader.str() || null;
    const change = enumAt(CHANGES, reader.byte());
    const content = enumAt(CONTENTS, reader.byte());
    const additions = reader.uint();
    const deletions = reader.uint();
    const bodyByte = reader.byte();
    if (bodyByte > 1 || (content === "binary" && bodyByte))
      throw new InvalidDiffFrameError("Invalid entry body");
    entries.push({
      path,
      oldPath,
      change,
      content,
      additions,
      deletions,
      body: bodyByte === 1,
    });
  }
  return entries;
}

function writePaths(writer: Writer, paths: readonly string[]): void {
  const count = paths.length;
  writer.uint(count);
  for (let i = 0; i < count; i++) writer.str(paths[i]);
}

function readPaths(reader: Reader): string[] {
  const count = reader.count();
  const paths: string[] = [];
  for (let index = 0; index < count; index++) paths.push(reader.str());
  return paths;
}

const MANIFEST_CHUNK_COUNT = 8192;
const MANIFEST_CHUNK_BYTES = 1024 * 1024;

export function encodeDiffFrame(frame: DiffFrame): Uint8Array {
  scratchWriter.reset();
  try {
    const writer = scratchWriter;
    writer.byte(frame.opcode);
    writer.byte(frame.slot);
    writer.byte(1);
    writer.uint(frame.revision);
    if (frame.opcode === DiffOpcode.Begin) {
      writer.uint(frame.baseRevision);
      writer.str(frame.baseSha);
      writer.str(frame.headSha);
      writer.str(frame.mergeBaseSha);
      writeEntries(writer, frame.entries);
    } else if (frame.opcode === DiffOpcode.Bodies) {
      writeBodies(writer, frame.files);
    } else if (frame.opcode === DiffOpcode.Manifest) {
      writeEntries(writer, frame.entries);
      writePaths(writer, frame.omitted);
    } else {
      writer.byte(frame.diffTooLarge ? 1 : 0);
      writePaths(writer, frame.omitted);
      writer.byte(frame.error ? (ERRORS_INDEX.get(frame.error.code) ?? -1) : 0);
      writer.str(frame.error ? frame.error.message : "");
    }
    return writer.finish();
  } finally {
    scratchWriter.trim(SCRATCH_WRITER_MAX_CAPACITY);
  }
}

function manifestMinBytesExceedsBudget(
  entries: readonly DiffEntry[],
  entryStart: number,
  entryEnd: number,
  omitted: readonly string[],
  omittedStart: number,
  omittedEnd: number,
): boolean {
  let minBytes = 6;
  for (let i = entryStart; i < entryEnd; i++) {
    const entry = entries[i];
    minBytes += 7 + entry.path.length + (entry.oldPath ? entry.oldPath.length : 0);
    if (minBytes > MANIFEST_CHUNK_BYTES) return true;
  }
  for (let i = omittedStart; i < omittedEnd; i++) {
    minBytes += 1 + omitted[i].length;
    if (minBytes > MANIFEST_CHUNK_BYTES) return true;
  }
  return false;
}

export function* encodeDiffFrameChunks(frame: DiffFrame): Generator<Uint8Array> {
  if (
    (frame.opcode === DiffOpcode.Begin &&
      frame.entries.length <= MANIFEST_CHUNK_COUNT &&
      !manifestMinBytesExceedsBudget(frame.entries, 0, frame.entries.length, EMPTY_PATHS, 0, 0)) ||
    (frame.opcode === DiffOpcode.End &&
      frame.omitted.length <= MANIFEST_CHUNK_COUNT &&
      !manifestMinBytesExceedsBudget(EMPTY_ENTRIES, 0, 0, frame.omitted, 0, frame.omitted.length))
  ) {
    const bytes = encodeDiffFrame(frame);
    if (bytes.length <= MANIFEST_CHUNK_BYTES) {
      yield bytes;
      return;
    }
  }
  if (frame.opcode === DiffOpcode.Begin) {
    yield encodeDiffFrame({ ...frame, entries: [] });
    const entries = frame.entries;
    const writer = new Writer(Math.max(256, Math.min(entries.length * 48, MANIFEST_CHUNK_BYTES)));
    for (let start = 0; start < entries.length; start += MANIFEST_CHUNK_COUNT) {
      yield* encodeManifestChunk(
        writer,
        frame.slot,
        frame.revision,
        entries,
        start,
        Math.min(start + MANIFEST_CHUNK_COUNT, entries.length),
        EMPTY_PATHS,
        0,
        0,
      );
    }
  } else if (frame.opcode === DiffOpcode.End) {
    const omitted = frame.omitted;
    const writer = new Writer(Math.max(256, Math.min(omitted.length * 48, MANIFEST_CHUNK_BYTES)));
    for (let start = 0; start < omitted.length; start += MANIFEST_CHUNK_COUNT) {
      yield* encodeManifestChunk(
        writer,
        frame.slot,
        frame.revision,
        EMPTY_ENTRIES,
        0,
        0,
        omitted,
        start,
        Math.min(start + MANIFEST_CHUNK_COUNT, omitted.length),
      );
    }
    yield encodeDiffFrame({ ...frame, omitted: [] });
  } else {
    yield encodeDiffFrame(frame);
  }
}

const EMPTY_ENTRIES: readonly DiffEntry[] = [];
const EMPTY_PATHS: readonly string[] = [];

function encodeManifestRange(
  writer: Writer,
  slot: number,
  revision: number,
  entries: readonly DiffEntry[],
  entryStart: number,
  entryEnd: number,
  omitted: readonly string[],
  omittedStart: number,
  omittedEnd: number,
  limit: number,
): Uint8Array | null {
  writer.reset();
  const entryCount = entryEnd - entryStart;
  const omittedCount = omittedEnd - omittedStart;
  writer.byte(DiffOpcode.Manifest);
  writer.byte(slot);
  writer.byte(1);
  writer.uint(revision);
  writer.uint(entryCount);
  for (let i = entryStart; i < entryEnd; i++) {
    writeEntry(writer, entries[i]);
    if (writer.size > limit) return null;
  }
  writer.uint(omittedCount);
  for (let i = omittedStart; i < omittedEnd; i++) {
    writer.str(omitted[i]);
    if (writer.size > limit) return null;
  }
  if (writer.size > limit) return null;
  return writer.finish();
}

function* encodeManifestChunk(
  writer: Writer,
  slot: number,
  revision: number,
  entries: readonly DiffEntry[],
  entryStart: number,
  entryEnd: number,
  omitted: readonly string[],
  omittedStart: number,
  omittedEnd: number,
): Generator<Uint8Array> {
  const length = Math.max(entryEnd - entryStart, omittedEnd - omittedStart);
  if (
    length <= 1 ||
    !manifestMinBytesExceedsBudget(entries, entryStart, entryEnd, omitted, omittedStart, omittedEnd)
  ) {
    const bytes = encodeManifestRange(
      writer,
      slot,
      revision,
      entries,
      entryStart,
      entryEnd,
      omitted,
      omittedStart,
      omittedEnd,
      length > 1 ? MANIFEST_CHUNK_BYTES : Number.POSITIVE_INFINITY,
    );
    if (bytes !== null && bytes.length <= MANIFEST_CHUNK_BYTES) {
      yield bytes;
      return;
    }
  }
  if (length <= 1) throw new InvalidDiffFrameError("Diff manifest item exceeds the frame budget");
  const middle = Math.floor(length / 2);
  const entryMid = Math.min(entryStart + middle, entryEnd);
  const omittedMid = Math.min(omittedStart + middle, omittedEnd);
  yield* encodeManifestChunk(
    writer,
    slot,
    revision,
    entries,
    entryStart,
    entryMid,
    omitted,
    omittedStart,
    omittedMid,
  );
  yield* encodeManifestChunk(
    writer,
    slot,
    revision,
    entries,
    entryMid,
    entryEnd,
    omitted,
    omittedMid,
    omittedEnd,
  );
}

export function decodeDiffFrame(bytes: Uint8Array): DiffFrame {
  const reader = new Reader(bytes);
  const opcode = reader.byte();
  const slot = reader.byte();
  if (reader.byte() !== 1) throw new InvalidDiffFrameError("Unknown diff version");
  const revision = reader.uint();
  let frame: DiffFrame;
  if (opcode === DiffOpcode.Begin) {
    const baseRevision = reader.uint();
    const baseSha = reader.str();
    const headSha = reader.str();
    const mergeBaseSha = reader.str();
    const entries = readEntries(reader);
    frame = { opcode, slot, revision, baseRevision, baseSha, headSha, mergeBaseSha, entries };
  } else if (opcode === DiffOpcode.Bodies) {
    const count = reader.count();
    const files: DiffBody[] = [];
    for (let index = 0; index < count; index++) {
      const path = reader.str();
      const hunkCount = reader.count();
      const hunks: DiffStreamHunk[] = [];
      for (let h = 0; h < hunkCount; h++) {
        const oldStart = reader.uint();
        const oldCount = reader.uint();
        const newStart = reader.uint();
        const newCount = reader.uint();
        const lineCount = reader.count();
        const lines: DiffStreamLine[] = [];
        for (let l = 0; l < lineCount; l++) lines.push(readLine(reader));
        hunks.push({ oldStart, oldCount, newStart, newCount, lines });
      }
      files.push({ path, hunks });
    }
    frame = { opcode, slot, revision, files };
  } else if (opcode === DiffOpcode.Manifest) {
    frame = { opcode, slot, revision, entries: readEntries(reader), omitted: readPaths(reader) };
  } else if (opcode === DiffOpcode.End) {
    const flags = reader.byte();
    if (flags > 1) throw new InvalidDiffFrameError("Unknown flags");
    const omitted = readPaths(reader);
    const code = enumAt(ERRORS, reader.byte());
    const message = reader.str();
    frame = {
      opcode,
      slot,
      revision,
      diffTooLarge: flags === 1,
      omitted,
      error: code ? { code, message } : null,
    };
  } else {
    throw new InvalidDiffFrameError("Unknown diff opcode");
  }
  reader.done();
  return frame;
}
export function runsToTokens(
  line: DiffStreamLine,
): NonNullable<ParsedDiffFile["hunks"][number]["lines"][number]["tokens"]> {
  let offset = 0;
  return (line.runs ?? []).map((run) => {
    const text = line.content.slice(offset, offset + run.length);
    offset += run.length;
    return { text, style: run.style };
  });
}
export function materializeDiffFile(
  entry: DiffEntry,
  body: DiffBody | null,
  omitted: boolean,
): ParsedDiffFile {
  let status: "ok" | "binary" | "too_large" = "ok";
  if (entry.content === "binary") status = "binary";
  else if (omitted) status = "too_large";
  const hunks = body
    ? body.hunks.map((hunk) => ({
        ...hunk,
        lines: hunk.lines.map((line) => {
          if (line.runs)
            return { type: line.type, content: line.content, tokens: runsToTokens(line) };
          return { type: line.type, content: line.content };
        }),
      }))
    : [];
  const file: ParsedDiffFile = {
    path: entry.path,
    isNew: entry.change === "added",
    isDeleted: entry.change === "deleted",
    additions: entry.additions,
    deletions: entry.deletions,
    hunks,
    status,
  };
  if (entry.oldPath !== null) file.oldPath = entry.oldPath;
  return file;
}
