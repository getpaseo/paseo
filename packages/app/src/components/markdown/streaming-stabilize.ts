import {
  checkFenceContainerExit,
  isAsciiAlnum,
  isAsciiPunctuation,
  isBlankRange,
  isClosingFenceAt,
  matchListMarkerAt,
  measureIndentAt,
  parseFenceOpenerAt,
  stripBlockquotesAt,
} from "./block-scan";
import {
  isUnclosedInlineMathCandidate,
  matchClosedBracketMath,
  matchClosedDollarDisplayMath,
  matchClosedInlineMath,
  matchClosedParenMath,
} from "./math";

/**
 * Sentinel destination for incomplete links while streaming. Web renders it as a
 * non-interactive link-styled span; native styles it as a link and ignores taps.
 */
export const PENDING_MARKDOWN_LINK = "paseo-pending-link:";

interface LineSlice {
  start: number;
  end: number;
  /** Offset before any trailing `\r` or `\n`. */
  contentEnd: number;
}

interface OpenFence {
  char: "`" | "~";
  length: number;
  lineStart: number;
  lastLineStart: number;
  quoteDepth: number;
  maxCloseIndent: number;
  listMinIndent: number;
  hasContent: boolean;
}

interface OpenDisplayMath {
  kind: "$$" | "\\[";
  withholdFrom: number;
  quoteDepth: number;
  hasContent: boolean;
}

interface FenceScanCheckpoint {
  /** Exact prefix of completed lines already scanned (ends at `\n` or `\r`, or is `""`). */
  scannedPrefix: string;
  openFence: OpenFence | null;
  openDisplayMath: OpenDisplayMath | null;
  listContentIndent: number;
  listQuoteDepth: number;
  /** Start offset of the most recent closing fence line, or -1 if none. */
  lastClosedFenceLineStart: number;
}

export interface StreamingMarkdownStabilizer {
  stabilize: (source: string) => string;
}

const ADMONITION_TYPES = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const;

const KNOWN_HTML_TAGS = new Set([
  "a",
  "article",
  "b",
  "blockquote",
  "br",
  "code",
  "details",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "i",
  "img",
  "li",
  "ol",
  "p",
  "pre",
  "section",
  "span",
  "strong",
  "summary",
  "table",
  "td",
  "th",
  "tr",
  "ul",
]);

/** Return the last `\r` offset strictly between `minOffset` and `maxExclusive`, or -1. */
function lastCrInRange(source: string, minOffset: number, maxExclusive: number): number {
  for (let i = maxExclusive - 1; i >= minOffset; i--) {
    if (source.charCodeAt(i) === 13) return i;
  }
  return -1;
}

/** Return the line ending right before `endOffset` in O(line length), or null at start of source. */
function prevLineSlice(source: string, endOffset: number): LineSlice | null {
  if (endOffset <= 0) return null;
  let contentEnd = endOffset;
  if (source.charCodeAt(contentEnd - 1) === 10) {
    contentEnd--;
    if (contentEnd > 0 && source.charCodeAt(contentEnd - 1) === 13) contentEnd--;
  } else if (source.charCodeAt(contentEnd - 1) === 13) {
    contentEnd--;
  }
  const prevLf = source.lastIndexOf("\n", contentEnd - 1);
  // Only scan after `prevLf` so LF-only documents never walk back to index 0 searching for `\r`.
  const prevCr = lastCrInRange(source, prevLf + 1, contentEnd);
  const start = Math.max(prevLf, prevCr) + 1;
  return { start, end: endOffset, contentEnd };
}

function lineText(source: string, line: LineSlice): string {
  return source.slice(line.start, line.contentEnd);
}

function sourceEndsWithNewline(source: string): boolean {
  if (source.length === 0) return false;
  const last = source.charCodeAt(source.length - 1);
  return last === 10 || last === 13;
}

function lastCompletedLineEnd(source: string): number {
  const lastLf = source.lastIndexOf("\n");
  const lastCr = lastCrInRange(source, lastLf + 1, source.length);
  const lastBreak = Math.max(lastLf, lastCr);
  return lastBreak === -1 ? 0 : lastBreak + 1;
}

function stripBlockquotes(text: string): { quoteDepth: number; offset: number } {
  return stripBlockquotesAt(text, 0, text.length);
}

function measureIndent(text: string, from: number): { spaces: number; offset: number } {
  return measureIndentAt(text, from, text.length);
}

function isPartialClosingFenceAt(
  source: string,
  from: number,
  limit: number,
  maxIndent: number,
  char: "`" | "~",
  openLength: number,
): boolean {
  const { spaces, offset } = measureIndentAt(source, from, limit);
  if (spaces > maxIndent || offset >= limit || source[offset] !== char) return false;
  let cursor = offset;
  while (cursor < limit && source[cursor] === char) cursor++;
  const runLength = cursor - offset;
  // Once trailing whitespace or another character follows a short run, it can no longer
  // become a closing fence and must render as code immediately.
  return cursor === limit && runLength >= 1 && runLength < openLength;
}

function isBlankRest(text: string, from: number): boolean {
  return isBlankRange(text, from, text.length);
}

interface FenceStepState {
  openFence: OpenFence | null;
  openDisplayMath: OpenDisplayMath | null;
  listContentIndent: number;
  listQuoteDepth: number;
  lastClosedFenceLineStart: number;
}

function hasTrailingOddBackslash(text: string, end: number): boolean {
  let backslashes = 0;
  for (let i = end - 1; i >= 0 && text.charCodeAt(i) === 92; i--) backslashes++;
  return backslashes % 2 === 1;
}

function hasTrailingPartialDoubleDollarCloser(text: string, start: number, end: number): boolean {
  if (end <= start || text.charCodeAt(end - 1) !== 36) return false;
  if (end - start >= 2 && text.charCodeAt(end - 2) === 36) return false;
  return !hasTrailingOddBackslash(text, end - 1);
}

function findSameLineBracketClose(text: string, from: number, limit: number): number {
  let j = from;
  while (j < limit) {
    const bs = text.indexOf("\\", j);
    if (bs === -1 || bs >= limit) return -1;
    if (bs + 1 < limit && text.charCodeAt(bs + 1) === 93) return bs + 2;
    j = bs + 2;
  }
  return -1;
}

function findSameLineDoubleDollarClose(text: string, from: number, limit: number): number {
  let j = from;
  while (j < limit) {
    const nextDollar = text.indexOf("$", j);
    if (nextDollar === -1 || nextDollar >= limit) return -1;
    const nextBs = text.indexOf("\\", j);
    if (nextBs !== -1 && nextBs < nextDollar) {
      j = nextBs + 2;
      continue;
    }
    if (nextDollar + 1 < limit && text.charCodeAt(nextDollar + 1) === 36) {
      let closeEnd = nextDollar;
      while (closeEnd < limit && text.charCodeAt(closeEnd) === 36) closeEnd++;
      if (closeEnd - nextDollar === 2) return closeEnd;
      j = closeEnd;
      continue;
    }
    j = nextDollar + 1;
  }
  return -1;
}

function openDisplayMathFromLine(
  kind: "$$" | "\\[",
  text: string,
  from: number,
  openIndex: number,
  restStart: number,
  limit: number,
  lineStart: number,
  quoteDepth: number,
  isTrailingPartialLine: boolean,
): OpenDisplayMath {
  const withholdFrom = isBlankRange(text, from, openIndex) ? lineStart : openIndex;
  const effectiveEnd =
    kind === "\\[" && isTrailingPartialLine && hasTrailingOddBackslash(text, limit)
      ? limit - 1
      : limit;
  return {
    kind,
    withholdFrom,
    quoteDepth,
    hasContent: !isBlankRange(text, restStart, effectiveEnd),
  };
}

