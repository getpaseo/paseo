import { Parser } from "htmlparser2";
import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes, Root } from "mdast";
import { scanMarkdownMath, type MathRange } from "./math";

const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const HTML = new RegExp(
  String.raw`(?<!\\)(?:<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code\s*>|<summary\b[^>]*>[\s\S]*?<\/summary\s*>|${TAG})`,
  "gi",
);
// Every rewrite below is a match of `HTML`, so a source without one of these openers is unchanged.
const MAY_CONTAIN_HTML = /<(?:!--|\/?[A-Za-z])/;
/** A named, decimal or hexadecimal character reference, as regex source. */
export const CHARACTER_REFERENCE = String.raw`&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);`;
const CHARACTER_REFERENCES = new RegExp(CHARACTER_REFERENCE, "g");
const PAIRED_TAG = /<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/iy;
const SUMMARY_TAG_RE = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i;
const CODE_TAG_RE = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i;
const TAG_NAME_RE = /^<\/?([\w-]+)/;
const TABLE_WRAPPER_NAME_RE = /^<\/?([A-Za-z][A-Za-z0-9-]*)/;
const CLOSING_TAG_NAME_STICKY = /([\w-]+)/y;
const NEXT_TD_TH = /<t[dh]\b/iy;
const BR_TAG_RE = /<br/i;
const CODE_OPEN_RE = /^<code\b/i;
const ALT_ESCAPE_RE = /[[\]\\]/g;
const URL_ESCAPE_RE = /[<>\r\n]/g;
const NON_NEWLINE_RE = /[^\n]/g;
const UNICODE_WS_RE = /\s/;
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

export type ParseMarkdown = (source: string, options?: Options) => Root;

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

function convertSpecialTag(raw: string, second: number, parse: ParseMarkdown): string | null {
  if (second === 33 && raw.startsWith("<!--")) return "";
  if (second === 115 || second === 83) {
    const summary = SUMMARY_TAG_RE.exec(raw);
    if (summary) {
      const title = normalizeMarkdownHtml(summary[1], parse).trim();
      // A summary is one bold paragraph, even when its HTML title uses headings
      // or several block wrappers. Slice AST blocks so inline code stays literal.
      const inline = parse(title)
        .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
        .join(" ");
      return `**${inline}**\n\n`;
    }
  }
  if (second === 99 || second === 67) {
    const code = CODE_TAG_RE.exec(raw);
    if (code) {
      return inlineCode(code[1].replace(CHARACTER_REFERENCES, (entity) => decodeString(entity)));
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
export function normalizeMarkdownHtml(source: string, parse: ParseMarkdown = fromMarkdown): string {
  if (!MAY_CONTAIN_HTML.test(source)) return source;
  const htmlRanges: { start: number; end: number }[] = [];
  function findHtml(node: Nodes) {
    if (node.type === "html" && node.position) {
      htmlRanges.push({ start: node.position.start.offset!, end: node.position.end.offset! });
    } else if ("children" in node) node.children.forEach(findHtml);
  }
  findHtml(parse(source));
  if (htmlRanges.length === 0) return source;
  const codeRanges: { start: number; end: number }[] = [];
  // Disable HTML parsing so code inside <details> remains visible to the Markdown parser.
  const tree = parse(source, {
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
  const mathRanges = scanMarkdownMath(source);
  const protectedRanges = mergeRanges(codeRanges, mathRanges);
  // Only `<br>` reads these, so a source without one skips the extra parse.
  const tableRanges = BR_TAG_RE.test(source)
    ? collectTableRanges(source, protectedRanges, parse)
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
    const special = convertSpecialTag(raw, second, parse);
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

function attributes(tag: string): Record<string, string> {
  let result: Record<string, string> = {};
  const parser = new Parser({
    onopentag: (_name, value) => {
      result = value;
    },
  });
  parser.end(tag);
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

function collectTableRanges(
  source: string,
  codeRanges: readonly { start: number; end: number }[],
  parse: ParseMarkdown,
): { start: number; end: number }[] {
  let cursor = 0;
  let codeIndex = 0;
  let lineHasPrefixText = false;
  // Advance line/code state monotonically in a single forward pass so large single-line HTML tables stay O(n)
  // while nested leading wrappers (e.g. `<details><summary>Results</summary><div>| A | B |`) follow
  // line breaks introduced by earlier masked tags.
  const tableSource = source.replace(HTML, (raw, offset: number) => {
    for (let index = cursor; index < offset; index++) {
      const code = source.charCodeAt(index);
      if (code === 10) lineHasPrefixText = false;
      else if (code !== 32 && code !== 9 && code !== 13) lineHasPrefixText = true;
    }
    cursor = offset + raw.length;
    while (codeIndex < codeRanges.length && codeRanges[codeIndex].end <= offset) codeIndex++;
    const inCode = codeIndex < codeRanges.length && offset >= codeRanges[codeIndex].start;
    if (!isTableWrapperTag(raw, inCode)) {
      if (inCode || CODE_OPEN_RE.test(raw)) {
        if (hasNonWhitespaceAfterNewline(raw)) lineHasPrefixText = true;
        else if (raw.includes("\n")) lineHasPrefixText = false;
      } else if (raw.includes("\n")) {
        lineHasPrefixText = false;
      }
      return raw;
    }
    const blanked = raw.replace(NON_NEWLINE_RE, " ");
    if (!lineHasPrefixText && blanked.length > 0 && !blanked.endsWith("\n")) {
      return `${blanked.slice(0, -1)}\n`;
    }
    if (blanked.includes("\n")) lineHasPrefixText = false;
    return blanked;
  });
  const tableRanges: { start: number; end: number }[] = [];
  function findTables(node: Nodes) {
    if (node.type === "table" && node.position) {
      const start = node.position.start.offset;
      const end = node.position.end.offset;
      if (start !== undefined && end !== undefined) tableRanges.push({ start, end });
    } else if ("children" in node) node.children.forEach(findTables);
  }
  findTables(
    parse(tableSource, {
      extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    }),
  );
  return tableRanges;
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
