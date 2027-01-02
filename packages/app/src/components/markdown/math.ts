import {
  checkFenceContainerExit,
  classifyBlockLine,
  createBlockScanState,
  findLineEnd,
  isAsciiAlnum,
  isAsciiPunctuation,
  isClosingFenceAt,
  isWhitespaceChar,
  measureIndentAt,
  parseFenceOpenerAt,
  stripBlockquotesAt,
  type BlockLine,
  type BlockScanState,
} from "./block-scan";

export interface MathRange {
  start: number;
  end: number;
}

export interface AdaptedMarkdownMath {
  source: string;
  /** Ranges of math spans in `source` (post-adaptation offsets). */
  mathRanges: readonly MathRange[];
}

export interface MathBlockSpan {
  start: number;
  /** Exclusive end offset in `source`, or `Infinity` when unclosed. */
  end: number;
}

type FenceLine = Extract<BlockLine, { kind: "fence" }>;

export type FenceCloseResult =
  | { closed: true; bodyEnd: number; closeLineEnd: number }
  | { closed: false; exitedAt: number };

interface TableLineTracker {
  inTable: boolean;
  isSeparatorLine: boolean;
  quoteDepth: number;
}

const EMPTY_RANGES: readonly MathRange[] = [];
const EMPTY_SPANS: readonly MathBlockSpan[] = [];
const HAIR_SPACE = "\u200A";

