import {
  checkFenceContainerExit,
  classifyBlockLine,
  createBlockScanState,
  findLineEnd,
  findLineEndInto,
  isAsciiAlnum,
  isAsciiPunctuation,
  isClosingFenceAt,
  isWhitespaceChar,
  measureIndentAt,
  parseFenceOpenerAt,
  stripBlockquotesAt,
  type BlockLine,
  type BlockScanState,
  type LineEnd,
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

type FenceCloseResult =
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
const AUTOLINK_STICKY_RE = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^@\s<>]+@[^@\s<>]+)>/y;
const MATH_SIGNAL_RE = /[\\^_=<>+*/{}|~≤≥≠≈×∈→]/;
const ENV_VAR_PREFIX_RE = /^([A-Z_][A-Z0-9_]{1,})\s+(.*)$/;
const ENV_VAR_MATH_CONTINUATION_RE = /^[=<>+*/^|≤≥≠≈×∈→\\]/;
const PROSE_WORDS_RE = /\b[a-z]{3,}\s+[a-z]{3,}\b/;
const CURRENCY_SUFFIX_RE = /^(?:\/(?:mo|yr|hr|wk|day|seat|user)|[kMB])(?=$|[\s.,;:!?()[\]"'])/i;

interface ScanHorizon {
  nextCr: number;
  nextPipe: number;
  noMoreHtmlCommentClose: boolean;
  backtickFailStart: number;
  backtickFailEnd: number;
  backtickLastRunByLen: Map<number, number> | null;
  noCloseBracketStart: number;
  noCloseBracketEnd: number;
  noCloseParenStart: number;
  noCloseParenEnd: number;
  parenFailStart: number;
  parenFailEnd: number;
  bracketFailStart: number;
  bracketFailEnd: number;
  bracketFailFenceIndent: number;
  dollarDisplayFailStart: number;
  dollarDisplayFailEnd: number;
  dollarDisplayFailFenceIndent: number;
  nextCloseBracket: number;
}

function createScanHorizon(source: string, trackPipe: boolean): ScanHorizon {
  return {
    nextCr: source.indexOf("\r"),
    nextPipe: trackPipe ? source.indexOf("|") : -1,
    noMoreHtmlCommentClose: false,
    backtickFailStart: -1,
    backtickFailEnd: -1,
    backtickLastRunByLen: null,
    noCloseBracketStart: -1,
    noCloseBracketEnd: -1,
    noCloseParenStart: -1,
    noCloseParenEnd: -1,
    parenFailStart: -1,
    parenFailEnd: -1,
    bracketFailStart: -1,
    bracketFailEnd: -1,
    bracketFailFenceIndent: 0,
    dollarDisplayFailStart: -1,
    dollarDisplayFailEnd: -1,
    dollarDisplayFailFenceIndent: 0,
    nextCloseBracket: -2,
  };
}

function hasCarriageReturnFrom(source: string, pos: number, horizon?: ScanHorizon): boolean {
  if (!horizon) return true;
  if (horizon.nextCr === -1) return false;
  if (horizon.nextCr >= pos) return true;
  horizon.nextCr = source.indexOf("\r", pos);
  return horizon.nextCr !== -1;
}

function hasNonWhitespaceInRange(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = source.charCodeAt(i);
    if (code > 32 && code < 127) return true;
    if (code >= 127) return source.slice(start, end).trim().length > 0;
    if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12 && code !== 11) {
      return true;
    }
  }
  return false;
}

function isCitationOnlyRange(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = source.charCodeAt(i);
    if (code >= 48 && code <= 57) continue;
    if (code === 44 || code === 45 || code === 46) continue;
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) {
      continue;
    }
    if (code >= 127) return CITATION_ONLY_RE.test(source.slice(start, end).trim());
    return false;
  }
  return true;
}

function hasLineBreakInRange(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = source.charCodeAt(i);
    if (code === 10 || code === 13) return true;
  }
  return false;
}

