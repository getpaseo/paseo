import { Parser } from "htmlparser2";
import { fromMarkdown, type Options } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes, Root } from "mdast";
import { isOffsetInRanges, scanMarkdownMath, type MathRange } from "./math";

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
  const tableRanges = /<br/i.test(source) ? collectTableRanges(source, protectedRanges, parse) : [];
  const links: (string | undefined)[] = [];
  let previousTag: { name: string; end: number } | null = null;
  const convert = (raw: string, offset: number): string => {
    if (isOffsetInRanges(offset, protectedRanges)) return raw;
    if (raw.startsWith("<!--")) return "";
    const summary = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i.exec(raw);
    if (summary) {
      const title = normalizeMarkdownHtml(summary[1], parse).trim();
      // A summary is one bold paragraph, even when its HTML title uses headings
      // or several block wrappers. Slice AST blocks so inline code stays literal.
      const inline = parse(title)
        .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
        .join(" ");
      return `**${inline}**\n\n`;
    }
    const code = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i.exec(raw);
    if (code)
      return inlineCode(code[1].replace(CHARACTER_REFERENCES, (entity) => decodeString(entity)));
    const closing = raw.startsWith("</");
    const name = /^<\/?([\w-]+)/.exec(raw)?.[1].toLowerCase() ?? "";
    // Each gap is inspected once, rather than searching the complete prefix
    // for a preceding tag on every table row or nested block.
    const startsAfterBoundary = previousTag
      ? BLOCK_TAGS.has(previousTag.name) && /^\s*$/.test(source.slice(previousTag.end, offset))
      : /^\s*$/.test(source.slice(0, offset));
    previousTag = { name, end: offset + raw.length };
    if (EMPHASIS[name]) return EMPHASIS[name];
    const inTable = tableRanges.some(({ start, end }) => offset >= start && offset < end);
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
    if (name === "img" && !closing) {
      const { src, alt = "" } = attributes(raw);
      return src ? `![${alt.replace(/[[\]\\]/g, "\\$&")}](<${markdownUrl(src)}>)` : alt;
    }
    return "";
  };
  let result = "";
  let cursor = 0;
  for (const range of htmlRanges) {
    if (range.start < cursor) continue;
    result += source.slice(cursor, range.start);
    // Inline HTML code has separate opening/closing AST nodes. Convert the pair
    // together so its contents keep backslashes and get a safe backtick delimiter.
    const paired = /^<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/i.exec(source.slice(range.start));
    const end = paired ? Math.max(range.end, range.start + paired[0].length) : range.end;
    result += source
      .slice(range.start, end)
      .replace(HTML, (raw, offset) => convert(raw, range.start + offset));
    cursor = end;
  }
  return result + source.slice(cursor);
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
  return url.replace(/[<>\r\n]/g, (character) => encodeURIComponent(character));
}

function inlineCode(content: string): string {
  const runs = content.match(/`+/g) ?? [];
  const marker = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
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

function blockBoundary(
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
): string {
  if (closing) {
    const following = source.slice(offset + raw.length);
    if (/^\s*$/.test(following) || following.startsWith("\n\n")) return "";
    const nextClosingTag = /^\s*<\/([\w-]+)/.exec(following);
    if (nextClosingTag && BLOCK_TAGS.has(nextClosingTag[1].toLowerCase())) return "";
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
  if ((name === "td" || name === "th") && closing)
    return /^<t[dh]\b/i.test(source.slice(offset + raw.length)) ? " " : "";
  return null;
}

function hasNonWhitespaceAfterNewline(value: string): boolean {
  const lastNewline = value.lastIndexOf("\n");
  return /[^\s]/.test(lastNewline === -1 ? value : value.slice(lastNewline + 1));
}

function isTableWrapperTag(raw: string, inCode: boolean): boolean {
  if (inCode) return false;
  if (raw.startsWith("<!--")) return true;
  const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(raw)?.[1].toLowerCase();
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
      if (inCode || /^<code\b/i.test(raw)) {
        if (hasNonWhitespaceAfterNewline(raw)) lineHasPrefixText = true;
        else if (raw.includes("\n")) lineHasPrefixText = false;
      } else if (raw.includes("\n")) {
        lineHasPrefixText = false;
      }
      return raw;
    }
    const blanked = raw.replace(/[^\n]/g, " ");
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

function mergeRanges(a: readonly MathRange[], b: readonly MathRange[]): MathRange[] {
  if (a.length === 0 && b.length === 0) return [];
  const sorted = [...a, ...b].sort((left, right) => left.start - right.start);
  const merged: MathRange[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const last = merged[merged.length - 1];
    if (current.start <= last.end) {
      if (current.end > last.end) last.end = current.end;
    } else {
      merged.push({ ...current });
    }
  }
  return merged;
}