const CITATION_ONLY_RE = /^[\d\s,.-]+$/;
const LINE_BREAK_RE = /[\r\n]/;
const MATH_SIGNAL_RE = /[\\^_=<>+*/{}|~≤≥≠≈×∈→]/;
const ENV_VAR_PREFIX_RE = /^([A-Z_][A-Z0-9_]{1,})\s+(.*)$/;
const ENV_VAR_MATH_CONTINUATION_RE = /^[=<>+*/^|≤≥≠≈×∈→\\]/;
const PROSE_WORDS_RE = /\b[a-z]{3,}\s+[a-z]{3,}\b/;
const CURRENCY_SUFFIX_RE = /^(?:\/(?:mo|yr|hr|wk|day|seat|user)|[kMB])(?=$|[\s.,;:!?()[\]"'])/i;
const CURRENCY_TERMINATORS = new Set(["!", ")", ":", ";", "?"]);
const NUMBER_CONTINUATION_OPERATORS = new Set([
  "\\",
  "+",
  "-",
  "*",
  "/",
  "=",
  "<",
  ">",
  "|",
  "~",
  "≤",
  "≥",
  "≠",
  "≈",
  "×",
  "÷",
  "±",
  "∈",
  "∉",
  "⊂",
  "⊃",
  "⊆",
  "⊇",
  "∪",
  "∩",
  "→",
  "←",
  "↔",
  "⇒",
  "⇔",
  "·",
  "∙",
  "⋅",
]);

/** Fast bail-out before allocating or scanning when a source has no math triggers. */
export function hasPotentialMath(source: string): boolean {
  if (source.includes("$")) return true;
  if (source.includes("\\(") || source.includes("\\[")) return true;
  return (source.includes("```") || source.includes("~~~")) && /math/i.test(source);
}

/** Binary search whether `offset` falls inside any sorted `[start, end)` range. */
export function isOffsetInRanges(offset: number, ranges: readonly MathRange[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const range = ranges[mid];
    if (offset < range.start) {
      high = mid - 1;
    } else if (offset >= range.end) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isCjkCodePoint(codePoint: number | undefined): boolean {
  if (codePoint === undefined) return false;
  return (
    (codePoint >= 0x3040 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3100 && codePoint <= 0x312f) ||
    (codePoint >= 0x3130 && codePoint <= 0x318f) ||
    (codePoint >= 0x31f0 && codePoint <= 0x31ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x20000 && codePoint <= 0x2ebef)
  );
}

function codePointBefore(source: string, index: number): number | undefined {
  if (index <= 0) return undefined;
  const prev = source.charCodeAt(index - 1);
  if (prev >= 0xdc00 && prev <= 0xdfff && index >= 2) {
    const high = source.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return source.codePointAt(index - 2);
    }
  }
  return prev;
}

function isAtLineStart(source: string, index: number): boolean {
  return index === 0 || source[index - 1] === "\n" || source[index - 1] === "\r";
}

export function findClosingFence(
  source: string,
  contentStart: number,
  quoteDepth: number,
  maxCloseIndent: number,
  listMinIndent: number,
  char: "`" | "~",
  minLength: number,
): FenceCloseResult {
  let lineStart = contentStart;
  while (lineStart < source.length) {
    const { contentEnd, nextLineStart } = findLineEnd(source, lineStart);
    const { exited, afterQuotes } = checkFenceContainerExit(
      source,
      lineStart,
      contentEnd,
      quoteDepth,
      listMinIndent,
    );
    if (exited) {
      return { closed: false, exitedAt: lineStart };
    }
    if (isClosingFenceAt(source, afterQuotes, contentEnd, maxCloseIndent, char, minLength)) {
      return {
        closed: true,
        bodyEnd: lineStart,
        closeLineEnd: Math.min(nextLineStart, source.length),
      };
    }
    lineStart = nextLineStart;
  }
  return { closed: false, exitedAt: source.length };
}

function isMathFenceInfo(info: string): boolean {
  const firstToken = info.trim().split(/\s+/)[0];
  return firstToken?.toLowerCase() === "math";
}

function isGfmTableSeparator(line: string): boolean {
  if (!line.includes("|") || !line.includes("-")) return false;
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  if (trimmed.length === 0) return false;
  return trimmed.split("|").every((cell) => /^[ \t]*:?-{1,}:?[ \t]*$/.test(cell));
}

function isTableContinuationLine(line: string, expectedQuoteDepth: number): boolean {
  const { quoteDepth, offset } = stripBlockquotesAt(line, 0, line.length);
  if (quoteDepth !== expectedQuoteDepth) return false;
  const rest = line.slice(offset);
  if (rest.trim().length === 0 || !rest.includes("|")) return false;
  const { spaces, offset: contentOffset } = measureIndentAt(rest, 0, rest.length);
  const trimmed = rest.slice(contentOffset);
  if (spaces > 3) return true;
  if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) return false;
  if (/^(?:`{3,}|~{3,})/.test(trimmed)) return false;
  return !/^(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/.test(trimmed);
}

function advanceTableTracker(source: string, lineStart: number, tracker: TableLineTracker): number {
  const { contentEnd, nextLineStart } = findLineEnd(source, lineStart);
  const { quoteDepth } = stripBlockquotesAt(source, lineStart, contentEnd);
  if (tracker.inTable) {
    if (tracker.isSeparatorLine) {
      tracker.isSeparatorLine = false;
    } else if (!isTableContinuationLine(source.slice(lineStart, contentEnd), tracker.quoteDepth)) {
      tracker.inTable = false;
    }
    return contentEnd;
  }
  const pipeIndex = source.indexOf("|", lineStart);
  if (nextLineStart < source.length && pipeIndex !== -1 && pipeIndex < contentEnd) {
    const nextLine = findLineEnd(source, nextLineStart);
    const nextText = source.slice(nextLineStart, nextLine.contentEnd);
    const nextQ = stripBlockquotesAt(nextText, 0, nextText.length);
    if (nextQ.quoteDepth === quoteDepth && isGfmTableSeparator(nextText.slice(nextQ.offset))) {
      tracker.inTable = true;
      tracker.isSeparatorLine = true;
      tracker.quoteDepth = quoteDepth;
    }
  }
  return contentEnd;
}

function findMatchingBacktickSpan(source: string, openPos: number): number {
  let runEnd = openPos;
  while (runEnd < source.length && source[runEnd] === "`") runEnd++;
  const runLen = runEnd - openPos;
  let i = runEnd;
  let lineBlank = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\n" || ch === "\r") {
      if (lineBlank) return -1;
      lineBlank = true;
      if (ch === "\r" && source[i + 1] === "\n") i++;
      i++;
      continue;
    }
    if (ch !== " " && ch !== "\t") lineBlank = false;
    if (ch === "`") {
      let closeEnd = i;
      while (closeEnd < source.length && source[closeEnd] === "`") closeEnd++;
      if (closeEnd - i === runLen) return closeEnd;
      i = closeEnd;
      continue;
    }
    i++;
  }
  return -1;
}

function findHtmlCommentOrAutolinkEnd(source: string, openPos: number): number {
  if (source.startsWith("<!--", openPos)) {
    const close = source.indexOf("-->", openPos + 4);
    return close === -1 ? -1 : close + 3;
  }
  const autolink = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^@\s<>]+@[^@\s<>]+)>/.exec(
    source.slice(openPos),
  );
  return autolink ? openPos + autolink[0].length : -1;
}

function stepParagraphChar(
  source: string,
  i: number,
  lineBlank: boolean,
): { next: number; lineBlank: boolean; stopped: boolean } {
  const ch = source[i];
  if (ch === "\n" || ch === "\r") {
    if (lineBlank) return { next: i, lineBlank, stopped: true };
    const next = ch === "\r" && source[i + 1] === "\n" ? i + 2 : i + 1;
    return { next, lineBlank: true, stopped: false };
  }
  return {
    next: i + 1,
    lineBlank: ch === " " || ch === "\t" ? lineBlank : false,
    stopped: false,
  };
}

function findBalancedBracketEnd(source: string, openBracketPos: number): number {
  let depth = 1;
  let lineBlank = false;
  let i = openBracketPos + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 2;
      lineBlank = false;
      continue;
    }
    if (ch === "`") {
      const end = findMatchingBacktickSpan(source, i);
      if (end !== -1) {
        i = end;
        lineBlank = false;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    const step = stepParagraphChar(source, i, lineBlank);
    if (step.stopped) return -1;
    i = step.next;
    lineBlank = step.lineBlank;
  }
  return -1;
}

