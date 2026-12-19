import { Parser } from "htmlparser2";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { decodeString } from "micromark-util-decode-string";
import type { Nodes } from "mdast";
import { describe, expect, it } from "vitest";
import { mergeRanges, normalizeMarkdownHtml } from "./html";
import { isOffsetInRanges, scanMarkdownMath, type MathRange } from "./math";

function baselineMergeRanges(a: readonly MathRange[], b: readonly MathRange[]): MathRange[] {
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

const BASELINE_ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
const BASELINE_TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${BASELINE_ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;
const BASELINE_HTML = new RegExp(
  String.raw`(?<!\\)(?:<!--[\s\S]*?-->|<code\b[^>]*>[\s\S]*?<\/code\s*>|<summary\b[^>]*>[\s\S]*?<\/summary\s*>|${BASELINE_TAG})`,
  "gi",
);
const BASELINE_BLOCK_TAGS = new Set([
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
const BASELINE_EMPHASIS: Readonly<Record<string, string>> = {
  b: "**",
  strong: "**",
  i: "*",
  em: "*",
};

function baselineAttributes(tag: string): Record<string, string> {
  let result: Record<string, string> = {};
  const parser = new Parser({
    onopentag: (_name, value) => {
      result = value;
    },
  });
  parser.end(tag);
  return result;
}

function baselineMarkdownUrl(url: string): string {
  return url.replace(/[<>\r\n]/g, (c) => encodeURIComponent(c));
}

function baselineAnchor(raw: string, closing: boolean, links: (string | undefined)[]): string {
  if (closing) {
    const href = links.pop();
    return href === undefined ? "" : `](<${baselineMarkdownUrl(href)}>)`;
  }
  const { href } = baselineAttributes(raw);
  links.push(href);
  return href === undefined ? "" : "[";
}

function baselineLayoutBoundary(
  name: string,
  source: string,
  raw: string,
  offset: number,
  closing: boolean,
  startsAfterBoundary: boolean,
  inTable: boolean,
): string | null {
  if (name === "br") {
    if (closing) return "";
    return inTable ? " \u2028 " : "  \n";
  }
  if (name === "summary") return closing ? "**\n\n" : "**";
  if (name === "details") {
    return (closing ? offset + raw.length === source.length : offset === 0) ? "" : "\n\n";
  }
  if (BASELINE_BLOCK_TAGS.has(name)) {
    if (closing) {
      const following = source.slice(offset + raw.length);
      if (/^\s*$/.test(following) || following.startsWith("\n\n")) return "";
      const nextClosingTag = /^\s*<\/([\w-]+)/.exec(following);
      if (nextClosingTag && BASELINE_BLOCK_TAGS.has(nextClosingTag[1].toLowerCase())) return "";
    } else if (startsAfterBoundary) {
      return "";
    }
    return "\n\n";
  }
  if ((name === "td" || name === "th") && closing) {
    return /^<t[dh]\b/i.test(source.slice(offset + raw.length)) ? " " : "";
  }
  return null;
}

function baselineIsTableWrapperTag(raw: string, inCode: boolean): boolean {
  if (inCode) return false;
  if (raw.startsWith("<!--")) return true;
  const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(raw)?.[1].toLowerCase();
  return (
    name === "summary" ||
    name === "details" ||
    (name !== undefined && BASELINE_BLOCK_TAGS.has(name))
  );
}

function baselineNormalizeMarkdownHtml(source: string): string {
  if (!source.includes("<")) return source;
  const htmlRanges: { start: number; end: number }[] = [];
  function findHtml(node: Nodes) {
    if (node.type === "html" && node.position) {
      htmlRanges.push({ start: node.position.start.offset!, end: node.position.end.offset! });
    } else if ("children" in node) node.children.forEach(findHtml);
  }
  findHtml(fromMarkdown(source));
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
  const mathRanges = scanMarkdownMath(source);
  const protectedRanges = baselineMergeRanges(codeRanges, mathRanges);
  const tableRanges = /<br/i.test(source)
    ? baselineCollectTableRanges(source, protectedRanges)
    : [];
  const links: (string | undefined)[] = [];
  let previousTag: { name: string; end: number } | null = null;
  const convert = (raw: string, offset: number): string => {
    if (isOffsetInRanges(offset, protectedRanges)) return raw;
    if (raw.startsWith("<!--")) return "";
    const summary = /^<summary\b[^>]*>([\s\S]*?)<\/summary\s*>$/i.exec(raw);
    if (summary) {
      const title = baselineNormalizeMarkdownHtml(summary[1]).trim();
      const inline = fromMarkdown(title)
        .children.map(({ position }) => title.slice(position!.start.offset!, position!.end.offset!))
        .join(" ");
      return `**${inline}**\n\n`;
    }
    const code = /^<code\b[^>]*>([\s\S]*?)<\/code\s*>$/i.exec(raw);
    if (code) {
      const content = code[1].replace(
        /&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]+);/g,
        (entity) => decodeString(entity),
      );
      const runs = content.match(/`+/g) ?? [];
      const marker = "`".repeat(Math.max(0, ...runs.map((run) => run.length)) + 1);
      const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
      return `${marker}${padding}${content}${padding}${marker}`;
    }
    const closing = raw.startsWith("</");
    const name = /^<\/?([\w-]+)/.exec(raw)?.[1].toLowerCase() ?? "";
    const startsAfterBoundary = previousTag
      ? BASELINE_BLOCK_TAGS.has(previousTag.name) &&
        /^\s*$/.test(source.slice(previousTag.end, offset))
      : /^\s*$/.test(source.slice(0, offset));
    previousTag = { name, end: offset + raw.length };
    if (BASELINE_EMPHASIS[name]) return BASELINE_EMPHASIS[name];
    const inTable = tableRanges.some(({ start, end }) => offset >= start && offset < end);
    const boundary = baselineLayoutBoundary(
      name,
      source,
      raw,
      offset,
      closing,
      startsAfterBoundary,
      inTable,
    );
    if (boundary !== null) return boundary;
    if (name === "a") return baselineAnchor(raw, closing, links);
    if (name === "img" && !closing) {
      const { src, alt = "" } = baselineAttributes(raw);
      return src ? `![${alt.replace(/[[\]\\]/g, "\\$&")}](<${baselineMarkdownUrl(src)}>)` : alt;
    }
    return "";
  };
  let result = "";
  let cursor = 0;
  for (const range of htmlRanges) {
    if (range.start < cursor) continue;
    result += source.slice(cursor, range.start);
    const paired = /^<(code|summary)\b[^>]*>[\s\S]*?<\/\1\s*>/i.exec(source.slice(range.start));
    const end = paired ? Math.max(range.end, range.start + paired[0].length) : range.end;
    result += source
      .slice(range.start, end)
      .replace(BASELINE_HTML, (raw, offset) => convert(raw, range.start + offset));
    cursor = end;
  }
  return result + source.slice(cursor);
}

function baselineCollectTableRanges(
  source: string,
  codeRanges: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  let cursor = 0;
  let codeIndex = 0;
  let lineHasPrefixText = false;
  const tableSource = source.replace(BASELINE_HTML, (raw, offset: number) => {
    for (let index = cursor; index < offset; index++) {
      const code = source.charCodeAt(index);
      if (code === 10) lineHasPrefixText = false;
      else if (code !== 32 && code !== 9 && code !== 13) lineHasPrefixText = true;
    }
    cursor = offset + raw.length;
    while (codeIndex < codeRanges.length && codeRanges[codeIndex].end <= offset) codeIndex++;
    const inCode = codeIndex < codeRanges.length && offset >= codeRanges[codeIndex].start;
    if (!baselineIsTableWrapperTag(raw, inCode)) {
      if (inCode || /^<code\b/i.test(raw)) {
        const lastNl = raw.lastIndexOf("\n");
        if (/[^\s]/.test(lastNl === -1 ? raw : raw.slice(lastNl + 1))) lineHasPrefixText = true;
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
    fromMarkdown(tableSource, {
      extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    }),
  );
  return tableRanges;
}

describe("mergeRanges", () => {
  it("handles empty and single-sided inputs", () => {
    expect(mergeRanges([], [])).toEqual([]);
    expect(mergeRanges([{ start: 2, end: 5 }], [])).toEqual([{ start: 2, end: 5 }]);
    expect(mergeRanges([], [{ start: 2, end: 5 }])).toEqual([{ start: 2, end: 5 }]);
    expect(
      mergeRanges(
        [
          { start: 0, end: 4 },
          { start: 2, end: 7 },
          { start: 10, end: 12 },
        ],
        [],
      ),
    ).toEqual([
      { start: 0, end: 7 },
      { start: 10, end: 12 },
    ]);
    expect(
      mergeRanges(
        [],
        [
          { start: 10, end: 12 },
          { start: 1, end: 3 },
          { start: 3, end: 6 },
        ],
      ),
    ).toEqual([
      { start: 1, end: 6 },
      { start: 10, end: 12 },
    ]);
  });

  it("merges disjoint sorted ranges in order", () => {
    const a: MathRange[] = [
      { start: 0, end: 5 },
      { start: 20, end: 25 },
      { start: 40, end: 45 },
    ];
    const b: MathRange[] = [
      { start: 10, end: 15 },
      { start: 30, end: 35 },
      { start: 50, end: 55 },
    ];
    expect(mergeRanges(a, b)).toEqual(baselineMergeRanges(a, b));
  });

  it("merges overlapping, nested, adjacent, and duplicate-start ranges", () => {
    const a: MathRange[] = [
      { start: 0, end: 10 },
      { start: 15, end: 20 },
      { start: 30, end: 40 },
      { start: 50, end: 60 },
    ];
    const b: MathRange[] = [
      { start: 2, end: 5 }, // nested inside [0, 10]
      { start: 8, end: 15 }, // bridges [0, 10] and adjacent [15, 20]
      { start: 30, end: 35 }, // same start, shorter
      { start: 30, end: 45 }, // same start, longer
      { start: 60, end: 70 }, // adjacent to [50, 60]
    ];
    expect(mergeRanges(a, b)).toEqual([
      { start: 0, end: 20 },
      { start: 30, end: 45 },
      { start: 50, end: 70 },
    ]);
    expect(mergeRanges(a, b)).toEqual(baselineMergeRanges(a, b));
  });

  it("falls back to sorting when either input is unsorted (including in the drained tail)", () => {
    const unsortedLeft: MathRange[] = [
      { start: 20, end: 25 },
      { start: 5, end: 12 },
    ];
    const sortedRight: MathRange[] = [{ start: 10, end: 15 }];
    expect(mergeRanges(unsortedLeft, sortedRight)).toEqual(
      baselineMergeRanges(unsortedLeft, sortedRight),
    );

    // Unsorted only in the tail of `a` after `b` is exhausted
    const tailUnsortedA: MathRange[] = [
      { start: 10, end: 15 },
      { start: 20, end: 25 },
      { start: 12, end: 18 },
    ];
    const shortB: MathRange[] = [{ start: 0, end: 5 }];
    expect(mergeRanges(tailUnsortedA, shortB)).toEqual(baselineMergeRanges(tailUnsortedA, shortB));

    // Unsorted only in the tail of `b` after `a` is exhausted
    expect(mergeRanges(shortB, tailUnsortedA)).toEqual(baselineMergeRanges(shortB, tailUnsortedA));

    // Both unsorted
    const unsortedB: MathRange[] = [
      { start: 30, end: 35 },
      { start: 1, end: 4 },
      { start: 24, end: 31 },
    ];
    expect(mergeRanges(unsortedLeft, unsortedB)).toEqual(
      baselineMergeRanges(unsortedLeft, unsortedB),
    );
  });

  it("does not mutate input arrays or range objects", () => {
    const a: MathRange[] = [
      { start: 0, end: 5 },
      { start: 10, end: 15 },
    ];
    const b: MathRange[] = [{ start: 3, end: 8 }];
    const result = mergeRanges(a, b);
    result[0].end = 999;
    expect(a).toEqual([
      { start: 0, end: 5 },
      { start: 10, end: 15 },
    ]);
    expect(b).toEqual([{ start: 3, end: 8 }]);
  });

  it("matches baseline across randomized sorted and unsorted inputs", () => {
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const makeRanges = (count: number, sorted: boolean): MathRange[] => {
      const out: MathRange[] = [];
      let pos = 0;
      for (let i = 0; i < count; i++) {
        if (sorted) {
          pos += Math.floor(rand() * 10);
          const len = Math.floor(rand() * 12);
          out.push({ start: pos, end: pos + len });
        } else {
          const start = Math.floor(rand() * 100);
          out.push({ start, end: start + Math.floor(rand() * 15) });
        }
      }
      return out;
    };

    for (let trial = 0; trial < 50; trial++) {
      const a = makeRanges(Math.floor(rand() * 30), trial % 3 !== 0);
      const b = makeRanges(Math.floor(rand() * 30), trial % 4 !== 0);
      expect(mergeRanges(a, b)).toEqual(baselineMergeRanges(a, b));
    }
  });
});

describe("normalizeMarkdownHtml", () => {
  it("returns unchanged text when there is no HTML", () => {
    const cases = [
      "plain markdown without angle brackets",
      "comparison a < b and c > d",
      "inline code `<div>not html</div>` only",
      "```html\n<div>fenced code</div>\n```",
    ];
    for (const source of cases) {
      expect(normalizeMarkdownHtml(source)).toBe(source);
      expect(normalizeMarkdownHtml(source)).toBe(baselineNormalizeMarkdownHtml(source));
    }
  });

  it("matches baseline for HTML tags, comments, summaries, code, links, images, math, and tables", () => {
    const cases = [
      "<!-- hidden comment -->Hello <b>world</b> and <em>italic</em>",
      "<!-- multi\nline\ncomment -->\n<div>first</div><div>second</div>",
      "<div>\n  <p>nested</p>\n</div>\n\nAfter",
      "<div>\u00a0\u3000</div><p>after unicode ws</p>",
      "<details><summary><h3>Title with <code>&lt;tag&gt;</code></h3></summary>\n\nBody with `inline` and $a < b > c$\n</details>",
      "Inline <code>foo `bar` ``baz``</code> and <code>`edge`</code> and <code>&amp;&#x60;&#60;</code>",
      '<a href="https://example.com/a<b>c">Link</a> and <a>no href</a>',
      '<img src="https://example.com/pic.png" alt="a [b] \\ c"> and <img alt="fallback">',
      "Line one<br>Line two<br/>Line three</br>",
      "| Col A | Col B |\n| --- | --- |\n| one<br>two | three |\n\nOutside<br>table",
      "<details><summary>Results</summary><div>| A | B |\n| --- | --- |\n| x<br>y | z |</div></details>",
      "<table><tr><th>H1</th><th>H2</th></tr><tr><td>C1</td><td>C2</td></tr></table>",
      "$$\n<div>math block</div>\n$$\n\n<div>real block</div>",
      "```ts\nconst html = '<div>keep</div>';\n```\n<p>outside</p>",
    ];

    for (const source of cases) {
      expect(normalizeMarkdownHtml(source)).toBe(baselineNormalizeMarkdownHtml(source));
    }
  });

  it("matches baseline on large HTML-dense documents", () => {
    const tableRows = Array.from(
      { length: 400 },
      (_, i) => `<tr><td>Row ${i}</td><td><code>val_${i}</code></td><td><b>${i}</b></td></tr>`,
    ).join("");
    const largeTable = `<table>${tableRows}</table>`;
    expect(normalizeMarkdownHtml(largeTable)).toBe(baselineNormalizeMarkdownHtml(largeTable));

    const richSections = Array.from(
      { length: 150 },
      (_, i) =>
        `<details><summary>Section ${i} <code>&lt;id-${i}&gt;</code></summary>\n` +
        `<div><p>Paragraph ${i} with <a href="https://example.com/${i}">link</a> and $x_${i} < y_${i}$</p>` +
        `<!-- comment ${i} -->\n` +
        `| A | B |\n| --- | --- |\n| a${i}<br>b${i} | c${i} |\n` +
        `</div></details>`,
    ).join("\n\n");
    expect(normalizeMarkdownHtml(richSections)).toBe(baselineNormalizeMarkdownHtml(richSections));
  });

  it("matches baseline across CommonMark HTML block types, containers, inline code, links, and GFM tables", () => {
    const edgeCases = [
      "<pre>\n\n<b>bold</b>\n\n</script>\nafter",
      "<SCRIPT>\nvar x = <b>1</b>;\n</SCRIPT>",
      "<pre/>hello <b>world</b>",
      "<!-->hello <b>world</b>",
      "<!--->hello <b>world</b>",
      "<!-- a -- b -->hello <b>world</b>",
      '<?xml version="1.0"?>\n<b>ok</b>',
      "<!DOCTYPE html>\n<b>ok</b>",
      "<![CDATA[<b>not</b>]]>\n<b>yes</b>",
      "para\n<div>block</div>\nafter",
      'para\n<span class="x">\nstill para\n</span>',
      '<span class="x">\ntype 7 block\n</span>\n\nafter',
      '<a\nhref="https://example.com">multi\nline</a>',
      "\\<b>escaped</b> and \\\\<b>not escaped</b>",
      "<https://example.com/`a`> and <b>bold</b>",
      "<user@example.com> and <b>bold</b>",
      "Array<T> and Map<K, V>",
      "`<div>` and `` `<div>` `` and `foo\n<div>\nbar`",
      "unclosed `<div>`? no: `<div>",
      "\\`<div>`",
      "`\\`<div>`",
      "    <div>indented code</div>\n\n    <b>still indented</b>",
      "-     <div>5 spaces after marker</div>\n- <div>in list</div>",
      "> <div>\n> hello <b>world</b>\n> </div>\noutside <b>ok</b>",
      "- <div>\n  hello <b>world</b>\n  </div>\n\noutside <b>ok</b>",
      "- <div>\noutside <b>ok</b>",
      "# Heading <b>bold</b>\n\nSub <em>em</em>\n===",
      "[link](<https://example.com>) and [link2](<tag>)",
      '[link](https://example.com "<b>title</b>")',
      '[link](https://example.com "`<b>`")',
      "[ref]: <tag>\n\n[ref]",
      "<details><summary><h3>Title</h3>\n\n<p>Sub</p></summary>\nBody\n</details>",
      '<a href="https://a.com?x=1&amp;y=2">link</a>',
      "<a href='single' href=\"dup\">link</a>",
      '<img src="a.png" alt="x &quot;y&quot; [z]">',
      "Para\n| A | B |\n| - | - |\n| 1<br>2 | 3 |",
      "| A \\| B | C |\n| - | - |\n| 1<br>2 | 3 |",
      "> | A | B |\n> | - | - |\n> | 1<br>2 | 3 |",
      "- | A | B |\n  | - | - |\n  | 1<br>2 | 3 |",
      "```\n| A | B |\n| - | - |\n| 1<br>2 | 3 |\n```\nOutside<br>line",
      "<div>first</div>\r\n<p>second<br>third</p>\r\n\r\n| A | B |\r\n| - | - |\r\n| x<br>y | z |",
      "```html\n<div>code</div>\n```\n~~~\n<span>tilde</span>\n~~~",
      "  <summary>indented summary</summary>\n\n<b>after</b>",
      "text\n- item 1 `open\n- item 2 <b>not in code</b> close`",
    ];
    for (const source of edgeCases) {
      expect(normalizeMarkdownHtml(source)).toBe(baselineNormalizeMarkdownHtml(source));
    }
  });
});
