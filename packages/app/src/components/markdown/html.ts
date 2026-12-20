import { Parser } from "htmlparser2";
import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes } from "mdast";
import {
  checkFenceContainerExit,
  classifyBlockLine,
  createBlockScanState,
  findLineEnd,
  findLineEndInto,
  isAsciiPunctuation,
  isBlankRange,
  isClosingFenceAt,
  isThematicBreakRange,
  matchListMarkerAt,
  measureIndentAt,
  parseFenceOpenerAt,
  stripBlockquotesAt,
  type BlockScanState,
  type LineEnd,
} from "./block-scan";
import { scanMarkdownMath, type MathRange } from "./math";

const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const HTML = new RegExp(
  String.raw`(?<!\\)(?:<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code\s*>|<summary\b[^>]*>[\s\S]*?<\/summary\s*>|${TAG})`,
  "gi",
);
const PAIRED_TAG = /<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/iy;
const SUMMARY_TAG_RE = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i;
const CODE_TAG_RE = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i;
const TAG_NAME_RE = /^<\/?([\w-]+)/;
const TABLE_WRAPPER_NAME_RE = /^<\/?([A-Za-z][A-Za-z0-9-]*)/;
const CLOSING_TAG_NAME_STICKY = /([\w-]+)/y;
const NEXT_TD_TH = /<t[dh]\b/iy;
const BR_TAG_RE = /<br/i;
const CODE_OPEN_RE = /^<code\b/i;
const HTML_ENTITY_RE = /&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g;
const ALT_ESCAPE_RE = /[[\]\\]/g;
const URL_ESCAPE_RE = /[<>\r\n]/g;
const NON_NEWLINE_RE = /[^\n]/g;
const UNICODE_WS_RE = /\s/;
const HTML_RAW_END_RE = /<\/(?:pre|script|style|textarea)>/i;
const HTML_RAW_NAMES = new Set(["pre", "script", "style", "textarea"]);
const HTML_BLOCK_NAMES = new Set([
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
]);
const BLOCK_TAGS = new Set([
  "div",
  "p",
  "table",
  "tr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "ul",
  "ol",
  "li",
  "blockquote",
  "pre",
]);
const EMPHASIS: Readonly<Record<string, string>> = { b: "**", strong: "**", i: "*", em: "*" };

function isAsciiAlphaCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isTagNameRestCode(code: number): boolean {
  return isAsciiAlphaCode(code) || isAsciiDigitCode(code) || code === 45;
}

function isAttrNameStartCode(code: number): boolean {
  return isAsciiAlphaCode(code) || code === 95 || code === 58;
}

function isAttrNameRestCode(code: number): boolean {
  return (
    isAsciiAlphaCode(code) ||
    isAsciiDigitCode(code) ||
    code === 95 ||
    code === 46 ||
    code === 58 ||
    code === 45
  );
}

function isHtmlWsCode(code: number, singleLine: boolean): boolean {
  if (code === 32 || code === 9) return true;
  if (singleLine) return false;
  return code === 10 || code === 13;
}

function isWhitespaceCode(source: string, index: number): boolean {
  const code = source.charCodeAt(index);
  if (code < 128) {
    return code === 32 || (code >= 9 && code <= 13);
  }
  return UNICODE_WS_RE.test(source[index]);
}

function skipWhitespace(source: string, start: number): number {
  const len = source.length;
  let i = start;
  while (i < len && isWhitespaceCode(source, i)) i++;
  return i;
}

function isWhitespaceRange(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (!isWhitespaceCode(source, i)) return false;
  }
  return true;
}

function buildAsciiTable(chars: string): Uint8Array {
  const table = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) {
    table[chars.charCodeAt(i)] = 1;
  }
  return table;
}

const UNQUOTED_ATTR_STOP = buildAsciiTable(" \t\n\r\"'=<>\x60");
const EMAIL_LOCAL_CHARS = buildAsciiTable(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.!#$%&'*+/=?^_`{|}~-",
);

function skipHtmlWs(source: string, pos: number, limit: number, singleLine: boolean): number {
  let i = pos;
  while (i < limit && isHtmlWsCode(source.charCodeAt(i), singleLine)) i++;
  return i;
}

function matchQuotedAttrValue(
  source: string,
  pos: number,
  limit: number,
  quote: number,
  singleLine: boolean,
): number {
  const closeQ = source.indexOf(quote === 34 ? '"' : "'", pos + 1);
  if (closeQ === -1 || closeQ >= limit) return -1;
  if (singleLine) {
    for (let k = pos + 1; k < closeQ; k++) {
      const c = source.charCodeAt(k);
      if (c === 10 || c === 13) return -1;
    }
  }
  return closeQ + 1;
}

function matchUnquotedAttrValue(source: string, start: number, limit: number): number {
  let pos = start;
  while (pos < limit) {
    const c = source.charCodeAt(pos);
    if (c < 128 && UNQUOTED_ATTR_STOP[c] === 1) break;
    pos++;
  }
  return pos === start ? -1 : pos;
}

function matchOpenTagAttr(
  source: string,
  start: number,
  limit: number,
  singleLine: boolean,
): number {
  let pos = start + 1;
  while (pos < limit && isAttrNameRestCode(source.charCodeAt(pos))) pos++;
  const afterName = pos;
  pos = skipHtmlWs(source, pos, limit, singleLine);
  if (pos >= limit || source.charCodeAt(pos) !== 61) return afterName;
  pos = skipHtmlWs(source, pos + 1, limit, singleLine);
  if (pos >= limit) return -1;
  const q = source.charCodeAt(pos);
  if (q === 34 || q === 39) {
    return matchQuotedAttrValue(source, pos, limit, q, singleLine);
  }
  return matchUnquotedAttrValue(source, pos, limit);
}

function matchOpenTagEnd(
  source: string,
  start: number,
  limit: number,
  singleLine: boolean,
): number {
  let pos = start + 1;
  if (pos >= limit || !isAsciiAlphaCode(source.charCodeAt(pos))) return -1;
  pos++;
  while (pos < limit && isTagNameRestCode(source.charCodeAt(pos))) pos++;
  while (pos < limit) {
    const wsStart = pos;
    pos = skipHtmlWs(source, pos, limit, singleLine);
    if (pos >= limit) return -1;
    const ch = source.charCodeAt(pos);
    if (ch === 62) return pos + 1;
    if (ch === 47) {
      return pos + 1 < limit && source.charCodeAt(pos + 1) === 62 ? pos + 2 : -1;
    }
    if (pos === wsStart || !isAttrNameStartCode(ch)) return -1;
    pos = matchOpenTagAttr(source, pos, limit, singleLine);
    if (pos === -1) return -1;
  }
  return -1;
}

function matchClosingTagEnd(
  source: string,
  start: number,
  limit: number,
  singleLine: boolean,
): number {
  let pos = start + 2;
  if (pos >= limit || !isAsciiAlphaCode(source.charCodeAt(pos))) return -1;
  pos++;
  while (pos < limit && isTagNameRestCode(source.charCodeAt(pos))) pos++;
  pos = skipHtmlWs(source, pos, limit, singleLine);
  return pos < limit && source.charCodeAt(pos) === 62 ? pos + 1 : -1;
}

function matchInlineCommentEnd(source: string, start: number, limit: number): number {
  if (start + 4 < limit && source.charCodeAt(start + 4) === 62) return start + 5;
  if (
    start + 5 < limit &&
    source.charCodeAt(start + 4) === 45 &&
    source.charCodeAt(start + 5) === 62
  ) {
    return start + 6;
  }
  const end = source.indexOf("-->", start + 4);
  return end !== -1 && end + 3 <= limit ? end + 3 : -1;
}

