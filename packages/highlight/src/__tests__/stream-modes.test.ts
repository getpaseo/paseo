import { describe, expect, it } from "vitest";
import { highlightCode } from "../highlighter.js";
import type { HighlightToken } from "../types.js";

function textOf(lines: HighlightToken[][]): string {
  return lines.map((line) => line.map((token) => token.text).join("")).join("\n");
}

function stylesOf(line: HighlightToken[]): Array<[string, string | null]> {
  return line.map((token) => [token.text, token.style]);
}

describe("streaming modes", () => {
  it("carries state from one line to the next", () => {
    const lines = highlightCode("/* open\nstill comment */ val x = 1", "a.kt");

    expect(stylesOf(lines[0])).toEqual([["/* open", "comment"]]);
    expect(lines[1][0]).toEqual({ text: "still comment */", style: "comment" });
    expect(lines[1].find((token) => token.text === "val")?.style).toBe("keyword");
  });

  it("keeps blank lines between tokens", () => {
    const lines = highlightCode("echo a\n\necho b", "a.sh");

    expect(lines[1]).toEqual([{ text: "", style: null }]);
    expect(lines[2][0]).toEqual({ text: "echo", style: "variable" });
  });

  it("reads legacy style names such as `def` and `variable` as roles", () => {
    const [line] = highlightCode("def initialize(name)", "a.rb");

    expect(stylesOf(line)).toEqual([
      ["def", "keyword"],
      [" ", null],
      ["initialize", "definition"],
      ["(", null],
      ["name", "variable"],
      [")", null],
    ]);
  });

  it("round-trips the text of every line, including CRLF and non-ASCII", () => {
    const code = "def a\r\n  puts 'héllo ✓ 😀'\r\nend\r\n";

    expect(textOf(highlightCode(code, "a.rb"))).toBe(code);
  });

  it("leaves text past 10,000 characters of a line unstyled", () => {
    const code = `echo ${'"a b" '.repeat(3000)}`;
    const [line] = highlightCode(code, "a.sh");

    expect(line.map((token) => token.text).join("")).toBe(code);
    expect(line[line.length - 1].style).toBeNull();
    expect(line[line.length - 1].text.length).toBeGreaterThan(5000);
  });
});
