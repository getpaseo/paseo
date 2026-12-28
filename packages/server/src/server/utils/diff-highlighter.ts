import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { resolve } from "node:path";
import {
  highlightCode,
  highlightCodeWithBudget,
  HIGHLIGHT_MAX_SOURCE_BYTES,
  isLanguageSupported,
  type HighlightToken,
} from "@getpaseo/highlight";
import { unquoteGitPath } from "../../utils/git-quoted-path.js";

const MAX_DIFF_HIGHLIGHT_LINE_CHARS = 10_000;

export interface DiffLine {
  type: "add" | "remove" | "context" | "header";
  content: string;
  tokens?: HighlightToken[];
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface ParsedDiffFile {
  path: string;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  status?: "ok" | "too_large" | "binary";
}

interface HighlightDiffWithFileContentOptions {
  signal?: AbortSignal;
  oldFileContent?: string | null;
  newFileContent?: string | null;
}

interface ParseAndHighlightDiffOptions {
  signal?: AbortSignal;
  getOldFileContent?: (file: ParsedDiffFile) => Promise<string | null>;
  getNewFileContent?: (file: ParsedDiffFile) => Promise<string | null>;
}

/**
 * Parse a unified diff into structured data
 */
// Git's default patch headers use paired a/path and b/path prefixes, while
// diff.noprefix emits plain paths that may legitimately start with a/ or b/.
function usesDiffPathPrefixes(oldPath: string, newPath: string): boolean {
  return oldPath.startsWith("a/") && newPath.startsWith("b/");
}

const DIFF_GIT_PREFIX = "diff --git ";
const NL_DIFF_GIT_PREFIX = "\ndiff --git ";
const QUOTED_FIRST_PATH_RE = /^("(?:\\.|[^"\\])*") (.+)$/;
const QUOTED_SECOND_PATH_RE = /^(.+) ("(?:\\.|[^"\\])*")$/;
const PREFIXED_PATH_RE = /^a\/(.+) b\/(.+)$/;
const PLAIN_PATH_RE = /^(\S+)\s+(\S+)$/;

const CHAR_SPACE = 32; // ' '
const CHAR_PLUS = 43; // '+'
const CHAR_COMMA = 44; // ','
const CHAR_MINUS = 45; // '-'
const CHAR_ZERO = 48; // '0'
const CHAR_NINE = 57; // '9'
const CHAR_AT = 64; // '@'
const CHAR_BACKSLASH = 92; // '\\'
const CHAR_D = 100; // 'd'
const CHAR_N = 110; // 'n'

function isBlank(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > CHAR_SPACE && code !== 0xfeff && code !== 0xa0) {
      return false;
    }
    if (code === CHAR_SPACE || (code >= 9 && code <= 13)) {
      continue;
    }
    return text.trim().length === 0;
  }
  return true;
}

function extractPathFromMetadataLine(line: string | null, prefixLength: number): string | null {
  if (!line) {
    return null;
  }

  const tabIndex = line.indexOf("\t", prefixLength);
  const raw = tabIndex === -1 ? line.slice(prefixLength) : line.slice(prefixLength, tabIndex);
  const path = unquoteGitPath(raw);
  return path === "/dev/null" ? null : path;
}

