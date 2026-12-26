import type { ToolCallDetail } from "../agent-sdk-types.js";

export type NormalizedToolCallStatus = "running" | "completed" | "failed" | "canceled";

const FAILED_STATUS_VOCAB = new Set([
  "failed",
  "failure",
  "error",
  "errored",
  "rejected",
  "denied",
  "declined",
]);
const CANCELED_STATUS_VOCAB = new Set(["canceled", "cancelled", "interrupted", "aborted"]);
const COMPLETED_STATUS_VOCAB = new Set(["completed", "complete", "done", "success", "succeeded"]);

export function normalizeToolCallStatus(
  rawStatus: string | undefined | null,
  error: unknown,
  output: unknown,
): NormalizedToolCallStatus {
  if (error !== undefined && error !== null) {
    return "failed";
  }

  if (typeof rawStatus === "string") {
    const normalized = rawStatus.trim().toLowerCase();
    if (normalized.length > 0) {
      if (FAILED_STATUS_VOCAB.has(normalized)) {
        return "failed";
      }
      if (CANCELED_STATUS_VOCAB.has(normalized)) {
        return "canceled";
      }
      if (COMPLETED_STATUS_VOCAB.has(normalized)) {
        return "completed";
      }
      return "running";
    }
  }

  return output !== null && output !== undefined ? "completed" : "running";
}

interface ReadChunkLike {
  text?: string;
  content?: string;
  output?: string;
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const CODEX_SHELL_ENVELOPE_HEADER_PREFIXES = [
  "chunk id:",
  "wall time:",
  "process exited with code",
  "original token count:",
] as const;

function isWhitespaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    (code >= 0xa0 &&
      (code === 0xa0 ||
        code === 0x1680 ||
        (code >= 0x2000 && code <= 0x200a) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f ||
        code === 0x3000 ||
        code === 0xfeff))
  );
}

function skipLeadingWhitespace(text: string, start: number, end: number): number {
  let i = start;
  while (i < end) {
    const code = text.charCodeAt(i);
    if (code > 32 && code < 0xa0) {
      break;
    }
    if (!isWhitespaceCode(code)) {
      break;
    }
    i += 1;
  }
  return i;
}

function isAllWhitespace(text: string, start: number, end: number): boolean {
  return skipLeadingWhitespace(text, start, end) === end;
}