function matchInlineBangHtmlEnd(source: string, start: number, limit: number): number {
  // Comment, CDATA, or declaration
  if (
    start + 3 < limit &&
    source.charCodeAt(start + 2) === 45 &&
    source.charCodeAt(start + 3) === 45
  ) {
    return matchInlineCommentEnd(source, start, limit);
  }
  if (source.startsWith("<![CDATA[", start)) {
    const end = source.indexOf("]]>", start + 9);
    return end !== -1 && end + 3 <= limit ? end + 3 : -1;
  }
  if (isAsciiAlphaCode(source.charCodeAt(start + 2))) {
    const end = source.indexOf(">", start + 3);
    return end !== -1 && end < limit ? end + 1 : -1;
  }
  return -1;
}

function matchInlineHtmlEnd(source: string, start: number, limit: number): number {
  if (start + 2 >= limit) return -1;
  const next = source.charCodeAt(start + 1);
  if (next === 33) return matchInlineBangHtmlEnd(source, start, limit);
  if (next === 63) {
    const end = source.indexOf("?>", start + 2);
    return end !== -1 && end + 2 <= limit ? end + 2 : -1;
  }
  if (next === 47) return matchClosingTagEnd(source, start, limit, false);
  if (isAsciiAlphaCode(next)) return matchOpenTagEnd(source, start, limit, false);
  return -1;
}

function scanUriAutolinkRest(source: string, start: number, limit: number): number {
  let p = start;
  while (p < limit) {
    const vc = source.charCodeAt(p);
    if (vc === 62) return p + 1;
    if (vc <= 32 || vc === 60) return -1;
    p++;
  }
  return -1;
}

function matchUriAutolinkEnd(source: string, pos: number, limit: number): number {
  if (!isAsciiAlphaCode(source.charCodeAt(pos))) return -1;
  let p = pos + 1;
  const schemeLimit = Math.min(limit, pos + 32);
  while (p < schemeLimit) {
    const c = source.charCodeAt(p);
    if (c === 58) {
      return p - pos >= 2 ? scanUriAutolinkRest(source, p + 1, limit) : -1;
    }
    if (!isAsciiAlphaCode(c) && !isAsciiDigitCode(c) && c !== 43 && c !== 45 && c !== 46) {
      return -1;
    }
    p++;
  }
  return -1;
}

function matchEmailDomainEnd(source: string, start: number, limit: number): number {
  let p = start;
  let labelLen = 0;
  let lastChar = 0;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c === 62) {
      return labelLen > 0 && lastChar !== 45 ? p + 1 : -1;
    }
    if (c === 46) {
      if (labelLen === 0 || lastChar === 45) return -1;
      labelLen = 0;
      lastChar = c;
      p++;
      continue;
    }
    if (isAsciiAlphaCode(c) || isAsciiDigitCode(c) || (c === 45 && labelLen > 0)) {
      labelLen++;
      if (labelLen > 63) return -1;
      lastChar = c;
      p++;
      continue;
    }
    return -1;
  }
  return -1;
}

function matchEmailAutolinkEnd(source: string, pos: number, limit: number): number {
  let p = pos;
  let atPos = -1;
  while (p < limit) {
    const c = source.charCodeAt(p);
    if (c === 64) {
      atPos = p;
      break;
    }
    if (c < 128 && EMAIL_LOCAL_CHARS[c] === 1) {
      p++;
      continue;
    }
    return -1;
  }
  if (atPos <= pos) return -1;
  return matchEmailDomainEnd(source, atPos + 1, limit);
}

function matchAutolinkEnd(source: string, start: number, limit: number): number {
  const pos = start + 1;
  if (pos >= limit) return -1;
  // URI autolink: scheme [A-Za-z][A-Za-z0-9+.-]{1,31}:
  const uriEnd = matchUriAutolinkEnd(source, pos, limit);
  if (uriEnd !== -1) return uriEnd;
  // Email autolink: local@domain>
  return matchEmailAutolinkEnd(source, pos, limit);
}

function isHtmlBlockTagBoundary(source: string, pos: number, limit: number): boolean {
  if (pos >= limit) return true;
  const after = source.charCodeAt(pos);
  if (after === 32 || after === 9 || after === 62) return true;
  return after === 47 && pos + 1 < limit && source.charCodeAt(pos + 1) === 62;
}

function matchHtmlFlowBangStart(source: string, start: number, limit: number): number {
  if (
    start + 3 < limit &&
    source.charCodeAt(start + 2) === 45 &&
    source.charCodeAt(start + 3) === 45
  ) {
    return 2;
  }
  if (source.startsWith("<![CDATA[", start)) return 5;
  if (start + 2 < limit && isAsciiAlphaCode(source.charCodeAt(start + 2))) return 4;
  return 0;
}

function matchHtmlFlowClosingStart(
  source: string,
  start: number,
  limit: number,
  allowType7: boolean,
): number {
  let pos = start + 2;
  if (pos >= limit || !isAsciiAlphaCode(source.charCodeAt(pos))) return 0;
  pos++;
  while (pos < limit && isTagNameRestCode(source.charCodeAt(pos))) pos++;
  const tagName = source.slice(start + 2, pos).toLowerCase();
  if (HTML_BLOCK_NAMES.has(tagName) && isHtmlBlockTagBoundary(source, pos, limit)) {
    return 6;
  }
  if (allowType7) {
    const end = matchClosingTagEnd(source, start, limit, true);
    if (end !== -1 && isBlankRange(source, end, limit)) return 7;
  }
  return 0;
}

function matchHtmlFlowOpenStart(
  source: string,
  start: number,
  limit: number,
  allowType7: boolean,
): number {
  let pos = start + 2;
  while (pos < limit && isTagNameRestCode(source.charCodeAt(pos))) pos++;
  const tagName = source.slice(start + 1, pos).toLowerCase();
  const after = pos < limit ? source.charCodeAt(pos) : -1;
  if (HTML_RAW_NAMES.has(tagName)) {
    return after === -1 || after === 32 || after === 9 || after === 62 ? 1 : 0;
  }
  if (HTML_BLOCK_NAMES.has(tagName) && isHtmlBlockTagBoundary(source, pos, limit)) {
    return 6;
  }
  if (allowType7) {
    const end = matchOpenTagEnd(source, start, limit, true);
    if (end !== -1 && isBlankRange(source, end, limit)) return 7;
  }
  return 0;
}

function matchHtmlFlowStart(
  source: string,
  start: number,
  limit: number,
  allowType7: boolean,
): number {
  if (start + 1 >= limit || source.charCodeAt(start) !== 60) return 0;
  const next = source.charCodeAt(start + 1);
  if (next === 33) return matchHtmlFlowBangStart(source, start, limit);
  if (next === 63) return 3;
  if (next === 47) return matchHtmlFlowClosingStart(source, start, limit, allowType7);
  if (isAsciiAlphaCode(next)) return matchHtmlFlowOpenStart(source, start, limit, allowType7);
  return 0;
}

function matchesHtmlFlowEnd(type: number, source: string, from: number, limit: number): boolean {
  if (type === 1) {
    const slash = source.indexOf("</", from);
    if (slash === -1 || slash >= limit) return false;
    return HTML_RAW_END_RE.test(source.slice(slash, limit));
  }
  if (type === 2) {
    const idx = source.indexOf("-->", from);
    return idx !== -1 && idx + 3 <= limit;
  }
  if (type === 3) {
    const idx = source.indexOf("?>", from);
    return idx !== -1 && idx + 2 <= limit;
  }
  if (type === 4) {
    const idx = source.indexOf(">", from);
    return idx !== -1 && idx < limit;
  }
  if (type === 5) {
    const idx = source.indexOf("]]>", from);
    return idx !== -1 && idx + 3 <= limit;
  }
  return false;
}