function findBalancedDestinationParenEnd(source: string, openParenPos: number): number {
  let depth = 0;
  let quote = "";
  let lineBlank = false;
  let i = openParenPos;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 2;
      lineBlank = false;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "<") {
      quote = ">";
    } else if ((ch === '"' || ch === "'") && i > openParenPos && isWhitespaceChar(source[i - 1])) {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    const step = stepParagraphChar(source, i, lineBlank);
    if (step.stopped) return -1;
    i = step.next;
    lineBlank = step.lineBlank;
  }
  return -1;
}

function findImageSyntaxEnd(source: string, bangPos: number): number {
  if (source[bangPos] !== "!" || source[bangPos + 1] !== "[") return -1;
  const closeBracket = findBalancedBracketEnd(source, bangPos + 1);
  if (closeBracket === -1) return -1;
  const next = source[closeBracket + 1];
  if (next === "(") {
    const closeParen = findBalancedDestinationParenEnd(source, closeBracket + 1);
    return closeParen !== -1 ? closeParen + 1 : -1;
  }
  if (next === "[") {
    const closeRef = findBalancedBracketEnd(source, closeBracket + 1);
    return closeRef !== -1 ? closeRef + 1 : -1;
  }
  return -1;
}

function failsLeadingNumberCurrencyGuard(body: string, isPartial: boolean): boolean {
  if (body.length === 0) return false;
  const firstCode = body.charCodeAt(0);
  if (firstCode < 48 || firstCode > 57) return false;

  let k = 0;
  while (
    k < body.length &&
    ((body[k] >= "0" && body[k] <= "9") || body[k] === "." || body[k] === ",")
  ) {
    k++;
  }
  // A closed `$<number>$` is never currency notation; `$3$4` is caught by the alnum-after-close check.
  if (k === body.length) return false;
  const ch = body[k];
  if (ch === " " || ch === "\t") {
    let afterSpace = k;
    while (afterSpace < body.length && (body[afterSpace] === " " || body[afterSpace] === "\t")) {
      afterSpace++;
    }
    if (afterSpace === body.length) return !isPartial;
    return !NUMBER_CONTINUATION_OPERATORS.has(body[afterSpace]);
  }
  if (CURRENCY_TERMINATORS.has(ch)) return true;
  return CURRENCY_SUFFIX_RE.test(body.slice(k));
}

function failsShellOrProseGuard(body: string): boolean {
  if (!/\s/.test(body)) return false;
  const envMatch = ENV_VAR_PREFIX_RE.exec(body);
  if (envMatch && !ENV_VAR_MATH_CONTINUATION_RE.test(envMatch[2])) {
    return true;
  }
  return !MATH_SIGNAL_RE.test(body) && PROSE_WORDS_RE.test(body);
}

function isValidInlineMathSpan(source: string, dollarIndex: number, closeIndex: number): boolean {
  if (source[closeIndex + 1] === "$") return false;
  if (closeIndex === dollarIndex + 1 || isWhitespaceChar(source[closeIndex - 1])) return false;
  if (isAsciiAlnum(source[closeIndex + 1])) return false;
  const body = source.slice(dollarIndex + 1, closeIndex);
  return !failsLeadingNumberCurrencyGuard(body, false) && !failsShellOrProseGuard(body);
}

/**
 * Match a closed single-dollar inline math span starting at `dollarIndex`, enforcing R1–R6.
 * Returns the exclusive end offset after the closing `$`, or `-1` if rejected.
 */
export function matchClosedInlineMath(source: string, dollarIndex: number): number {
  if (source[dollarIndex] !== "$" || source[dollarIndex + 1] === "$") return -1;
  const charBefore = dollarIndex > 0 ? source[dollarIndex - 1] : undefined;
  if (charBefore === "\\" || charBefore === "$" || isAsciiAlnum(charBefore)) return -1;
  const firstInside = source[dollarIndex + 1];
  if (!firstInside || isWhitespaceChar(firstInside)) return -1;

  let j = dollarIndex + 1;
  while (j < source.length) {
    const ch = source[j];
    if (ch === "\n" || ch === "\r" || ch === "`") return -1;
    if (ch === "\\") {
      if (j + 1 >= source.length || source[j + 1] === "\n" || source[j + 1] === "\r") return -1;
      j += 2;
      continue;
    }
    if (ch === "$") {
      return isValidInlineMathSpan(source, dollarIndex, j) ? j + 1 : -1;
    }
    j++;
  }
  return -1;
}

/**
 * Check whether an unclosed single `$` on the final line looks like an active inline math
 * opener rather than literal currency or shell text.
 */