function hasCharCodeInRange(source: string, start: number, end: number, target: number): boolean {
  for (let i = start; i < end; i++) {
    if (source.charCodeAt(i) === target) return true;
  }
  return false;
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function skipPlainLineChars(source: string, from: number, lineContentEnd: number): number {
  let next = from + 1;
  while (next < lineContentEnd) {
    const c = source.charCodeAt(next);
    if (c === 33 || c === 36 || c === 60 || c === 92 || c === 96) break;
    next++;
  }
  return next;
}

function recordBacktickFail(
  horizon: ScanHorizon | undefined,
  start: number,
  end: number,
  seenRuns: Map<number, number> | null,
): void {
  if (!horizon) return;
  if (
    end > horizon.backtickFailEnd ||
    (end === horizon.backtickFailEnd && start < horizon.backtickFailStart)
  ) {
    horizon.backtickFailStart = start;
    horizon.backtickFailEnd = end;
    horizon.backtickLastRunByLen = seenRuns;
  }
}

function recordNoCloseBracket(horizon: ScanHorizon | undefined, start: number, end: number): void {
  if (!horizon) return;
  if (
    end > horizon.noCloseBracketEnd ||
    (end === horizon.noCloseBracketEnd && start < horizon.noCloseBracketStart)
  ) {
    horizon.noCloseBracketStart = start;
    horizon.noCloseBracketEnd = end;
  }
}

function recordNoCloseParen(horizon: ScanHorizon | undefined, start: number, end: number): void {
  if (!horizon) return;
  if (
    end > horizon.noCloseParenEnd ||
    (end === horizon.noCloseParenEnd && start < horizon.noCloseParenStart)
  ) {
    horizon.noCloseParenStart = start;
    horizon.noCloseParenEnd = end;
  }
}

function recordParenFail(horizon: ScanHorizon | undefined, start: number, end: number): void {
  if (!horizon) return;
  if (
    end > horizon.parenFailEnd ||
    (end === horizon.parenFailEnd && start < horizon.parenFailStart)
  ) {
    horizon.parenFailStart = start;
    horizon.parenFailEnd = end;
  }
}

function recordBracketFail(
  horizon: ScanHorizon | undefined,
  start: number,
  end: number,
  fenceIndent: number,
): void {
  if (!horizon) return;
  if (
    end > horizon.bracketFailEnd ||
    (end === horizon.bracketFailEnd && start < horizon.bracketFailStart)
  ) {
    horizon.bracketFailStart = start;
    horizon.bracketFailEnd = end;
    horizon.bracketFailFenceIndent = fenceIndent;
  }
}

function recordDollarDisplayFail(
  horizon: ScanHorizon | undefined,
  start: number,
  end: number,
  fenceIndent: number,
): void {
  if (!horizon) return;
  if (
    end > horizon.dollarDisplayFailEnd ||
    (end === horizon.dollarDisplayFailEnd && start < horizon.dollarDisplayFailStart)
  ) {
    horizon.dollarDisplayFailStart = start;
    horizon.dollarDisplayFailEnd = end;
    horizon.dollarDisplayFailFenceIndent = fenceIndent;
  }
}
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

function findClosingFence(
  source: string,
  contentStart: number,
  quoteDepth: number,
  maxCloseIndent: number,
  listMinIndent: number,
  char: "`" | "~",
  minLength: number,
  horizon?: ScanHorizon,
): FenceCloseResult {
  let lineStart = contentStart;
  while (lineStart < source.length) {
    const { contentEnd, nextLineStart } = findLineEnd(
      source,
      lineStart,
      hasCarriageReturnFrom(source, lineStart, horizon),
    );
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

function advanceTableTracker(
  source: string,
  lineStart: number,
  contentEnd: number,
  nextLineStart: number,
  quoteDepth: number,
  tracker: TableLineTracker,
  horizon: ScanHorizon,
): void {
  if (tracker.inTable) {
    if (tracker.isSeparatorLine) {
      tracker.isSeparatorLine = false;
    } else if (!isTableContinuationLine(source.slice(lineStart, contentEnd), tracker.quoteDepth)) {
      tracker.inTable = false;
    }
    return;
  }
  if (horizon.nextPipe === -1 || nextLineStart >= source.length) return;
  if (horizon.nextPipe < lineStart) {
    horizon.nextPipe = source.indexOf("|", lineStart);
    if (horizon.nextPipe === -1) return;
  }
  if (horizon.nextPipe < contentEnd) {
    const nextLine = findLineEnd(
      source,
      nextLineStart,
      hasCarriageReturnFrom(source, nextLineStart, horizon),
    );
    const nextText = source.slice(nextLineStart, nextLine.contentEnd);
    const nextQ = stripBlockquotesAt(nextText, 0, nextText.length);
    if (nextQ.quoteDepth === quoteDepth && isGfmTableSeparator(nextText.slice(nextQ.offset))) {
      tracker.inTable = true;
      tracker.isSeparatorLine = true;
      tracker.quoteDepth = quoteDepth;
    }
  }
}

function isBacktickCachedMiss(
  horizon: ScanHorizon | undefined,
  openPos: number,
  runLen: number,
): boolean {
  if (!horizon || openPos < horizon.backtickFailStart || openPos >= horizon.backtickFailEnd) {
    return false;
  }
  const lastStart = horizon.backtickLastRunByLen?.get(runLen);
  return lastStart === undefined || lastStart <= openPos;
}

function findMatchingBacktickSpan(source: string, openPos: number, horizon?: ScanHorizon): number {
  let runEnd = openPos;
  while (runEnd < source.length && source.charCodeAt(runEnd) === 96) runEnd++;
  const runLen = runEnd - openPos;
  if (isBacktickCachedMiss(horizon, openPos, runLen)) return -1;
  let i = runEnd;
  let lineBlank = false;
  let seenRuns: Map<number, number> | null = null;
  while (i < source.length) {
    const code = source.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (lineBlank) {
        recordBacktickFail(horizon, openPos, i, seenRuns);
        return -1;
      }
      lineBlank = true;
      i += code === 13 && source.charCodeAt(i + 1) === 10 ? 2 : 1;
      continue;
    }
    if (code !== 32 && code !== 9) lineBlank = false;
    if (code === 96) {
      let closeEnd = i;
      while (closeEnd < source.length && source.charCodeAt(closeEnd) === 96) closeEnd++;
      const closeLen = closeEnd - i;
      if (closeLen === runLen) return closeEnd;
      if (horizon) {
        if (!seenRuns) seenRuns = new Map();
        seenRuns.set(closeLen, i);
      }
      i = closeEnd;
      continue;
    }
    i++;
  }
  recordBacktickFail(horizon, openPos, source.length, seenRuns);
  return -1;
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiSchemeTail(code: number): boolean {
  return (
    isAsciiLetterCode(code) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
  );
}

function findAutolinkEnd(source: string, openPos: number, nextCode: number): number {
  let p = openPos + 1;
  let colonPos = -1;
  let atPos = -1;
  let atCount = 0;
  let schemeValid = isAsciiLetterCode(nextCode);
  while (p < source.length) {
    const c = source.charCodeAt(p);
    if (c === 62) {
      const schemeLen = colonPos - (openPos + 1);
      if (colonPos !== -1 && schemeValid && schemeLen >= 2 && schemeLen <= 32) return p + 1;
      if (atCount === 1 && atPos > openPos + 1 && atPos < p - 1) return p + 1;
      return -1;
    }
    if (isAsciiWhitespaceCode(c) || c === 60) return -1;
    if (c >= 127) {
      AUTOLINK_STICKY_RE.lastIndex = openPos;
      return AUTOLINK_STICKY_RE.test(source) ? AUTOLINK_STICKY_RE.lastIndex : -1;
    }
    if (c === 58) {
      if (colonPos === -1) colonPos = p;
    } else if (colonPos === -1 && p > openPos + 1 && !isAsciiSchemeTail(c)) {
      schemeValid = false;
    }
    if (c === 64) {
      atCount++;
      atPos = p;
    }
    p++;
  }
  return -1;
}

function findHtmlCommentOrAutolinkEnd(
  source: string,
  openPos: number,
  horizon?: ScanHorizon,
): number {
  const nextCode = source.charCodeAt(openPos + 1);
  if (
    nextCode === 33 &&
    source.charCodeAt(openPos + 2) === 45 &&
    source.charCodeAt(openPos + 3) === 45
  ) {
    if (horizon?.noMoreHtmlCommentClose) return -1;
    const close = source.indexOf("-->", openPos + 4);
    if (close === -1) {
      if (horizon) horizon.noMoreHtmlCommentClose = true;
      return -1;
    }
    return close + 3;
  }
  if (
    Number.isNaN(nextCode) ||
    isAsciiWhitespaceCode(nextCode) ||
    nextCode === 60 ||
    nextCode === 62 ||
    nextCode === 64
  ) {
    return -1;
  }
  return findAutolinkEnd(source, openPos, nextCode);
}

function stepParagraphChar(
  source: string,
  i: number,
  lineBlank: boolean,
): { next: number; lineBlank: boolean; stopped: boolean } {
  const code = source.charCodeAt(i);
  if (code === 10 || code === 13) {
    if (lineBlank) return { next: i, lineBlank, stopped: true };
    const next = code === 13 && source.charCodeAt(i + 1) === 10 ? i + 2 : i + 1;
    return { next, lineBlank: true, stopped: false };
  }
  return {
    next: i + 1,
    lineBlank: code === 32 || code === 9 ? lineBlank : false,
    stopped: false,
  };
}

function findBalancedBracketEnd(
  source: string,
  openBracketPos: number,
  horizon?: ScanHorizon,
): number {
  if (
    horizon &&
    openBracketPos >= horizon.noCloseBracketStart &&
    openBracketPos < horizon.noCloseBracketEnd
  ) {
    return -1;
  }
  let depth = 1;
  let lineBlank = false;
  let sawClose = false;
  let i = openBracketPos + 1;
  while (i < source.length) {
    const code = source.charCodeAt(i);
    if (code === 92 && i + 1 < source.length) {
      i += 2;
      lineBlank = false;
      continue;
    }
    if (code === 96) {
      const end = findMatchingBacktickSpan(source, i, horizon);
      if (end !== -1) {
        i = end;
        lineBlank = false;
        continue;
      }
    }
    if (code === 91) depth++;
    else if (code === 93) {
      sawClose = true;
      depth--;
      if (depth === 0) return i;
    }
    const step = stepParagraphChar(source, i, lineBlank);
    if (step.stopped) {
      if (!sawClose) recordNoCloseBracket(horizon, openBracketPos, i);
      return -1;
    }
    i = step.next;
    lineBlank = step.lineBlank;
  }
  if (!sawClose) recordNoCloseBracket(horizon, openBracketPos, source.length);
  return -1;
}

function isQuoteOpenerInDest(
  source: string,
  i: number,
  openParenPos: number,
  code: number,
): boolean {
  return (code === 34 || code === 39) && i > openParenPos && isWhitespaceChar(source[i - 1]);
}

function findBalancedDestinationParenEnd(
  source: string,
  openParenPos: number,
  horizon?: ScanHorizon,
): number {
  if (
    horizon &&
    openParenPos >= horizon.noCloseParenStart &&
    openParenPos < horizon.noCloseParenEnd
  ) {
    return -1;
  }
  let depth = 0;
  let quote = 0;
  let lineBlank = false;
  let sawClose = false;
  let i = openParenPos;
  while (i < source.length) {
    const code = source.charCodeAt(i);
    if (code === 92 && i + 1 < source.length) {
      i += 2;
      lineBlank = false;
      continue;
    }
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === 60) {
      quote = 62;
    } else if (isQuoteOpenerInDest(source, i, openParenPos, code)) {
      quote = code;
    } else if (code === 40) {
      depth++;
    } else if (code === 41) {
      sawClose = true;
      depth--;
      if (depth === 0) return i;
    }
    const step = stepParagraphChar(source, i, lineBlank);
    if (step.stopped) {
      if (!sawClose) recordNoCloseParen(horizon, openParenPos, i);
      return -1;
    }
    i = step.next;
    lineBlank = step.lineBlank;
  }
  if (!sawClose) recordNoCloseParen(horizon, openParenPos, source.length);
  return -1;
}

function findImageSyntaxEnd(source: string, bangPos: number, horizon?: ScanHorizon): number {
  if (source.charCodeAt(bangPos) !== 33 || source.charCodeAt(bangPos + 1) !== 91) return -1;
  const closeBracket = findBalancedBracketEnd(source, bangPos + 1, horizon);
  if (closeBracket === -1) return -1;
  const nextCode = source.charCodeAt(closeBracket + 1);
  if (nextCode === 40) {
    const closeParen = findBalancedDestinationParenEnd(source, closeBracket + 1, horizon);
    return closeParen !== -1 ? closeParen + 1 : -1;
  }
  if (nextCode === 91) {
    const closeRef = findBalancedBracketEnd(source, closeBracket + 1, horizon);
    return closeRef !== -1 ? closeRef + 1 : -1;
  }
  return -1;
}

function isCurrencyTerminatorCode(code: number): boolean {
  return code === 33 || code === 41 || code === 58 || code === 59 || code === 63;
}

function isCurrencySuffixStartCode(code: number): boolean {
  return (
    code === 47 ||
    code === 107 ||
    code === 75 ||
    code === 109 ||
    code === 77 ||
    code === 98 ||
    code === 66
  );
}

function skipNumberAndSeparators(source: string, start: number, end: number): number {
  let k = start;
  while (k < end) {
    const c = source.charCodeAt(k);
    if ((c >= 48 && c <= 57) || c === 46 || c === 44) k++;
    else break;
  }
  return k;
}

function failsLeadingNumberCurrencyGuardRange(
  source: string,
  start: number,
  end: number,
  isPartial: boolean,
): boolean {
  if (start >= end) return false;
  const firstCode = source.charCodeAt(start);
  if (firstCode < 48 || firstCode > 57) return false;

  const k = skipNumberAndSeparators(source, start, end);
  // A closed `$<number>$` is never currency notation; `$3$4` is caught by the alnum-after-close check.
  if (k === end) return false;
  const c = source.charCodeAt(k);
  if (c === 32 || c === 9) {
    let afterSpace = k;
    while (
      afterSpace < end &&
      (source.charCodeAt(afterSpace) === 32 || source.charCodeAt(afterSpace) === 9)
    ) {
      afterSpace++;
    }
    if (afterSpace === end) return !isPartial;
    return !NUMBER_CONTINUATION_OPERATORS.has(source[afterSpace]);
  }
  if (isCurrencyTerminatorCode(c)) return true;
  if (!isCurrencySuffixStartCode(c)) return false;
  return CURRENCY_SUFFIX_RE.test(source.slice(k, end));
}

function failsShellOrProseGuard(body: string): boolean {
  if (!/\s/.test(body)) return false;
  const envMatch = ENV_VAR_PREFIX_RE.exec(body);
  if (envMatch && !ENV_VAR_MATH_CONTINUATION_RE.test(envMatch[2])) {
    return true;
  }
  return !MATH_SIGNAL_RE.test(body) && PROSE_WORDS_RE.test(body);
}

function isValidInlineMathSpan(
  source: string,
  dollarIndex: number,
  closeIndex: number,
  hasWhitespace: boolean,
): boolean {
  if (source.charCodeAt(closeIndex + 1) === 36) return false;
  if (closeIndex === dollarIndex + 1 || isWhitespaceChar(source[closeIndex - 1])) return false;
  if (isAsciiAlnum(source[closeIndex + 1])) return false;
  if (failsLeadingNumberCurrencyGuardRange(source, dollarIndex + 1, closeIndex, false)) {
    return false;
  }
  if (!hasWhitespace) return true;
  return !failsShellOrProseGuard(source.slice(dollarIndex + 1, closeIndex));
}

function hasValidInlineMathOpener(source: string, dollarIndex: number): boolean {
  if (source.charCodeAt(dollarIndex) !== 36 || source.charCodeAt(dollarIndex + 1) === 36) {
    return false;
  }
  const charBefore = dollarIndex > 0 ? source[dollarIndex - 1] : undefined;
  if (charBefore === "\\" || charBefore === "$" || isAsciiAlnum(charBefore)) return false;
  const firstInside = source[dollarIndex + 1];
  return Boolean(firstInside) && !isWhitespaceChar(firstInside);
}

/**
 * Match a closed single-dollar inline math span starting at `dollarIndex`, enforcing R1–R6.
 * Returns the exclusive end offset after the closing `$`, or `-1` if rejected.
 */
export function matchClosedInlineMath(source: string, dollarIndex: number): number {
  if (!hasValidInlineMathOpener(source, dollarIndex)) return -1;

  let hasWhitespace = false;
  let j = dollarIndex + 1;
  while (j < source.length) {
    const code = source.charCodeAt(j);
    if (code === 10 || code === 13 || code === 96) return -1;
    if (code === 92) {
      if (j + 1 >= source.length) return -1;
      const nextCode = source.charCodeAt(j + 1);
      if (nextCode === 10 || nextCode === 13) return -1;
      if (nextCode <= 32 || nextCode >= 127) hasWhitespace = true;
      j += 2;
      continue;
    }
    if (code === 36) {
      return isValidInlineMathSpan(source, dollarIndex, j, hasWhitespace) ? j + 1 : -1;
    }
    if (code <= 32 || code >= 127) hasWhitespace = true;
    j++;
  }
  return -1;
}

/**
 * Check whether an unclosed single `$` on the final line looks like an active inline math
 * opener rather than literal currency or shell text.
 */
export function isUnclosedInlineMathCandidate(source: string, dollarIndex: number): boolean {
  if (!hasValidInlineMathOpener(source, dollarIndex)) return false;
  const rest = source.slice(dollarIndex + 1);
  if (LINE_BREAK_RE.test(rest) || rest.includes("`") || rest.includes("$$")) return false;
  return (
    !failsLeadingNumberCurrencyGuardRange(source, dollarIndex + 1, source.length, true) &&
    !failsShellOrProseGuard(rest)
  );
}

function matchClosedParenMathWithHorizon(
  source: string,
  openIndex: number,
  horizon?: ScanHorizon,
): number {
  if (source.charCodeAt(openIndex) !== 92 || source.charCodeAt(openIndex + 1) !== 40) return -1;
  if (horizon && openIndex >= horizon.parenFailStart && openIndex < horizon.parenFailEnd) {
    return -1;
  }
  let j = openIndex + 2;
  while (j < source.length) {
    const code = source.charCodeAt(j);
    if (code === 10 || code === 13) {
      recordParenFail(horizon, openIndex, j);
      return -1;
    }
    if (code === 92) {
      const nextCode = source.charCodeAt(j + 1);
      if (nextCode === 41) {
        return hasNonWhitespaceInRange(source, openIndex + 2, j) ? j + 2 : -1;
      }
      if (j + 1 >= source.length || nextCode === 10 || nextCode === 13) {
        recordParenFail(horizon, openIndex, Math.min(j + 1, source.length));
        return -1;
      }
      j += 2;
      continue;
    }
    j++;
  }
  recordParenFail(horizon, openIndex, source.length);
  return -1;
}

/** Match a closed `\(...\)` inline math span starting at `openIndex`. */
export function matchClosedParenMath(source: string, openIndex: number): number {
  return matchClosedParenMathWithHorizon(source, openIndex);
}

function findFenceBoundaryIndent(
  source: string,
  index: number,
  maxFenceIndent: number,
  horizon?: ScanHorizon,
): number {
  const { contentEnd } = findLineEnd(source, index, hasCarriageReturnFrom(source, index, horizon));
  const { offset: afterQuotes } = stripBlockquotesAt(source, index, contentEnd);
  const opener = parseFenceOpenerAt(source, afterQuotes, contentEnd, maxFenceIndent);
  return opener ? opener.indent : -1;
}

function isBracketCachedMiss(
  horizon: ScanHorizon | undefined,
  openIndex: number,
  maxFenceIndent: number,
): boolean {
  return Boolean(
    horizon &&
    openIndex >= horizon.bracketFailStart &&
    openIndex < horizon.bracketFailEnd &&
    maxFenceIndent >= horizon.bracketFailFenceIndent,
  );
}

function matchClosedBracketMathWithHorizon(
  source: string,
  openIndex: number,
  maxFenceIndent: number,
  horizon?: ScanHorizon,
): number {
  if (source.charCodeAt(openIndex) !== 92 || source.charCodeAt(openIndex + 1) !== 91) return -1;
  if (isBracketCachedMiss(horizon, openIndex, maxFenceIndent)) return -1;
  let j = openIndex + 2;
  let atLineStart = false;
  while (j < source.length) {
    if (atLineStart) {
      const fenceIndent = findFenceBoundaryIndent(source, j, maxFenceIndent, horizon);
      if (fenceIndent !== -1) {
        recordBracketFail(horizon, openIndex, j, fenceIndent);
        return -1;
      }
      atLineStart = false;
    }
    const code = source.charCodeAt(j);
    if (code === 92) {
      if (source.charCodeAt(j + 1) === 93) {
        return hasNonWhitespaceInRange(source, openIndex + 2, j) &&
          !isCitationOnlyRange(source, openIndex + 2, j)
          ? j + 2
          : -1;
      }
      if (j + 1 >= source.length) {
        recordBracketFail(horizon, openIndex, source.length, 0);
        return -1;
      }
      const nextCode = source.charCodeAt(j + 1);
      atLineStart = nextCode === 10 || nextCode === 13;
      j += 2;
      continue;
    }
    if (code === 10 || code === 13) atLineStart = true;
    j++;
  }
  recordBracketFail(horizon, openIndex, source.length, 0);
  return -1;
}

/** Match a closed `\[...\]` display math span starting at `openIndex` (rejecting numeric citations). */
export function matchClosedBracketMath(
  source: string,
  openIndex: number,
  maxFenceIndent = 3,
): number {
  return matchClosedBracketMathWithHorizon(source, openIndex, maxFenceIndent);
}

function isDollarDisplayCachedMiss(
  horizon: ScanHorizon | undefined,
  openIndex: number,
  maxFenceIndent: number,
): boolean {
  return Boolean(
    horizon &&
    openIndex >= horizon.dollarDisplayFailStart &&
    openIndex < horizon.dollarDisplayFailEnd &&
    maxFenceIndent >= horizon.dollarDisplayFailFenceIndent,
  );
}

function matchClosedDollarDisplayMathWithHorizon(
  source: string,
  openIndex: number,
  maxFenceIndent: number,
  horizon?: ScanHorizon,
): number {
  if (source.charCodeAt(openIndex) !== 36 || source.charCodeAt(openIndex + 1) !== 36) return -1;
  if (source.charCodeAt(openIndex + 2) === 36) return -1;
  if (isDollarDisplayCachedMiss(horizon, openIndex, maxFenceIndent)) return -1;
  let j = openIndex + 2;
  let atLineStart = false;
  while (j < source.length) {
    if (atLineStart) {
      const fenceIndent = findFenceBoundaryIndent(source, j, maxFenceIndent, horizon);
      if (fenceIndent !== -1) {
        recordDollarDisplayFail(horizon, openIndex, j, fenceIndent);
        return -1;
      }
      atLineStart = false;
    }
    const code = source.charCodeAt(j);
    if (code === 92) {
      if (j + 1 >= source.length) {
        recordDollarDisplayFail(horizon, openIndex, source.length, 0);
        return -1;
      }
      const nextCode = source.charCodeAt(j + 1);
      atLineStart = nextCode === 10 || nextCode === 13;
      j += 2;
      continue;
    }
    if (code === 36 && source.charCodeAt(j + 1) === 36) {
      if (source.charCodeAt(j + 2) === 36) return -1;
      return hasNonWhitespaceInRange(source, openIndex + 2, j) ? j + 2 : -1;
    }
    if (code === 10 || code === 13) atLineStart = true;
    j++;
  }
  recordDollarDisplayFail(horizon, openIndex, source.length, 0);
  return -1;
}

/** Match a closed `$$...$$` display math span starting at `openIndex`. */
export function matchClosedDollarDisplayMath(
  source: string,
  openIndex: number,
  maxFenceIndent = 3,
): number {
  return matchClosedDollarDisplayMathWithHorizon(source, openIndex, maxFenceIndent);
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

function findUnescapedPercent(line: string, start = 0, end = line.length): number {
  let i = start;
  while (i < end) {
    const ch = line.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 37) return i;
    i++;
  }
  return -1;
}

function stripQuotePrefixRange(
  source: string,
  start: number,
  end: number,
  quoteDepth: number,
): number {
  let offset = start;
  let depth = 0;
  while (offset < end && depth < quoteDepth) {
    const { quoteDepth: stepDepth, offset: nextOffset } = stripBlockquotesAt(source, offset, end);
    if (stepDepth === 0) break;
    depth += stepDepth;
    offset = nextOffset;
  }
  return offset;
}

// md4c reads `$$` math inside a paragraph, so each body line is first parsed as a Markdown line:
// "=" or "-" alone underlines the lines above as a setext heading, and "- x", "# x" or "> x" start
// another block. TeX reads a line break as a space, so the body goes on one line. Later lines drop
// the quote markers of the math's own container, which Markdown would have stripped.
function normalizeDisplayMathBody(body: string, quoteDepth: number): string {
  const hasCR = body.includes("\r");
  if (!hasCR && !body.includes("\n")) return body;
  const len = body.length;
  const lineEnd: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  let out = "";
  let lineStart = 0;
  let isFirst = true;
  while (lineStart < len) {
    findLineEndInto(body, lineStart, lineEnd, hasCR);
    const commentIndex = findUnescapedPercent(body, lineStart, lineEnd.contentEnd);
    const pieceEnd = commentIndex === -1 ? lineEnd.contentEnd : commentIndex;
    const pieceStart =
      isFirst || quoteDepth === 0
        ? lineStart
        : stripQuotePrefixRange(body, lineStart, pieceEnd, quoteDepth);
    if (pieceStart < pieceEnd) {
      const trimmed = body.slice(pieceStart, pieceEnd).trim();
      if (trimmed) out = out ? `${out} ${trimmed}` : trimmed;
    }
    if (lineEnd.nextLineStart >= len) break;
    lineStart = lineEnd.nextLineStart;
    isFirst = false;
  }
  return out;
}

function stripQuotePrefixFromBody(body: string, quoteDepth: number): string {
  if (quoteDepth === 0) return body;
  const hasCR = body.includes("\r");
  const len = body.length;
  const lineEnd: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  let out = "";
  let lineStart = 0;
  for (;;) {
    findLineEndInto(body, lineStart, lineEnd, hasCR);
    const offset = stripQuotePrefixRange(body, lineStart, lineEnd.contentEnd, quoteDepth);
    out += (lineStart > 0 ? "\n" : "") + body.slice(offset, lineEnd.contentEnd);
    if (lineEnd.nextLineStart >= len) {
      if (lineEnd.contentEnd < len) out += "\n";
      break;
    }
    lineStart = lineEnd.nextLineStart;
  }
  return out;
}

function stripLeadingSpacesSlice(
  source: string,
  start: number,
  end: number,
  maxSpaces: number,
): { start: number; prefix: string } {
  if (maxSpaces <= 0) return { start, prefix: "" };
  let removed = 0;
  let offset = start;
  while (offset < end && removed < maxSpaces) {
    const ch = source.charCodeAt(offset);
    if (ch === 32) {
      removed++;
      offset++;
    } else if (ch === 9) {
      const tabWidth = 4 - (removed % 4);
      if (removed + tabWidth > maxSpaces) {
        return { start: offset + 1, prefix: " ".repeat(removed + tabWidth - maxSpaces) };
      }
      removed += tabWidth;
      offset++;
    } else {
      break;
    }
  }
  return { start: offset, prefix: "" };
}

function formatFencedDisplayMath(body: string, opener: FenceLine): string {
  const quoteDepth = opener.quoteDepth;
  const maxSpaces = opener.contentStripIndent;
  const hasCR = body.includes("\r");
  const len = body.length;
  const lineEnd: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  let lineStart = 0;
  let started = false;
  let multiLine = false;
  let singleLine = "";
  let out = "";

  const appendNormalized = (raw: string) => {
    const commentIndex = findUnescapedPercent(raw);
    const uncommented = commentIndex === -1 ? raw : raw.slice(0, commentIndex);
    const piece = uncommented.trim();
    if (piece) out = out ? `${out} ${piece}` : piece;
  };

  for (;;) {
    findLineEndInto(body, lineStart, lineEnd, hasCR);
    const unquotedStart =
      quoteDepth > 0
        ? stripQuotePrefixRange(body, lineStart, lineEnd.contentEnd, quoteDepth)
        : lineStart;
    const { start: strippedStart, prefix } = stripLeadingSpacesSlice(
      body,
      unquotedStart,
      lineEnd.contentEnd,
      maxSpaces,
    );
    const isEmpty = prefix.length === 0 && strippedStart >= lineEnd.contentEnd;
    if (!isEmpty) {
      const line =
        prefix.length > 0
          ? prefix + body.slice(strippedStart, lineEnd.contentEnd)
          : body.slice(strippedStart, lineEnd.contentEnd);
      if (!started) {
        started = true;
        singleLine = line;
      } else {
        if (!multiLine) {
          multiLine = true;
          appendNormalized(singleLine);
          singleLine = "";
        }
        appendNormalized(line);
      }
    }
    if (lineEnd.nextLineStart >= len) break;
    lineStart = lineEnd.nextLineStart;
  }

  if (!started) return `${opener.firstLinePrefix}$$$$`;
  const adapted = multiLine ? escapeInternalDollars(out) : escapeInternalDollars(singleLine);
  return `${opener.firstLinePrefix}$$${adapted}$$`;
}

function needsTrailingBlankLine(
  source: string,
  afterCloseLine: number,
  horizon?: ScanHorizon,
): boolean {
  if (afterCloseLine >= source.length) return false;
  const { contentEnd } = findLineEnd(
    source,
    afterCloseLine,
    hasCarriageReturnFrom(source, afterCloseLine, horizon),
  );
  return hasNonWhitespaceInRange(source, afterCloseLine, contentEnd);
}

function hasNonBlankPrecedingLine(output: string): boolean {
  if (output.length === 0) return false;
  if (!output.endsWith("\n")) return true;
  const end = output.length - 1;
  if (end <= 0) return false;
  const prevBreak = output.lastIndexOf("\n", end - 1);
  return hasNonWhitespaceInRange(output, prevBreak + 1, end);
}

function skipNonMathToken(source: string, i: number, horizon?: ScanHorizon): number | null {
  const code = source.charCodeAt(i);
  if (code === 96) {
    const end = findMatchingBacktickSpan(source, i, horizon);
    if (end !== -1) return end;
    let runEnd = i;
    while (runEnd < source.length && source.charCodeAt(runEnd) === 96) runEnd++;
    return runEnd;
  }
  if (code === 60) {
    const end = findHtmlCommentOrAutolinkEnd(source, i, horizon);
    return end !== -1 ? end : i + 1;
  }
  if (code === 33 && source.charCodeAt(i + 1) === 91) {
    const end = findImageSyntaxEnd(source, i, horizon);
    return end !== -1 ? end : i + 1;
  }
  return null;
}

interface AdaptOutputState {
  out: string;
  flushed: number;
}

function flushPrefix(source: string, upto: number, state: AdaptOutputState): void {
  if (upto > state.flushed) {
    state.out += source.slice(state.flushed, upto);
    state.flushed = upto;
  }
}

function endsWithHairSpace(source: string, pos: number, state: AdaptOutputState): boolean {
  if (pos > state.flushed) return source.charCodeAt(pos - 1) === 0x200a;
  return state.out.endsWith(HAIR_SPACE);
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
  lineStart: number,
  contentStart: number,
  opener: FenceLine,
  closed: { bodyEnd: number; closeLineEnd: number },
  output: AdaptOutputState,
  mathRanges: MathRange[],
  horizon: ScanHorizon,
): number | null {
  if (!isMathFenceInfo(opener.info)) return null;
  const rawBody = source.slice(contentStart, closed.bodyEnd);
  if (stripQuotePrefixFromBody(rawBody, opener.quoteDepth).trim().length === 0) {
    return null;
  }
  flushPrefix(source, lineStart, output);
  let next = output.out;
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
    if (opener.quoteDepth === 0 && needsTrailingBlankLine(source, closed.closeLineEnd, horizon)) {
      next += "\n";
    }
  }
  output.out = next;
  output.flushed = closed.closeLineEnd;
  return closed.closeLineEnd;
}

function adaptBackslashToken(
  source: string,
  i: number,
  inTable: boolean,
  maxFenceIndent: number,
  quoteDepth: number,
  output: AdaptOutputState,
  mathRanges: MathRange[],
  horizon: ScanHorizon,
): number {
  const nextCode = source.charCodeAt(i + 1);
  if (nextCode === 40) {
    const end = matchClosedParenMathWithHorizon(source, i, horizon);
    if (end !== -1) {
      flushPrefix(source, i, output);
      let body = escapeInternalDollars(source.slice(i + 2, end - 2).trim());
      if (inTable) body = escapeTableMathPipes(body);
      output.out = appendWithCjkFlanking(source, i, end, `$${body}$`, output.out, mathRanges);
      output.flushed = end;
      return end;
    }
  } else if (nextCode === 91) {
    const end = matchClosedBracketMathWithHorizon(source, i, maxFenceIndent, horizon);
    if (end !== -1) {
      flushPrefix(source, i, output);
      let body = escapeInternalDollars(source.slice(i + 2, end - 2));
      if (inTable && !LINE_BREAK_RE.test(body)) body = escapeTableMathPipes(body);
      body = normalizeDisplayMathBody(body, quoteDepth);
      output.out = appendWithCjkFlanking(source, i, end, `$$${body}$$`, output.out, mathRanges);
      output.flushed = end;
      return end;
    }
  }
  if (i + 1 < source.length && isAsciiPunctuation(source[i + 1])) {
    return i + 2;
  }
  return i + 1;
}

function needsCjkFlanking(
  source: string,
  start: number,
  end: number,
  output: AdaptOutputState,
): boolean {
  if (isCjkCodePoint(codePointBefore(source, start)) && !endsWithHairSpace(source, start, output)) {
    return true;
  }
  return isCjkCodePoint(source.codePointAt(end));
}

function recordUnchangedMathRange(
  start: number,
  end: number,
  output: AdaptOutputState,
  mathRanges: MathRange[],
): void {
  const mathStart = output.out.length + (start - output.flushed);
  mathRanges.push({ start: mathStart, end: mathStart + (end - start) });
}

function adaptDollarDisplayToken(
  source: string,
  i: number,
  inTable: boolean,
  maxFenceIndent: number,
  quoteDepth: number,
  output: AdaptOutputState,
  mathRanges: MathRange[],
  horizon: ScanHorizon,
): number {
  let runEnd = i;
  while (runEnd < source.length && source.charCodeAt(runEnd) === 36) runEnd++;
  if (runEnd - i === 2) {
    const end = matchClosedDollarDisplayMathWithHorizon(source, i, maxFenceIndent, horizon);
    if (end !== -1) {
      const bodyStart = i + 2;
      const bodyEnd = end - 2;
      const hasLineBreak = hasLineBreakInRange(source, bodyStart, bodyEnd);
      const needsRewrite =
        hasLineBreak ||
        hasCharCodeInRange(source, bodyStart, bodyEnd, 36) ||
        (inTable && hasCharCodeInRange(source, bodyStart, bodyEnd, 124)) ||
        needsCjkFlanking(source, i, end, output);
      if (!needsRewrite) {
        recordUnchangedMathRange(i, end, output, mathRanges);
        return end;
      }
      flushPrefix(source, i, output);
      let body = escapeInternalDollars(source.slice(bodyStart, bodyEnd));
      if (inTable && !hasLineBreak) body = escapeTableMathPipes(body);
      body = normalizeDisplayMathBody(body, quoteDepth);
      output.out = appendWithCjkFlanking(source, i, end, `$$${body}$$`, output.out, mathRanges);
      output.flushed = end;
      return end;
    }
  }
  flushPrefix(source, i, output);
  output.out += "\\$".repeat(runEnd - i);
  output.flushed = runEnd;
  return runEnd;
}

function adaptDollarToken(
  source: string,
  i: number,
  inTable: boolean,
  maxFenceIndent: number,
  quoteDepth: number,
  output: AdaptOutputState,
  mathRanges: MathRange[],
  horizon: ScanHorizon,
): number {
  if (source.charCodeAt(i + 1) === 36) {
    return adaptDollarDisplayToken(
      source,
      i,
      inTable,
      maxFenceIndent,
      quoteDepth,
      output,
      mathRanges,
      horizon,
    );
  }
  const end = matchClosedInlineMath(source, i);
  if (end !== -1) {
    const needsRewrite =
      (inTable && hasCharCodeInRange(source, i + 1, end - 1, 124)) ||
      needsCjkFlanking(source, i, end, output);
    if (!needsRewrite) {
      recordUnchangedMathRange(i, end, output, mathRanges);
      return end;
    }
    flushPrefix(source, i, output);
    let body = source.slice(i + 1, end - 1);
    if (inTable) body = escapeTableMathPipes(body);
    output.out = appendWithCjkFlanking(source, i, end, `$${body}$`, output.out, mathRanges);
    output.flushed = end;
    return end;
  }
  flushPrefix(source, i, output);
  output.out += "\\$";
  output.flushed = i + 1;
  return i + 1;
}

function scanBackslashOrDollarMathEnd(
  source: string,
  i: number,
  maxFenceIndent: number,
  horizon: ScanHorizon,
): { matchedEnd: number; nextIndex: number } {
  const code = source.charCodeAt(i);
  if (code === 92) {
    const nextCode = source.charCodeAt(i + 1);
    if (nextCode === 40) {
      const end = matchClosedParenMathWithHorizon(source, i, horizon);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    } else if (nextCode === 91) {
      const end = matchClosedBracketMathWithHorizon(source, i, maxFenceIndent, horizon);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    }
    return {
      matchedEnd: -1,
      nextIndex: i + 1 < source.length && isAsciiPunctuation(source[i + 1]) ? i + 2 : i + 1,
    };
  }
  if (source.charCodeAt(i + 1) === 36) {
    let runEnd = i;
    while (runEnd < source.length && source.charCodeAt(runEnd) === 36) runEnd++;
    if (runEnd - i === 2) {
      const end = matchClosedDollarDisplayMathWithHorizon(source, i, maxFenceIndent, horizon);
      if (end !== -1) return { matchedEnd: end, nextIndex: end };
    }
    return { matchedEnd: -1, nextIndex: runEnd };
  }
  const end = matchClosedInlineMath(source, i);
  return end !== -1 ? { matchedEnd: end, nextIndex: end } : { matchedEnd: -1, nextIndex: i + 1 };
}

interface LineScannerCursor {
  blockState: BlockScanState;
  horizon: ScanHorizon;
  lineContentEnd: number;
  lineNextStart: number;
  maxFenceIndent: number;
  quoteDepth: number;
}

type BlockStepResult =
  | { action: "continue-line"; atLineStart: boolean }
  | { action: "skip"; nextIndex: number; isCode: boolean }
  | { action: "fence"; line: FenceLine; contentStart: number; closeRes: FenceCloseResult };

function createLineScannerCursor(source: string, trackPipe: boolean): LineScannerCursor {
  return {
    blockState: createBlockScanState(),
    horizon: createScanHorizon(source, trackPipe),
    lineContentEnd: 0,
    lineNextStart: 0,
    maxFenceIndent: 3,
    quoteDepth: 0,
  };
}

function stepLineBoundary(source: string, i: number, cursor: LineScannerCursor): BlockStepResult {
  const { contentEnd, nextLineStart } = findLineEnd(
    source,
    i,
    hasCarriageReturnFrom(source, i, cursor.horizon),
  );
  cursor.lineContentEnd = contentEnd;
  cursor.lineNextStart = nextLineStart;
  if (!isAtLineStart(source, i)) {
    cursor.blockState.inParagraph = true;
    return { action: "continue-line", atLineStart: false };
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
      cursor.horizon,
    );
    return { action: "fence", line, contentStart: nextLineStart, closeRes };
  }
  cursor.maxFenceIndent = line.containerIndent + 3;
  return { action: "continue-line", atLineStart: true };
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
  const cursor = createLineScannerCursor(source, false);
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

    const skipped = skipNonMathToken(source, i, cursor.horizon);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    const code = source.charCodeAt(i);
    if (code === 92 || code === 36) {
      const { matchedEnd, nextIndex } = scanBackslashOrDollarMathEnd(
        source,
        i,
        cursor.maxFenceIndent,
        cursor.horizon,
      );
      if (matchedEnd !== -1) ranges.push({ start: i, end: matchedEnd });
      i = nextIndex;
      continue;
    }

    i = skipPlainLineChars(source, i, cursor.lineContentEnd);
  }

  return ranges.length === 0 ? EMPTY_RANGES : ranges;
}

