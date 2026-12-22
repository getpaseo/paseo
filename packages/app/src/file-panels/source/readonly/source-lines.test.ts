import { highlightCode, isLanguageSupported, type HighlightToken } from "@getpaseo/highlight";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HighlightEngine } from "@/utils/highlight-cache";
import { buildSourceLines } from "./source-lines";

const records = Array.from({ length: 900 }, (_, i) => ({
  t: `comment number ${i} with some text`,
  l: i % 7,
  r: i % 3,
  u: `user${i}`,
}));

const large = Array.from({ length: 14000 }, (_, i) => `export const item${i} = ${i};`).join("\n");

/** Collects every report until `count` have arrived. */
function build(
  input: {
    presentation: "highlighted" | "plain";
    content?: string;
    filename?: string;
    firstLines?: number;
  },
  count = 1,
) {
  return new Promise<HighlightToken[][][]>((resolve) => {
    const reports: HighlightToken[][][] = [];
    buildSourceLines(
      {
        content: input.content ?? large,
        filename: input.filename ?? "large.ts",
        presentation: input.presentation,
        firstLines: input.firstLines ?? 0,
      },
      (lines) => {
        reports.push(lines);
        if (reports.length === count) resolve(reports);
      },
    );
  });
}

const unfinished = {
  content: "const a = 1;",
  filename: "a.ts",
  presentation: "highlighted" as const,
  firstLines: 0,
};

/** A highlighter that always has work left, so a cancel lands mid-highlight on any machine. */
function unfinishedHighlighter() {
  let closed = false;
  const engine: HighlightEngine = {
    highlightCode,
    isLanguageSupported,
    *highlightCodeInSteps(code) {
      try {
        yield [[{ text: code, style: null }]];
        for (;;) yield undefined;
      } finally {
        closed = true;
      }
    },
  };
  return {
    engines: { getEngine: () => engine, ensureLoaded: async () => engine },
    isClosed: () => closed,
  };
}

describe("buildSourceLines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the first lines, then the whole file, leaving the thread free between slices", async () => {
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 0);
    const [first, whole] = await build({ presentation: "highlighted", firstLines: 300 }, 2);
    clearInterval(ticker);

    const highlighted = highlightCode(large, "large.ts");
    expect(first.slice(0, 300)).toEqual(highlighted.slice(0, 300));
    expect(first[300]).toEqual([{ text: "export const item300 = 300;", style: null }]);
    expect(whole).toEqual(highlighted);
    expect(ticks).toBeGreaterThan(1);
  });

  it("splits plain lines without highlighting them", async () => {
    expect(await build({ presentation: "plain", content: "const a = 1;\n\nb" })).toEqual([
      [
        [{ text: "const a = 1;", style: null }],
        [{ text: "", style: null }],
        [{ text: "b", style: null }],
      ],
    ]);
  });

  it("reports the supplied single-line JSON as one complete plain token", async () => {
    const content = JSON.stringify(records);
    const filename = "one-line-repro.json";
    const [[line]] = await build({ content, filename, presentation: "highlighted" });

    expect(new TextEncoder().encode(content)).toHaveLength(60981);
    expect(line).toHaveLength(1);
    expect(line[0]).toEqual({ text: content, style: null });
  });

  it("keeps the pretty-printed control highlighted", async () => {
    const content = JSON.stringify(records, null, 2);
    const filename = "pretty-repro.json";
    const [lines] = await build({ content, filename, presentation: "highlighted" });

    expect(lines).toHaveLength(5402);
    expect(lines).toEqual(highlightCode(content, filename));
    expect(lines.flat().some((token) => token.style !== null)).toBe(true);
  });

  it("falls back for a dense row in the preview and full result", async () => {
    const filename = "data.json";
    const dense = `${JSON.stringify(Array.from({ length: 25 }, (_, i) => i))} `;
    const content = `${dense}\n{"ok":true}\n{"ok":false}\n`;
    const original = highlightCode(content, filename);
    expect(original[0]).toHaveLength(52);
    const [preview, full] = await build(
      { content, filename, presentation: "highlighted", firstLines: 1 },
      2,
    );

    expect(preview[0]).toEqual([{ text: dense, style: null }]);
    expect(full).toEqual([[{ text: dense, style: null }], ...original.slice(1)]);
  });

  it("keeps a row of exactly 51 tokens highlighted", async () => {
    const content = JSON.stringify(Array.from({ length: 25 }, (_, i) => i));
    const filename = "data.json";
    const [lines] = await build({ content, filename, presentation: "highlighted" });

    expect(lines[0]).toHaveLength(51);
    expect(lines).toEqual(highlightCode(content, filename));
  });

  it("keeps an ordinary row highlighted within the span budget", async () => {
    const content =
      'const values = [{ id: 0, name: "item0" }, { id: 1, name: "item1" }, { id: 2, name: "item2" }];';
    const filename = "ordinary.ts";
    const [lines] = await build({ content, filename, presentation: "highlighted" });

    expect(lines[0].some((token) => token.style !== null)).toBe(true);
    expect(lines[0].length).toBeLessThanOrEqual(51);
    expect(lines).toEqual(highlightCode(content, filename));
  });

  it("preserves every line for unknown languages", async () => {
    const content = "hello\r\n\nworld\n";
    const [lines] = await build({ content, filename: "data.unknown", presentation: "highlighted" });
    expect(lines).toEqual(content.split("\n").map((text) => [{ text, style: null }]));
  });

  it("waits for a highlighter that is working off the JavaScript thread", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish: () => void = () => {};
    const parsed = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let stepsTaken = 0;
    const engine: HighlightEngine = {
      highlightCode,
      isLanguageSupported,
      *highlightCodeInSteps(code) {
        stepsTaken++;
        yield parsed;
        stepsTaken++;
        return [[{ text: code, style: "keyword" }]];
      },
    };
    const reports: HighlightToken[][][] = [];
    buildSourceLines(unfinished, (lines) => reports.push(lines), {
      getEngine: () => engine,
      ensureLoaded: async () => engine,
    });
    // Every slice the driver has scheduled; a parse in progress must schedule none.
    vi.runAllTimers();

    expect(stepsTaken).toBe(1);
    expect(reports).toEqual([]);

    finish();
    await parsed;
    vi.runAllTimers();

    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual([[{ text: unfinished.content, style: "keyword" }]]);
  });

  it("closes the highlighter when cancelled between slices", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { engines, isClosed } = unfinishedHighlighter();
    const reports: HighlightToken[][][] = [];
    const cancel = buildSourceLines(unfinished, (lines) => reports.push(lines), engines);
    vi.advanceTimersToNextTimer();

    expect(reports).toHaveLength(1);
    expect(isClosed()).toBe(false);

    cancel();

    expect(isClosed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports nothing more when a report cancels it", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { engines, isClosed } = unfinishedHighlighter();
    const reports: HighlightToken[][][] = [];
    const cancel = buildSourceLines(
      unfinished,
      (lines) => {
        reports.push(lines);
        cancel();
      },
      engines,
    );
    vi.runAllTimers();

    expect(reports).toHaveLength(1);
    expect(isClosed()).toBe(true);
  });
});