function findMatchingBackticks(source: string, from: number, limit: number, count: number): number {
  let i = from;
  while (i < limit) {
    const bt = source.indexOf("`", i);
    if (bt === -1 || bt >= limit) return -1;
    let end = bt + 1;
    while (end < limit && source.charCodeAt(end) === 96) end++;
    if (end - bt === count) return end;
    i = end;
  }
  return -1;
}

function scanInlineBackticks(
  source: string,
  start: number,
  end: number,
  collectHtml: boolean,
  outRanges: { start: number; end: number }[],
): number {
  let runEnd = start + 1;
  while (runEnd < end && source.charCodeAt(runEnd) === 96) runEnd++;
  const closeEnd = findMatchingBackticks(source, runEnd, end, runEnd - start);
  if (closeEnd === -1) return runEnd;
  if (!collectHtml) {
    outRanges.push({ start, end: closeEnd });
  }
  return closeEnd;
}

function hasAmbiguousLinkPayload(
  source: string,
  bracketPos: number,
  end: number,
  collectHtml: boolean,
): boolean {
  if (bracketPos + 1 >= end) return false;
  const next = source.charCodeAt(bracketPos + 1);
  if (next !== 40 && next !== 58) return false;
  // Inline link `](...)` or link reference definition `]: ...`:
  // If `<` (for HTML) or `` ` `` (for code) appears in the destination/title,
  // fall back to `fromMarkdown` so link destinations/titles are never misclassified.
  const target = collectHtml ? "<" : "`";
  const found = source.indexOf(target, bracketPos + 2);
  if (found === -1 || found >= end) return false;
  return collectHtml ? matchInlineHtmlEnd(source, found, end) !== -1 : true;
}

function scanInlineLessThan(
  source: string,
  start: number,
  end: number,
  collectHtml: boolean,
  outRanges: { start: number; end: number }[],
): number {
  const autoEnd = matchAutolinkEnd(source, start, end);
  if (autoEnd !== -1) return autoEnd;
  if (collectHtml) {
    const htmlEnd = matchInlineHtmlEnd(source, start, end);
    if (htmlEnd !== -1) {
      outRanges.push({ start, end: htmlEnd });
      return htmlEnd;
    }
  }
  return start + 1;
}

/**
 * Scan a single paragraph or heading inline span for either inline HTML ranges
 * (`collectHtml = true`) or inline code ranges (`collectHtml = false`).
 * Returns false if an ambiguous link/definition construct containing HTML/code
 * is encountered and the caller should fall back to `fromMarkdown`.
 */
function scanInlineSpan(
  source: string,
  start: number,
  end: number,
  collectHtml: boolean,
  outRanges: { start: number; end: number }[],
): boolean {
  const firstTarget = source.indexOf(collectHtml ? "<" : "`", start);
  if (firstTarget === -1 || firstTarget >= end) return true;

  let i = start;
  while (i < end) {
    const ch = source.charCodeAt(i);
    if (ch === 92) {
      i += i + 1 < end && isAsciiPunctuation(source[i + 1]) ? 2 : 1;
      continue;
    }
    if (ch === 96) {
      i = scanInlineBackticks(source, i, end, collectHtml, outRanges);
      continue;
    }
    if (ch === 93) {
      if (hasAmbiguousLinkPayload(source, i, end, collectHtml)) return false;
      i++;
      continue;
    }
    if (ch === 60) {
      i = scanInlineLessThan(source, i, end, collectHtml, outRanges);
      continue;
    }
    i++;
  }
  return true;
}

function findLineHtmlContentOffset(
  source: string,
  afterQuotes: number,
  contentEnd: number,
  containerIndent: number,
  wasInParagraph: boolean,
): { offset: number; relSpaces: number; peeledList: boolean } {
  let cursor = afterQuotes;
  let indent = containerIndent;
  let peeledList = false;
  let marker = matchListMarkerAt(source, cursor, contentEnd, indent + 3, {
    allowEmpty: !wasInParagraph,
    disallowOrderedNonOne: wasInParagraph,
  });
  while (marker) {
    const markerBase = cursor === afterQuotes ? 0 : indent;
    indent = markerBase + marker.contentIndent;
    cursor = marker.markerEnd;
    peeledList = true;
    marker = matchListMarkerAt(source, cursor, contentEnd, 3, { allowEmpty: true });
  }
  const m = measureIndentAt(source, cursor, contentEnd);
  return {
    offset: m.offset,
    relSpaces: peeledList ? m.spaces : m.spaces - indent,
    peeledList,
  };
}

function startsListItem(
  source: string,
  afterQuotes: number,
  contentEnd: number,
  maxIndent: number,
  wasInParagraph: boolean,
): boolean {
  const { spaces, offset } = measureIndentAt(source, afterQuotes, contentEnd);
  if (spaces > maxIndent || offset >= contentEnd) return false;
  const ch = source.charCodeAt(offset);
  if (ch !== 45 && ch !== 42 && ch !== 43 && (ch < 48 || ch > 57)) return false;
  return (
    matchListMarkerAt(source, afterQuotes, contentEnd, maxIndent, {
      allowEmpty: !wasInParagraph,
      disallowOrderedNonOne: wasInParagraph,
    }) !== null
  );
}

interface FenceState {
  active: boolean;
  start: number;
  char: "`" | "~";
  len: number;
  quoteDepth: number;
  listMinIndent: number;
  maxCloseIndent: number;
}

interface HtmlBlockState {
  type: number;
  start: number;
  lastEnd: number;
  quoteDepth: number;
  listMinIndent: number;
}

interface ParagraphState {
  start: number;
  end: number;
  quoteDepth: number;
}

function createFenceState(): FenceState {
  return {
    active: false,
    start: 0,
    char: "`",
    len: 0,
    quoteDepth: 0,
    listMinIndent: 0,
    maxCloseIndent: 3,
  };
}

function enterFence(
  fence: FenceState,
  blockLine: {
    char: "`" | "~";
    length: number;
    quoteDepth: number;
    listMinIndent: number;
    maxCloseIndent: number;
  },
  start: number,
): void {
  fence.active = true;
  fence.start = start;
  fence.char = blockLine.char;
  fence.len = blockLine.length;
  fence.quoteDepth = blockLine.quoteDepth;
  fence.listMinIndent = blockLine.listMinIndent;
  fence.maxCloseIndent = blockLine.maxCloseIndent;
}

function stepFenceLine(
  fence: FenceState,
  source: string,
  lineStart: number,
  contentEnd: number,
  ranges: { start: number; end: number }[] | null,
): boolean {
  const exit = checkFenceContainerExit(
    source,
    lineStart,
    contentEnd,
    fence.quoteDepth,
    fence.listMinIndent,
  );
  if (exit.exited) {
    if (ranges !== null) ranges.push({ start: fence.start, end: lineStart });
    fence.active = false;
    return false;
  }
  if (
    exit.quoteDepth === fence.quoteDepth &&
    isClosingFenceAt(
      source,
      exit.afterQuotes,
      contentEnd,
      fence.maxCloseIndent,
      fence.char,
      fence.len,
    )
  ) {
    if (ranges !== null) ranges.push({ start: fence.start, end: contentEnd });
    fence.active = false;
  }
  return true;
}

function flushParagraphRange(
  para: ParagraphState,
  source: string,
  collectHtml: boolean,
  ranges: { start: number; end: number }[],
): boolean {
  if (para.start === -1) return true;
  const ok = scanInlineSpan(source, para.start, para.end, collectHtml, ranges);
  para.start = -1;
  para.end = -1;
  return ok;
}

