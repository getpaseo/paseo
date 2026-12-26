import { createRequire } from "node:module";
import type { Node } from "typescript";

const nodeRequire = createRequire(import.meta.url);
const WIDE_CHARACTER = /[\u{100}-\u{10ffff}]/u;
const ESCAPED_WIDE_CHARACTER = /(\\*)([\u{100}-\u{10ffff}])/gu;

// A tag receives the template's raw text, so escaping inside it would change the value.
function taggedTemplateRanges(code: string): [number, number][] {
  const ts = nodeRequire("typescript") as typeof import("typescript");
  const source = ts.createSourceFile(
    "bundle.js",
    code,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const ranges: [number, number][] = [];
  const visit = (node: Node): void => {
    if (ts.isTaggedTemplateExpression(node)) {
      ranges.push([node.template.getStart(source), node.template.end]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ranges;
}

function escapeCodeUnits(character: string): string {
  let escaped = "";
  for (let index = 0; index < character.length; index += 1) {
    escaped += `\\u${character.charCodeAt(index).toString(16).toUpperCase().padStart(4, "0")}`;
  }
  return escaped;
}

// esbuild already escapes the literals it prints; it copies comments, regular expressions, and
// tagged templates as written. In comments and regular expressions `\uXXXX` means the same
// character (an astral character becomes its surrogate pair, which is what the source meant
// without the `u` flag and still one code point with it). Tagged templates keep their text.
function escapeWideCharacters(code: string): string {
  if (!WIDE_CHARACTER.test(code)) return code;
  const verbatim = taggedTemplateRanges(code);
  return code.replace(
    ESCAPED_WIDE_CHARACTER,
    (match: string, backslashes: string, character: string, offset: number) => {
      const position = offset + backslashes.length;
      if (verbatim.some(([start, end]) => position >= start && position < end)) return match;
      // `\→` in a regular expression is an identity escape for `→`; `\\u2192` would not be.
      const kept = backslashes.length % 2 === 1 ? backslashes.slice(1) : backslashes;
      return kept + escapeCodeUnits(character);
    },
  );
}

/**
 * Returns the bundle source as a string V8 stores at one byte per character, which halves the
 * memory a plugin's server bundle takes. Node decodes esbuild's UTF-8 output at two bytes per
 * character when it holds a character above U+00FF, or, in a text over about 1 MB, any character
 * above U+007F. The string keeps that width after the characters are escaped, so it is rebuilt
 * from Latin-1. A character above U+00FF in a tagged template keeps the whole bundle two-byte.
 */
export function toOneByteSource(code: string): string {
  const escaped = escapeWideCharacters(code);
  if (WIDE_CHARACTER.test(escaped)) return escaped;
  return Buffer.from(escaped, "latin1").toString("latin1");
}