function indexOfInRange(text: string, ch: string, from: number, limit: number): number {
  const idx = text.indexOf(ch, from);
  return idx === -1 || idx >= limit ? -1 : idx;
}

function minTriggerIndex(a: number, b: number, c: number, limit: number): number {
  let k = limit;
  if (a !== -1 && a < k) k = a;
  if (b !== -1 && b < k) k = b;
  if (c !== -1 && c < k) k = c;
  return k;
}

function scanDisplayMathTrigger(
  text: string,
  from: number,
  k: number,
  limit: number,
  lineStart: number,
  quoteDepth: number,
  isTrailingPartialLine: boolean,
  state: FenceStepState,
): number {
  const code = text.charCodeAt(k);
  if (code === 92) {
    if (k + 1 < limit && text.charCodeAt(k + 1) === 91) {
      const closeEnd = findSameLineBracketClose(text, k + 2, limit);
      if (closeEnd !== -1) return closeEnd;
      state.openDisplayMath = openDisplayMathFromLine(
        "\\[",
        text,
        from,
        k,
        k + 2,
        limit,
        lineStart,
        quoteDepth,
        isTrailingPartialLine,
      );
      return -1;
    }
    return k + (k + 1 < limit && isAsciiPunctuation(text[k + 1]) ? 2 : 1);
  }
  if (code === 96) {
    let runEnd = k;
    while (runEnd < limit && text.charCodeAt(runEnd) === 96) runEnd++;
    const closePos = findMatchingBacktickRun(
      text.slice(lineStart, limit),
      runEnd - lineStart,
      runEnd - k,
    );
    return closePos !== -1 ? lineStart + closePos + (runEnd - k) : runEnd;
  }
  let runEnd = k;
  while (runEnd < limit && text.charCodeAt(runEnd) === 36) runEnd++;
  if (runEnd - k !== 2) return runEnd;
  const closeEnd = findSameLineDoubleDollarClose(text, runEnd, limit);
  if (closeEnd !== -1) return closeEnd;
  state.openDisplayMath = openDisplayMathFromLine(
    "$$",
    text,
    from,
    k,
    runEnd,
    limit,
    lineStart,
    quoteDepth,
    isTrailingPartialLine,
  );
  return -1;
}

function scanLineForDisplayMath(
  text: string,
  from: number,
  limit: number,
  lineStart: number,
  quoteDepth: number,
  isTrailingPartialLine: boolean,
  state: FenceStepState,
): void {
  if (from >= limit) return;
  let nextBs = indexOfInRange(text, "\\", from, limit);
  let nextTick = indexOfInRange(text, "`", from, limit);
  let nextDollar = indexOfInRange(text, "$", from, limit);

  while (nextBs !== -1 || nextTick !== -1 || nextDollar !== -1) {
    const k = minTriggerIndex(nextBs, nextTick, nextDollar, limit);
    const nextK = scanDisplayMathTrigger(
      text,
      from,
      k,
      limit,
      lineStart,
      quoteDepth,
      isTrailingPartialLine,
      state,
    );
    if (nextK === -1 || nextK >= limit) return;
    if (nextBs !== -1 && nextBs < nextK) nextBs = indexOfInRange(text, "\\", nextK, limit);
    if (nextTick !== -1 && nextTick < nextK) nextTick = indexOfInRange(text, "`", nextK, limit);
    if (nextDollar !== -1 && nextDollar < nextK) {
      nextDollar = indexOfInRange(text, "$", nextK, limit);
    }
  }
}

function stepOpenDisplayMathLine(
  text: string,
  offset: number,
  limit: number,
  lineStart: number,
  quoteDepth: number,
  isTrailingPartialLine: boolean,
  state: FenceStepState,
): boolean {
  const open = state.openDisplayMath!;
  if (quoteDepth < open.quoteDepth) {
    state.openDisplayMath = null;
    return false;
  }
  const closeEnd =
    open.kind === "$$"
      ? findSameLineDoubleDollarClose(text, offset, limit)
      : findSameLineBracketClose(text, offset, limit);
  if (closeEnd !== -1) {
    state.openDisplayMath = null;
    state.lastClosedFenceLineStart = lineStart;
    scanLineForDisplayMath(
      text,
      closeEnd,
      limit,
      lineStart,
      quoteDepth,
      isTrailingPartialLine,
      state,
    );
    return true;
  }
  let effectiveEnd = limit;
  if (isTrailingPartialLine) {
    if (open.kind === "$$" && hasTrailingPartialDoubleDollarCloser(text, offset, limit)) {
      effectiveEnd = limit - 1;
    } else if (open.kind === "\\[" && hasTrailingOddBackslash(text, limit)) {
      effectiveEnd = limit - 1;
    }
  }
  if (!isBlankRange(text, offset, effectiveEnd)) open.hasContent = true;
  return true;
}

function stepFenceLine(
  source: string,
  lineStart: number,
  limit: number,
  isTrailingPartialLine: boolean,
  state: FenceStepState,
): void {
  const { quoteDepth, offset } = stripBlockquotesAt(source, lineStart, limit);

  if (state.openFence !== null) {
    if (
      checkFenceContainerExit(
        source,
        lineStart,
        limit,
        state.openFence.quoteDepth,
        state.openFence.listMinIndent,
      ).exited
    ) {
      // Leaving the blockquote or enclosing list closes any fence opened inside it.
      state.lastClosedFenceLineStart = state.openFence.lastLineStart;
      state.openFence = null;
    } else if (
      isClosingFenceAt(
        source,
        offset,
        limit,
        state.openFence.maxCloseIndent,
        state.openFence.char,
        state.openFence.length,
      )
    ) {
      state.lastClosedFenceLineStart = lineStart;
      state.openFence = null;
      return;
    } else {
      state.openFence.lastLineStart = lineStart;
      const partialCloser =
        isTrailingPartialLine &&
        quoteDepth === state.openFence.quoteDepth &&
        isPartialClosingFenceAt(
          source,
          offset,
          limit,
          state.openFence.maxCloseIndent,
          state.openFence.char,
          state.openFence.length,
        );
      if (!partialCloser && !isBlankRange(source, offset, limit)) state.openFence.hasContent = true;
      return;
    }
  }

  if (
    state.openDisplayMath !== null &&
    stepOpenDisplayMathLine(
      source,
      offset,
      limit,
      lineStart,
      quoteDepth,
      isTrailingPartialLine,
      state,
    )
  ) {
    return;
  }

  if (isBlankRange(source, offset, limit)) {
    if (quoteDepth < state.listQuoteDepth) {
      state.listContentIndent = 0;
      state.listQuoteDepth = quoteDepth;
    }
    return;
  }

  if (quoteDepth < state.listQuoteDepth) {
    state.listContentIndent = 0;
    state.listQuoteDepth = quoteDepth;
  }

  let cursor = offset;
  let lineIndentBase = quoteDepth === state.listQuoteDepth ? state.listContentIndent : 0;
  const { spaces: firstSpaces } = measureIndentAt(source, cursor, limit);
  if (quoteDepth === state.listQuoteDepth && firstSpaces < state.listContentIndent) {
    state.listContentIndent = 0;
    lineIndentBase = 0;
  }
  let peeledList = false;
  let marker = matchListMarkerAt(source, cursor, limit, lineIndentBase + 3);
  while (marker) {
    const markerBase = cursor === offset ? 0 : lineIndentBase;
    const totalIndent = markerBase + marker.contentIndent;
    state.listContentIndent = totalIndent;
    state.listQuoteDepth = quoteDepth;
    lineIndentBase = totalIndent;
    cursor = marker.markerEnd;
    peeledList = true;
    marker = matchListMarkerAt(source, cursor, limit, 3);
  }

  const opener = parseFenceOpenerAt(source, cursor, limit, peeledList ? 3 : lineIndentBase + 3);
  if (opener) {
    state.openFence = {
      char: opener.char,
      length: opener.length,
      lineStart,
      lastLineStart: lineStart,
      quoteDepth,
      maxCloseIndent: lineIndentBase + 3,
      listMinIndent: lineIndentBase,
      hasContent: false,
    };
    return;
  }

  scanLineForDisplayMath(
    source,
    offset,
    limit,
    lineStart,
    quoteDepth,
    isTrailingPartialLine,
    state,
  );
}