export function isUnclosedInlineMathCandidate(source: string, dollarIndex: number): boolean {
  if (source[dollarIndex] !== "$" || source[dollarIndex + 1] === "$") return false;
  const charBefore = dollarIndex > 0 ? source[dollarIndex - 1] : undefined;
  if (charBefore === "\\" || charBefore === "$" || isAsciiAlnum(charBefore)) return false;
  const firstInside = source[dollarIndex + 1];
  if (!firstInside || isWhitespaceChar(firstInside)) return false;
  const rest = source.slice(dollarIndex + 1);
  if (LINE_BREAK_RE.test(rest) || rest.includes("`") || rest.includes("$$")) return false;
  return !failsLeadingNumberCurrencyGuard(rest, true) && !failsShellOrProseGuard(rest);
}

/** Match a closed `\(...\)` inline math span starting at `openIndex`. */
export function matchClosedParenMath(source: string, openIndex: number): number {
  if (source[openIndex] !== "\\" || source[openIndex + 1] !== "(") return -1;
  let j = openIndex + 2;
  while (j < source.length) {
    const ch = source[j];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      if (source[j + 1] === ")") {
        return source.slice(openIndex + 2, j).trim().length > 0 ? j + 2 : -1;
      }
      if (j + 1 >= source.length || source[j + 1] === "\n" || source[j + 1] === "\r") return -1;
      j += 2;
      continue;
    }
    j++;
  }
  return -1;
}

function hitsFenceBoundary(source: string, index: number, maxFenceIndent: number): boolean {
  if (!isAtLineStart(source, index)) return false;
  const { contentEnd } = findLineEnd(source, index);
  const { offset: afterQuotes } = stripBlockquotesAt(source, index, contentEnd);
  return parseFenceOpenerAt(source, afterQuotes, contentEnd, maxFenceIndent) !== null;
}

/** Match a closed `\[...\]` display math span starting at `openIndex` (rejecting numeric citations). */
export function matchClosedBracketMath(
  source: string,
  openIndex: number,
  maxFenceIndent = 3,
): number {
  if (source[openIndex] !== "\\" || source[openIndex + 1] !== "[") return -1;
  let j = openIndex + 2;
  while (j < source.length) {
    if (hitsFenceBoundary(source, j, maxFenceIndent)) return -1;
    const ch = source[j];
    if (ch === "\\") {
      if (source[j + 1] === "]") {
        const trimmed = source.slice(openIndex + 2, j).trim();
        return trimmed.length > 0 && !CITATION_ONLY_RE.test(trimmed) ? j + 2 : -1;
      }
      if (j + 1 >= source.length) return -1;
      j += 2;
      continue;
    }
    j++;
  }
  return -1;
}

/** Match a closed `$$...$$` display math span starting at `openIndex`. */
export function matchClosedDollarDisplayMath(
  source: string,
  openIndex: number,
  maxFenceIndent = 3,
): number {
  if (source[openIndex] !== "$" || source[openIndex + 1] !== "$") return -1;
  if (source[openIndex + 2] === "$") return -1;
  let j = openIndex + 2;
  while (j < source.length) {
    if (hitsFenceBoundary(source, j, maxFenceIndent)) return -1;
    const ch = source[j];
    if (ch === "\\") {
      if (j + 1 >= source.length) return -1;
      j += 2;
      continue;
    }
    if (ch === "$" && source[j + 1] === "$") {
      if (source[j + 2] === "$") return -1;
      return source.slice(openIndex + 2, j).trim().length > 0 ? j + 2 : -1;
    }
    j++;
  }
  return -1;
}

function escapeInternalDollars(body: string): string {
  if (!body.includes("$")) return body;
  let out = "";
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\" && i + 1 < body.length) {
      out += body.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += body[i] === "$" ? "\\$" : body[i];
    i++;
  }
  return out;
}

function escapeTableMathPipes(body: string): string {
  if (!body.includes("|")) return body;
  let out = "";
  let i = 0;
  while (i < body.length) {
    if (body[i] === "\\" && i + 1 < body.length) {
      out += body[i + 1] === "|" ? "\\Vert " : body.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += body[i] === "|" ? "\\vert " : body[i];
    i++;
  }
  return out;
}

function findUnescapedPercent(line: string): number {
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\") {
      i += 2;
      continue;
    }
    if (line[i] === "%") return i;
    i++;
  }
  return -1;
}

// md4c reads `$$` math inside a paragraph, so each body line is first parsed as a Markdown line:
// "=" or "-" alone underlines the lines above as a setext heading, and "- x", "# x" or "> x" start
// another block. TeX reads a line break as a space, so the body goes on one line. Later lines drop
// the quote markers of the math's own container, which Markdown would have stripped.
function normalizeDisplayMathBody(body: string, quoteDepth: number): string {
  if (!LINE_BREAK_RE.test(body)) return body;
  const pieces: string[] = [];
  body.split(/\r\n|\r|\n/).forEach((line, idx) => {
    const commentIndex = findUnescapedPercent(line);
    const uncommented = commentIndex === -1 ? line : line.slice(0, commentIndex);
    const piece = idx === 0 ? uncommented : stripQuotePrefixFromBody(uncommented, quoteDepth);
    if (piece.trim()) pieces.push(piece.trim());
  });
  return pieces.join(" ");
}

