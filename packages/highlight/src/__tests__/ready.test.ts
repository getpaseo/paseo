import { afterAll, describe, expect, it } from "vitest";
import { ensureHighlightReady, highlightCode } from "../index.js";

const RealModule = WebAssembly.Module;

afterAll(() => {
  WebAssembly.Module = RealModule;
});

// A browser's main thread refuses to compile a module this large synchronously.
function refuseSyncCompile(): void {
  WebAssembly.Module = function refuse() {
    throw new RangeError("WebAssembly.Compile is disallowed on the main thread");
  } as unknown as typeof WebAssembly.Module;
}

describe("ensureHighlightReady", () => {
  it("compiles asynchronously, then highlights synchronously", async () => {
    refuseSyncCompile();

    await ensureHighlightReady();

    expect(highlightCode("const a = 1;", "a.ts")[0][0]).toEqual({
      text: "const",
      style: "keyword",
    });
  });

  it("can be awaited again", async () => {
    await expect(ensureHighlightReady()).resolves.toBeUndefined();
  });
});