function appendParagraphLine(
  para: ParagraphState,
  source: string,
  afterQuotes: number,
  contentEnd: number,
  quoteDepth: number,
  prevContainerIndent: number,
  wasInParagraph: boolean,
  collectHtml: boolean,
  ranges: { start: number; end: number }[],
): boolean {
  if (
    para.start !== -1 &&
    (quoteDepth !== para.quoteDepth ||
      startsListItem(source, afterQuotes, contentEnd, prevContainerIndent + 3, wasInParagraph))
  ) {
    if (!flushParagraphRange(para, source, collectHtml, ranges)) return false;
  }
  if (para.start === -1) {
    para.start = afterQuotes;
    para.quoteDepth = quoteDepth;
  }
  para.end = contentEnd;
  return true;
}

function stepHtmlBlockLine(
  htmlBlock: HtmlBlockState,
  source: string,
  lineStart: number,
  contentEnd: number,
  ranges: { start: number; end: number }[],
): boolean {
  const { quoteDepth, offset: afterQuotes } = stripBlockquotesAt(source, lineStart, contentEnd);
  if (quoteDepth < htmlBlock.quoteDepth) {
    ranges.push({ start: htmlBlock.start, end: htmlBlock.lastEnd });
    htmlBlock.type = 0;
    return false;
  }
  const isBlank = isBlankRange(source, afterQuotes, contentEnd);
  if (htmlBlock.type >= 6 && isBlank) {
    ranges.push({ start: htmlBlock.start, end: htmlBlock.lastEnd });
    htmlBlock.type = 0;
    return false;
  }
  const exitedList =
    htmlBlock.listMinIndent > 0 &&
    quoteDepth === htmlBlock.quoteDepth &&
    !isBlank &&
    measureIndentAt(source, afterQuotes, contentEnd).spaces < htmlBlock.listMinIndent;
  if (exitedList) {
    ranges.push({ start: htmlBlock.start, end: htmlBlock.lastEnd });
    htmlBlock.type = 0;
    return false;
  }
  htmlBlock.lastEnd = contentEnd;
  if (htmlBlock.type < 6 && matchesHtmlFlowEnd(htmlBlock.type, source, afterQuotes, contentEnd)) {
    ranges.push({ start: htmlBlock.start, end: contentEnd });
    htmlBlock.type = 0;
  }
  return true;
}

function tryStartHtmlBlock(
  source: string,
  state: BlockScanState,
  htmlBlock: HtmlBlockState,
  para: ParagraphState,
  blockLine: { quoteDepth: number; afterQuotes: number; containerIndent: number },
  lineStart: number,
  contentEnd: number,
  prevContainerIndent: number,
  wasInParagraph: boolean,
  ranges: { start: number; end: number }[],
): "matched" | "none" | "fallback" {
  const baseIndent =
    blockLine.quoteDepth === state.listQuoteDepth
      ? Math.min(prevContainerIndent, blockLine.containerIndent)
      : 0;
  const lineContent = findLineHtmlContentOffset(
    source,
    blockLine.afterQuotes,
    contentEnd,
    baseIndent,
    wasInParagraph,
  );
  if (
    lineContent.relSpaces > 3 ||
    lineContent.offset >= contentEnd ||
    source.charCodeAt(lineContent.offset) !== 60
  ) {
    return "none";
  }
  const allowType7 = !wasInParagraph || lineContent.peeledList;
  const flowType = matchHtmlFlowStart(source, lineContent.offset, contentEnd, allowType7);
  if (flowType === 0) return "none";
  if (!flushParagraphRange(para, source, true, ranges)) return "fallback";
  state.inParagraph = false;
  const startOffset =
    blockLine.quoteDepth > 0 || lineContent.peeledList ? lineContent.offset : lineStart;
  if (flowType <= 5 && matchesHtmlFlowEnd(flowType, source, lineContent.offset, contentEnd)) {
    ranges.push({ start: startOffset, end: contentEnd });
  } else {
    htmlBlock.type = flowType;
    htmlBlock.start = startOffset;
    htmlBlock.lastEnd = contentEnd;
    htmlBlock.quoteDepth = blockLine.quoteDepth;
    htmlBlock.listMinIndent =
      blockLine.quoteDepth === state.listQuoteDepth && state.listIndents.length > 0
        ? blockLine.containerIndent
        : 0;
  }
  return "matched";
}

function getTopListIndent(state: BlockScanState): number {
  return state.listIndents.length > 0 ? state.listIndents[state.listIndents.length - 1] : 0;
}

function processHtmlTextLine(
  source: string,
  state: BlockScanState,
  htmlBlock: HtmlBlockState,
  para: ParagraphState,
  blockLine: { quoteDepth: number; afterQuotes: number; containerIndent: number },
  lineStart: number,
  contentEnd: number,
  prevContainerIndent: number,
  wasInParagraph: boolean,
  ranges: { start: number; end: number }[],
): boolean {
  // Text line: check for CommonMark HTML block opener (Types 1-7) when `<` is present on the line.
  const ltOnLine = source.indexOf("<", blockLine.afterQuotes);
  const hasLt = ltOnLine !== -1 && ltOnLine < contentEnd;
  if (hasLt) {
    const htmlStart = tryStartHtmlBlock(
      source,
      state,
      htmlBlock,
      para,
      blockLine,
      lineStart,
      contentEnd,
      prevContainerIndent,
      wasInParagraph,
      ranges,
    );
    if (htmlStart === "fallback") return false;
    if (htmlStart === "matched") return true;
  }

  if (!state.inParagraph) {
    // ATX heading, thematic break, or setext underline
    if (!flushParagraphRange(para, source, true, ranges)) return false;
    if (hasLt && !scanInlineSpan(source, blockLine.afterQuotes, contentEnd, true, ranges)) {
      return false;
    }
    return true;
  }

  // Paragraph text line
  return appendParagraphLine(
    para,
    source,
    blockLine.afterQuotes,
    contentEnd,
    blockLine.quoteDepth,
    prevContainerIndent,
    wasInParagraph,
    true,
    ranges,
  );
}

/**
 * Single-pass O(N) CommonMark scanner for HTML (`htmlFlow` + `htmlText`) ranges.
 * Returns `null` if an ambiguous construct requires `fromMarkdown` fallback.
 */
function scanHtmlRangesFast(source: string): { start: number; end: number }[] | null {
  const ranges: { start: number; end: number }[] = [];
  const state = createBlockScanState();
  const hasCr = source.includes("\r");
  const len = source.length;
  const fence = createFenceState();
  const htmlBlock: HtmlBlockState = {
    type: 0,
    start: 0,
    lastEnd: 0,
    quoteDepth: 0,
    listMinIndent: 0,
  };
  const para: ParagraphState = { start: -1, end: -1, quoteDepth: 0 };

  const lineEnd: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  let lineStart = 0;
  while (lineStart < len) {
    findLineEndInto(source, lineStart, lineEnd, hasCr);
    const { contentEnd, nextLineStart } = lineEnd;

    if (fence.active && stepFenceLine(fence, source, lineStart, contentEnd, null)) {
      lineStart = nextLineStart;
      continue;
    }
    if (
      htmlBlock.type !== 0 &&
      stepHtmlBlockLine(htmlBlock, source, lineStart, contentEnd, ranges)
    ) {
      lineStart = nextLineStart;
      continue;
    }

    const wasInParagraph = state.inParagraph;
    const prevContainerIndent = getTopListIndent(state);
    const blockLine = classifyBlockLine(state, source, lineStart, contentEnd);

    if (blockLine.kind === "blank" || blockLine.kind === "indented-code") {
      if (!flushParagraphRange(para, source, true, ranges)) return null;
      lineStart = nextLineStart;
      continue;
    }

    if (blockLine.kind === "fence") {
      if (!flushParagraphRange(para, source, true, ranges)) return null;
      enterFence(fence, blockLine, 0);
      lineStart = nextLineStart;
      continue;
    }

    if (
      !processHtmlTextLine(
        source,
        state,
        htmlBlock,
        para,
        blockLine,
        lineStart,
        contentEnd,
        prevContainerIndent,
        wasInParagraph,
        ranges,
      )
    ) {
      return null;
    }
    lineStart = nextLineStart;
  }

  if (htmlBlock.type !== 0) {
    ranges.push({ start: htmlBlock.start, end: htmlBlock.lastEnd });
  }
  if (!flushParagraphRange(para, source, true, ranges)) return null;
  return ranges;
}

