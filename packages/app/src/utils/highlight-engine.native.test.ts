import { createCodeHighlighter } from "react-native-enriched-markdown/src/codeHighlighter";
import { describe, expect, it } from "vitest";
import { createHighlightEngineLoader, type HighlightEngine } from "./highlight-cache";
import { loadHighlightEngine } from "./highlight-engine.native";

const KEYWORD = 0;
const COMMENT = 1;
const CLASS = 7;

/**
 * Stands in for the Tree-sitter TurboModule, with its wire shape: flat
 * `[start, end, role]` UTF-16 triplets, or null for a language it lacks.
 */
function fakeNative(languages: string[] = ["typescript", "python", "cpp", "ruby", "markdown"]) {
  const parsed: string[] = [];
  function spans(code: string, language: string): number[] | null {
    if (!languages.includes(language)) return null;
    parsed.push(language);
    return [...code.matchAll(/\/\*[\s\S]*?\*\/|\bconst\b|\b[A-Z]\w*\b/g)].flatMap((match) => {
      let role = CLASS;
      if (match[0] === "const") role = KEYWORD;
      if (match[0].startsWith("/*")) role = COMMENT;
      return [match.index, match.index + match[0].length, role];
    });
  }
  return {
    parsed,
    highlightCode: spans,
    highlightSource: async (code: string, language: string) => spans(code, language),
    isLanguageSupported: (language: string) => languages.includes(language),
  };
}

function load(native = fakeNative()): Promise<HighlightEngine> {
  return loadHighlightEngine(async () => createCodeHighlighter(native));
}

function textOf(line: { text: string }[]): string {
  return line.map((token) => token.text).join("");
}

/** Takes every step, waiting where the engine says to, and keeps what it reported. */
async function drive(steps: ReturnType<HighlightEngine["highlightCodeInSteps"]>) {
  const reports: string[][] = [];
  let waits = 0;
  let step = steps.next();
  while (!step.done) {
    if (step.value instanceof Promise) {
      waits++;
      await step.value;
    } else if (step.value) {
      reports.push(step.value.map((line) => line.map((token) => token.style ?? "-").join(" ")));
    }
    step = steps.next();
  }
  return { reports, waits, lines: step.value };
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
    const native = fakeNative();
    const engine = await load(native);

    engine.highlightCode("x", filename);

    expect(engine.isLanguageSupported(filename)).toBe(true);
    expect(native.parsed).toEqual([language]);
  });

  it("leaves a file plain when no grammar in the build covers it", async () => {
    const engine = await load(fakeNative(["typescript"]));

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

  it("steps through a file with the parse off the JavaScript thread", async () => {
    const engine = await load();
    const code = Array.from({ length: 1000 }, (_, i) => `const a${i}`).join("\n");

    const { reports, waits, lines } = await drive(engine.highlightCodeInSteps(code, "a.ts"));

    expect(waits).toBe(1);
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
    const native = fakeNative();
    let blockingParses = 0;
    native.highlightCode = () => {
      blockingParses++;
      return [];
    };
    const engine = await load(native);
    const code = Array.from({ length: 500 }, (_, i) => `const a${i}`).join("\n");

    const { reports, waits } = await drive(
      engine.highlightCodeInSteps(code, "a.ts", { firstLines: 201 }),
    );

    expect(blockingParses).toBe(0);
    expect(waits).toBe(2);
    expect(reports).toHaveLength(1);
  });

  it("finishes plain when the parse fails", async () => {
    const native = fakeNative();
    native.highlightSource = async () => {
      throw new Error("out of memory");
    };
    const engine = await load(native);

    const { lines } = await drive(engine.highlightCodeInSteps("const a", "a.ts"));

    expect(lines).toEqual([[{ text: "const a", style: null }]]);
  });
});