function advanceFenceRange(source: string, from: number, to: number, state: FenceStepState): void {
  const crPos = source.indexOf("\r", from);
  const hasCr = crPos !== -1 && crPos < to;
  let start = from;
  if (!hasCr) {
    while (start < to) {
      const nl = source.indexOf("\n", start);
      if (nl === -1 || nl >= to) {
        stepFenceLine(source, start, to, false, state);
        return;
      }
      stepFenceLine(source, start, nl, false, state);
      start = nl + 1;
    }
    return;
  }
  for (let i = from; i < to; i++) {
    const ch = source.charCodeAt(i);
    if (ch === 10 || ch === 13) {
      const contentEnd = i;
      if (ch === 13 && i + 1 < to && source.charCodeAt(i + 1) === 10) i++;
      stepFenceLine(source, start, contentEnd, false, state);
      start = i + 1;
    }
  }
  if (start < to) {
    stepFenceLine(source, start, to, false, state);
  }
}

function cloneOpenFence(fence: OpenFence | null): OpenFence | null {
  return fence ? { ...fence } : null;
}

function cloneOpenDisplayMath(math: OpenDisplayMath | null): OpenDisplayMath | null {
  return math ? { ...math } : null;
}

/**
 * Incrementally advance fence and display-math tracking across completed lines so steady-state
 * streaming frames within a line scan 0 prior lines, and each newline scans 1 line.
 */
function resolveFenceState(
  source: string,
  checkpoint: FenceScanCheckpoint | null,
): {
  openFence: OpenFence | null;
  openDisplayMath: OpenDisplayMath | null;
  lastClosedFenceLineStart: number;
} {
  const completedEnd = lastCompletedLineEnd(source);
  const state: FenceStepState = {
    openFence: null,
    openDisplayMath: null,
    listContentIndent: 0,
    listQuoteDepth: 0,
    lastClosedFenceLineStart: -1,
  };

  let scanFrom = 0;
  const matchedPrefix =
    checkpoint !== null &&
    completedEnd >= checkpoint.scannedPrefix.length &&
    source.startsWith(checkpoint.scannedPrefix);
  if (matchedPrefix && checkpoint) {
    state.openFence = cloneOpenFence(checkpoint.openFence);
    state.openDisplayMath = cloneOpenDisplayMath(checkpoint.openDisplayMath);
    state.listContentIndent = checkpoint.listContentIndent;
    state.listQuoteDepth = checkpoint.listQuoteDepth;
    state.lastClosedFenceLineStart = checkpoint.lastClosedFenceLineStart;
    scanFrom = checkpoint.scannedPrefix.length;
  }

  if (completedEnd > scanFrom) {
    advanceFenceRange(source, scanFrom, completedEnd, state);
  }

  if (checkpoint && (!matchedPrefix || completedEnd !== checkpoint.scannedPrefix.length)) {
    checkpoint.scannedPrefix = source.slice(0, completedEnd);
    checkpoint.openFence = cloneOpenFence(state.openFence);
    checkpoint.openDisplayMath = cloneOpenDisplayMath(state.openDisplayMath);
    checkpoint.listContentIndent = state.listContentIndent;
    checkpoint.listQuoteDepth = state.listQuoteDepth;
    checkpoint.lastClosedFenceLineStart = state.lastClosedFenceLineStart;
  }

  if (completedEnd < source.length) {
    stepFenceLine(source, completedEnd, source.length, true, state);
  }

  return {
    openFence: state.openFence,
    openDisplayMath: state.openDisplayMath,
    lastClosedFenceLineStart: state.lastClosedFenceLineStart,
  };
}

/** Whether the source stops inside a code fence that has not closed. */
export function endsInOpenFence(source: string): boolean {
  // Most streaming text is prose, which needs no line by line scan.
  if (!source.includes("```") && !source.includes("~~~")) return false;
  return resolveFenceState(source, null).openFence !== null;
}

function splitTableCells(row: string): { cells: string[]; endsWithUnescapedPipe: boolean } {
  const trimmed = row.trim();
  const len = trimmed.length;
  const cells: string[] = [];
  let i = 0;
  let endsWithUnescapedPipe = false;

  if (len > 0 && trimmed.charCodeAt(0) === 124) {
    if (len === 1) {
      return { cells, endsWithUnescapedPipe: true };
    }
    i = 1;
  }

  let cellStart = i;
  let escaped = false;
  for (; i < len; i++) {
    const code = trimmed.charCodeAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (code === 92) {
      escaped = true;
      continue;
    }
    if (code === 124) {
      cells.push(trimmed.slice(cellStart, i));
      cellStart = i + 1;
      if (i === len - 1) endsWithUnescapedPipe = true;
    }
  }
  if (!endsWithUnescapedPipe) {
    cells.push(trimmed.slice(cellStart));
  }
  return { cells, endsWithUnescapedPipe };
}

function isTableSeparatorCell(cell: string): boolean {
  return /^[ \t]*:?-{1,}:?[ \t]*$/.test(cell);
}

function isPotentialTableSeparator(rest: string): boolean {
  return /^[ \t|:-]+$/.test(rest);
}

interface TrailingTableScan {
  count: number;
  firstStart: number;
  firstContentEnd: number;
  firstAfterQuotes: number;
  secondStart: number;
  secondContentEnd: number;
  secondAfterQuotes: number;
}

/** Collect contiguous trailing `|`-prefixed lines in the same quote container in O(table rows) without per-row slicing. */
function collectTrailingTableLines(
  source: string,
  quoteDepth: number,
  last: LineSlice,
  lastAfterQuotes: number,
): TrailingTableScan {
  let count = 1;
  let firstStart = last.start;
  let firstContentEnd = last.contentEnd;
  let firstAfterQuotes = lastAfterQuotes;
  let secondStart = -1;
  let secondContentEnd = -1;
  let secondAfterQuotes = -1;

  let cursor = last.start;
  while (cursor > 0) {
    let contentEnd = cursor;
    if (source.charCodeAt(contentEnd - 1) === 10) {
      contentEnd--;
      if (contentEnd > 0 && source.charCodeAt(contentEnd - 1) === 13) contentEnd--;
    } else if (source.charCodeAt(contentEnd - 1) === 13) {
      contentEnd--;
    }
    const prevLf = source.lastIndexOf("\n", contentEnd - 1);
    const prevCr = lastCrInRange(source, prevLf + 1, contentEnd);
    const start = Math.max(prevLf, prevCr) + 1;

    let afterQuotes: number;
    if (quoteDepth === 0 && start < contentEnd && source.charCodeAt(start) === 124) {
      afterQuotes = start;
    } else {
      const q = stripBlockquotesAt(source, start, contentEnd);
      if (q.quoteDepth !== quoteDepth) break;
      const { spaces, offset } = measureIndentAt(source, q.offset, contentEnd);
      if (spaces > 3 || offset >= contentEnd || source.charCodeAt(offset) !== 124) break;
      afterQuotes = q.offset;
    }

    secondStart = firstStart;
    secondContentEnd = firstContentEnd;
    secondAfterQuotes = firstAfterQuotes;
    firstStart = start;
    firstContentEnd = contentEnd;
    firstAfterQuotes = afterQuotes;
    count++;
    cursor = start;
  }

  return {
    count,
    firstStart,
    firstContentEnd,
    firstAfterQuotes,
    secondStart,
    secondContentEnd,
    secondAfterQuotes,
  };
}

