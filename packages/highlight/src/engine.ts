import { init } from "@pierre/highlights/core";
import { PIERRE_WASM_BASE64 } from "./generated/pierre-assets.js";

// The engine is one WebAssembly module, set up once per process.

/** What the engine needs from its host to compile that module. */
export interface WasmCompiler {
  /** Compiles on the calling thread. */
  compileSync: (bytes: Uint8Array<ArrayBuffer>) => WebAssembly.Module;
  compile: (bytes: Uint8Array<ArrayBuffer>) => Promise<WebAssembly.Module>;
}

function wasmBytes(): Uint8Array<ArrayBuffer> {
  const binary = atob(PIERRE_WASM_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function createEngine(compiler: WasmCompiler) {
  let ready = false;
  let compiling: Promise<void> | null = null;

  function load(module: WebAssembly.Module): void {
    if (ready) return;
    init(module);
    ready = true;
  }

  /** Compiles the engine if nothing has yet. Node and Bun allow this to happen synchronously. */
  function start(): void {
    if (!ready) load(compiler.compileSync(wasmBytes()));
  }

  /**
   * Resolves once highlighting can run synchronously. A browser's main thread only compiles a
   * module of this size asynchronously, so await this there before the first highlight.
   */
  function ensureReady(): Promise<void> {
    if (ready) return Promise.resolve();
    compiling ??= compiler
      .compile(wasmBytes())
      .then(load)
      .catch((error: unknown) => {
        compiling = null;
        throw error;
      });
    return compiling;
  }

  return { start, ensureReady };
}

const engine = createEngine({
  compileSync: (bytes) => new WebAssembly.Module(bytes),
  compile: (bytes) => WebAssembly.compile(bytes),
});

export const startEngine = engine.start;
export const ensureHighlightReady = engine.ensureReady;
