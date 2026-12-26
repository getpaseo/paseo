export interface LineEnd {
  contentEnd: number;
  nextLineStart: number;
}

export interface BlockquoteStrip {
  quoteDepth: number;
  offset: number;
}

export interface IndentMeasure {
  spaces: number;
  offset: number;
}

export interface ListMarkerMatch {
  markerEnd: number;
  contentIndent: number;
  markerChar: string;
}

export interface FenceOpenerMatch {
  char: "`" | "~";
  length: number;
  fenceOffset: number;
  indent: number;
  info: string;
}

export interface BlockScanState {
  listIndents: number[];
  listQuoteDepth: number;
  inParagraph: boolean;
  prevQuoteDepth: number;
  inIndentedCode: boolean;
  indentedCodeQuoteDepth: number;
  indentedCodeMinIndent: number;
}

export type BlockLine =
  | { kind: "blank"; quoteDepth: number; afterQuotes: number }
  | { kind: "indented-code"; quoteDepth: number; afterQuotes: number }
  | {
      kind: "fence";
      quoteDepth: number;
      afterQuotes: number;
      fenceOffset: number;
      char: "`" | "~";
      length: number;
      info: string;
      maxCloseIndent: number;
      contentStripIndent: number;
      inList: boolean;
      listMinIndent: number;
      firstLinePrefix: string;
      continuationPrefix: string;
    }
  | { kind: "text"; quoteDepth: number; afterQuotes: number; containerIndent: number };

export function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