function isValidTableSeparator(
  headerCellsCount: number,
  sepRest: string,
): { valid: boolean; endsWithUnescapedPipe: boolean } {
  if (headerCellsCount === 0 || !isPotentialTableSeparator(sepRest)) {
    return { valid: false, endsWithUnescapedPipe: false };
  }
  const sep = splitTableCells(sepRest);
  return {
    valid: sep.cells.length >= headerCellsCount && sep.cells.every(isTableSeparatorCell),
    endsWithUnescapedPipe: sep.endsWithUnescapedPipe,
  };
}

/**
 * Stabilize a trailing GFM table so raw pipe rows never flash as a paragraph
 * before the separator confirms the table, and incomplete body rows wait until complete.
 */
function stabilizeTrailingTable(source: string, endsWithNewline: boolean): string | null {
  const last = prevLineSlice(source, source.length);
  if (!last) return null;
  const lastQuote = stripBlockquotesAt(source, last.start, last.contentEnd);
  if (isBlankRange(source, lastQuote.offset, last.contentEnd)) return null;

  const { spaces: lastSpaces, offset: lastOffset } = measureIndentAt(
    source,
    lastQuote.offset,
    last.contentEnd,
  );
  if (lastSpaces > 3 || lastOffset >= last.contentEnd || source.charCodeAt(lastOffset) !== 124) {
    return null;
  }

  const table = collectTrailingTableLines(source, lastQuote.quoteDepth, last, lastQuote.offset);
  if (table.count === 1) return source.slice(0, table.firstStart);

  const sepRest = source.slice(table.secondAfterQuotes, table.secondContentEnd).trim();
  if (!isPotentialTableSeparator(sepRest)) return null;

  const headerRest = source.slice(table.firstAfterQuotes, table.firstContentEnd).trim();
  const header = splitTableCells(headerRest);
  const sep = isValidTableSeparator(header.cells.length, sepRest);
  if (table.count === 2) {
    const complete =
      sep.valid && (endsWithNewline || !header.endsWithUnescapedPipe || sep.endsWithUnescapedPipe);
    return complete ? source : source.slice(0, table.firstStart);
  }
  if (!sep.valid) return null;
  if (endsWithNewline) return source;

  const lastRowRest = source.slice(lastQuote.offset, last.contentEnd).trim();
  const lastRow = splitTableCells(lastRowRest);
  const lastRowComplete =
    header.endsWithUnescapedPipe &&
    lastRow.endsWithUnescapedPipe &&
    lastRow.cells.length >= header.cells.length;
  return lastRowComplete ? source : source.slice(0, last.start);
}

function isAdmonitionPrefix(rest: string): boolean {
  const trimmed = rest.trimEnd();
  if (trimmed === "[" || trimmed === "[!") return true;
  if (!trimmed.startsWith("[!")) return false;
  const inner = trimmed.slice(2);
  const closed = inner.endsWith("]");
  const name = (closed ? inner.slice(0, -1) : inner).toUpperCase();
  if (!/^[A-Z]*$/.test(name)) return false;
  if (closed) return ADMONITION_TYPES.some((type) => type === name);
  return ADMONITION_TYPES.some((type) => type.startsWith(name));
}

/** Withhold a blockquote that only contains an incomplete or body-less admonition header. */
function stripPendingAdmonition(source: string): string | null {
  const last = prevLineSlice(source, source.length);
  if (!last) return null;
  const lastText = lineText(source, last);
  const lastQ = stripBlockquotes(lastText);
  if (lastQ.quoteDepth === 0) return null;

  // Walk backwards over empty trailing quote lines until the first non-empty line in the quote.
  let firstLine = last;
  let cursor = last.start;
  let hasNonBlankTrailing = !isBlankRest(lastText, lastQ.offset);
  while (cursor > 0) {
    const prev = prevLineSlice(source, cursor);
    if (!prev) break;
    const text = lineText(source, prev);
    const q = stripBlockquotes(text);
    if (q.quoteDepth < lastQ.quoteDepth) break;
    if (!isBlankRest(text, q.offset)) {
      // More than one non-blank line in the quote means body text already arrived.
      if (hasNonBlankTrailing) return null;
      hasNonBlankTrailing = true;
    }
    firstLine = prev;
    cursor = prev.start;
  }

  const firstText = lineText(source, firstLine);
  const firstQ = stripBlockquotes(firstText);
  const firstRest = firstText.slice(firstQ.offset).trimStart();
  return isAdmonitionPrefix(firstRest) ? source.slice(0, firstLine.start) : null;
}

function isParagraphLineForSetext(
  source: string,
  line: LineSlice,
  expectedQuoteDepth: number,
  lastClosedFenceLineStart: number,
): boolean {
  if (line.start === lastClosedFenceLineStart) return false;
  const text = lineText(source, line);
  const q = stripBlockquotes(text);
  if (q.quoteDepth !== expectedQuoteDepth) return false;
  const rest = text.slice(q.offset);
  if (isBlankRest(rest, 0)) return false;
  const { spaces, offset } = measureIndent(rest, 0);
  if (spaces > 3) return false;
  const trimmed = rest.slice(offset);
  if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) return false;
  if (/^(?:([-*_])(?:[ \t]*\1){2,})[ \t]*$/.test(trimmed)) return false;
  return true;
}

function peelListMarkersAt(
  source: string,
  from: number,
  limit: number,
): {
  cursor: number;
  peeledList: boolean;
  lastListChar: string;
} {
  let cursor = from;
  let peeledList = false;
  let lastListChar = "";
  let marker = matchListMarkerAt(source, cursor, limit, Number.POSITIVE_INFINITY);
  while (marker) {
    lastListChar = marker.markerChar;
    peeledList = true;
    cursor = marker.markerEnd;
    marker = matchListMarkerAt(source, cursor, limit, Number.POSITIVE_INFINITY);
  }
  return { cursor, peeledList, lastListChar };
}

function peelListMarkers(
  text: string,
  from: number,
): {
  cursor: number;
  peeledList: boolean;
  lastListChar: string;
} {
  return peelListMarkersAt(text, from, text.length);
}

function isThematicBreakAt(source: string, from: number, limit: number): boolean {
  if (from >= limit) return false;
  const marker = source.charCodeAt(from);
  if (marker !== 45 && marker !== 42 && marker !== 95) return false;
  let count = 0;
  for (let i = from; i < limit; i++) {
    const c = source.charCodeAt(i);
    if (c === marker) {
      count++;
    } else if (c !== 32 && c !== 9) {
      return false;
    }
  }
  return count >= 3;
}