function processCodeTextLine(
  source: string,
  state: BlockScanState,
  para: ParagraphState,
  blockLine: { quoteDepth: number; afterQuotes: number },
  contentEnd: number,
  prevContainerIndent: number,
  wasInParagraph: boolean,
  ranges: { start: number; end: number }[],
): boolean {
  if (!state.inParagraph) {
    if (!flushParagraphRange(para, source, false, ranges)) return false;
    return scanInlineSpan(source, blockLine.afterQuotes, contentEnd, false, ranges);
  }
  return appendParagraphLine(
    para,
    source,
    blockLine.afterQuotes,
    contentEnd,
    blockLine.quoteDepth,
    prevContainerIndent,
    wasInParagraph,
    false,
    ranges,
  );
}

/**
 * Single-pass O(N) CommonMark scanner for fenced code, indented code, and inline code
 * ranges with `htmlFlow` and `htmlText` disabled.
 * Returns `null` if an ambiguous construct requires `fromMarkdown` fallback.
 */
function scanCodeRangesFast(source: string): { start: number; end: number }[] | null {
  const ranges: { start: number; end: number }[] = [];
  const state = createBlockScanState();
  const hasCr = source.includes("\r");
  const len = source.length;
  const fence = createFenceState();
  const para: ParagraphState = { start: -1, end: -1, quoteDepth: 0 };

  let indentedStart = -1;
  let indentedLastNonBlankEnd = -1;

  const flushIndented = (): void => {
    if (indentedStart !== -1) {
      ranges.push({ start: indentedStart, end: indentedLastNonBlankEnd });
      indentedStart = -1;
      indentedLastNonBlankEnd = -1;
    }
  };

  let lineStart = 0;
  while (lineStart < len) {
    const { contentEnd, nextLineStart } = findLineEnd(source, lineStart, hasCr);

    if (fence.active && stepFenceLine(fence, source, lineStart, contentEnd, ranges)) {
      lineStart = nextLineStart;
      continue;
    }

    const wasInParagraph = state.inParagraph;
    const prevContainerIndent = getTopListIndent(state);
    const blockLine = classifyBlockLine(state, source, lineStart, contentEnd);

    if (blockLine.kind === "indented-code") {
      if (!flushParagraphRange(para, source, false, ranges)) return null;
      if (indentedStart === -1) {
        indentedStart = blockLine.quoteDepth > 0 ? blockLine.afterQuotes : lineStart;
      }
      indentedLastNonBlankEnd = contentEnd;
      lineStart = nextLineStart;
      continue;
    }

    if (blockLine.kind === "blank") {
      if (!flushParagraphRange(para, source, false, ranges)) return null;
      if (!state.inIndentedCode) flushIndented();
      lineStart = nextLineStart;
      continue;
    }

    flushIndented();

    if (blockLine.kind === "fence") {
      if (!flushParagraphRange(para, source, false, ranges)) return null;
      enterFence(fence, blockLine, blockLine.quoteDepth > 0 ? blockLine.afterQuotes : lineStart);
      lineStart = nextLineStart;
      continue;
    }

    if (
      !processCodeTextLine(
        source,
        state,
        para,
        blockLine,
        contentEnd,
        prevContainerIndent,
        wasInParagraph,
        ranges,
      )
    ) {
      return null;
    }
    lineStart = nextLineStart;
  }

  if (fence.active) {
    ranges.push({ start: fence.start, end: len });
  }
  flushIndented();
  if (!flushParagraphRange(para, source, false, ranges)) return null;
  return ranges;
}

function findHtmlRangesFallback(source: string): { start: number; end: number }[] {
  const htmlRanges: { start: number; end: number }[] = [];
  function findHtml(node: Nodes) {
    if (node.type === "html" && node.position) {
      htmlRanges.push({ start: node.position.start.offset!, end: node.position.end.offset! });
    } else if ("children" in node) node.children.forEach(findHtml);
  }
  findHtml(fromMarkdown(source));
  return htmlRanges;
}

function findCodeRangesFallback(source: string): { start: number; end: number }[] {
  const codeRanges: { start: number; end: number }[] = [];
  const tree = fromMarkdown(source, {
    extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }],
  });
  function protectCode(node: Nodes) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) codeRanges.push({ start, end });
    } else if ("children" in node) node.children.forEach(protectCode);
  }
  protectCode(tree);
  return codeRanges;
}

function convertSpecialTag(raw: string, second: number): string | null {
  if (second === 33 && raw.startsWith("<!--")) return "";
  if (second === 115 || second === 83) {
    const summary = SUMMARY_TAG_RE.exec(raw);
    if (summary) {
      const title = normalizeMarkdownHtml(summary[1]).trim();
      // Single-line trimmed markdown always produces a single block spanning [0, title.length].
      if (!title.includes("\n") && !title.includes("\r")) {
        return `**${title}**\n\n`;
      }
      // A summary is one bold paragraph, even when its HTML title uses headings
      // or several block wrappers. Slice AST blocks so inline code stays literal.
      const inline = fromMarkdown(title)
        .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
        .join(" ");
      return `**${inline}**\n\n`;
    }
  }
  if (second === 99 || second === 67) {
    const code = CODE_TAG_RE.exec(raw);
    if (code) {
      return inlineCode(code[1].replace(HTML_ENTITY_RE, (entity) => decodeString(entity)));
    }
  }
  return null;
}

function isStartsAfterBoundary(
  source: string,
  name: string,
  closing: boolean,
  prev: { name: string; end: number } | null,
  offset: number,
): boolean {
  if (closing || !BLOCK_TAGS.has(name)) return false;
  if (!prev) return isWhitespaceRange(source, 0, offset);
  return BLOCK_TAGS.has(prev.name) && isWhitespaceRange(source, prev.end, offset);
}

function resolvePairedEnd(source: string, rangeStart: number, rangeEnd: number): number {
  if (source.charCodeAt(rangeStart) !== 60) return rangeEnd;
  const nextChar = source.charCodeAt(rangeStart + 1);
  if (nextChar !== 99 && nextChar !== 67 && nextChar !== 115 && nextChar !== 83) return rangeEnd;
  PAIRED_TAG.lastIndex = rangeStart;
  const paired = PAIRED_TAG.exec(source);
  if (!paired) return rangeEnd;
  const pairedEnd = rangeStart + paired[0].length;
  return pairedEnd > rangeEnd ? pairedEnd : rangeEnd;
}