function extractPathFromDiffHeader(
  firstLine: string,
  oldMetadataLine: string | null,
  newMetadataLine: string | null,
): string {
  if (firstLine.includes('"')) {
    const quotedPathMatch =
      QUOTED_FIRST_PATH_RE.exec(firstLine) ?? QUOTED_SECOND_PATH_RE.exec(firstLine);
    if (quotedPathMatch) {
      const oldPath = unquoteGitPath(quotedPathMatch[1]);
      const newPath = unquoteGitPath(quotedPathMatch[2]);
      if (usesDiffPathPrefixes(oldPath, newPath)) {
        return newPath.slice(2);
      }
      return newPath;
    }
  }

  // The ---/+++ records are unambiguous even when a path contains " b/".
  const oldMetadata = extractPathFromMetadataLine(oldMetadataLine, 4);
  const newMetadata = extractPathFromMetadataLine(newMetadataLine, 4);
  const metadata = newMetadata ?? oldMetadata;
  if (metadata) {
    const prefixed =
      (oldMetadata !== null &&
        newMetadata !== null &&
        usesDiffPathPrefixes(oldMetadata, newMetadata)) ||
      firstLine === `a/${metadata.slice(2)} b/${metadata.slice(2)}`;
    return prefixed ? metadata.slice(2) : metadata;
  }
  const prefixedPathMatch = PREFIXED_PATH_RE.exec(firstLine);
  if (prefixedPathMatch) {
    return prefixedPathMatch[2];
  }

  const pathMatch = PLAIN_PATH_RE.exec(firstLine);
  if (pathMatch) {
    const [, oldPath, newPath] = pathMatch;
    const path = newPath === "/dev/null" ? oldPath : newPath;
    return usesDiffPathPrefixes(oldPath, newPath) ? path.slice(2) : path;
  }
  return "unknown";
}

function scanDigitsEnd(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code < CHAR_ZERO || code > CHAR_NINE) break;
    i++;
  }
  return i;
}

function parseAsciiInt(text: string, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    value = value * 10 + (text.charCodeAt(i) - CHAR_ZERO);
  }
  return value;
}

function hasHunkPrefix(text: string, start: number, end: number): boolean {
  return (
    end - start >= 11 &&
    text.charCodeAt(start) === CHAR_AT &&
    text.charCodeAt(start + 1) === CHAR_AT &&
    text.charCodeAt(start + 2) === CHAR_SPACE &&
    text.charCodeAt(start + 3) === CHAR_MINUS
  );
}

function hasHunkSuffix(text: string, pos: number, end: number): boolean {
  return (
    pos + 3 <= end &&
    text.charCodeAt(pos) === CHAR_SPACE &&
    text.charCodeAt(pos + 1) === CHAR_AT &&
    text.charCodeAt(pos + 2) === CHAR_AT
  );
}

function parseHunkHeader(text: string, start: number, end: number): DiffHunk | null {
  if (!hasHunkPrefix(text, start, end)) {
    return null;
  }

  let i = start + 4;
  const oldStartEnd = scanDigitsEnd(text, i, end);
  if (oldStartEnd === i) return null;
  const oldStart = parseAsciiInt(text, i, oldStartEnd);
  i = oldStartEnd;

  let oldCount = 1;
  if (i < end && text.charCodeAt(i) === CHAR_COMMA) {
    const countEnd = scanDigitsEnd(text, i + 1, end);
    if (countEnd === i + 1) return null;
    oldCount = parseAsciiInt(text, i + 1, countEnd);
    i = countEnd;
  }

  if (i + 2 >= end || text.charCodeAt(i) !== CHAR_SPACE || text.charCodeAt(i + 1) !== CHAR_PLUS) {
    return null;
  }
  i += 2;

  const newStartEnd = scanDigitsEnd(text, i, end);
  if (newStartEnd === i) return null;
  const newStart = parseAsciiInt(text, i, newStartEnd);
  i = newStartEnd;

  let newCount = 1;
  if (i < end && text.charCodeAt(i) === CHAR_COMMA) {
    const countEnd = scanDigitsEnd(text, i + 1, end);
    if (countEnd === i + 1) return null;
    newCount = parseAsciiInt(text, i + 1, countEnd);
    i = countEnd;
  }

  if (!hasHunkSuffix(text, i, end)) {
    return null;
  }

  return {
    oldStart,
    oldCount,
    newStart,
    newCount,
    lines: [{ type: "header", content: text.slice(start, i + 3) }],
  };
}

interface ParsedSectionBody {
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
}