function isIncompleteBlockMarker(rest: string): boolean {
  const { spaces, offset } = measureIndent(rest, 0);
  const trimmed = rest.slice(offset);
  if (trimmed.length === 0) return false;
  if (/^[-*+][ \t]*$/.test(trimmed) || /^\d{1,4}(?:[.)][ \t]*)?$/.test(trimmed)) return true;
  if (spaces > 3) return false;
  return (
    /^#{1,6}[ \t]*$/.test(trimmed) ||
    /^(?:`{1,2}|~{1,2})$/.test(trimmed) ||
    /^(?:([-*_])(?:[ \t]*\1){1,2}|\*{3,}|_{3,})[ \t]*$/.test(trimmed)
  );
}

function isIncompleteTaskPrefix(peeledList: boolean, lastListChar: string, rest: string): boolean {
  if (!peeledList) return false;
  if (lastListChar !== "-" && lastListChar !== "*" && lastListChar !== "+") return false;
  return /^\[(?:[ xX](?:\][ \t]*)?)?$/.test(rest);
}

/** Withhold trailing incomplete block-start syntax in O(last 2 lines). */
function stripTrailingIncompleteBlockPrefix(
  source: string,
  lastClosedFenceLineStart: number,
): string {
  const last = prevLineSlice(source, source.length);
  if (!last) return source;

  const endsWithNewline = sourceEndsWithNewline(source);
  const lastText = lineText(source, last);
  const lastQ = stripBlockquotes(lastText);
  const prev = prevLineSlice(source, last.start);
  const prevQuoteDepth = prev ? stripBlockquotes(lineText(source, prev)).quoteDepth : 0;

  if (lastQ.quoteDepth > prevQuoteDepth && isBlankRest(lastText, lastQ.offset)) {
    return source.slice(0, last.start);
  }
  if (endsWithNewline) return source;

  const afterQuotes = lastText.slice(lastQ.offset);
  const { spaces: afterQuoteSpaces, offset: trimmedOffset } = measureIndent(afterQuotes, 0);
  const trimmed = afterQuotes.slice(trimmedOffset);

  const isSetextCandidate =
    prev !== null &&
    afterQuoteSpaces <= 3 &&
    /^(?:-+|=+)[ \t]*$/.test(trimmed) &&
    isParagraphLineForSetext(source, prev, lastQ.quoteDepth, lastClosedFenceLineStart);
  if (isSetextCandidate || (afterQuoteSpaces <= 3 && /^\[[^\]\n]+\]:[^\n]*$/.test(trimmed))) {
    return source.slice(0, last.start);
  }

  const { cursor, peeledList, lastListChar } = peelListMarkers(lastText, lastQ.offset);
  const rest = lastText.slice(cursor);
  if (
    (peeledList && isBlankRest(rest, 0)) ||
    isIncompleteTaskPrefix(peeledList, lastListChar, rest) ||
    isIncompleteBlockMarker(rest)
  ) {
    return source.slice(0, last.start);
  }

  return source;
}

// --- Stage 2: Inline stabilization on the trailing active block ---

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === undefined || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isUnicodePunctuation(ch: string | undefined): boolean {
  if (!ch) return false;
  if (isAsciiPunctuation(ch)) return true;
  return /[\p{P}\p{S}]/u.test(ch);
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f
  );
}

function matchAtxHeadingContentStart(source: string, offset: number, limit: number): number {
  let hashEnd = offset;
  while (hashEnd < limit && source.charCodeAt(hashEnd) === 35 && hashEnd - offset < 7) {
    hashEnd++;
  }
  const hashCount = hashEnd - offset;
  if (hashCount < 1 || hashCount > 6 || hashEnd >= limit) return -1;
  let wsEnd = hashEnd;
  while (wsEnd < limit && (source.charCodeAt(wsEnd) === 32 || source.charCodeAt(wsEnd) === 9)) {
    wsEnd++;
  }
  return wsEnd > hashEnd ? wsEnd : -1;
}

function skipTaskMarkerAt(source: string, from: number, limit: number): number {
  if (from + 3 >= limit || source.charCodeAt(from) !== 91 || source.charCodeAt(from + 2) !== 93) {
    return from;
  }
  const mid = source.charCodeAt(from + 1);
  if (mid !== 32 && mid !== 120 && mid !== 88) return from;
  let wsEnd = from + 3;
  while (wsEnd < limit && (source.charCodeAt(wsEnd) === 32 || source.charCodeAt(wsEnd) === 9)) {
    wsEnd++;
  }
  return wsEnd > from + 3 ? wsEnd : from;
}

function isListMarkerStartCode(code: number): boolean {
  return code === 45 || code === 42 || code === 43 || (code >= 48 && code <= 57);
}

function recordLineContentStart(
  map: Map<number, number> | null,
  lineStart: number,
  contentOffset: number,
): Map<number, number> | null {
  if (contentOffset === lineStart) return map;
  const target = map ?? new Map<number, number>();
  target.set(lineStart, contentOffset);
  return target;
}

/** Find the start offset of the current inline block by walking backwards in O(current block). */
function findActiveInlineBlockStart(
  source: string,
  lastClosedFenceLineStart: number,
): { blockStart: number; lineContentStarts: Map<number, number> | null } {
  let lineContentStarts: Map<number, number> | null = null;
  const last = prevLineSlice(source, source.length);
  if (!last) return { blockStart: 0, lineContentStarts };

  const lastQ = stripBlockquotesAt(source, last.start, last.contentEnd);
  const lastQuoteDepth = lastQ.quoteDepth;
  let blockStart = source.length;
  let cursor = source.length;
  let isLast = true;

  while (cursor > 0) {
    const line = isLast ? last : prevLineSlice(source, cursor);
    if (!line || line.start === lastClosedFenceLineStart) break;

    const q = isLast ? lastQ : stripBlockquotesAt(source, line.start, line.contentEnd);
    if (q.quoteDepth !== lastQuoteDepth || isBlankRange(source, q.offset, line.contentEnd)) break;

    const { spaces, offset } = measureIndentAt(source, q.offset, line.contentEnd);
    const firstCode = source.charCodeAt(offset);

    if (spaces <= 3 && firstCode === 35) {
      const headingStart = matchAtxHeadingContentStart(source, offset, line.contentEnd);
      if (headingStart !== -1) {
        if (!isLast) break;
        lineContentStarts = recordLineContentStart(lineContentStarts, line.start, headingStart);
        return { blockStart: headingStart, lineContentStarts };
      }
    } else if (
      spaces <= 3 &&
      (firstCode === 124 || isThematicBreakAt(source, offset, line.contentEnd))
    ) {
      break;
    }

    if (isListMarkerStartCode(firstCode)) {
      const { cursor: afterList, peeledList } = peelListMarkersAt(
        source,
        q.offset,
        line.contentEnd,
      );
      if (peeledList) {
        const contentOffset = skipTaskMarkerAt(source, afterList, line.contentEnd);
        lineContentStarts = recordLineContentStart(lineContentStarts, line.start, contentOffset);
        return { blockStart: contentOffset, lineContentStarts };
      }
    }

    const contentOffset = q.offset;
    lineContentStarts = recordLineContentStart(lineContentStarts, line.start, contentOffset);
    blockStart = contentOffset;
    cursor = line.start;
    isLast = false;
  }

  return { blockStart, lineContentStarts };
}

function findMatchingBacktickRun(source: string, from: number, length: number): number {
  let i = from;
  while (i < source.length) {
    if (source[i] === "`") {
      let end = i;
      while (end < source.length && source[end] === "`") end++;
      if (end - i === length) return i;
      i = end;
    } else {
      i++;
    }
  }
  return -1;
}

