import { describe, expect, it } from "vitest";
import * as root from "../index.js";
import * as legacy from "../legacy.js";
import type { HighlightToken } from "../types.js";

// What a caller of either entry point can rely on. Which text gets which role is each engine's own
// business, covered by its own suite.

const ENGINES = [
  { entry: "the root entry", engine: root },
  { entry: "the legacy entry", engine: legacy },
];

// Each of these takes its own path through `highlightCodeInSteps` in at least one engine.
const STEPPED_FILES = [
  { file: "large.ts", line: (index: number) => `const item${index} = ${index};` },
  { file: "large.rb", line: (index: number) => `item${index} = ${index}` },
  { file: "large.patch", line: (index: number) => `+const item${index} = ${index};` },
];

/** Runs a stepped highlight to the end, keeping its progress lines and counting its steps. */
function drive(steps: Generator<HighlightToken[][] | undefined, HighlightToken[][], void>) {
  const progress: HighlightToken[][][] = [];
  let count = 0;
  let step = steps.next();
  while (!step.done) {
    count++;
    // Copied as delivered: a caller shows these lines before the next step runs.
    if (step.value) progress.push(structuredClone(step.value));
    step = steps.next();
  }
  return { count, progress, result: step.value };
}

const UNIFIED_DIFF = [
  "diff --git a/app.py b/app.py",
  "index 1111111..2222222 100644",
  "--- a/app.py",
  "+++ b/app.py",
  "@@ -1,3 +1,3 @@ def greet():",
  " print('hello')",
  "",
  " ",
  "-old = 1  ",
  "+new = 2  ",
];
const UNIFIED_DIFF_ROLES = [
  null,
  null,
  "diffDeletion",
  "diffAddition",
  "meta",
  null,
  null,
  null,
  "diffDeletion",
  "diffAddition",
];

function fileOf(lineCount: number, line: (index: number) => string): string {
  return Array.from({ length: lineCount }, (_, index) => line(index)).join("\n");
}

describe.each(ENGINES)("$entry", ({ engine }) => {
  describe.each(STEPPED_FILES)("stepping through $file", ({ file, line }) => {
    it("splits a large file into bounded steps with the same result", () => {
      const code = fileOf(2000, line);
      const { count, progress, result } = drive(engine.highlightCodeInSteps(code, file));

      expect(count).toBeGreaterThan(5);
      expect(progress).toEqual([]);
      expect(result).toEqual(engine.highlightCode(code, file));
    });

    it("highlights the first lines first, then the whole file", () => {
      const code = fileOf(1000, line);
      const full = engine.highlightCode(code, file);
      const { progress, result } = drive(
        engine.highlightCodeInSteps(code, file, { firstLines: 100 }),
      );

      expect(progress).toHaveLength(1);
      expect(progress[0]).toHaveLength(1000);
      expect(progress[0].slice(0, 100)).toEqual(full.slice(0, 100));
      expect(progress[0][100]).toEqual([{ text: line(100), style: null }]);
      expect(result).toEqual(full);
    });

    it("highlights the whole file at once when the first lines are most of it", () => {
      const code = [0, 1, 2].map(line).join("\n");
      const { progress } = drive(engine.highlightCodeInSteps(code, file, { firstLines: 2 }));

      expect(progress).toEqual([]);
    });
  });

  it.each(["a.ts", "a.rb", "a.patch", "a.unknown"])("gives every line of %s a token", (file) => {
    const lines = engine.highlightCode("one\n\ntwo\n", file);

    expect(lines).toHaveLength(4);
    expect(lines[1]).toEqual([{ text: "", style: null }]);
    expect(lines[3]).toEqual([{ text: "", style: null }]);
    expect(engine.highlightLine("", file)).toEqual([{ text: "", style: null }]);
  });

  it.each(["a.ts", "a.rb", "a.patch"])("shows an empty first line of %s complete", (file) => {
    const { progress } = drive(
      engine.highlightCodeInSteps("\none\ntwo\nthree", file, { firstLines: 1 }),
    );

    expect(progress[0]?.[0]).toEqual([{ text: "", style: null }]);
  });

  it.each(["changes.diff", "bug.patch", "diff", "patch"])("colors whole lines in %s", (target) => {
    expect(engine.highlightCode(UNIFIED_DIFF.join("\n"), target)).toEqual(
      UNIFIED_DIFF_ROLES.map((style, index) => [{ text: UNIFIED_DIFF[index], style }]),
    );
  });

  it("highlights a single line", () => {
    expect(engine.highlightLine("const x = 1;", "test.js")[0]).toEqual({
      text: "const",
      style: "keyword",
    });
  });

  it("leaves a line of an unsupported file unstyled", () => {
    expect(engine.highlightLine("hello", "test.xyz")).toEqual([{ text: "hello", style: null }]);
  });
});