function parseSectionBody(
  diffText: string,
  startPos: number,
  sectionEnd: number,
  initialHunk: DiffHunk,
): ParsedSectionBody {
  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk = initialHunk;
  let additions = 0;
  let deletions = 0;
  let pos = startPos;

  while (pos < sectionEnd) {
    const nl = diffText.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl >= sectionEnd ? sectionEnd : nl;
    if (lineEnd > pos) {
      const firstCode = diffText.charCodeAt(pos);
      if (firstCode === CHAR_SPACE) {
        currentHunk.lines.push({ type: "context", content: diffText.slice(pos + 1, lineEnd) });
      } else if (firstCode === CHAR_PLUS) {
        currentHunk.lines.push({ type: "add", content: diffText.slice(pos + 1, lineEnd) });
        additions++;
      } else if (firstCode === CHAR_MINUS) {
        currentHunk.lines.push({ type: "remove", content: diffText.slice(pos + 1, lineEnd) });
        deletions++;
      } else if (firstCode === CHAR_AT) {
        const newHunk = parseHunkHeader(diffText, pos, lineEnd);
        if (newHunk) {
          hunks.push(currentHunk);
          currentHunk = newHunk;
        } else {
          currentHunk.lines.push({ type: "context", content: diffText.slice(pos, lineEnd) });
        }
      } else if (firstCode !== CHAR_BACKSLASH) {
        currentHunk.lines.push({ type: "context", content: diffText.slice(pos, lineEnd) });
      }
    }
    pos = lineEnd + 1;
  }

  hunks.push(currentHunk);

  return { hunks, additions, deletions };
}

interface SectionHeaderState {
  isNew: boolean;
  isDeleted: boolean;
  oldMetadataLine: string | null;
  newMetadataLine: string | null;
}

function inspectHeaderLine(
  diffText: string,
  pos: number,
  lineEnd: number,
  state: SectionHeaderState,
): void {
  if (lineEnd - pos < 4) return;
  const code = diffText.charCodeAt(pos);

  if (code === CHAR_MINUS) {
    if (state.oldMetadataLine === null && diffText.startsWith("--- ", pos)) {
      state.oldMetadataLine = diffText.slice(pos, lineEnd);
      if (diffText.startsWith("--- /dev/null", pos)) state.isNew = true;
    }
    return;
  }

  if (code === CHAR_PLUS) {
    if (state.newMetadataLine === null && diffText.startsWith("+++ ", pos)) {
      state.newMetadataLine = diffText.slice(pos, lineEnd);
      if (diffText.startsWith("+++ /dev/null", pos)) state.isDeleted = true;
    }
    return;
  }

  if (code === CHAR_N && diffText.startsWith("new file mode", pos)) {
    state.isNew = true;
  } else if (code === CHAR_D && diffText.startsWith("deleted file mode", pos)) {
    state.isDeleted = true;
  }
}

