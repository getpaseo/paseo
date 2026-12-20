import type { CodeHighlightRole, CodeHighlightSpan } from "react-native-enriched-markdown";
import { describe, expect, it } from "vitest";
import { createHighlightEngineLoader, type HighlightEngine } from "./highlight-cache";
import { loadHighlightEngine } from "./highlight-engine.native";

/** Stands in for the compiled Tree-sitter highlighter, which needs a phone to run. */
function fakeHighlighter(languages = ["typescript", "python", "cpp", "ruby", "markdown"]) {
  const parsed: string[] = [];
  function spans(code: string, language: string): CodeHighlightSpan[] | null {
    if (!languages.includes(language)) return null;
    parsed.push(language);
    return [...code.matchAll(/\/\*[\s\S]*?\*\/|\bconst\b|\b[A-Z]\w*\b/g)].map((match) => {
      let role: CodeHighlightRole = "class";
      if (match[0] === "const") role = "keyword";
      if (match[0].startsWith("/*")) role = "comment";
      return { from: match.index, to: match.index + match[0].length, role };
    });
  }
  return {
    parsed,
    highlight: spans,
    highlightOffThread: async (code: string, language: string) => spans(code, language),
    isLanguageSupported: (language: string) => languages.includes(language),
  };
}

function load(highlighter = fakeHighlighter()): Promise<HighlightEngine> {
  return loadHighlightEngine(async () => highlighter);
}

function textOf(line: { text: string }[]): string {
  return line.map((token) => token.text).join("");
}

/** Takes every step, waiting where the engine says to, and keeps what it reported. */
async function drive(steps: ReturnType<HighlightEngine["highlightCodeInSteps"]>) {
  const reports: string[][] = [];
  let count = 0;
  let step = steps.next();
  while (!step.done) {
    count++;
    if (step.value instanceof Promise) {
      await step.value;
    } else if (step.value) {
      reports.push(step.value.map((line) => line.map((token) => token.style ?? "-").join(" ")));
    }
    step = steps.next();
  }
  return { reports, count, lines: step.value };
}

describe("the native highlight engine", () => {
  it("loads through the shared loader and paints roles by name", async () => {
    const loader = createHighlightEngineLoader(() => load());
    await loader.ensureLoaded();

    expect(loader.tokenizeToLines("const a = new Foo;", "a.ts")).toEqual([
      [
        { text: "const", style: "keyword" },
        { text: " a = new ", style: null },
        { text: "Foo", style: "class" },
        { text: ";", style: null },
      ],
    ]);
  });

  it("keeps every character across multi-line tokens, CRLF and surrogate pairs", async () => {
    const engine = await load();
    const code = "const 😀 = 1; /* one\r\n\r\ntwo 🎉 */ const b\r\n";

    const lines = engine.highlightCode(code, "a.ts");

    expect(lines.map(textOf)).toEqual(code.split("\n"));
    expect(lines[0].at(-1)).toEqual({ text: "/* one\r", style: "comment" });
    expect(lines[1]).toEqual([{ text: "\r", style: "comment" }]);
    expect(lines[2][0]).toEqual({ text: "two 🎉 */", style: "comment" });
    expect(lines[3]).toEqual([{ text: "", style: null }]);
  });

  it.each([
    ["a.ts", "typescript"],
    ["src/a.MTS", "typescript"],
    ["py", "python"],
    ["include/a.h", "cpp"],
    ["a.mm", "cpp"],
    ["README.mdx", "markdown"],
    ["Gemfile", "ruby"],
    ["dir\\Gemfile", "ruby"],
    ["a.podspec", "ruby"],
  ])("reads %s as %s", async (filename, language) => {
    const highlighter = fakeHighlighter();
    const engine = await load(highlighter);

    engine.highlightCode("x", filename);

    expect(engine.isLanguageSupported(filename)).toBe(true);
    expect(highlighter.parsed).toEqual([language]);
  });

  it("leaves a file plain when no grammar in the build covers it", async () => {
    const engine = await load(fakeHighlighter(["typescript"]));

    for (const filename of ["a.py", "a.kt", "a.unknown", "Makefile"]) {
      expect(engine.isLanguageSupported(filename)).toBe(false);
      expect(engine.highlightCode("const A\n\nB", filename)).toEqual([
        [{ text: "const A", style: null }],
        [{ text: "", style: null }],
        [{ text: "B", style: null }],
      ]);
    }
  });

  it.each(["changes.diff", "bug.patch", "diff", "patch"])(
    "colors whole lines in %s",
    async (name) => {
      const engine = await load();

      expect(engine.isLanguageSupported(name)).toBe(true);
      expect(engine.highlightCode("--- a\n+new\n@@ -1 +1 @@\n same", name)).toEqual([
        [{ text: "--- a", style: "diffDeletion" }],
        [{ text: "+new", style: "diffAddition" }],
        [{ text: "@@ -1 +1 @@", style: "meta" }],
        [{ text: " same", style: null }],
      ]);
    },
  );

  it("shows the first lines of a large diff and colors the rest in bounded steps", async () => {
    const engine = await load();
    const code = Array.from({ length: 1000 }, (_, i) => `+const a${i}`).join("\n");

    const { reports, count, lines } = await drive(
      engine.highlightCodeInSteps(code, "large.patch", { firstLines: 2 }),
    );

    expect(count).toBeGreaterThanOrEqual(5);
    expect(reports).toHaveLength(1);
    expect(reports[0].slice(0, 3)).toEqual(["diffAddition", "diffAddition", "-"]);
    expect(reports[0]).toHaveLength(1000);
    expect(lines).toEqual(engine.highlightCode(code, "large.patch"));
  });

  it("colors a file the same in steps as at once", async () => {
    const engine = await load();
    const code = Array.from({ length: 1000 }, (_, i) => `const a${i}`).join("\n");

    const { reports, lines } = await drive(engine.highlightCodeInSteps(code, "a.ts"));

    expect(reports).toEqual([]);
    expect(lines).toEqual(engine.highlightCode(code, "a.ts"));
  });

  it("shows the first lines before the whole file", async () => {
    const engine = await load();
    const code = Array.from({ length: 1000 }, (_, i) => `const a${i}`).join("\n");

    const { reports, lines } = await drive(
      engine.highlightCodeInSteps(code, "a.ts", { firstLines: 2 }),
    );

    expect(reports).toHaveLength(1);
    expect(reports[0].slice(0, 3)).toEqual(["keyword -", "keyword -", "-"]);
    expect(reports[0]).toHaveLength(1000);
    expect(lines).toEqual(engine.highlightCode(code, "a.ts"));
  });

  it("parses nothing on the JavaScript thread while stepping through a file", async () => {
    const highlighter = fakeHighlighter();
    let blockingParses = 0;
    highlighter.highlight = () => {
      blockingParses++;
      return [];
    };
    const engine = await load(highlighter);
    const code = Array.from({ length: 500 }, (_, i) => `const a${i}`).join("\n");

    const { reports } = await drive(engine.highlightCodeInSteps(code, "a.ts", { firstLines: 201 }));

    expect(blockingParses).toBe(0);
    expect(reports).toHaveLength(1);
  });

  it("finishes plain when the parse fails", async () => {
    const highlighter = fakeHighlighter();
    highlighter.highlightOffThread = async () => {
      throw new Error("out of memory");
    };
    const engine = await load(highlighter);

    const { lines } = await drive(engine.highlightCodeInSteps("const a", "a.ts"));

    expect(lines).toEqual([[{ text: "const a", style: null }]]);
  });
});
