import { describe, expect, it } from "vitest";
import { highlightCode, highlightCodeInSteps } from "../highlighter.js";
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

  it("yields the first lines highlighted before the rest, from one pass", () => {
    const code = Array.from({ length: 1000 }, (_, index) => `x = ${index}`).join("\n");
    const full = highlightCode(code, "a.rb");
    const steps = highlightCodeInSteps(code, "a.rb", { firstLines: 100 });
    const progress: HighlightToken[][][] = [];
    let step = steps.next();
    while (!step.done) {
      if (step.value) progress.push(step.value);
      step = steps.next();
    }

    expect(progress).toHaveLength(1);
    expect(progress[0].slice(0, 100)).toEqual(full.slice(0, 100));
    expect(progress[0][100]).toEqual([{ text: "x = 100", style: null }]);
    expect(step.value).toEqual(full);
  });

  it("splits a large file into bounded steps with the same result", () => {
    const code = Array.from({ length: 2000 }, (_, index) => `x = ${index}`).join("\n");
    const steps = highlightCodeInSteps(code, "a.rb");
    let count = 0;
    let step = steps.next();
    while (!step.done) {
      count++;
      step = steps.next();
    }

    expect(count).toBeGreaterThan(5);
    expect(step.value).toEqual(highlightCode(code, "a.rb"));
  });

  it("drops the legacy diff mode's error prefix on trailing whitespace", () => {
    const lines = highlightCode("-removed   \n+added", "a.diff");

    expect(textOf(lines)).toBe("-removed   \n+added");
    expect(lines[0].every((token) => token.style !== null)).toBe(true);
    expect(lines[1][0].style).toBe("diffAddition");
  });
});