function parseDiffSection(
  diffText: string,
  sectionStart: number,
  sectionEnd: number,
): ParsedDiffFile {
  const firstNl = diffText.indexOf("\n", sectionStart);
  const firstLineEnd = firstNl === -1 || firstNl >= sectionEnd ? sectionEnd : firstNl;
  const firstLine = diffText.slice(sectionStart, firstLineEnd);

  const header: SectionHeaderState = {
    isNew: false,
    isDeleted: false,
    oldMetadataLine: null,
    newMetadataLine: null,
  };
  inspectHeaderLine(diffText, sectionStart, firstLineEnd, header);

  let firstHunk: DiffHunk | null = null;
  let pos = firstLineEnd + 1;
  while (pos < sectionEnd) {
    const nl = diffText.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl >= sectionEnd ? sectionEnd : nl;
    if (lineEnd - pos >= 11 && diffText.charCodeAt(pos) === CHAR_AT) {
      const hunk = parseHunkHeader(diffText, pos, lineEnd);
      if (hunk) {
        firstHunk = hunk;
        pos = lineEnd + 1;
        break;
      }
    }
    inspectHeaderLine(diffText, pos, lineEnd, header);
    pos = lineEnd + 1;
  }

  const path = extractPathFromDiffHeader(firstLine, header.oldMetadataLine, header.newMetadataLine);
  if (!firstHunk) {
    return {
      path,
      isNew: header.isNew,
      isDeleted: header.isDeleted,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  const { hunks, additions, deletions } = parseSectionBody(diffText, pos, sectionEnd, firstHunk);
  return {
    path,
    isNew: header.isNew,
    isDeleted: header.isDeleted,
    additions,
    deletions,
    hunks,
  };
}

export function parseDiff(diffText: string): ParsedDiffFile[] {
  if (!diffText || isBlank(diffText)) {
    return [];
  }

  const files: ParsedDiffFile[] = [];
  const len = diffText.length;
  let sectionStart = diffText.startsWith(DIFF_GIT_PREFIX) ? DIFF_GIT_PREFIX.length : 0;

  while (sectionStart < len) {
    const nextSep = diffText.indexOf(NL_DIFF_GIT_PREFIX, sectionStart);
    const sectionEnd = nextSep === -1 ? len : nextSep + 1;

    if (sectionEnd > sectionStart) {
      files.push(parseDiffSection(diffText, sectionStart, sectionEnd));
    }

    if (nextSep === -1) break;
    sectionStart = nextSep + NL_DIFF_GIT_PREFIX.length;
  }

  return files;
}

function isBlankSlice(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code > CHAR_SPACE && code !== 0xfeff && code !== 0xa0) {
      return false;
    }
    if (code === CHAR_SPACE || (code >= 9 && code <= 13)) {
      continue;
    }
    return text.slice(start, end).trim().length === 0;
  }
  return true;
}

function isHunkMarkerStart(diffText: string, pos: number, lineEnd: number): boolean {
  return (
    lineEnd - pos >= 3 &&
    diffText.charCodeAt(pos) === CHAR_AT &&
    diffText.charCodeAt(pos + 1) === CHAR_AT &&
    diffText.charCodeAt(pos + 2) === CHAR_SPACE
  );
}

/**
 * Extract the target file path from a single unified diff section header
 * without parsing hunk bodies or allocating ParsedDiffFile structures.
 * Returns null if the section header is blank or invalid.
 */
export function parseDiffHeaderPath(
  diffText: string,
  sectionStart: number,
  sectionEnd: number,
): string | null {
  if (sectionStart >= sectionEnd || isBlankSlice(diffText, sectionStart, sectionEnd)) {
    return null;
  }

  let start = sectionStart;
  if (sectionEnd - start >= DIFF_GIT_PREFIX.length && diffText.startsWith(DIFF_GIT_PREFIX, start)) {
    start += DIFF_GIT_PREFIX.length;
    if (start >= sectionEnd) {
      return null;
    }
  }

  const firstNl = diffText.indexOf("\n", start);
  const firstLineEnd = firstNl === -1 || firstNl >= sectionEnd ? sectionEnd : firstNl;
  const firstLine = diffText.slice(start, firstLineEnd);

  const header: SectionHeaderState = {
    isNew: false,
    isDeleted: false,
    oldMetadataLine: null,
    newMetadataLine: null,
  };
  inspectHeaderLine(diffText, start, firstLineEnd, header);

  let pos = firstLineEnd + 1;
  while (pos < sectionEnd) {
    const nl = diffText.indexOf("\n", pos);
    const lineEnd = nl === -1 || nl >= sectionEnd ? sectionEnd : nl;
    if (isHunkMarkerStart(diffText, pos, lineEnd)) {
      break;
    }
    inspectHeaderLine(diffText, pos, lineEnd, header);
    pos = lineEnd + 1;
  }

  return extractPathFromDiffHeader(firstLine, header.oldMetadataLine, header.newMetadataLine);
}

