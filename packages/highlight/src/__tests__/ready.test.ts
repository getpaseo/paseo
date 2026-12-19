import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const RealModule = WebAssembly.Module;
const realCompile = WebAssembly.compile;
let compiles = 0;

// Each case starts with an engine that nothing has set up.
beforeEach(() => {
  vi.resetModules();
  compiles = 0;
  WebAssembly.compile = (bytes) => {
    compiles += 1;
    return realCompile(bytes);
  };
});

afterEach(() => {
  WebAssembly.Module = RealModule;
  WebAssembly.compile = realCompile;
});

// A browser's main thread refuses to compile a module this large synchronously.
function refuseSyncCompile(): void {
  WebAssembly.Module = function refuse() {
    throw new RangeError("WebAssembly.Compile is disallowed on the main thread");
  } as unknown as typeof WebAssembly.Module;
}

describe("ensureHighlightReady", () => {
  it("compiles asynchronously once, then highlights synchronously", async () => {
    refuseSyncCompile();
    const { ensureHighlightReady, highlightCode } = await import("../index.js");

    await ensureHighlightReady();
    await ensureHighlightReady();

    expect(compiles).toBe(1);
    expect(highlightCode("const a = 1;", "a.ts")[0][0]).toEqual({
      text: "const",
      style: "keyword",
    });
  });

  it("does not compile again once a highlight has set the engine up", async () => {
    const { ensureHighlightReady, highlightCode } = await import("../index.js");
    highlightCode("const a = 1;", "a.ts");

    await ensureHighlightReady();

    expect(compiles).toBe(0);
  });
});
