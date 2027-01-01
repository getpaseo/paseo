import { describe, expect, it } from "vitest";
import { unquoteGitPath } from "./git-quoted-path.js";

const BASELINE_ESCAPE_BYTES: Record<string, number> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

function baselineUnquoteGitPath(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;

  const encoded = value.slice(1, -1);
  const parts: Buffer[] = [];
  let offset = 0;
  for (const match of encoded.matchAll(/\\([0-7]{1,3}|[abfnrtv"\\])/g)) {
    parts.push(Buffer.from(encoded.slice(offset, match.index)));
    const escape = match[1];
    let byte: number;
    if (/^[0-7]/.test(escape)) {
      byte = Number.parseInt(escape, 8);
    } else {
      byte = BASELINE_ESCAPE_BYTES[escape];
    }
    parts.push(Buffer.from([byte]));
    offset = match.index + match[0].length;
  }
  parts.push(Buffer.from(encoded.slice(offset)));
  return Buffer.concat(parts).toString("utf8");
}

describe("unquoteGitPath", () => {
  it("returns unquoted paths unchanged", () => {
    const cases = [
      "",
      "src/index.ts",
      "path with spaces/file.txt",
      '"only-leading-quote',
      'only-trailing-quote"',
      'middle"quote.ts',
      "dir\\file\\n.txt",
    ];

    for (const input of cases) {
      expect(unquoteGitPath(input)).toBe(input);
      expect(unquoteGitPath(input)).toBe(baselineUnquoteGitPath(input));
    }
  });

  it("handles quoted plain paths without escapes via fast path", () => {
    const cases: Array<[string, string]> = [
      ['""', ""],
      ['"', ""],
      ['"src/index.ts"', "src/index.ts"],
      ['"path with spaces/file name.txt"', "path with spaces/file name.txt"],
      ['"docs/café/日本語/🚀.md"', "docs/café/日本語/🚀.md"],
    ];

    for (const [input, expected] of cases) {
      expect(unquoteGitPath(input)).toBe(expected);
      expect(unquoteGitPath(input)).toBe(baselineUnquoteGitPath(input));
    }
  });

  it("decodes control, quote, and backslash escapes", () => {
    expect(unquoteGitPath('"\\a\\b\\f\\n\\r\\t\\v\\"\\\\"')).toBe('\x07\b\f\n\r\t\v"\\');
    expect(unquoteGitPath('"dir\\\\sub\\\\\\"quoted\\"\\tname.ts"')).toBe(
      'dir\\sub\\"quoted"\tname.ts',
    );
    expect(unquoteGitPath('"\\\\n\\\\t\\\\303"')).toBe("\\n\\t\\303");
  });

  it("decodes 1-, 2-, and 3-digit octal escapes including CJK and emoji UTF-8", () => {
    const cases: Array<[string, string]> = [
      ['"\\0\\7"', "\x00\x07"],
      ['"\\12\\77"', "\n?"],
      ['"\\101\\102\\103"', "ABC"],
      ['"\\1010"', "A0"],
      ['"caf\\303\\251.txt"', "café.txt"],
      ['"docs/\\346\\227\\245\\346\\234\\254\\350\\252\\236.md"', "docs/日本語.md"],
      ['"assets/\\360\\237\\232\\200-launch.png"', "assets/🚀-launch.png"],
      // Octal values > 255 wrap modulo 256 identically to Buffer.from([byte])
      ['"\\400\\501\\777"', baselineUnquoteGitPath('"\\400\\501\\777"')],
    ];

    for (const [input, expected] of cases) {
      expect(unquoteGitPath(input)).toBe(expected);
      expect(unquoteGitPath(input)).toBe(baselineUnquoteGitPath(input));
    }
  });

  it("handles mixed literal UTF-8 and octal/control escapes identically to baseline", () => {
    const cases = [
      '"café/\\303\\251\\tfile.txt"',
      '"日本語/\\344\\270\\255\\346\\226\\207\\\\path\\"1\\".ts"',
      '"🚀/\\360\\237\\216\\211\\nend.md"',
      '"αβγ\\101δ\\316\\265\\r\\n"',
      '"\uD800\\n\uDFFF\\t\uD83D\uDE80\\\\"',
    ];

    for (const input of cases) {
      expect(unquoteGitPath(input)).toBe(baselineUnquoteGitPath(input));
    }
  });

  it("preserves unrecognized and trailing backslashes identically to baseline", () => {
    const cases = [
      '"trailing\\\\"',
      '"single-trailing\\"',
      '"\\x\\y\\z\\8\\9\\ "',
      '"\\x\\n\\8\\101\\"',
      '"\\\\\\"',
      '"\\"',
    ];

    for (const input of cases) {
      expect(unquoteGitPath(input)).toBe(baselineUnquoteGitPath(input));
    }
  });

  it("handles long paths exceeding reusable scratch buffer thresholds", () => {
    const medium = `"${"a\\t".repeat(2500)}日本語\\346\\227\\245"`;
    const huge = `"${"🚀\\n".repeat(12000)}tail\\303\\251"`;

    expect(unquoteGitPath(medium)).toBe(baselineUnquoteGitPath(medium));
    expect(unquoteGitPath(huge)).toBe(baselineUnquoteGitPath(huge));
  });
});