function stripQuotePrefixFromBody(body: string, quoteDepth: number): string {
  if (quoteDepth === 0) return body;
  return body
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((line) => {
      let offset = 0;
      let depth = 0;
      while (offset < line.length && depth < quoteDepth) {
        const { quoteDepth: stepDepth, offset: nextOffset } = stripBlockquotesAt(
          line,
          offset,
          line.length,
        );
        if (stepDepth === 0) break;
        depth += stepDepth;
        offset = nextOffset;
      }
      return line.slice(offset);
    })
    .join("\n");
}

function stripLeadingSpaces(line: string, maxSpaces: number): string {
  if (maxSpaces <= 0) return line;
  let removed = 0;
  let offset = 0;
  while (offset < line.length && removed < maxSpaces) {
    if (line[offset] === " ") {
      removed++;
      offset++;
    } else if (line[offset] === "\t") {
      const tabWidth = 4 - (removed % 4);
      if (removed + tabWidth > maxSpaces) {
        return " ".repeat(removed + tabWidth - maxSpaces) + line.slice(offset + 1);
      }
      removed += tabWidth;
      offset++;
    } else {
      break;
    }
  }
  return line.slice(offset);
}

function stripIndentFromBody(body: string, maxSpaces: number): string {
  if (maxSpaces <= 0) return body;
  return body
    .replace(/\r\n|\r/g, "\n")
    .split("\n")
    .map((line) => stripLeadingSpaces(line, maxSpaces))
    .join("\n");
}

function formatFencedDisplayMath(body: string, opener: FenceLine): string {
  const unquoted = stripQuotePrefixFromBody(body, opener.quoteDepth);
  const unindented = stripIndentFromBody(unquoted, opener.contentStripIndent);
  const trimmed = unindented.replace(/^\n+|\n+$/g, "");
  const adapted = normalizeDisplayMathBody(escapeInternalDollars(trimmed), 0);
  return `${opener.firstLinePrefix}$$${adapted}$$`;
}

function needsTrailingBlankLine(source: string, afterCloseLine: number): boolean {
  if (afterCloseLine >= source.length) return false;
  const { contentEnd } = findLineEnd(source, afterCloseLine);
  return source.slice(afterCloseLine, contentEnd).trim().length > 0;
}

function hasNonBlankPrecedingLine(output: string): boolean {
  if (output.length === 0) return false;
  if (!output.endsWith("\n")) return true;
  const end = output.length - 1;
  if (end <= 0) return false;
  const prevBreak = output.lastIndexOf("\n", end - 1);
  return output.slice(prevBreak + 1, end).trim().length > 0;
}

function skipNonMathToken(source: string, i: number): number | null {
  const ch = source[i];
  if (ch === "`") {
    const end = findMatchingBacktickSpan(source, i);
    if (end !== -1) return end;
    let runEnd = i;
    while (runEnd < source.length && source[runEnd] === "`") runEnd++;
    return runEnd;
  }
  if (ch === "<") {
    const end = findHtmlCommentOrAutolinkEnd(source, i);
    return end !== -1 ? end : i + 1;
  }
  if (ch === "!" && source[i + 1] === "[") {
    const end = findImageSyntaxEnd(source, i);
    return end !== -1 ? end : i + 1;
  }
  return null;
}

function appendWithCjkFlanking(
  source: string,
  start: number,
  end: number,
  formatted: string,
  out: string,
  mathRanges: MathRange[],
): string {
  let next = out;
  if (isCjkCodePoint(codePointBefore(source, start)) && !next.endsWith(HAIR_SPACE)) {
    next += HAIR_SPACE;
  }
  const mathStart = next.length;
  next += formatted;
  mathRanges.push({ start: mathStart, end: next.length });
  if (isCjkCodePoint(source.codePointAt(end))) {
    next += HAIR_SPACE;
  }
  return next;
}

function adaptDisplayFence(
  source: string,
  contentStart: number,
  opener: FenceLine,
  closed: { bodyEnd: number; closeLineEnd: number },
  out: string,
  mathRanges: MathRange[],
): { out: string; nextIndex: number } | null {
  if (!isMathFenceInfo(opener.info)) return null;
  const rawBody = source.slice(contentStart, closed.bodyEnd);
  if (stripQuotePrefixFromBody(rawBody, opener.quoteDepth).trim().length === 0) {
    return null;
  }
  let next = out;
  if (
    opener.quoteDepth === 0 &&
    (!opener.inList || opener.firstLinePrefix === opener.continuationPrefix) &&
    hasNonBlankPrecedingLine(next)
  ) {
    next += "\n";
  }
  const formatted = formatFencedDisplayMath(rawBody, opener);
  const start = next.length + opener.firstLinePrefix.length;
  next += formatted;
  mathRanges.push({ start, end: next.length });
  const prevChar = closed.closeLineEnd > contentStart ? source[closed.closeLineEnd - 1] : "";
  if (prevChar === "\n" || prevChar === "\r") {
    next += "\n";
    if (opener.quoteDepth === 0 && needsTrailingBlankLine(source, closed.closeLineEnd)) {
      next += "\n";
    }
  }
  return { out: next, nextIndex: closed.closeLineEnd };
}

