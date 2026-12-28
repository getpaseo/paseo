import { describe, expect, it } from "vitest";
import { maskExpressions } from "./astro/parser";
import { findClosingBrace, isRegexStart } from "./js-scanner";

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
