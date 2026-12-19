import { describe, expect, it } from "vitest";
import { maskExpressions } from "../astro/parser.js";
import { highlightCode } from "../highlighter.js";
import { findClosingBrace, isRegexStart } from "../js-scanner.js";

function baselineIsRegexStart(text: string, position: number): boolean {
  let previous = position - 1;
  while (
    previous >= 0 &&
    (text.charCodeAt(previous) === 32 ||
      text.charCodeAt(previous) === 9 ||
      text.charCodeAt(previous) === 10 ||
      text.charCodeAt(previous) === 13)
  ) {
    previous--;
  }
  if (previous < 0) return true;

  const character = text[previous]!;
  if (/[)\]}<"'`\d]/.test(character)) return false;
  const code = text.charCodeAt(previous);
  if (code === 62) return previous > 0 && text.charCodeAt(previous - 1) === 61;
  if (!/[A-Za-z_$]/.test(character)) return true;

  let start = previous;
  while (start >= 0 && /[A-Za-z0-9_$]/.test(text[start]!)) start--;
  const keyword = text.slice(start + 1, previous + 1);
  return /^(return|typeof|instanceof|in|of|new|void|delete|yield|await|case|do|else|throw|extends|assert|with)$/.test(
    keyword,
  );
}

function baselineMaskExpressions(text: string): string {
  const characters = text.split("");
  for (let position = 0; position < text.length; position++) {
    if (text.charCodeAt(position) !== 123) continue;
    const closing = findClosingBrace(text, position + 1);
    if (closing < 0) break;
    for (let cursor = position + 1; cursor < closing; cursor++) characters[cursor] = "a";
    position = closing;
  }
  return characters.join("");
}

describe("isRegexStart", () => {
  it("matches baseline for every ASCII character and common non-ASCII characters", () => {
    for (let code = 0; code < 128; code++) {
      const ch = String.fromCharCode(code);
      const sample = `${ch}/re/`;
      expect(isRegexStart(sample, 1)).toBe(baselineIsRegexStart(sample, 1));
    }

    for (const ch of ["é", "λ", "日", "🚀"]) {
      const sample = `${ch}/re/`;
      const slashPos = sample.indexOf("/");
      expect(isRegexStart(sample, slashPos)).toBe(baselineIsRegexStart(sample, slashPos));
    }
  });

  it("matches baseline for all regex-preceding keywords and non-keyword identifiers", () => {
    const keywords = [
      "return",
      "typeof",
      "instanceof",
      "in",
      "of",
      "new",
      "void",
      "delete",
      "yield",
      "await",
      "case",
      "do",
      "else",
      "throw",
      "extends",
      "assert",
      "with",
    ];
    const nonKeywords = [
      "a",
      "x",
      "if",
      "for",
      "let",
      "const",
      "var",
      "foo",
      "bar",
      "returned",
      "myreturn",
      "in2",
      "_in",
      "$of",
      "RETURN",
      "returnA",
      "totalWidth",
      "veryLongIdentifierName",
      "foo_",
      "foo$",
    ];

    for (const word of [...keywords, ...nonKeywords]) {
      for (const sep of ["", " ", "\t", "\n", "\r\n"]) {
        const text = `${word}${sep}/x/`;
        const slashPos = text.indexOf("/");
        expect(isRegexStart(text, slashPos)).toBe(baselineIsRegexStart(text, slashPos));
      }
    }
  });

  it("handles start-of-string, whitespace-only prefix, arrow vs greater-than, and delimiters", () => {
    const cases = [
      "/re/",
      "   \t\n\r/re/",
      "x => /re/",
      "x > /re/",
      "a > b / 2",
      "(a + b) / 2",
      "arr[0] / 2",
      "obj.val / 2",
      "{ a: 1 } / 2",
      '"str" / 2',
      "'str' / 2",
      "`str` / 2",
      "123 / 2",
      "a < /re/",
      "a + /re/",
      "a = /re/",
      "fn(/re/)",
      "[/re/]",
      "{/re/}",
      "a ? /re/ : /re2/",
    ];

    for (const text of cases) {
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "/") {
          expect(isRegexStart(text, i)).toBe(baselineIsRegexStart(text, i));
        }
      }
    }
  });

  it("distinguishes regex containing closing braces from division in findClosingBrace", () => {
    const regexExpr = "return /}/g.test(s) ? 1 : 0}";
    expect(findClosingBrace(regexExpr, 0)).toBe(regexExpr.length - 1);

    const charClassExpr = "const r = /[}]/; return r}";
    expect(findClosingBrace(charClassExpr, 0)).toBe(charClassExpr.length - 1);

    const divisionExpr = "total / 2 + count / 3}";
    expect(findClosingBrace(divisionExpr, 0)).toBe(divisionExpr.length - 1);

    const arrowRegexExpr = "items.filter((x) => /}/i.test(x))}";
    expect(findClosingBrace(arrowRegexExpr, 0)).toBe(arrowRegexExpr.length - 1);
  });
});

