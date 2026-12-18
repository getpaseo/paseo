import { beforeAll, describe, expect, it } from "vitest";
import {
  canHighlightText,
  createHighlightEngineLoader,
  ensureHighlightEngineLoaded,
  highlightToKeyedLines,
  MAX_HIGHLIGHT_CHARS,
  plainToKeyedLines,
  tokenizeToLines,
  type HighlightEngine,
} from "./highlight-cache";

function createFakeEngine(): HighlightEngine {
  return {
    highlightCode: (code, filename) =>
      code.split("\n").map((line) => [{ text: `${filename}:${line}`, style: "keyword" }]),
    highlightCodeInSteps: function* (code, filename) {
      yield undefined;
      return code.split("\n").map((line) => [{ text: `${filename}:${line}`, style: "keyword" }]);
    },
    isLanguageSupported: (filename) => filename.endsWith("ts") || filename === "ts",
    getLanguageForFile: () => null,
    createCodeMirrorHighlightStyle: () => {
      throw new Error("not used in unit fake");
    },
  };
}

describe("createHighlightEngineLoader", () => {
  it("returns null before ready, deduplicates concurrent loads, notifies once, and stays synchronous", async () => {
    let calls = 0;
    const deferred = Promise.withResolvers<HighlightEngine>();
    const loader = createHighlightEngineLoader(() => {
      calls += 1;
      return deferred.promise;
    });

    expect(loader.isReady()).toBe(false);
    expect(loader.tokenizeToLines("const a = 1;", "ts")).toBeNull();
    expect(loader.highlightToKeyedLines("const a = 1;", "ts")).toBeNull();

    let notifications = 0;
    const unsubscribe = loader.subscribe(() => {
      notifications += 1;
    });

    const p1 = loader.ensureLoaded();
    const p2 = loader.ensureLoaded();
    expect(calls).toBe(1);
    expect(p1).toBe(p2);
    expect(notifications).toBe(0);

    deferred.resolve(createFakeEngine());
    await p1;

    expect(loader.isReady()).toBe(true);
    expect(notifications).toBe(1);
    expect(loader.tokenizeToLines("const a = 1;", "ts")).toEqual([
      [{ text: "ts:const a = 1;", style: "keyword" }],
    ]);

    // Subsequent ensureLoaded does not re-import or notify again.
    await loader.ensureLoaded();
    expect(calls).toBe(1);
    expect(notifications).toBe(1);

    unsubscribe();
  });

  it("allows retrying after a failed load without notifying subscribers", async () => {
    let attempts = 0;
    const loader = createHighlightEngineLoader(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("chunk load failed");
      }
      return createFakeEngine();
    });

    let notifications = 0;
    loader.subscribe(() => {
      notifications += 1;
    });

    expect(await loader.ensureLoaded()).toBeNull();
    expect(loader.isReady()).toBe(false);
    expect(notifications).toBe(0);

    expect(await loader.ensureLoaded()).not.toBeNull();
    expect(loader.isReady()).toBe(true);
    expect(notifications).toBe(1);
  });
});

describe("tokenizeToLines", () => {
  beforeAll(async () => {
    await ensureHighlightEngineLoaded();
  });

  it("returns one token array per line for a supported language", () => {
    const lines = tokenizeToLines("const a = 1;\nconst b = 2;", "ts");
    expect(lines).not.toBeNull();
    expect(lines).toHaveLength(2);
    expect(lines?.[0].some((token) => token.style === "keyword")).toBe(true);
  });

  it.each(["diff", "patch"])("tokenizes %s fences with diff roles", (lang) => {
    const lines = tokenizeToLines("--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n-old\n+new", lang);
    expect(lines).toEqual([
      [{ text: "--- a/f.ts", style: "diffDeletion" }],
      [{ text: "+++ b/f.ts", style: "diffAddition" }],
      [{ text: "@@ -1 +1 @@", style: "meta" }],
      [{ text: "-old", style: "diffDeletion" }],
      [{ text: "+new", style: "diffAddition" }],
    ]);
  });

  it("returns null when there is no filename", () => {
    expect(tokenizeToLines("whatever", null)).toBeNull();
  });

  it("falls back to style-less per-line tokens for an unknown extension", () => {
    const lines = tokenizeToLines("line one\nline two", "unknownext");
    expect(lines).toHaveLength(2);
    expect(lines?.[0]).toEqual([{ text: "line one", style: null }]);
  });

  it("returns null above the size cap so callers fall back to plain text", () => {
    const huge = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);
    expect(tokenizeToLines(huge, "ts")).toBeNull();
  });

  it("serves a cached result on repeat calls (identity-stable)", () => {
    const first = tokenizeToLines("const cached = true;", "ts");
    const second = tokenizeToLines("const cached = true;", "ts");
    expect(first).toBe(second);
  });
});

describe("highlightToKeyedLines", () => {
  beforeAll(async () => {
    await ensureHighlightEngineLoaded();
  });

  it("produces stable keys for lines and tokens", () => {
    const keyed = highlightToKeyedLines("const a = 1;", "ts");
    expect(keyed?.[0].key).toBe("line-0");
    expect(keyed?.[0].tokens[0].key).toBe("0-0");
  });

  it("returns null when highlighting is unavailable", () => {
    expect(highlightToKeyedLines("text", null)).toBeNull();
  });

  it("builds unstyled keyed lines for plain fallback and enforces MAX_HIGHLIGHT_CHARS", () => {
    expect(plainToKeyedLines("alpha\nbeta")).toEqual([
      { key: "line-0", tokens: [{ key: "0-0", token: { text: "alpha", style: null } }] },
      { key: "line-1", tokens: [{ key: "1-0", token: { text: "beta", style: null } }] },
    ]);
    expect(plainToKeyedLines("x".repeat(MAX_HIGHLIGHT_CHARS + 1))).toBeNull();
    expect(canHighlightText("const x = 1;", "ts")).toBe(true);
    expect(canHighlightText("", "ts")).toBe(false);
    expect(canHighlightText("const x = 1;", null)).toBe(false);
    expect(canHighlightText("x".repeat(MAX_HIGHLIGHT_CHARS + 1), "ts")).toBe(false);
  });
});