function adaptFenceBoundary(
  source: string,
  lineStart: number,
  step: Extract<BlockStepResult, { action: "fence" }>,
  output: AdaptOutputState,
  mathRanges: MathRange[],
  horizon: ScanHorizon,
): number {
  const { closeRes, contentStart, line } = step;
  if (!closeRes.closed) {
    return closeRes.exitedAt;
  }
  const adaptedEnd = adaptDisplayFence(
    source,
    lineStart,
    contentStart,
    line,
    closeRes,
    output,
    mathRanges,
    horizon,
  );
  if (adaptedEnd !== null) return adaptedEnd;
  return closeRes.closeLineEnd;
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
  const cursor = createLineScannerCursor(source, true);
  const output: AdaptOutputState = { out: "", flushed: 0 };
  let i = 0;

  while (i < source.length) {
    if (i >= cursor.lineNextStart) {
      const step = stepLineBoundary(source, i, cursor);
      if (step.action === "skip") {
        table.inTable = false;
        i = step.nextIndex;
        continue;
      }
      if (step.action === "fence") {
        table.inTable = false;
        i = adaptFenceBoundary(source, i, step, output, mathRanges, cursor.horizon);
        continue;
      }
      if (step.atLineStart) {
        advanceTableTracker(
          source,
          i,
          cursor.lineContentEnd,
          cursor.lineNextStart,
          cursor.quoteDepth,
          table,
          cursor.horizon,
        );
      }
    }

    if (i === cursor.lineContentEnd) {
      i = cursor.lineNextStart;
      continue;
    }

    const skipped = skipNonMathToken(source, i, cursor.horizon);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    const code = source.charCodeAt(i);
    if (code === 92) {
      i = adaptBackslashToken(
        source,
        i,
        table.inTable,
        cursor.maxFenceIndent,
        cursor.quoteDepth,
        output,
        mathRanges,
        cursor.horizon,
      );
      continue;
    }
    if (code === 36) {
      i = adaptDollarToken(
        source,
        i,
        table.inTable,
        cursor.maxFenceIndent,
        cursor.quoteDepth,
        output,
        mathRanges,
        cursor.horizon,
      );
      continue;
    }

    i = skipPlainLineChars(source, i, cursor.lineContentEnd);
  }

  if (output.flushed === 0) {
    return { source, mathRanges: mathRanges.length === 0 ? EMPTY_RANGES : mathRanges };
  }
  if (output.flushed < source.length) {
    output.out += source.slice(output.flushed);
  }
  return { source: output.out, mathRanges: mathRanges.length === 0 ? EMPTY_RANGES : mathRanges };
}