/**
 * Reconstruct the "new" version of a file from diff hunks.
 * Returns a map of new line numbers to their content.
 */
export function reconstructNewFile(hunks: DiffHunk[]): Map<number, string> {
  const lines = new Map<number, string>();

  for (const hunk of hunks) {
    let newLineNum = hunk.newStart;

    for (const line of hunk.lines) {
      if (line.type === "header") continue;

      if (line.type === "add" || line.type === "context") {
        lines.set(newLineNum, line.content);
        newLineNum++;
      }
    }
  }

  return lines;
}

/**
 * Reconstruct the "old" version of a file from diff hunks.
 * Returns a map of old line numbers to their content.
 */
export function reconstructOldFile(hunks: DiffHunk[]): Map<number, string> {
  const lines = new Map<number, string>();

  for (const hunk of hunks) {
    let oldLineNum = hunk.oldStart;

    for (const line of hunk.lines) {
      if (line.type === "header") continue;

      if (line.type === "remove" || line.type === "context") {
        lines.set(oldLineNum, line.content);
        oldLineNum++;
      }
    }
  }

  return lines;
}

export function buildFileContent(lineMap: Map<number, string>): string {
  if (lineMap.size === 0) return "";

  let minLine = Infinity;
  let maxLine = -Infinity;
  for (const lineNumber of lineMap.keys()) {
    if (lineNumber < minLine) minLine = lineNumber;
    if (lineNumber > maxLine) maxLine = lineNumber;
  }

  const lines: string[] = [];
  for (let i = minLine; i <= maxLine; i++) {
    lines.push(lineMap.get(i) ?? "");
  }

  return lines.join("\n");
}

export function hasOversizedLine(content: string): boolean {
  const len = content.length;
  if (len <= MAX_DIFF_HIGHLIGHT_LINE_CHARS) return false;
  let lineStart = 0;
  while (lineStart <= len) {
    const newlineIndex = content.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? len : newlineIndex;
    if (lineEnd - lineStart > MAX_DIFF_HIGHLIGHT_LINE_CHARS) return true;
    if (newlineIndex === -1) return false;
    lineStart = newlineIndex + 1;
  }
  return false;
}

function hasOversizedDiffLine(file: ParsedDiffFile): boolean {
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.content.length > MAX_DIFF_HIGHLIGHT_LINE_CHARS) return true;
    }
  }
  return false;
}

function buildTokenLookup(
  lineMap: Map<number, string>,
  highlighted: HighlightToken[][],
): Map<number, HighlightToken[]> {
  const lookup = new Map<number, HighlightToken[]>();

  if (lineMap.size === 0) return lookup;

  const lineNumbers = Array.from(lineMap.keys()).sort((a, b) => a - b);
  const minLine = lineNumbers[0];

  for (let i = 0; i < highlighted.length; i++) {
    const lineNum = minLine + i;
    if (lineMap.has(lineNum)) {
      lookup.set(lineNum, highlighted[i]);
    }
  }

  return lookup;
}

async function buildFullFileTokenLookup(
  fileContent: string,
  path: string,
  signal?: AbortSignal,
): Promise<Map<number, HighlightToken[]> | null> {
  const highlighted = await highlightCodeWithBudget(fileContent, path, {
    yieldToEventLoop: setImmediate,
    signal,
  });
  if (!highlighted) return null;
  return new Map(highlighted.map((tokens, index) => [index + 1, tokens]));
}