function adaptBackslashToken(
  source: string,
  i: number,
  inTable: boolean,
  maxFenceIndent: number,
  quoteDepth: number,
  out: string,
  mathRanges: MathRange[],
): { out: string; nextIndex: number } {
  if (source[i + 1] === "(") {
    const end = matchClosedParenMath(source, i);
    if (end !== -1) {
      let body = escapeInternalDollars(source.slice(i + 2, end - 2).trim());
      if (inTable) body = escapeTableMathPipes(body);
      return {
        out: appendWithCjkFlanking(source, i, end, `$${body}$`, out, mathRanges),
        nextIndex: end,
      };
    }
  } else if (source[i + 1] === "[") {
    const end = matchClosedBracketMath(source, i, maxFenceIndent);
    if (end !== -1) {
      let body = escapeInternalDollars(source.slice(i + 2, end - 2));
      if (inTable && !LINE_BREAK_RE.test(body)) body = escapeTableMathPipes(body);
      body = normalizeDisplayMathBody(body, quoteDepth);
      return {
        out: appendWithCjkFlanking(source, i, end, `$$${body}$$`, out, mathRanges),
        nextIndex: end,
      };
    }
  }
  if (i + 1 < source.length && isAsciiPunctuation(source[i + 1])) {
    return { out: out + source.slice(i, i + 2), nextIndex: i + 2 };
  }
  return { out: `${out}\\`, nextIndex: i + 1 };
}

function adaptDollarToken(
  source: string,
  i: number,
  inTable: boolean,
  maxFenceIndent: number,
  quoteDepth: number,
  out: string,
  mathRanges: MathRange[],
): { out: string; nextIndex: number } {
  if (source[i + 1] === "$") {
    let runEnd = i;
    while (runEnd < source.length && source[runEnd] === "$") runEnd++;
    if (runEnd - i === 2) {
      const end = matchClosedDollarDisplayMath(source, i, maxFenceIndent);
      if (end !== -1) {
        let body = escapeInternalDollars(source.slice(i + 2, end - 2));
        if (inTable && !LINE_BREAK_RE.test(body)) body = escapeTableMathPipes(body);
        body = normalizeDisplayMathBody(body, quoteDepth);
        return {
          out: appendWithCjkFlanking(source, i, end, `$$${body}$$`, out, mathRanges),
          nextIndex: end,
        };
      }
    }
    return { out: out + "\\$".repeat(runEnd - i), nextIndex: runEnd };
  }
  const end = matchClosedInlineMath(source, i);
  if (end !== -1) {
    let body = source.slice(i + 1, end - 1);
    if (inTable) body = escapeTableMathPipes(body);
    return {
      out: appendWithCjkFlanking(source, i, end, `$${body}$`, out, mathRanges),
      nextIndex: end,
    };
  }
  return { out: `${out}\\$`, nextIndex: i + 1 };
}

function scanBackslashOrDollarMathEnd(
  source: string,
  i: number,
  maxFenceIndent: number,
): { matchedEnd: number; nextIndex: number } {
  const ch = source[i];
  if (ch === "\\") {
    if (source[i + 1] === "(") {
      const end = matchClosedParenMath(source, i);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    } else if (source[i + 1] === "[") {
      const end = matchClosedBracketMath(source, i, maxFenceIndent);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    }
    return {
      matchedEnd: -1,
      nextIndex: i + 1 < source.length && isAsciiPunctuation(source[i + 1]) ? i + 2 : i + 1,
    };
  }
  if (source[i + 1] === "$") {
    let runEnd = i;
    while (runEnd < source.length && source[runEnd] === "$") runEnd++;
    if (runEnd - i === 2) {
      const end = matchClosedDollarDisplayMath(source, i, maxFenceIndent);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    }
    return { matchedEnd: -1, nextIndex: runEnd };
  }
  const end = matchClosedInlineMath(source, i);
  return end !== -1 ? { matchedEnd: end, nextIndex: end } : { matchedEnd: -1, nextIndex: i + 1 };
}

interface LineScannerCursor {
  blockState: BlockScanState;
  lineContentEnd: number;
  lineNextStart: number;
  maxFenceIndent: number;
  quoteDepth: number;
}

type BlockStepResult =
  | { action: "continue-line" }
  | { action: "skip"; nextIndex: number; isCode: boolean }
  | { action: "fence"; line: FenceLine; contentStart: number; closeRes: FenceCloseResult };