/** Convert comment HTML to Markdown while preserving the original spelling of code. */
export function normalizeMarkdownHtml(source: string): string {
  if (!source.includes("<")) return source;
  const htmlRanges = scanHtmlRangesFast(source) ?? findHtmlRangesFallback(source);
  if (htmlRanges.length === 0) return source;
  // Disable HTML parsing so code inside <details> remains visible to the Markdown parser.
  const codeRanges = scanCodeRangesFast(source) ?? findCodeRangesFallback(source);
  const mathRanges = scanMarkdownMath(source);
  const protectedRanges = mergeRanges(codeRanges, mathRanges);
  // Only `<br>` reads these, so a source without one skips the extra parse.
  const tableRanges =
    BR_TAG_RE.test(source) && source.includes("|")
      ? collectTableRanges(source, protectedRanges)
      : [];
  const links: (string | undefined)[] = [];
  let previousTag: { name: string; end: number } | null = null;
  let protectedIndex = 0;
  let tableIndex = 0;
  const convert = (raw: string, offset: number): string => {
    while (
      protectedIndex < protectedRanges.length &&
      protectedRanges[protectedIndex].end <= offset
    ) {
      protectedIndex++;
    }
    if (
      protectedIndex < protectedRanges.length &&
      offset >= protectedRanges[protectedIndex].start
    ) {
      return raw;
    }
    const second = raw.charCodeAt(1);
    const special = convertSpecialTag(raw, second);
    if (special !== null) return special;
    const closing = second === 47;
    const name = TAG_NAME_RE.exec(raw)?.[1].toLowerCase() ?? "";
    const prev = previousTag;
    previousTag = { name, end: offset + raw.length };
    if (EMPHASIS[name]) return EMPHASIS[name];
    let inTable = false;
    if (name === "br" && !closing && tableRanges.length > 0) {
      while (tableIndex < tableRanges.length && tableRanges[tableIndex].end <= offset) {
        tableIndex++;
      }
      inTable = tableIndex < tableRanges.length && offset >= tableRanges[tableIndex].start;
    }
    // Each gap is inspected once, rather than searching the complete prefix
    // for a preceding tag on every table row or nested block.
    const startsAfterBoundary = isStartsAfterBoundary(source, name, closing, prev, offset);
    const boundary = layoutBoundary(
      name,
      source,
      raw,
      offset,
      closing,
      startsAfterBoundary,
      inTable,
    );
    if (boundary !== null) return boundary;
    if (name === "a") return markdownAnchor(raw, closing, links);
    if (name === "img" && !closing) return markdownImage(raw);
    return "";
  };
  const parts: string[] = [];
  let cursor = 0;
  for (const range of htmlRanges) {
    if (range.start < cursor) continue;
    if (range.start > cursor) parts.push(source.slice(cursor, range.start));
    // Inline HTML code has separate opening/closing AST nodes. Convert the pair
    // together so its contents keep backslashes and get a safe backtick delimiter.
    const end = resolvePairedEnd(source, range.start, range.end);
    parts.push(
      source
        .slice(range.start, end)
        .replace(HTML, (raw, offset) => convert(raw, range.start + offset)),
    );
    cursor = end;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts.join("");
}

function attributesFallback(tag: string): Record<string, string> {
  let result: Record<string, string> = {};
  const parser = new Parser({
    onopentag: (_name, value) => {
      result = value;
    },
  });
  parser.end(tag);
  return result;
}

function findAttrNameEnd(tag: string, start: number, len: number): number {
  let pos = start;
  while (pos < len) {
    const c = tag.charCodeAt(pos);
    if (c === 61 || c === 62 || c === 47 || isWhitespaceCode(tag, pos)) break;
    pos++;
  }
  return pos;
}

function readAttrValue(
  tag: string,
  start: number,
  len: number,
): { value: string; nextPos: number } | null {
  let pos = skipWhitespace(tag, start);
  if (pos >= len) return { value: "", nextPos: pos };
  const q = tag.charCodeAt(pos);
  if (q === 34 || q === 39) {
    const closeQ = tag.indexOf(q === 34 ? '"' : "'", pos + 1);
    if (closeQ === -1) return null;
    return { value: tag.slice(pos + 1, closeQ), nextPos: closeQ + 1 };
  }
  const valStart = pos;
  while (pos < len) {
    const c = tag.charCodeAt(pos);
    if (c === 62 || isWhitespaceCode(tag, pos)) break;
    pos++;
  }
  return { value: tag.slice(valStart, pos), nextPos: pos };
}

function attributes(tag: string): Record<string, string> {
  if (tag.includes("&")) return attributesFallback(tag);
  const len = tag.length;
  let pos = 1;
  while (pos < len && isTagNameRestCode(tag.charCodeAt(pos))) pos++;
  const result: Record<string, string> = {};
  while (pos < len) {
    pos = skipWhitespace(tag, pos);
    if (pos >= len) break;
    const ch = tag.charCodeAt(pos);
    if (ch === 62 || ch === 47) break;
    const nameEnd = findAttrNameEnd(tag, pos, len);
    if (nameEnd === pos) return attributesFallback(tag);
    const name = tag.slice(pos, nameEnd).toLowerCase();
    pos = skipWhitespace(tag, nameEnd);
    let value = "";
    if (pos < len && tag.charCodeAt(pos) === 61) {
      const parsed = readAttrValue(tag, pos + 1, len);
      if (!parsed) return attributesFallback(tag);
      value = parsed.value;
      pos = parsed.nextPos;
    }
    if (!(name in result)) result[name] = value;
  }
  return result;
}

function markdownUrl(url: string): string {
  return url.replace(URL_ESCAPE_RE, (character) => encodeURIComponent(character));
}

function inlineCode(content: string): string {
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 96) {
      run++;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const marker = "`".repeat(maxRun + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${marker}${padding}${content}${padding}${marker}`;
}

function markdownAnchor(raw: string, closing: boolean, links: (string | undefined)[]): string {
  if (closing) {
    const href = links.pop();
    return href === undefined ? "" : `](<${markdownUrl(href)}>)`;
  }
  const { href } = attributes(raw);
  links.push(href);
  return href === undefined ? "" : "[";
}

function markdownImage(raw: string): string {
  const { src, alt = "" } = attributes(raw);
  return src ? `![${alt.replace(ALT_ESCAPE_RE, "\\$&")}](<${markdownUrl(src)}>)` : alt;
}

function blockBoundary(
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string {
  if (closing) {
    const after = offset + raw.length;
    if (source.charCodeAt(after) === 10 && source.charCodeAt(after + 1) === 10) return "";
    const pos = skipWhitespace(source, after);
    if (pos === source.length) return "";
    if (source.charCodeAt(pos) === 60 && source.charCodeAt(pos + 1) === 47) {
      CLOSING_TAG_NAME_STICKY.lastIndex = pos + 2;
      const nextClosingTag = CLOSING_TAG_NAME_STICKY.exec(source);
      if (nextClosingTag && BLOCK_TAGS.has(nextClosingTag[1].toLowerCase())) return "";
    }
  } else if (startsAfterBoundary) {
    return "";
  }
  return "\n\n";
}

export const CELL_LINE_BREAK = " \u2028 ";

function layoutBoundary(
  name: string,
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
  inTable: boolean,
): string | null {
  // Inside GFM table cells, emit ` \u2028 ` so row boundaries stay intact while giving flanking
  // emphasis/strikethrough delimiters and URLs/autolinks whitespace boundaries on both sides before
  // the cell-scoped parser turns ` \u2028 ` back into a `LineBreak` node.
  if (name === "br") {
    if (closing) return "";
    return inTable ? CELL_LINE_BREAK : "  \n";
  }
  if (name === "summary") return closing ? "**\n\n" : "**";
  if (name === "details")
    return (closing ? offset + raw.length === source.length : offset === 0) ? "" : "\n\n";
  if (BLOCK_TAGS.has(name)) return blockBoundary(source, raw, offset, closing, startsAfterBoundary);
  if ((name === "td" || name === "th") && closing) {
    NEXT_TD_TH.lastIndex = offset + raw.length;
    return NEXT_TD_TH.test(source) ? " " : "";
  }
  return null;
}

function hasNonWhitespaceAfterNewline(value: string): boolean {
  const lastNewline = value.lastIndexOf("\n");
  return !isWhitespaceRange(value, lastNewline + 1, value.length);
}

function isTableWrapperTag(raw: string, inCode: boolean): boolean {
  if (inCode) return false;
  if (raw.startsWith("<!--")) return true;
  const name = TABLE_WRAPPER_NAME_RE.exec(raw)?.[1].toLowerCase();
  return name === "summary" || name === "details" || (name !== undefined && BLOCK_TAGS.has(name));
}

function skipSpacesAndTabs(source: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit && (source.charCodeAt(i) === 32 || source.charCodeAt(i) === 9)) i++;
  return i;
}

function trimSpacesAndTabsEnd(source: string, start: number, limit: number): number {
  let end = limit;
  while (end > start && (source.charCodeAt(end - 1) === 32 || source.charCodeAt(end - 1) === 9)) {
    end--;
  }
  return end;
}

function matchGfmDelimiterCell(source: string, start: number, end: number): number {
  let i = skipSpacesAndTabs(source, start, end);
  if (i < end && source.charCodeAt(i) === 58) i++;
  const dashStart = i;
  while (i < end && source.charCodeAt(i) === 45) i++;
  if (i === dashStart) return -1;
  if (i < end && source.charCodeAt(i) === 58) i++;
  return skipSpacesAndTabs(source, i, end);
}

function parseGfmDelimiterRow(source: string, from: number, limit: number): number {
  let start = skipSpacesAndTabs(source, from, limit);
  let end = trimSpacesAndTabsEnd(source, start, limit);
  if (start >= end) return 0;
  let hasPipe = false;
  if (source.charCodeAt(start) === 124) {
    hasPipe = true;
    start++;
  }
  if (end > start && source.charCodeAt(end - 1) === 124) {
    hasPipe = true;
    end--;
  }
  let cols = 0;
  let i = start;
  while (i <= end) {
    i = matchGfmDelimiterCell(source, i, end);
    if (i === -1) return 0;
    cols++;
    if (i === end) break;
    if (source.charCodeAt(i) !== 124) return 0;
    hasPipe = true;
    i++;
  }
  return hasPipe ? cols : 0;
}

function countGfmHeaderColumns(source: string, from: number, limit: number): number {
  let start = from;
  let end = limit;
  while (start < end && (source.charCodeAt(start) === 32 || source.charCodeAt(start) === 9))
    start++;
  while (end > start && (source.charCodeAt(end - 1) === 32 || source.charCodeAt(end - 1) === 9))
    end--;
  if (start >= end) return 0;
  let hasPipe = false;
  if (source.charCodeAt(start) === 124) {
    hasPipe = true;
    start++;
  }
  let pipes = 0;
  let trailingPipe = false;
  let i = start;
  while (i < end) {
    const ch = source.charCodeAt(i);
    if (ch === 92 && i + 1 < end) {
      const next = source.charCodeAt(i + 1);
      if (next === 124 || next === 92) {
        i += 2;
        trailingPipe = false;
        continue;
      }
    }
    if (ch === 124) {
      hasPipe = true;
      if (i + 1 === end) {
        trailingPipe = true;
      } else {
        pipes++;
      }
    } else {
      trailingPipe = false;
    }
    i++;
  }
  if (!hasPipe) return 0;
  if (start === end && trailingPipe) return 0;
  return pipes + 1;
}

function isTableBodyInterrupt(
  source: string,
  afterQuotes: number,
  contentEnd: number,
  containerIndent: number,
): boolean {
  const { spaces, offset } = measureIndentAt(source, afterQuotes, contentEnd);
  if (offset === contentEnd) return true;
  const relSpaces = spaces - containerIndent;
  if (relSpaces > 3) return false;
  const first = source.charCodeAt(offset);
  if (first === 35) {
    let p = offset;
    while (p < contentEnd && source.charCodeAt(p) === 35) p++;
    if (
      p - offset <= 6 &&
      (p === contentEnd || source.charCodeAt(p) === 32 || source.charCodeAt(p) === 9)
    ) {
      return true;
    }
  }
  if (first === 96 || first === 126) {
    if (parseFenceOpenerAt(source, afterQuotes, contentEnd, containerIndent + 3)) return true;
  }
  if (first === 45 || first === 42 || first === 95) {
    if (isThematicBreakRange(source, offset, contentEnd)) return true;
  }
  if (
    matchListMarkerAt(source, afterQuotes, contentEnd, containerIndent + 3, {
      allowEmpty: false,
      disallowOrderedNonOne: true,
    })
  ) {
    return true;
  }
  return false;
}

function scanGfmTableBody(
  tableSource: string,
  startLine: number,
  len: number,
  hasCr: boolean,
  quoteDepth: number,
  containerIndent: number,
  listMinIndent: number,
  initialEnd: number,
): { tableEnd: number; nextLineStart: number } {
  let tableEnd = initialEnd;
  let bodyStart = startLine;
  const bodyLine: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  while (bodyStart < len) {
    findLineEndInto(tableSource, bodyStart, bodyLine, hasCr);
    const bodyQuotes = stripBlockquotesAt(tableSource, bodyStart, bodyLine.contentEnd);
    if (bodyQuotes.quoteDepth !== quoteDepth) break;
    if (isBlankRange(tableSource, bodyQuotes.offset, bodyLine.contentEnd)) break;
    if (
      listMinIndent > 0 &&
      measureIndentAt(tableSource, bodyQuotes.offset, bodyLine.contentEnd).spaces < listMinIndent
    ) {
      break;
    }
    if (
      isTableBodyInterrupt(tableSource, bodyQuotes.offset, bodyLine.contentEnd, containerIndent)
    ) {
      break;
    }
    tableEnd = bodyLine.contentEnd;
    bodyStart = bodyLine.nextLineStart;
  }
  return { tableEnd, nextLineStart: bodyStart };
}

function tryMatchGfmTable(
  tableSource: string,
  state: BlockScanState,
  blockLine: { quoteDepth: number; afterQuotes: number; containerIndent: number },
  lineStart: number,
  contentEnd: number,
  nextLineStart: number,
  len: number,
  hasCr: boolean,
  prevContainerIndent: number,
  wasInParagraph: boolean,
): { start: number; end: number; nextLineStart: number } | null {
  const nextLine = findLineEnd(tableSource, nextLineStart, hasCr);
  const nextQuotes = stripBlockquotesAt(tableSource, nextLineStart, nextLine.contentEnd);
  if (nextQuotes.quoteDepth !== blockLine.quoteDepth) return null;
  const nextIndent = measureIndentAt(tableSource, nextQuotes.offset, nextLine.contentEnd);
  const relNextIndent = nextIndent.spaces - blockLine.containerIndent;
  if (relNextIndent < 0 || relNextIndent > 3 || nextIndent.offset >= nextLine.contentEnd) {
    return null;
  }
  const delimCols = parseGfmDelimiterRow(tableSource, nextIndent.offset, nextLine.contentEnd);
  if (delimCols === 0) return null;
  const baseIndent =
    blockLine.quoteDepth === state.listQuoteDepth
      ? Math.min(prevContainerIndent, blockLine.containerIndent)
      : 0;
  const headerInfo = findLineHtmlContentOffset(
    tableSource,
    blockLine.afterQuotes,
    contentEnd,
    baseIndent,
    wasInParagraph,
  );
  if (countGfmHeaderColumns(tableSource, headerInfo.offset, contentEnd) !== delimCols) {
    return null;
  }
  const tableStart = blockLine.quoteDepth > 0 ? blockLine.afterQuotes : lineStart;
  const listMinIndent =
    blockLine.quoteDepth === state.listQuoteDepth && state.listIndents.length > 0
      ? blockLine.containerIndent
      : 0;
  const body = scanGfmTableBody(
    tableSource,
    nextLine.nextLineStart,
    len,
    hasCr,
    blockLine.quoteDepth,
    blockLine.containerIndent,
    listMinIndent,
    nextLine.contentEnd,
  );
  return { start: tableStart, end: body.tableEnd, nextLineStart: body.nextLineStart };
}

function scanGfmTableRangesFast(tableSource: string): { start: number; end: number }[] {
  const tableRanges: { start: number; end: number }[] = [];
  if (!tableSource.includes("|")) return tableRanges;

  const state = createBlockScanState();
  const hasCr = tableSource.includes("\r");
  const len = tableSource.length;
  const fence = createFenceState();

  const lineEnd: LineEnd = { contentEnd: 0, nextLineStart: 0 };
  let lineStart = 0;
  while (lineStart < len) {
    findLineEndInto(tableSource, lineStart, lineEnd, hasCr);
    const { contentEnd, nextLineStart } = lineEnd;

    if (fence.active && stepFenceLine(fence, tableSource, lineStart, contentEnd, null)) {
      lineStart = nextLineStart;
      continue;
    }

    const prevContainerIndent =
      state.listIndents.length > 0 ? state.listIndents[state.listIndents.length - 1] : 0;
    const wasInParagraph = state.inParagraph;
    const blockLine = classifyBlockLine(state, tableSource, lineStart, contentEnd);

    if (blockLine.kind === "blank" || blockLine.kind === "indented-code") {
      lineStart = nextLineStart;
      continue;
    }

    if (blockLine.kind === "fence") {
      enterFence(fence, blockLine, 0);
      lineStart = nextLineStart;
      continue;
    }

    // Check if this text line is a GFM table header row followed by a matching delimiter row.
    const pipeIdx = tableSource.indexOf("|", blockLine.afterQuotes);
    if (state.inParagraph && pipeIdx !== -1 && pipeIdx < contentEnd && nextLineStart < len) {
      const matched = tryMatchGfmTable(
        tableSource,
        state,
        blockLine,
        lineStart,
        contentEnd,
        nextLineStart,
        len,
        hasCr,
        prevContainerIndent,
        wasInParagraph,
      );
      if (matched) {
        tableRanges.push({ start: matched.start, end: matched.end });
        state.inParagraph = false;
        lineStart = matched.nextLineStart;
        continue;
      }
    }

    lineStart = nextLineStart;
  }

  return tableRanges;
}

function hasLinePrefixText(
  source: string,
  cursor: number,
  offset: number,
  prevHasPrefix: boolean,
): boolean {
  if (offset <= cursor) return prevHasPrefix;
  const prevNl = source.lastIndexOf("\n", offset - 1);
  if (prevNl >= cursor) {
    for (let index = prevNl + 1; index < offset; index++) {
      const code = source.charCodeAt(index);
      if (code !== 32 && code !== 9 && code !== 13) return true;
    }
    return false;
  }
  if (prevHasPrefix) return true;
  for (let index = cursor; index < offset; index++) {
    const code = source.charCodeAt(index);
    if (code !== 32 && code !== 9 && code !== 13) return true;
  }
  return false;
}

function nextNonWrapperPrefixState(raw: string, inCode: boolean, prevHasPrefix: boolean): boolean {
  if (inCode || CODE_OPEN_RE.test(raw)) {
    if (hasNonWhitespaceAfterNewline(raw)) return true;
    return raw.includes("\n") ? false : prevHasPrefix;
  }
  return raw.includes("\n") ? false : prevHasPrefix;
}

function collectTableRanges(
  source: string,
  codeRanges: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  if (!source.includes("|")) return [];
  if (!source.includes("<")) return scanGfmTableRangesFast(source);

  let cursor = 0;
  let codeIndex = 0;
  let lineHasPrefixText = false;
  let parts: string[] | null = null;
  let copyFrom = 0;
  HTML.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = HTML.exec(source)) !== null) {
    const raw = match[0];
    const offset = match.index;
    lineHasPrefixText = hasLinePrefixText(source, cursor, offset, lineHasPrefixText);
    cursor = offset + raw.length;
    while (codeIndex < codeRanges.length && codeRanges[codeIndex].end <= offset) codeIndex++;
    const inCode = codeIndex < codeRanges.length && offset >= codeRanges[codeIndex].start;
    if (!isTableWrapperTag(raw, inCode)) {
      lineHasPrefixText = nextNonWrapperPrefixState(raw, inCode, lineHasPrefixText);
      continue;
    }
    const blanked = raw.replace(NON_NEWLINE_RE, " ");
    let replacement: string;
    if (!lineHasPrefixText && blanked.length > 0 && !blanked.endsWith("\n")) {
      replacement = `${blanked.slice(0, -1)}\n`;
    } else {
      if (blanked.includes("\n")) lineHasPrefixText = false;
      replacement = blanked;
    }
    if (parts === null) parts = [];
    if (offset > copyFrom) parts.push(source.slice(copyFrom, offset));
    parts.push(replacement);
    copyFrom = cursor;
  }

  if (parts === null) return scanGfmTableRangesFast(source);
  if (copyFrom < source.length) parts.push(source.slice(copyFrom));
  return scanGfmTableRangesFast(parts.join(""));
}

function appendMergedRange(merged: MathRange[], current: MathRange): void {
  const len = merged.length;
  if (len > 0) {
    const last = merged[len - 1];
    if (current.start <= last.end) {
      if (current.end > last.end) last.end = current.end;
      return;
    }
  }
  merged.push({ start: current.start, end: current.end });
}

function mergeUnsorted(sorted: MathRange[]): MathRange[] {
  sorted.sort((left, right) => left.start - right.start);
  const first = sorted[0];
  const merged: MathRange[] = [{ start: first.start, end: first.end }];
  for (let i = 1; i < sorted.length; i++) {
    appendMergedRange(merged, sorted[i]);
  }
  return merged;
}

function mergeSingleRanges(ranges: readonly MathRange[]): MathRange[] {
  const len = ranges.length;
  if (len === 0) return [];
  const first = ranges[0];
  if (len === 1) return [{ start: first.start, end: first.end }];
  const merged: MathRange[] = [{ start: first.start, end: first.end }];
  let prevStart = first.start;
  for (let i = 1; i < len; i++) {
    const current = ranges[i];
    if (current.start < prevStart) {
      return mergeUnsorted([...ranges]);
    }
    prevStart = current.start;
    appendMergedRange(merged, current);
  }
  return merged;
}

export function mergeRanges(a: readonly MathRange[], b: readonly MathRange[]): MathRange[] {
  const aLen = a.length;
  const bLen = b.length;
  if (aLen === 0) return bLen === 0 ? [] : mergeSingleRanges(b);
  if (bLen === 0) return mergeSingleRanges(a);

  const merged: MathRange[] = [];
  let i = 0;
  let j = 0;
  let prevAStart = Number.NEGATIVE_INFINITY;
  let prevBStart = Number.NEGATIVE_INFINITY;

  while (i < aLen && j < bLen) {
    const ra = a[i];
    const rb = b[j];
    if (ra.start < prevAStart || rb.start < prevBStart) {
      return mergeUnsorted([...a, ...b]);
    }
    if (ra.start <= rb.start) {
      prevAStart = ra.start;
      appendMergedRange(merged, ra);
      i++;
    } else {
      prevBStart = rb.start;
      appendMergedRange(merged, rb);
      j++;
    }
  }

  while (i < aLen) {
    const current = a[i++];
    if (current.start < prevAStart) {
      return mergeUnsorted([...a, ...b]);
    }
    prevAStart = current.start;
    appendMergedRange(merged, current);
  }

  while (j < bLen) {
    const current = b[j++];
    if (current.start < prevBStart) {
      return mergeUnsorted([...a, ...b]);
    }
    prevBStart = current.start;
    appendMergedRange(merged, current);
  }

  return merged;
}