async function readHighlightSource(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > HIGHLIGHT_MAX_SOURCE_BYTES) return null;
    const buffer = Buffer.allocUnsafe(Math.min(stat.size, HIGHLIGHT_MAX_SOURCE_BYTES) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    // A full buffer includes the extra byte: the source grew after stat.
    return offset === buffer.length ? null : buffer.toString("utf8", 0, offset);
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

export function exceedsSourceBudget(content: string): boolean {
  if (content.length > HIGHLIGHT_MAX_SOURCE_BYTES) return true;
  // Each UTF-16 code unit encodes to at most 3 UTF-8 bytes (a surrogate pair is 2 code units -> 4 bytes).
  if (content.length * 3 <= HIGHLIGHT_MAX_SOURCE_BYTES) return false;
  return Buffer.byteLength(content, "utf8") > HIGHLIGHT_MAX_SOURCE_BYTES;
}

async function buildBudgetedReconstructedTokens(file: ParsedDiffFile, signal?: AbortSignal) {
  const newLines = reconstructNewFile(file.hunks);
  const oldLines = reconstructOldFile(file.hunks);
  const build = async (lines: Map<number, string>) => {
    // Sparse hunks can be far apart. Admit the span before filling its gaps.
    const numbers = Array.from(lines.keys());
    if (numbers.length && numbers[numbers.length - 1] - numbers[0] > HIGHLIGHT_MAX_SOURCE_BYTES)
      return null;
    let bytes = 0;
    for (const line of lines.values()) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > HIGHLIGHT_MAX_SOURCE_BYTES) return null;
    }
    const highlighted = await highlightCodeWithBudget(buildFileContent(lines), file.path, {
      yieldToEventLoop: setImmediate,
      signal,
    });
    return highlighted ? buildTokenLookup(lines, highlighted) : null;
  };
  const newTokensByLine = await build(newLines);
  if (!newTokensByLine) return null;
  const oldTokensByLine = await build(oldLines);
  return oldTokensByLine ? { newTokensByLine, oldTokensByLine } : null;
}

function buildReconstructedTokenLookups(file: ParsedDiffFile): {
  newTokensByLine: Map<number, HighlightToken[]>;
  oldTokensByLine: Map<number, HighlightToken[]>;
} {
  const newFileLines = reconstructNewFile(file.hunks);
  const oldFileLines = reconstructOldFile(file.hunks);
  const newFileContent = buildFileContent(newFileLines);
  const oldFileContent = buildFileContent(oldFileLines);
  const newHighlighted = highlightCode(newFileContent, file.path);
  const oldHighlighted = highlightCode(oldFileContent, file.path);

  return {
    newTokensByLine: buildTokenLookup(newFileLines, newHighlighted),
    oldTokensByLine: buildTokenLookup(oldFileLines, oldHighlighted),
  };
}

/**
 * Apply syntax highlighting to diff hunks using reconstructed file content.
 * This is the fallback when actual file content is not available.
 */
export function highlightDiffFromHunks(file: ParsedDiffFile): ParsedDiffFile {
  if (!isLanguageSupported(file.path) || hasOversizedDiffLine(file)) {
    return file;
  }

  const reconstructedTokens = buildReconstructedTokenLookups(file);
  return applyTokensToHunks(
    file,
    reconstructedTokens.newTokensByLine,
    reconstructedTokens.oldTokensByLine,
  );
}

/**
 * Apply syntax highlighting to diff hunks using actual file content.
 * This provides better context for the parser.
 */
export async function highlightDiffWithFileContent(
  file: ParsedDiffFile,
  cwd: string,
  options: HighlightDiffWithFileContentOptions = {},
): Promise<ParsedDiffFile> {
  if (!isDiffHighlightEligible(file, options)) return file;

  const newContent =
    typeof options.newFileContent === "string"
      ? options.newFileContent
      : await readHighlightSource(resolve(cwd, file.path));
  if (options.signal?.aborted) return file;

  const oldTokens = await highlightAvailableSource(
    options.oldFileContent,
    file.path,
    options.signal,
  );
  if (options.signal?.aborted) return file;
  const newTokens = await highlightAvailableSource(newContent, file.path, options.signal);
  if (options.signal?.aborted) return file;
  if (oldTokens && newTokens) return applyTokensToHunks(file, newTokens, oldTokens);
  const reconstructed = await buildBudgetedReconstructedTokens(file, options.signal);
  if (!reconstructed || options.signal?.aborted) return file;
  return applyTokensToHunks(
    file,
    newTokens ?? reconstructed.newTokensByLine,
    oldTokens ?? reconstructed.oldTokensByLine,
  );
}