function createLineScannerCursor(): LineScannerCursor {
  return {
    blockState: createBlockScanState(),
    lineContentEnd: 0,
    lineNextStart: 0,
    maxFenceIndent: 3,
    quoteDepth: 0,
  };
}

function stepLineBoundary(source: string, i: number, cursor: LineScannerCursor): BlockStepResult {
  const { contentEnd, nextLineStart } = findLineEnd(source, i);
  cursor.lineContentEnd = contentEnd;
  cursor.lineNextStart = nextLineStart;
  if (!isAtLineStart(source, i)) {
    cursor.blockState.inParagraph = true;
    return { action: "continue-line" };
  }
  const line = classifyBlockLine(cursor.blockState, source, i, contentEnd);
  cursor.quoteDepth = line.quoteDepth;
  if (line.kind === "blank" || line.kind === "indented-code") {
    return { action: "skip", nextIndex: nextLineStart, isCode: line.kind === "indented-code" };
  }
  if (line.kind === "fence") {
    const closeRes = findClosingFence(
      source,
      nextLineStart,
      line.quoteDepth,
      line.maxCloseIndent,
      line.listMinIndent,
      line.char,
      line.length,
    );
    return { action: "fence", line, contentStart: nextLineStart, closeRes };
  }
  cursor.maxFenceIndent = line.containerIndent + 3;
  return { action: "continue-line" };
}

function isNonEmptyMathFence(
  source: string,
  contentStart: number,
  line: FenceLine,
  closeRes: Extract<FenceCloseResult, { closed: true }>,
): boolean {
  return (
    isMathFenceInfo(line.info) &&
    stripQuotePrefixFromBody(source.slice(contentStart, closeRes.bodyEnd), line.quoteDepth).trim()
      .length > 0
  );
}

/**
 * Scan math ranges in pre-adaptation `source` (used by `html.ts` to keep `$x < y$` and `$a < b > c$`
 * protected from HTML stripping).
 */