describe("maskExpressions", () => {
  it("returns the exact input string when there are no expressions or only empty expressions", () => {
    const noExpr = "<main><h1>Hello World</h1><p>Static HTML content</p></main>";
    expect(maskExpressions(noExpr)).toBe(noExpr);

    const onlyEmpty = "<p>{} {}</p>";
    expect(maskExpressions(onlyEmpty)).toBe(onlyEmpty);

    const unclosed = "<p>{unclosed";
    expect(maskExpressions(unclosed)).toBe(unclosed);
  });

  it("matches baseline for single, many, nested, and multi-line expressions", () => {
    const samples = [
      "<p>{title}</p>",
      "<p>{a} {} {bc} {def}</p>",
      '<div class={active ? "on" : "off"} data-x={{ nested: { deep: 1 } }}>{items.map((x) => <span>{x}</span>)}</div>',
      "<section>\n  {\n    items\n      .filter((x) => /}/g.test(x))\n      .map((x) => x / 2)\n  }\n</section>",
      "<p>{`template ${ { a: 1 } } end`}</p>",
    ];

    for (const sample of samples) {
      expect(maskExpressions(sample)).toBe(baselineMaskExpressions(sample));
    }
  });
});

function reconstructCode(lines: Array<Array<{ text: string }>>): string {
  return lines.map((line) => line.map((token) => token.text).join("")).join("\n");
}

describe("Astro and Vue template highlighting", () => {
  it("highlights Astro templates with 0 expressions", () => {
    const code = `---
const heading: string = "Static";
---
<main class="container">
  <h1>Static heading</h1>
  <p>No expressions here.</p>
</main>`;
    const lines = highlightCode(code, "Static.astro");
    expect(reconstructCode(lines)).toBe(code);
    expect(lines.flat()).toEqual(
      expect.arrayContaining([
        { text: "const", style: "keyword" },
        { text: "string", style: "type" },
        { text: "main", style: "tag" },
      ]),
    );
  });

  it("highlights Astro templates with many, nested, and multi-line expressions", () => {
    const code = `---
const items = [1, 2, 3];
---
<section>
  {
    items
      .filter((x) => /}/g.test(String(x)))
      .map((x) => ({ value: x / 2 }))
  }
  <p data-obj={{ a: 1, b: { c: 2 } }}>{items[0]} {items[1]} {}</p>
</section>`;
    const lines = highlightCode(code, "Complex.astro");
    expect(reconstructCode(lines)).toBe(code);
    expect(lines.flat()).toEqual(
      expect.arrayContaining([
        { text: "section", style: "tag" },
        { text: "items", style: "variable" },
        { text: "filter", style: "function" },
        { text: "/}/g", style: "regexp" },
      ]),
    );
  });

  it("highlights Astro <script> tags across JS, TS, JSX, TSX, and external src", () => {
    const code = `<main>Hello</main>
<script>
  const plain = 1 / 2;
</script>
<script lang="ts">
  const typed: number = 42;
</script>
<script lang="jsx">
  const jsxEl = <span>hi</span>;
</script>
<script lang="tsx">
  const tsxEl: unknown = <div>hi</div>;
</script>
<script src="/external.js"></script>`;

    const lines = highlightCode(code, "Scripts.astro");
    expect(reconstructCode(lines)).toBe(code);
    const flat = lines.flat();
    expect(flat).toEqual(
      expect.arrayContaining([
        { text: "plain", style: "definition" },
        { text: "typed", style: "definition" },
        { text: "number", style: "type" },
        { text: "jsxEl", style: "definition" },
        { text: "tsxEl", style: "definition" },
        { text: "unknown", style: "type" },
      ]),
    );
  });

  it("highlights Vue templates with multi-line interpolations, division, and regexes", () => {
    const code = `<script>
  const ratio = 10 / 2;
</script>
<script lang="ts">
  const pattern: RegExp = /}}/g;
</script>
<template>
  <div>
    {{
      pattern.test("}}")
        ? ratio / 2
        : 0
    }}
  </div>
</template>`;

    const lines = highlightCode(code, "Regex.vue");
    expect(reconstructCode(lines)).toBe(code);
    expect(lines.flat()).toEqual(
      expect.arrayContaining([
        { text: "ratio", style: "definition" },
        { text: "RegExp", style: "type" },
        { text: "/}}/g", style: "regexp" },
        { text: "template", style: "tag" },
      ]),
    );
  });
});