function isDiffHighlightEligible(
  file: ParsedDiffFile,
  options: HighlightDiffWithFileContentOptions,
): boolean {
  return !options.signal?.aborted && isLanguageSupported(file.path) && !hasOversizedDiffLine(file);
}

async function highlightAvailableSource(
  content: string | null | undefined,
  path: string,
  signal?: AbortSignal,
): Promise<Map<number, HighlightToken[]> | null> {
  // Preserve the existing hunk-context fallback for oversized individual lines.
  if (typeof content !== "string" || exceedsSourceBudget(content) || hasOversizedLine(content))
    return null;
  return buildFullFileTokenLookup(content, path, signal);
}

function applyTokensToHunks(
  file: ParsedDiffFile,
  newTokensByLine: Map<number, HighlightToken[]>,
  oldTokensByLine: Map<number, HighlightToken[]>,
): ParsedDiffFile {
  const highlightedHunks = file.hunks.map((hunk) => {
    let oldLineNum = hunk.oldStart;
    let newLineNum = hunk.newStart;

    const highlightedLines = hunk.lines.map((line): DiffLine => {
      if (line.type === "header") {
        return line;
      }

      let tokens: HighlightToken[] | undefined;

      if (line.type === "add") {
        tokens = newTokensByLine.get(newLineNum);
        newLineNum++;
      } else if (line.type === "remove") {
        tokens = oldTokensByLine.get(oldLineNum);
        oldLineNum++;
      } else if (line.type === "context") {
        // Context lines exist in both - use new file version
        tokens = newTokensByLine.get(newLineNum);
        oldLineNum++;
        newLineNum++;
      }

      const matchingTokens = tokensForPatchLine(tokens, line.content);
      return matchingTokens ? { ...line, tokens: matchingTokens } : line;
    });

    return { ...hunk, lines: highlightedLines };
  });

  return { ...file, hunks: highlightedHunks };
}

function tokensForPatchLine(
  tokens: HighlightToken[] | undefined,
  content: string,
): HighlightToken[] | undefined {
  if (!tokens) return undefined;
  const source = tokens.map((token) => token.text).join("");
  if (source === content) return tokens;
  // Git can normalize a CRLF worktree while source highlighting retains its CR.
  if (source !== `${content}\r`) return undefined;
  const aligned: HighlightToken[] = [];
  let remaining = content.length;
  for (const token of tokens) {
    const text = token.text.slice(0, remaining);
    if (text) aligned.push({ text, style: token.style });
    remaining -= text.length;
  }
  return aligned;
}

/**
 * Parse and highlight a complete diff, using actual file content when available.
 */
export async function parseAndHighlightDiff(
  diffText: string,
  cwd: string,
  options: ParseAndHighlightDiffOptions = {},
): Promise<ParsedDiffFile[]> {
  const files = parseDiff(diffText);

  const highlightedFiles: ParsedDiffFile[] = [];
  for (const file of files) {
    if (options.signal?.aborted) {
      highlightedFiles.push(file);
      continue;
    }
    const [oldFileContent, newFileContent] = await Promise.all([
      options.getOldFileContent?.(file),
      options.getNewFileContent?.(file),
    ]);
    highlightedFiles.push(
      await highlightDiffWithFileContent(file, cwd, {
        oldFileContent: oldFileContent ?? undefined,
        newFileContent: newFileContent ?? undefined,
        signal: options.signal,
      }),
    );
  }
  return highlightedFiles;
}

// Re-export types
export type { HighlightToken };