function hasCloseBracketAfter(source: string, from: number, horizon: ScanHorizon): boolean {
  if (horizon.nextCloseBracket === -1) return false;
  if (horizon.nextCloseBracket >= from) return true;
  horizon.nextCloseBracket = source.indexOf("\\]", from);
  return horizon.nextCloseBracket !== -1;
}

function scanBlockMathToken(
  source: string,
  i: number,
  maxFenceIndent: number,
  spans: MathBlockSpan[],
  horizon: ScanHorizon,
): { nextIndex: number; unclosed: boolean } {
  const code = source.charCodeAt(i);
  if (code === 92) {
    if (source.charCodeAt(i + 1) === 91) {
      const end = matchClosedBracketMathWithHorizon(source, i, maxFenceIndent, horizon);
      if (end !== -1) {
        if (hasLineBreakInRange(source, i + 2, end - 2)) {
          spans.push({ start: i, end });
        }
        return { nextIndex: end, unclosed: false };
      }
      if (!hasCloseBracketAfter(source, i + 2, horizon)) {
        spans.push({ start: i, end: Number.POSITIVE_INFINITY });
        return { nextIndex: source.length, unclosed: true };
      }
    }
    return {
      nextIndex: i + 1 < source.length && isAsciiPunctuation(source[i + 1]) ? i + 2 : i + 1,
      unclosed: false,
    };
  }
  if (code === 36 && source.charCodeAt(i + 1) === 36) {
    let runEnd = i;
    while (runEnd < source.length && source.charCodeAt(runEnd) === 36) runEnd++;
    if (runEnd - i !== 2) return { nextIndex: runEnd, unclosed: false };
    const end = matchClosedDollarDisplayMathWithHorizon(source, i, maxFenceIndent, horizon);
    if (end !== -1) {
      if (hasLineBreakInRange(source, i + 2, end - 2)) {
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
  const cursor = createLineScannerCursor(source, false);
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

    const skipped = skipNonMathToken(source, i, cursor.horizon);
    if (skipped !== null) {
      i = skipped;
      continue;
    }

    const code = source.charCodeAt(i);
    if (code === 92 || code === 36) {
      const step = scanBlockMathToken(source, i, cursor.maxFenceIndent, spans, cursor.horizon);
      if (step.unclosed) break;
      i = step.nextIndex;
      continue;
    }

    i = skipPlainLineChars(source, i, cursor.lineContentEnd);
  }

  return spans.length === 0 ? EMPTY_SPANS : spans;
}