export function scanMarkdownMath(source: string): readonly MathRange[] {
  if (!hasPotentialMath(source)) return EMPTY_RANGES;
  const ranges: MathRange[] = [];
  const cursor = createLineScannerCursor();
  let i = 0;

  while (i < source.length) {
    if (i >= cursor.lineNextStart) {
      const step = stepLineBoundary(source, i, cursor);
      if (step.action === "skip") {
        i = step.nextIndex;
        continue;
      }
      if (step.action === "fence") {
        if (
          step.closeRes.closed &&
          isNonEmptyMathFence(source, step.contentStart, step.line, step.closeRes)
        ) {
          ranges.push({ start: i, end: step.closeRes.closeLineEnd });
        }
        i = step.closeRes.closed ? step.closeRes.closeLineEnd : step.closeRes.exitedAt;
        continue;
      }
    }

    if (i === cursor.lineContentEnd) {
      i = cursor.lineNextStart;
      continue;
    }

    const skipped = skipNonMathToken(source, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    const ch = source[i];
    if (ch === "\\" || ch === "$") {
      const { matchedEnd, nextIndex } = scanBackslashOrDollarMathEnd(
        source,
        i,
        cursor.maxFenceIndent,
      );
      if (matchedEnd !== -1) ranges.push({ start: i, end: matchedEnd });
      i = nextIndex;
      continue;
    }
    i++;
  }

  return ranges.length === 0 ? EMPTY_RANGES : ranges;
}

function adaptFenceBoundary(
  source: string,
  lineStart: number,
  step: Extract<BlockStepResult, { action: "fence" }>,
  out: string,
  mathRanges: MathRange[],
): { out: string; nextIndex: number } {
  const { closeRes, contentStart, line } = step;
  if (!closeRes.closed) {
    return { out: out + source.slice(lineStart, closeRes.exitedAt), nextIndex: closeRes.exitedAt };
  }
  const adapted = adaptDisplayFence(source, contentStart, line, closeRes, out, mathRanges);
  if (adapted) return adapted;
  return {
    out: out + source.slice(lineStart, closeRes.closeLineEnd),
    nextIndex: closeRes.closeLineEnd,
  };
}

/**
 * Single-pass linear math scanner and source adapter.
 * Canonicalizes `\(...\)`, `\[...\]`, closed ` ```math ` / `~~~math`, and `$...$` / `$$...$$`,
 * escapes rejected `$` to `\$`, protects GFM table pipes, strips multiline TeX `%` comments,
 * puts multiline display math on one line, and adds hair spaces around CJK-flanked math.
 */
export function adaptMarkdownMath(source: string): AdaptedMarkdownMath {
  if (!hasPotentialMath(source)) return { source, mathRanges: EMPTY_RANGES };

  const mathRanges: MathRange[] = [];
  const table: TableLineTracker = { inTable: false, isSeparatorLine: false, quoteDepth: 0 };
  const cursor = createLineScannerCursor();
  let out = "";
  let i = 0;

  while (i < source.length) {
    if (i >= cursor.lineNextStart) {
      if (isAtLineStart(source, i)) advanceTableTracker(source, i, table);
      const step = stepLineBoundary(source, i, cursor);
      if (step.action === "skip") {
        if (step.isCode) table.inTable = false;
        out += source.slice(i, step.nextIndex);
        i = step.nextIndex;
        continue;
      }
      if (step.action === "fence") {
        table.inTable = false;
        const fenceStep = adaptFenceBoundary(source, i, step, out, mathRanges);
        out = fenceStep.out;
        i = fenceStep.nextIndex;
        continue;
      }
    }

    if (i === cursor.lineContentEnd) {
      out += source.slice(i, cursor.lineNextStart);
      i = cursor.lineNextStart;
      continue;
    }

    const skipped = skipNonMathToken(source, i);
    if (skipped !== null) {
      out += source.slice(i, skipped);
      i = skipped;
      continue;
    }

    const ch = source[i];
    if (ch === "\\") {
      const step = adaptBackslashToken(
        source,
        i,
        table.inTable,
        cursor.maxFenceIndent,
        cursor.quoteDepth,
        out,
        mathRanges,
      );
      out = step.out;
      i = step.nextIndex;
      continue;
    }
    if (ch === "$") {
      const step = adaptDollarToken(
        source,
        i,
        table.inTable,
        cursor.maxFenceIndent,
        cursor.quoteDepth,
        out,
        mathRanges,
      );
      out = step.out;
      i = step.nextIndex;
      continue;
    }

    let next = i + 1;
    while (next < cursor.lineContentEnd) {
      const code = source.charCodeAt(next);
      if (code === 33 || code === 36 || code === 92 || code === 96 || code === 60) break;
      next++;
    }
    out += source.slice(i, next);
    i = next;
  }

  return { source: out, mathRanges };
}

function scanBlockMathToken(
  source: string,
  i: number,
  maxFenceIndent: number,
  spans: MathBlockSpan[],
): { nextIndex: number; unclosed: boolean } {
  const ch = source[i];
  if (ch === "\\") {
    if (source[i + 1] === "[") {
      const end = matchClosedBracketMath(source, i, maxFenceIndent);
      if (end !== -1) {
        if (LINE_BREAK_RE.test(source.slice(i + 2, end - 2))) {
          spans.push({ start: i, end });
        }
        return { nextIndex: end, unclosed: false };
      }
      if (source.indexOf("\\]", i + 2) === -1) {
        spans.push({ start: i, end: Number.POSITIVE_INFINITY });
        return { nextIndex: source.length, unclosed: true };
      }
    }
    return {
      nextIndex: i + 1 < source.length && isAsciiPunctuation(source[i + 1]) ? i + 2 : i + 1,
      unclosed: false,
    };
  }
  if (ch === "$" && source[i + 1] === "$") {
    let runEnd = i;
    while (runEnd < source.length && source[runEnd] === "$") runEnd++;
    if (runEnd - i !== 2) return { nextIndex: runEnd, unclosed: false };
    const end = matchClosedDollarDisplayMath(source, i, maxFenceIndent);
    if (end !== -1) {
      if (LINE_BREAK_RE.test(source.slice(i + 2, end - 2))) {
        spans.push({ start: i, end });
      }
      return { nextIndex: end, unclosed: false };
    }
    spans.push({ start: i, end: Number.POSITIVE_INFINITY });
    return { nextIndex: source.length, unclosed: true };
  }
  return { nextIndex: i + 1, unclosed: false };
}

/**
 * Find closed and unclosed multiline display-math spans (`$$`, `\[`, ` ```math ` / `~~~math`)
 * so the streaming splitter never splits mid-equation across interior blank lines.
 */
export function findBlockMathSpans(source: string): readonly MathBlockSpan[] {
  if (!hasPotentialMath(source)) return EMPTY_SPANS;
  const spans: MathBlockSpan[] = [];
  const cursor = createLineScannerCursor();
  let i = 0;

  while (i < source.length) {
    if (i >= cursor.lineNextStart) {
      const step = stepLineBoundary(source, i, cursor);
      if (step.action === "skip") {
        i = step.nextIndex;
        continue;
      }
      if (step.action === "fence") {
        if (isMathFenceInfo(step.line.info)) {
          spans.push({
            start: i,
            end: step.closeRes.closed ? step.closeRes.closeLineEnd : Number.POSITIVE_INFINITY,
          });
        }
        if (!step.closeRes.closed && step.closeRes.exitedAt === source.length) break;
        i = step.closeRes.closed ? step.closeRes.closeLineEnd : step.closeRes.exitedAt;
        continue;
      }
    }

    if (i === cursor.lineContentEnd) {
      i = cursor.lineNextStart;
      continue;
    }

    const skipped = skipNonMathToken(source, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    const step = scanBlockMathToken(source, i, cursor.maxFenceIndent, spans);
    if (step.unclosed) break;
    i = step.nextIndex;
  }

  return spans.length === 0 ? EMPTY_SPANS : spans;
}