function startsWithAsciiLower(
  text: string,
  start: number,
  end: number,
  lowerPrefix: string,
): boolean {
  const len = lowerPrefix.length;
  if (end - start < len) {
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    let code = text.charCodeAt(start + i);
    if (code >= 65 && code <= 90) {
      code += 32;
    }
    if (code !== lowerPrefix.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function isCodexShellEnvelopeHeaderRange(text: string, start: number, end: number): boolean {
  const trimmedStart = skipLeadingWhitespace(text, start, end);
  for (let i = 0; i < CODEX_SHELL_ENVELOPE_HEADER_PREFIXES.length; i += 1) {
    const prefix = CODEX_SHELL_ENVELOPE_HEADER_PREFIXES[i];
    if (prefix && startsWithAsciiLower(text, trimmedStart, end, prefix)) {
      return true;
    }
  }
  return false;
}

function lineEndBeforeCr(text: string, pos: number, nl: number, len: number): number {
  if (nl === -1) {
    return len;
  }
  return nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
}

function normalizeCrlf(value: string): string {
  return value.includes("\r\n") ? value.replace(/\r\n/g, "\n") : value;
}

interface CodexHeaderScan {
  valid: boolean;
  firstBodyStart: number;
  nextPos: number;
  reachedEnd: boolean;
}

function scanCodexHeaderWindow(text: string, startPos: number, len: number): CodexHeaderScan {
  let hasWallTime = false;
  let hasExitCode = false;
  let firstBodyStart = -1;
  let pos = startPos;
  let lineIndex = 1;
  let reachedEnd = false;

  while (lineIndex < 8) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = lineEndBeforeCr(text, pos, nl, len);
    const trimmed = skipLeadingWhitespace(text, pos, lineEnd);

    const isWallTime = startsWithAsciiLower(text, trimmed, lineEnd, "wall time:");
    const isExitCode =
      !isWallTime && startsWithAsciiLower(text, trimmed, lineEnd, "process exited with code");

    if (isWallTime) {
      hasWallTime = true;
    } else if (isExitCode) {
      hasExitCode = true;
    }

    if (
      firstBodyStart === -1 &&
      !isWallTime &&
      !isExitCode &&
      !isCodexShellEnvelopeHeaderRange(text, trimmed, lineEnd)
    ) {
      firstBodyStart = pos;
    }

    lineIndex += 1;
    if (nl === -1) {
      reachedEnd = true;
      break;
    }
    pos = nl + 1;
  }

  return {
    valid: hasWallTime && hasExitCode,
    firstBodyStart,
    nextPos: pos,
    reachedEnd,
  };
}

// Returns body start offset after an "Output:" marker line, -1 if no marker is
// found, or -2 if a marker line is found with no non-empty content after it.
function findCodexOutputMarkerBodyStart(text: string, searchStart: number, len: number): number {
  let searchFrom = searchStart;
  while (searchFrom < len) {
    const markerIdx = text.indexOf("Output:", searchFrom);
    if (markerIdx === -1) {
      return -1;
    }
    const lineStart = text.lastIndexOf("\n", markerIdx - 1) + 1;
    if (isAllWhitespace(text, lineStart, markerIdx)) {
      const afterMarker = markerIdx + 7;
      const nl = text.indexOf("\n", afterMarker);
      const lineEnd = nl === -1 ? len : nl;
      if (isAllWhitespace(text, afterMarker, lineEnd)) {
        return nl === -1 || nl + 1 >= len ? -2 : nl + 1;
      }
    }
    searchFrom = markerIdx + 7;
  }
  return -1;
}

function findFirstCodexBodyStart(text: string, startPos: number, len: number): number {
  let pos = startPos;
  while (true) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = lineEndBeforeCr(text, pos, nl, len);
    if (!isCodexShellEnvelopeHeaderRange(text, pos, lineEnd)) {
      return pos;
    }
    if (nl === -1) {
      return -1;
    }
    pos = nl + 1;
  }
}

export function extractCodexShellOutput(value: string | undefined): string | undefined {
  const text = nonEmptyString(value);
  if (!text) {
    return undefined;
  }

  const len = text.length;
  const nl0 = text.indexOf("\n");
  if (nl0 === -1) {
    return text;
  }

  const line0End = lineEndBeforeCr(text, 0, nl0, len);
  const line0Trimmed = skipLeadingWhitespace(text, 0, line0End);
  if (!startsWithAsciiLower(text, line0Trimmed, line0End, "chunk id:")) {
    return text;
  }

  const headerScan = scanCodexHeaderWindow(text, nl0 + 1, len);
  if (!headerScan.valid) {
    return text;
  }

  const markerBodyStart = findCodexOutputMarkerBodyStart(text, nl0 + 1, len);
  if (markerBodyStart === -2) {
    return undefined;
  }
  if (markerBodyStart >= 0) {
    return normalizeCrlf(text.slice(markerBodyStart));
  }

  const bodyStart =
    headerScan.firstBodyStart !== -1 || headerScan.reachedEnd
      ? headerScan.firstBodyStart
      : findFirstCodexBodyStart(text, headerScan.nextPos, len);

  if (bodyStart === -1 || bodyStart >= len) {
    return undefined;
  }
  return normalizeCrlf(text.slice(bodyStart));
}

export function extractCodexTerminalSessionId(value: string | undefined): string | undefined {
  const text = nonEmptyString(value);
  if (!text) {
    return undefined;
  }

  const match = text.match(/process running with session id\s+([A-Za-z0-9._:-]+)/i);
  return nonEmptyString(match?.[1]);
}

export function flattenReadContent<Chunk extends ReadChunkLike>(
  value: string | Chunk | Chunk[] | undefined,
): string | undefined {
  if (typeof value === "string") {
    return nonEmptyString(value);
  }
  if (!value) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const parts = value
      .map(
        (chunk) =>
          nonEmptyString(chunk.text) ??
          nonEmptyString(chunk.content) ??
          nonEmptyString(chunk.output),
      )
      .filter((part): part is string => typeof part === "string");
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  return (
    nonEmptyString(value.text) ?? nonEmptyString(value.content) ?? nonEmptyString(value.output)
  );
}

export interface StrippedReadContent {
  content: string;
  startLine?: number;
}

function scanDigitsUntilTab(text: string, digitStart: number, lineEnd: number): number {
  let i = digitStart;
  while (i < lineEnd) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) {
      return i > digitStart && code === 9 ? i : -1;
    }
    i += 1;
  }
  return -1;
}