function findMatchingBracket(source: string, openPos: number): number {
  let depth = 1;
  for (let i = openPos + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      let runEnd = i;
      while (runEnd < source.length && source[runEnd] === "`") runEnd++;
      const runLen = runEnd - i;
      const closeCode = findMatchingBacktickRun(source, runEnd, runLen);
      if (closeCode === -1) return -1;
      i = closeCode + runLen - 1;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingDestinationParen(source: string, openPos: number): number {
  let depth = 0;
  let quote = "";
  for (let i = openPos; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "<") {
      quote = ">";
    } else if ((ch === '"' || ch === "'") && i > openPos && isWhitespaceChar(source[i - 1])) {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const COMPLETE_HTML_TAG_RE =
  /<(?:[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*|\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?)>/y;

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isHtmlTagNameCharCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 45
  );
}

function isHtmlTagBoundaryCharAt(source: string, index: number): boolean {
  const code = source.charCodeAt(index);
  if (code === 10) return false;
  if (code === 47 || code === 32 || code === 9 || code === 13 || code === 11 || code === 12) {
    return true;
  }
  return code >= 128 && /\s/.test(source[index]);
}

function isKnownHtmlTagPrefixAt(source: string, i: number): boolean {
  const len = source.length;
  const next = source.charCodeAt(i + 1);
  if (next === 47 && i + 2 === len) return true;
  const closing = next === 47;
  const nameStart = i + 1 + (closing ? 1 : 0);
  if (nameStart >= len || !isAsciiLetterCode(source.charCodeAt(nameStart))) return false;

  let nameEnd = nameStart + 1;
  while (nameEnd < len && isHtmlTagNameCharCode(source.charCodeAt(nameEnd))) {
    nameEnd++;
  }
  if (nameEnd < len && !isHtmlTagBoundaryCharAt(source, nameEnd)) return false;

  const name = source.slice(nameStart, nameEnd).toLowerCase();
  if (KNOWN_HTML_TAGS.has(name)) {
    return source.indexOf("\n", nameEnd) === -1 && source.indexOf(">", nameEnd) === -1;
  }
  if (nameEnd === len && (closing || name.length >= 2)) {
    for (const tag of KNOWN_HTML_TAGS) {
      if (tag.startsWith(name)) return true;
    }
  }
  return false;
}

type InlineStackEntry =
  | {
      kind: "emph";
      char: "*" | "_" | "~";
      count: number;
      pos: number;
      contentStart: number;
    }
  | {
      kind: "link";
      image: boolean;
      pos: number;
      labelStart: number;
      labelEnd?: number;
      hasTailAfterBracket?: boolean;
    };

type EmphEntry = Extract<InlineStackEntry, { kind: "emph" }>;
type LinkEntry = Extract<InlineStackEntry, { kind: "link" }>;

interface InlineScanState {
  stack: InlineStackEntry[];
  openCode: { pos: number; length: number; contentStart: number } | null;
  openHtmlPos: number | null;
  openInlineMathPos: number | null;
  trailingBackslash: boolean;
}

interface DelimiterFlanking {
  canOpen: boolean;
  canClose: boolean;
  beforeSpace: boolean;
  beforePunct: boolean;
  charBefore: string | undefined;
}

function closeEmphasisBeforeTrailingWhitespace(output: string, closer: string): string {
  let split = output.length;
  while (split > 0) {
    const ch = output[split - 1];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      split--;
      continue;
    }
    if (ch === ">") {
      const lineStart = output.lastIndexOf("\n", split - 1) + 1;
      if (/^[ \t>]*$/.test(output.slice(lineStart, split))) {
        split = lineStart;
        continue;
      }
    }
    break;
  }
  return output.slice(0, split) + closer + output.slice(split);
}

function findMatchingEmphIndex(stack: readonly InlineStackEntry[], ch: "*" | "_" | "~"): number {
  for (let s = stack.length - 1; s >= 0; s--) {
    const entry = stack[s];
    if (entry.kind === "link") break;
    if (entry.char === ch) return s;
  }
  return -1;
}

function closeMatchingEmph(stack: InlineStackEntry[], ch: "*" | "_" | "~", runLen: number): number {
  let remaining = runLen;
  while (remaining > 0) {
    const matchIdx = findMatchingEmphIndex(stack, ch);
    if (matchIdx === -1) break;
    const opener = stack[matchIdx] as EmphEntry;
    if (ch === "~" && remaining < 2) break;
    const used = ch === "~" ? 2 : Math.min(remaining, opener.count);
    opener.count -= used;
    remaining -= used;
    if (opener.count === 0) stack.splice(matchIdx);
  }
  return remaining;
}

function scanHtmlToken(source: string, i: number, state: InlineScanState): number | null {
  const len = source.length;
  if (i + 1 >= len) return i + 1;

  const next = source.charCodeAt(i + 1);
  if (next === 33) {
    if (i + 3 < len && source.charCodeAt(i + 2) === 45 && source.charCodeAt(i + 3) === 45) {
      const closeComment = source.indexOf("-->", i + 4);
      if (closeComment !== -1) return closeComment + 3;
      state.openHtmlPos = i;
      return null;
    }
    if (i + 2 === len || (i + 3 === len && source.charCodeAt(i + 2) === 45)) {
      state.openHtmlPos = i;
      return null;
    }
    return i + 1;
  }

  if (next !== 47 && !isAsciiLetterCode(next)) {
    return i + 1;
  }

  COMPLETE_HTML_TAG_RE.lastIndex = i;
  if (COMPLETE_HTML_TAG_RE.test(source)) {
    return COMPLETE_HTML_TAG_RE.lastIndex;
  }

  if (isKnownHtmlTagPrefixAt(source, i)) {
    state.openHtmlPos = i;
    return null;
  }
  return i + 1;
}

function scanBracketToken(
  source: string,
  pos: number,
  image: boolean,
  blockStart: number,
  stack: InlineStackEntry[],
): number | null {
  const bracketPos = image ? pos + 1 : pos;
  const labelStart = bracketPos + 1;
  if (!image && isAsciiWordChar(pos > blockStart ? source[pos - 1] : undefined)) {
    return pos + 1;
  }

  const closeBracket = findMatchingBracket(source, bracketPos);
  if (closeBracket === -1) {
    stack.push({ kind: "link", image, pos, labelStart });
    return image ? null : labelStart;
  }
  if (closeBracket + 1 === source.length) {
    if (image || closeBracket > labelStart) {
      stack.push({ kind: "link", image, pos, labelStart, labelEnd: closeBracket });
    }
    return null;
  }

  const next = source[closeBracket + 1];
  if (next === "(" || next === "[") {
    const closeTail =
      next === "("
        ? findMatchingDestinationParen(source, closeBracket + 1)
        : findMatchingBracket(source, closeBracket + 1);
    if (closeTail !== -1) return closeTail + 1;
    stack.push({
      kind: "link",
      image,
      pos,
      labelStart,
      labelEnd: closeBracket,
      hasTailAfterBracket: true,
    });
    return null;
  }
  return labelStart;
}

function measureFlankingNeighbors(source: string, i: number, runEnd: number, blockStart: number) {
  const charBefore = i > blockStart ? source[i - 1] : undefined;
  const charAfter = runEnd < source.length ? source[runEnd] : undefined;
  const beforeSpace = isWhitespaceChar(charBefore);
  const afterSpace = isWhitespaceChar(charAfter);
  const beforePunct = !beforeSpace && isUnicodePunctuation(charBefore);
  const afterPunct = !afterSpace && isUnicodePunctuation(charAfter);
  return { charBefore, charAfter, beforeSpace, afterSpace, beforePunct, afterPunct };
}

function computeDelimiterFlanking(
  source: string,
  i: number,
  runEnd: number,
  blockStart: number,
  ch: "*" | "_" | "~",
): DelimiterFlanking {
  const runLen = runEnd - i;
  const { charBefore, charAfter, beforeSpace, afterSpace, beforePunct, afterPunct } =
    measureFlankingNeighbors(source, i, runEnd, blockStart);
  const leftFlanking = !afterSpace && (!afterPunct || beforeSpace || beforePunct);
  const rightFlanking = !beforeSpace && (!beforePunct || afterSpace || afterPunct);

  if (ch === "*") {
    const intrawordSingleStar =
      runLen === 1 && isAsciiWordChar(charBefore) && isAsciiWordChar(charAfter);
    return {
      canOpen: leftFlanking && !intrawordSingleStar,
      canClose: rightFlanking,
      beforeSpace,
      beforePunct,
      charBefore,
    };
  }
  if (ch === "_") {
    return {
      canOpen: leftFlanking && (!rightFlanking || beforePunct),
      canClose: rightFlanking && (!leftFlanking || afterPunct),
      beforeSpace,
      beforePunct,
      charBefore,
    };
  }
  return {
    canOpen: runLen === 2 && !afterSpace,
    canClose: runLen === 2 && !beforeSpace,
    beforeSpace,
    beforePunct,
    charBefore,
  };
}

function isValidOpenerRun(ch: "*" | "_" | "~", count: number): boolean {
  return ch === "~" ? count === 2 : count >= 1 && count <= 3;
}

function scanTrailingDelimiterRun(
  i: number,
  runEnd: number,
  ch: "*" | "_" | "~",
  flanking: DelimiterFlanking,
  stack: InlineStackEntry[],
): void {
  const runLen = runEnd - i;
  const { canClose, beforeSpace, beforePunct, charBefore } = flanking;
  const matchIdx = findMatchingEmphIndex(stack, ch);
  if (matchIdx !== -1 && !beforeSpace) {
    const opener = stack[matchIdx] as EmphEntry;
    if (runLen < opener.count && (ch !== "_" || !isAsciiWordChar(charBefore))) {
      return;
    }
    if (runLen >= opener.count && canClose) {
      const remaining = closeMatchingEmph(stack, ch, runLen);
      if (isValidOpenerRun(ch, remaining) && (ch !== "_" || beforeSpace || beforePunct)) {
        stack.push({
          kind: "emph",
          char: ch,
          count: remaining,
          pos: runEnd - remaining,
          contentStart: runEnd,
        });
      }
      return;
    }
  }
  if (isValidOpenerRun(ch, runLen) && (beforeSpace || beforePunct)) {
    stack.push({ kind: "emph", char: ch, count: runLen, pos: i, contentStart: runEnd });
  }
}

function scanDelimiterRun(
  source: string,
  i: number,
  blockStart: number,
  ch: "*" | "_" | "~",
  stack: InlineStackEntry[],
): number | null {
  let runEnd = i;
  while (runEnd < source.length && source[runEnd] === ch) runEnd++;
  const runLen = runEnd - i;
  const flanking = computeDelimiterFlanking(source, i, runEnd, blockStart, ch);

  if (runEnd === source.length) {
    scanTrailingDelimiterRun(i, runEnd, ch, flanking, stack);
    return null;
  }

  const remaining = flanking.canClose ? closeMatchingEmph(stack, ch, runLen) : runLen;
  if (flanking.canOpen && isValidOpenerRun(ch, remaining)) {
    stack.push({
      kind: "emph",
      char: ch,
      count: remaining,
      pos: i + (runLen - remaining),
      contentStart: runEnd,
    });
  }
  return runEnd;
}

function unwindLinkEntry(
  output: string,
  entry: LinkEntry,
): { output: string; hasSyntheticCloser: boolean } {
  if (entry.image) {
    return { output: output.slice(0, entry.pos), hasSyntheticCloser: false };
  }
  if (entry.labelEnd !== undefined) {
    const label = output.slice(entry.labelStart, entry.labelEnd);
    if (label.trim().length === 0) {
      return {
        output: entry.hasTailAfterBracket ? output.slice(0, entry.pos) : output,
        hasSyntheticCloser: false,
      };
    }
    return {
      output: `${output.slice(0, entry.labelEnd)}](${PENDING_MARKDOWN_LINK})`,
      hasSyntheticCloser: true,
    };
  }
  if (output.slice(entry.labelStart).trim().length === 0) {
    return { output: output.slice(0, entry.pos), hasSyntheticCloser: false };
  }
  return { output: `${output}](${PENDING_MARKDOWN_LINK})`, hasSyntheticCloser: true };
}

function stripPartialEmphCloser(output: string, entry: EmphEntry): string {
  let partialCloseLen = 0;
  while (
    partialCloseLen < entry.count &&
    output.length - 1 - partialCloseLen >= entry.contentStart &&
    output[output.length - 1 - partialCloseLen] === entry.char
  ) {
    partialCloseLen++;
  }
  if (
    partialCloseLen === 0 ||
    partialCloseLen >= entry.count ||
    isWhitespaceChar(output[output.length - 1 - partialCloseLen]) ||
    output[output.length - 1 - partialCloseLen] === "\\"
  ) {
    return output;
  }
  return output.slice(0, -partialCloseLen);
}

function unwindInlineState(source: string, state: InlineScanState): string {
  let output = source;
  const { openCode, openHtmlPos, openInlineMathPos, trailingBackslash, stack } = state;

  if (openCode) {
    let codeContent = output.slice(openCode.contentStart);
    const partialClose = /`+$/.exec(codeContent);
    if (partialClose && partialClose[0].length < openCode.length) {
      codeContent = codeContent.slice(0, -partialClose[0].length);
    }
    output =
      codeContent.trim().length === 0
        ? output.slice(0, openCode.pos)
        : output.slice(0, openCode.contentStart) + codeContent + "`".repeat(openCode.length);
  } else if (openHtmlPos !== null) {
    output = output.slice(0, openHtmlPos);
  } else if (openInlineMathPos !== null) {
    output = output.slice(0, openInlineMathPos);
  } else if (trailingBackslash) {
    output = output.slice(0, -1);
  }

  let hasSyntheticCloser = openCode !== null && output.length > source.length;
  for (let s = stack.length - 1; s >= 0; s--) {
    const entry = stack[s];
    if (entry.kind === "link") {
      ({ output, hasSyntheticCloser } = unwindLinkEntry(output, entry));
      continue;
    }
    if (
      output.length <= entry.contentStart ||
      output.slice(entry.contentStart).trim().length === 0
    ) {
      output = output.slice(0, entry.pos);
      hasSyntheticCloser = false;
      continue;
    }
    if (!hasSyntheticCloser) {
      output = stripPartialEmphCloser(output, entry);
      if (output.slice(entry.contentStart).trim().length === 0) {
        output = output.slice(0, entry.pos);
        continue;
      }
    }
    output = closeEmphasisBeforeTrailingWhitespace(output, entry.char.repeat(entry.count));
    hasSyntheticCloser = true;
  }

  return output;
}

function scanBacktickToken(source: string, i: number, state: InlineScanState): number | null {
  let runEnd = i;
  while (runEnd < source.length && source[runEnd] === "`") runEnd++;
  const runLen = runEnd - i;
  const closePos = findMatchingBacktickRun(source, runEnd, runLen);
  if (closePos !== -1) return closePos + runLen;
  state.openCode = { pos: i, length: runLen, contentStart: runEnd };
  return null;
}

function isOnTrailingLine(source: string, from: number): boolean {
  return source.indexOf("\n", from) === -1 && source.indexOf("\r", from) === -1;
}

function scanInlineBackslashToken(
  source: string,
  i: number,
  state: InlineScanState,
): number | null {
  if (source[i + 1] === "(") {
    const closedParen = matchClosedParenMath(source, i);
    if (closedParen !== -1) return closedParen;
    if (isOnTrailingLine(source, i + 2)) {
      if (i + 2 === source.length) state.openInlineMathPos = i;
      return null;
    }
  }
  if (source[i + 1] === "[") {
    const closedBracket = matchClosedBracketMath(source, i);
    if (closedBracket !== -1) return closedBracket;
  }
  if (i + 1 === source.length) {
    state.trailingBackslash = true;
    return null;
  }
  return i + (isAsciiPunctuation(source[i + 1]) ? 2 : 1);
}

function scanInlineDollarToken(source: string, i: number, state: InlineScanState): number | null {
  if (source[i + 1] === "$") {
    const closedDisplay = matchClosedDollarDisplayMath(source, i);
    if (closedDisplay !== -1) return closedDisplay;
    let runEnd = i;
    while (runEnd < source.length && source[runEnd] === "$") runEnd++;
    return runEnd;
  }
  const closedInline = matchClosedInlineMath(source, i);
  if (closedInline !== -1) return closedInline;
  if (isOnTrailingLine(source, i + 1)) {
    const charBefore = i > 0 ? source[i - 1] : undefined;
    const validOpenerFlank = charBefore !== "\\" && charBefore !== "$" && !isAsciiAlnum(charBefore);
    if (i + 1 === source.length && validOpenerFlank) {
      state.openInlineMathPos = i;
      return null;
    }
    if (isUnclosedInlineMathCandidate(source, i)) return null;
  }
  return i + 1;
}

function stepInlineScanner(
  source: string,
  i: number,
  blockStart: number,
  lineContentStarts: ReadonlyMap<number, number> | null,
  state: InlineScanState,
): number | null {
  const ch = source[i];
  if (ch === "\n") return lineContentStarts?.get(i + 1) ?? i + 1;
  if (ch === "\\") return scanInlineBackslashToken(source, i, state);
  if (ch === "$") return scanInlineDollarToken(source, i, state);
  if (ch === "`") return scanBacktickToken(source, i, state);
  if (ch === "<") return scanHtmlToken(source, i, state);
  if (ch === "[" || (ch === "!" && source[i + 1] === "[")) {
    return scanBracketToken(source, i, ch === "!", blockStart, state.stack);
  }
  if (ch === "*" || ch === "_" || ch === "~") {
    return scanDelimiterRun(source, i, blockStart, ch, state.stack);
  }
  return i + 1;
}

function stabilizeInlineBlock(
  source: string,
  blockStart: number,
  lineContentStarts: ReadonlyMap<number, number> | null,
): string {
  if (blockStart >= source.length) return source;

  const state: InlineScanState = {
    stack: [],
    openCode: null,
    openHtmlPos: null,
    openInlineMathPos: null,
    trailingBackslash: false,
  };

  let i: number | null = blockStart;
  while (i !== null && i < source.length) {
    i = stepInlineScanner(source, i, blockStart, lineContentStarts, state);
  }

  const hasOpenState =
    state.openCode !== null ||
    state.openHtmlPos !== null ||
    state.openInlineMathPos !== null ||
    state.stack.length > 0 ||
    state.trailingBackslash;
  return hasOpenState ? unwindInlineState(source, state) : source;
}

function stabilizeOpenFence(
  source: string,
  openFence: OpenFence,
  endsWithNewline: boolean,
): string {
  if (!openFence.hasContent) {
    return source.slice(0, openFence.lineStart);
  }
  if (!endsWithNewline) {
    const last = prevLineSlice(source, source.length);
    if (last) {
      const lastText = lineText(source, last);
      const lastQ = stripBlockquotes(lastText);
      if (
        lastQ.quoteDepth === openFence.quoteDepth &&
        (isPartialClosingFenceAt(
          lastText,
          lastQ.offset,
          lastText.length,
          openFence.maxCloseIndent,
          openFence.char,
          openFence.length,
        ) ||
          (openFence.quoteDepth > 0 && isBlankRest(lastText, lastQ.offset)))
      ) {
        return source.slice(0, last.start);
      }
    }
  }
  return source;
}

function stabilizeOpenDisplayMath(
  source: string,
  openDisplayMath: OpenDisplayMath,
  endsWithNewline: boolean,
): string {
  if (!openDisplayMath.hasContent) {
    return source.slice(0, openDisplayMath.withholdFrom);
  }
  if (!endsWithNewline) {
    if (
      openDisplayMath.kind === "$$" &&
      hasTrailingPartialDoubleDollarCloser(source, 0, source.length)
    ) {
      return source.slice(0, -1);
    }
    if (openDisplayMath.kind === "\\[" && hasTrailingOddBackslash(source, source.length)) {
      return source.slice(0, -1);
    }
  }
  return source;
}

function stabilizeWithCheckpoint(source: string, checkpoint: FenceScanCheckpoint | null): string {
  if (source.length === 0) return source;
  const endsWithNewline = sourceEndsWithNewline(source);

  // 1. Fenced code blocks & display math blocks — O(new lines) when incremental.
  const { openFence, openDisplayMath, lastClosedFenceLineStart } = resolveFenceState(
    source,
    checkpoint,
  );
  if (openFence !== null) return stabilizeOpenFence(source, openFence, endsWithNewline);
  if (openDisplayMath !== null) {
    return stabilizeOpenDisplayMath(source, openDisplayMath, endsWithNewline);
  }

  // 2. Trailing GFM table — O(table rows) backwards from EOF.
  const tableStabilized = stabilizeTrailingTable(source, endsWithNewline);
  if (tableStabilized !== null) return tableStabilized;

  // 3. Trailing incomplete or body-less GitHub admonition header — O(trailing quote lines).
  const admonitionStabilized = stripPendingAdmonition(source);
  if (admonitionStabilized !== null) return admonitionStabilized;

  // 4. Trailing incomplete block-start markers — O(last 2 lines).
  const blockStabilized = stripTrailingIncompleteBlockPrefix(source, lastClosedFenceLineStart);
  if (blockStabilized !== source) return blockStabilized;

  // 5. Trailing active inline block — O(current paragraph / heading / list item).
  const { blockStart, lineContentStarts } = findActiveInlineBlockStart(
    source,
    lastClosedFenceLineStart,
  );
  const inlineStabilized = stabilizeInlineBlock(source, blockStart, lineContentStarts);
  if (inlineStabilized === source) return source;

  // If inline stabilization withheld a dangling opener (e.g. `## **` -> `## `, `1. **` -> `1. `),
  // strip the now-empty block marker left behind so an empty heading or bullet never flashes.
  return stripTrailingIncompleteBlockPrefix(inlineStabilized, lastClosedFenceLineStart);
}

/**
 * Create a per-message incremental stabilizer that caches fence state across
 * completed lines so every streaming frame stays O(current block).
 */
export function createStreamingMarkdownStabilizer(): StreamingMarkdownStabilizer {
  const checkpoint: FenceScanCheckpoint = {
    scannedPrefix: "",
    openFence: null,
    openDisplayMath: null,
    listContentIndent: 0,
    listQuoteDepth: 0,
    lastClosedFenceLineStart: -1,
  };
  return {
    stabilize: (source: string) => stabilizeWithCheckpoint(source, checkpoint),
  };
}

/**
 * Stabilize incomplete Markdown at the streaming tail so constructs render in their
 * final form from the first visible character instead of flashing raw markers and jumping.
 *
 * Only call while `streaming` is true; completed Markdown renders verbatim.
 */
export function stabilizeStreamingMarkdown(source: string): string {
  return stabilizeWithCheckpoint(source, null);
}