export function isAsciiPunctuation(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

export function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function findLineEnd(source: string, from: number, hasCarriageReturn?: boolean): LineEnd {
  const lf = source.indexOf("\n", from);
  if (hasCarriageReturn === false) {
    return lf === -1
      ? { contentEnd: source.length, nextLineStart: source.length }
      : { contentEnd: lf, nextLineStart: lf + 1 };
  }
  const limit = lf === -1 ? source.length : lf;
  const cr = source.indexOf("\r", from);
  if (cr !== -1 && cr < limit) {
    return {
      contentEnd: cr,
      nextLineStart: cr + 1 === lf ? lf + 1 : cr + 1,
    };
  }
  if (lf === -1) return { contentEnd: source.length, nextLineStart: source.length };
  return { contentEnd: lf, nextLineStart: lf + 1 };
}

/** Zero-allocation variant of `findLineEnd` that writes results into `out`. */
export function findLineEndInto(
  source: string,
  from: number,
  out: LineEnd,
  hasCarriageReturn?: boolean,
): void {
  const lf = source.indexOf("\n", from);
  if (hasCarriageReturn === false) {
    if (lf === -1) {
      out.contentEnd = source.length;
      out.nextLineStart = source.length;
    } else {
      out.contentEnd = lf;
      out.nextLineStart = lf + 1;
    }
    return;
  }
  const limit = lf === -1 ? source.length : lf;
  const cr = source.indexOf("\r", from);
  if (cr !== -1 && cr < limit) {
    out.contentEnd = cr;
    out.nextLineStart = cr + 1 === lf ? lf + 1 : cr + 1;
    return;
  }
  if (lf === -1) {
    out.contentEnd = source.length;
    out.nextLineStart = source.length;
    return;
  }
  out.contentEnd = lf;
  out.nextLineStart = lf + 1;
}

export function stripBlockquotesAt(source: string, from: number, limit: number): BlockquoteStrip {
  let offset = from;
  let quoteDepth = 0;
  while (offset < limit) {
    let spaces = 0;
    let cursor = offset;
    while (cursor < limit && source[cursor] === " " && spaces < 3) {
      cursor++;
      spaces++;
    }
    if (cursor >= limit || source[cursor] !== ">") break;
    quoteDepth++;
    cursor++;
    if (cursor < limit && (source[cursor] === " " || source[cursor] === "\t")) cursor++;
    offset = cursor;
  }
  return { quoteDepth, offset };
}

export function measureIndentAt(source: string, from: number, limit: number): IndentMeasure {
  let spaces = 0;
  let offset = from;
  while (offset < limit) {
    const ch = source[offset];
    if (ch === " ") {
      spaces++;
      offset++;
    } else if (ch === "\t") {
      spaces += 4 - (spaces % 4);
      offset++;
    } else {
      break;
    }
  }
  return { spaces, offset };
}

export function isBlankRange(source: string, from: number, limit: number): boolean {
  for (let i = from; i < limit; i++) {
    if (source[i] !== " " && source[i] !== "\t") return false;
  }
  return true;
}

export function isThematicBreakRange(source: string, from: number, limit: number): boolean {
  if (from >= limit) return false;
  const first = source.charCodeAt(from);
  if (first !== 45 && first !== 42 && first !== 95) return false;
  let count = 0;
  for (let i = from; i < limit; i++) {
    const code = source.charCodeAt(i);
    if (code === first) {
      count++;
    } else if (code !== 32 && code !== 9) {
      return false;
    }
  }
  return count >= 3;
}

export function isThematicBreakText(trimmed: string): boolean {
  return isThematicBreakRange(trimmed, 0, trimmed.length);
}

function parseListMarkerPrefix(
  source: string,
  offset: number,
  limit: number,
  disallowOrderedNonOne: boolean,
): { markerChars: number; after: number; markerChar: string } | null {
  const ch = source[offset];
  if (ch === "-" || ch === "*" || ch === "+") {
    if ((ch === "-" || ch === "*") && isThematicBreakRange(source, offset, limit)) {
      return null;
    }
    return { markerChars: 1, after: offset + 1, markerChar: ch };
  }
  if (ch < "0" || ch > "9") return null;
  let cursor = offset;
  while (cursor < limit && source[cursor] >= "0" && source[cursor] <= "9" && cursor - offset < 9) {
    cursor++;
  }
  if (cursor >= limit || (source[cursor] !== "." && source[cursor] !== ")")) return null;
  if (disallowOrderedNonOne && Number(source.slice(offset, cursor)) !== 1) return null;
  return { markerChars: cursor + 1 - offset, after: cursor + 1, markerChar: ch };
}

function measureMarkerSeparator(
  source: string,
  after: number,
  limit: number,
  startColumn: number,
): { extraSpaces: number; endPos: number } {
  let col = startColumn;
  let extraSpaces = 0;
  let pos = after;
  while (pos < limit) {
    const ws = source[pos];
    if (ws === " ") {
      extraSpaces += 1;
      col += 1;
      pos++;
    } else if (ws === "\t") {
      const tabWidth = 4 - (col % 4);
      extraSpaces += tabWidth;
      col += tabWidth;
      pos++;
    } else {
      break;
    }
  }
  return { extraSpaces, endPos: pos };
}

export function matchListMarkerAt(
  source: string,
  from: number,
  limit: number,
  maxIndent = 3,
  options?: { allowEmpty?: boolean; disallowOrderedNonOne?: boolean },
): ListMarkerMatch | null {
  const { spaces, offset } = measureIndentAt(source, from, limit);
  if (spaces > maxIndent || offset >= limit) return null;

  const prefix = parseListMarkerPrefix(
    source,
    offset,
    limit,
    options?.disallowOrderedNonOne ?? false,
  );
  if (!prefix) return null;

  const { extraSpaces, endPos } = measureMarkerSeparator(
    source,
    prefix.after,
    limit,
    spaces + prefix.markerChars,
  );

  if (extraSpaces === 0) {
    if (endPos === limit && options?.allowEmpty) {
      return {
        markerEnd: endPos,
        contentIndent: spaces + prefix.markerChars + 1,
        markerChar: prefix.markerChar,
      };
    }
    return null;
  }

  // CommonMark §5.2: >=5 spaces after a marker keeps 4+ spaces as an indented code block.
  const consumed = extraSpaces >= 5 ? 1 : extraSpaces;
  const markerEnd = extraSpaces >= 5 ? prefix.after + 1 : endPos;
  return {
    markerEnd,
    contentIndent: spaces + prefix.markerChars + consumed,
    markerChar: prefix.markerChar,
  };
}

export function parseFenceOpenerAt(
  source: string,
  from: number,
  limit: number,
  maxIndent: number,
): FenceOpenerMatch | null {
  const { spaces, offset } = measureIndentAt(source, from, limit);
  if (spaces > maxIndent || offset >= limit) return null;
  const ch = source[offset];
  if (ch !== "`" && ch !== "~") return null;
  let cursor = offset;
  while (cursor < limit && source[cursor] === ch) cursor++;
  const length = cursor - offset;
  if (length < 3) return null;
  const info = source.slice(cursor, limit);
  if (ch === "`" && info.includes("`")) return null;
  return { char: ch, length, fenceOffset: offset, indent: spaces, info };
}

export function isClosingFenceAt(
  source: string,
  from: number,
  limit: number,
  maxIndent: number,
  char: "`" | "~",
  minLength: number,
): boolean {
  const { spaces, offset } = measureIndentAt(source, from, limit);
  if (spaces > maxIndent || offset >= limit || source[offset] !== char) return false;
  let cursor = offset;
  while (cursor < limit && source[cursor] === char) cursor++;
  if (cursor - offset < minLength) return false;
  while (cursor < limit) {
    if (source[cursor] !== " " && source[cursor] !== "\t") return false;
    cursor++;
  }
  return true;
}

export function checkFenceContainerExit(
  source: string,
  lineStart: number,
  contentEnd: number,
  openQuoteDepth: number,
  listMinIndent: number,
): { exited: boolean; quoteDepth: number; afterQuotes: number } {
  const { quoteDepth, offset: afterQuotes } = stripBlockquotesAt(source, lineStart, contentEnd);
  if (quoteDepth < openQuoteDepth) {
    return { exited: true, quoteDepth, afterQuotes };
  }
  if (
    listMinIndent > 0 &&
    quoteDepth === openQuoteDepth &&
    !isBlankRange(source, afterQuotes, contentEnd) &&
    measureIndentAt(source, afterQuotes, contentEnd).spaces < listMinIndent
  ) {
    return { exited: true, quoteDepth, afterQuotes };
  }
  return { exited: false, quoteDepth, afterQuotes };
}

export function createBlockScanState(): BlockScanState {
  return {
    listIndents: [],
    listQuoteDepth: 0,
    inParagraph: false,
    prevQuoteDepth: 0,
    inIndentedCode: false,
    indentedCodeQuoteDepth: 0,
    indentedCodeMinIndent: 0,
  };
}

function syncListContainer(state: BlockScanState, quoteDepth: number, spaces: number): number {
  if (quoteDepth < state.listQuoteDepth) {
    state.listIndents.length = 0;
    state.listQuoteDepth = quoteDepth;
  }
  if (quoteDepth !== state.listQuoteDepth) return 0;
  while (state.listIndents.length > 0 && spaces < state.listIndents[state.listIndents.length - 1]) {
    state.listIndents.pop();
  }
  return state.listIndents.length > 0 ? state.listIndents[state.listIndents.length - 1] : 0;
}

function peelLineListMarkers(
  state: BlockScanState,
  source: string,
  afterQuotes: number,
  contentEnd: number,
  quoteDepth: number,
  initialIndent: number,
): { cursor: number; containerIndent: number; peeledList: boolean } {
  let cursor = afterQuotes;
  let containerIndent = initialIndent;
  let peeledList = false;
  let marker = matchListMarkerAt(source, cursor, contentEnd, containerIndent + 3, {
    allowEmpty: !state.inParagraph,
    disallowOrderedNonOne: state.inParagraph,
  });
  while (marker) {
    const markerBase = cursor === afterQuotes ? 0 : containerIndent;
    const totalIndent = markerBase + marker.contentIndent;
    state.listIndents.push(totalIndent);
    state.listQuoteDepth = quoteDepth;
    containerIndent = totalIndent;
    cursor = marker.markerEnd;
    peeledList = true;
    marker = matchListMarkerAt(source, cursor, contentEnd, 3, { allowEmpty: true });
  }
  return { cursor, containerIndent, peeledList };
}

function startIndentedCode(
  state: BlockScanState,
  quoteDepth: number,
  afterQuotes: number,
  containerIndent: number,
): BlockLine {
  state.inIndentedCode = true;
  state.indentedCodeQuoteDepth = quoteDepth;
  state.indentedCodeMinIndent = containerIndent + 4;
  state.prevQuoteDepth = quoteDepth;
  return { kind: "indented-code", quoteDepth, afterQuotes };
}

function isContinuationIndentedCode(
  state: BlockScanState,
  quoteDepth: number,
  spaces: number,
): boolean {
  if (!state.inIndentedCode) return false;
  if (quoteDepth === state.indentedCodeQuoteDepth && spaces >= state.indentedCodeMinIndent) {
    return true;
  }
  state.inIndentedCode = false;
  return false;
}

function classifyBlankBlockLine(
  state: BlockScanState,
  quoteDepth: number,
  afterQuotes: number,
): BlockLine {
  state.inParagraph = false;
  if (quoteDepth < state.listQuoteDepth) {
    state.listIndents.length = 0;
    state.listQuoteDepth = quoteDepth;
  }
  if (state.inIndentedCode && quoteDepth < state.indentedCodeQuoteDepth) {
    state.inIndentedCode = false;
  }
  return { kind: "blank", quoteDepth, afterQuotes };
}

function isAtxHeadingRange(source: string, from: number, limit: number): boolean {
  let p = from;
  while (p < limit && source.charCodeAt(p) === 35) p++;
  const hashes = p - from;
  if (hashes < 1 || hashes > 6) return false;
  if (p === limit) return true;
  const next = source.charCodeAt(p);
  return next === 32 || next === 9;
}

function isSetextUnderlineRange(source: string, from: number, limit: number): boolean {
  const first = source.charCodeAt(from);
  let p = from + 1;
  while (p < limit && source.charCodeAt(p) === first) p++;
  while (p < limit) {
    const code = source.charCodeAt(p);
    if (code !== 32 && code !== 9) return false;
    p++;
  }
  return true;
}

function classifyTextBlockLine(
  state: BlockScanState,
  source: string,
  trimmedSpaces: number,
  trimmedOffset: number,
  contentEnd: number,
  quoteDepth: number,
  afterQuotes: number,
  containerIndent: number,
  peeledList: boolean,
): BlockLine {
  const relSpaces = peeledList ? trimmedSpaces : trimmedSpaces - containerIndent;
  let endsParagraph = false;
  if (relSpaces <= 3 && trimmedOffset < contentEnd) {
    const first = source.charCodeAt(trimmedOffset);
    if (first === 35) {
      endsParagraph = isAtxHeadingRange(source, trimmedOffset, contentEnd);
    } else if (first === 45) {
      endsParagraph =
        isThematicBreakRange(source, trimmedOffset, contentEnd) ||
        (state.inParagraph &&
          !peeledList &&
          isSetextUnderlineRange(source, trimmedOffset, contentEnd));
    } else if (first === 42 || first === 95) {
      endsParagraph = isThematicBreakRange(source, trimmedOffset, contentEnd);
    } else if (first === 61) {
      endsParagraph =
        state.inParagraph &&
        !peeledList &&
        isSetextUnderlineRange(source, trimmedOffset, contentEnd);
    }
  }
  state.inParagraph = !endsParagraph;
  state.prevQuoteDepth = quoteDepth;
  return { kind: "text", quoteDepth, afterQuotes, containerIndent };
}

function buildFenceBlockLine(
  state: BlockScanState,
  source: string,
  lineStart: number,
  afterQuotes: number,
  quoteDepth: number,
  containerIndent: number,
  peeledList: boolean,
  opener: FenceOpenerMatch,
): BlockLine {
  state.inParagraph = false;
  state.prevQuoteDepth = quoteDepth;
  const quotePrefix = source.slice(lineStart, afterQuotes);
  const contentStripIndent = peeledList ? containerIndent + opener.indent : opener.indent;
  const inList = quoteDepth === state.listQuoteDepth && state.listIndents.length > 0;
  return {
    kind: "fence",
    quoteDepth,
    afterQuotes,
    fenceOffset: opener.fenceOffset,
    char: opener.char,
    length: opener.length,
    info: opener.info,
    maxCloseIndent: containerIndent + 3,
    contentStripIndent,
    inList,
    listMinIndent: inList ? containerIndent : 0,
    firstLinePrefix: source.slice(lineStart, opener.fenceOffset),
    continuationPrefix: `${quotePrefix}${" ".repeat(contentStripIndent)}`,
  };
}

/**
 * Classify one line in CommonMark block order (quotes -> blank -> indented code ->
 * list markers -> fenced code -> ATX/Setext/thematic-break -> paragraph text) so math
 * scanners skip nested-list code fences and indented code blocks identically to md4c.
 */
export function classifyBlockLine(
  state: BlockScanState,
  source: string,
  lineStart: number,
  contentEnd: number,
): BlockLine {
  const { quoteDepth, offset: afterQuotes } = stripBlockquotesAt(source, lineStart, contentEnd);

  const { spaces, offset: firstNonWsOffset } = measureIndentAt(source, afterQuotes, contentEnd);
  if (firstNonWsOffset === contentEnd) {
    return classifyBlankBlockLine(state, quoteDepth, afterQuotes);
  }

  if (quoteDepth > state.prevQuoteDepth) {
    state.inParagraph = false;
    state.inIndentedCode = false;
  }

  if (isContinuationIndentedCode(state, quoteDepth, spaces)) {
    state.prevQuoteDepth = quoteDepth;
    return { kind: "indented-code", quoteDepth, afterQuotes };
  }

  const baseIndent = syncListContainer(state, quoteDepth, spaces);
  if (!state.inParagraph && spaces >= baseIndent + 4) {
    return startIndentedCode(state, quoteDepth, afterQuotes, baseIndent);
  }

  const { cursor, containerIndent, peeledList } = peelLineListMarkers(
    state,
    source,
    afterQuotes,
    contentEnd,
    quoteDepth,
    baseIndent,
  );
  let trimmedSpaces = spaces;
  let trimmedOffset = firstNonWsOffset;
  if (peeledList) {
    state.inParagraph = false;
    const afterMarker = measureIndentAt(source, cursor, contentEnd);
    if (afterMarker.offset < contentEnd && afterMarker.spaces >= 4) {
      return startIndentedCode(state, quoteDepth, afterQuotes, containerIndent);
    }
    if (afterMarker.offset === contentEnd) {
      state.prevQuoteDepth = quoteDepth;
      return { kind: "text", quoteDepth, afterQuotes: cursor, containerIndent };
    }
    trimmedSpaces = afterMarker.spaces;
    trimmedOffset = afterMarker.offset;
  }

  if (trimmedOffset < contentEnd) {
    const firstCode = source.charCodeAt(trimmedOffset);
    if (firstCode === 96 || firstCode === 126) {
      const opener = parseFenceOpenerAt(
        source,
        cursor,
        contentEnd,
        peeledList ? 3 : containerIndent + 3,
      );
      if (opener) {
        return buildFenceBlockLine(
          state,
          source,
          lineStart,
          afterQuotes,
          quoteDepth,
          containerIndent,
          peeledList,
          opener,
        );
      }
    }
  }

  return classifyTextBlockLine(
    state,
    source,
    trimmedSpaces,
    trimmedOffset,
    contentEnd,
    quoteDepth,
    afterQuotes,
    containerIndent,
    peeledList,
  );
}