function parseAsciiDigits(text: string, start: number, end: number): number {
  if (end - start > 15) {
    return Number.parseInt(text.slice(start, end), 10);
  }
  let value = 0;
  for (let i = start; i < end; i += 1) {
    value = value * 10 + (text.charCodeAt(i) - 48);
  }
  return value;
}

function initStrippedLines(leadingEmptyLines: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < leadingEmptyLines; i += 1) {
    lines.push("");
  }
  return lines;
}

// Claude's Read tool returns `cat -n`-style content: each line prefixed with a
// right-aligned line number and a tab (`␣␣␣1\timport ...`). Other providers
// return raw source. We strip the gutter here so `read.content` is uniformly
// raw source across providers, and surface the first line number as `offset`
// so the client can rebuild the gutter itself. Guarded tightly (first line must
// match, near-total match ratio, strictly sequential numbering) so real source
// is never mistaken for a gutter.
export function stripReadLineNumberGutter(
  content: string | undefined,
): StrippedReadContent | undefined {
  const text = nonEmptyString(content);
  if (!text) {
    return undefined;
  }

  const len = text.length;
  let pos = 0;
  let leadingEmptyLines = 0;
  let stripped: string[] | undefined;
  let nonEmpty = 0;
  let matched = 0;
  let startLine: number | undefined;
  let prevNumber = 0;
  let nextCr = -2;

  while (true) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = lineEndBeforeCr(text, pos, nl, len);

    if (lineEnd === pos) {
      if (stripped) {
        stripped.push("");
      } else {
        leadingEmptyLines += 1;
      }
    } else {
      nonEmpty += 1;
      const digitStart = skipLeadingWhitespace(text, pos, lineEnd);
      const tabIndex = scanDigitsUntilTab(text, digitStart, lineEnd);
      let matchedLine = tabIndex !== -1;

      if (matchedLine) {
        const contentStart = tabIndex + 1;
        if (nextCr === -2 || (nextCr !== -1 && nextCr < contentStart)) {
          nextCr = text.indexOf("\r", contentStart);
        }
        if (nextCr !== -1 && nextCr < lineEnd) {
          matchedLine = false;
        }
      }

      if (!matchedLine) {
        if (!stripped) {
          return undefined;
        }
        stripped.push(text.slice(pos, lineEnd));
      } else {
        const lineNumber = parseAsciiDigits(text, digitStart, tabIndex);
        if (!stripped) {
          startLine = lineNumber;
          stripped = initStrippedLines(leadingEmptyLines);
        } else if (lineNumber !== prevNumber + 1) {
          return undefined;
        }
        prevNumber = lineNumber;
        matched += 1;
        stripped.push(text.slice(tabIndex + 1, lineEnd));
      }
    }

    if (nl === -1) {
      break;
    }
    pos = nl + 1;
  }

  if (!stripped || nonEmpty === 0) {
    return undefined;
  }
  // Sequential numbering from the first line is already a strong signal; the
  // ratio only rejects source that has a couple of coincidental matches.
  if (matched / nonEmpty < 0.5) {
    return undefined;
  }

  return { content: stripped.join("\n"), startLine };
}

export const TOOL_CALL_DIFF_MAX_CHARS = 12_000;

export function truncateDiffText(
  text: string | undefined,
  maxChars: number = TOOL_CALL_DIFF_MAX_CHARS,
): string | undefined {
  if (typeof text !== "string") {
    return undefined;
  }
  if (text.length <= maxChars) {
    return text;
  }

  const truncatedCount = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n...[truncated ${truncatedCount} chars]`;
}

function hashText(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

export function coerceToolCallId(params: {
  providerPrefix: string;
  rawCallId: string | null | undefined;
  toolName: string;
  input: unknown;
}): string {
  if (typeof params.rawCallId === "string" && params.rawCallId.trim().length > 0) {
    return params.rawCallId;
  }

  let serialized = "";
  try {
    serialized = JSON.stringify(params.input) ?? "";
  } catch {
    serialized = String(params.input);
  }

  return `${params.providerPrefix}-${hashText(`${params.toolName}:${serialized}`)}`;
}

export function failedToolDetail(detail: ToolCallDetail, errorText: unknown): ToolCallDetail {
  if (
    detail.type === "search" &&
    detail.content &&
    typeof errorText === "string" &&
    detail.content.trim() === errorText.trim()
  ) {
    return { ...detail, content: undefined };
  }
  return detail;
}
