import { describe, expect, it } from "vitest";
import { createEngine } from "../engine.js";

// A browser's main thread refuses to compile a module this large synchronously.
function browserCompiler() {
  const compiler = {
    asyncCompiles: 0,
    compileSync(): never {
      throw new RangeError("WebAssembly.Compile is disallowed on the main thread");
    },
    compile(bytes: Uint8Array<ArrayBuffer>) {
      compiler.asyncCompiles++;
      return WebAssembly.compile(bytes);
    },
  };
  return compiler;
}

describe("starting the engine", () => {
  it("compiles asynchronously once, then starts without compiling", async () => {
    const compiler = browserCompiler();
    const engine = createEngine(compiler);

    await engine.ensureReady();
    await engine.ensureReady();
    engine.start();

    expect(compiler.asyncCompiles).toBe(1);
  });

  it("does not compile again once a highlight has started it", async () => {
    const engine = createEngine({
      compileSync: (bytes) => new WebAssembly.Module(bytes),
      compile: () => Promise.reject(new Error("compiled a second time")),
    });

    engine.start();

    await expect(engine.ensureReady()).resolves.toBeUndefined();
  });
});
