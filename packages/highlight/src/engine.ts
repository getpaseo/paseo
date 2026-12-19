import { init } from "@pierre/highlights/core";
import { PIERRE_WASM_BASE64 } from "./generated/pierre-assets.js";

// The engine is one WebAssembly module, set up once per process.

let ready = false;
let compiling: Promise<void> | null = null;

function wasmBytes(): Uint8Array<ArrayBuffer> {
  const binary = atob(PIERRE_WASM_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function start(module: WebAssembly.Module): void {
  if (ready) return;
  init(module);
  ready = true;
}

/** Compiles the engine if nothing has yet. Node and Bun allow this to happen synchronously. */
export function startEngine(): void {
  if (!ready) start(new WebAssembly.Module(wasmBytes()));
}

/**
 * Resolves once highlighting can run synchronously. A browser's main thread only compiles a module
 * of this size asynchronously, so await this there before the first highlight.
 */
export function ensureHighlightReady(): Promise<void> {
  if (ready) return Promise.resolve();
  compiling ??= WebAssembly.compile(wasmBytes())
    .then(start)
    .catch((error: unknown) => {
      compiling = null;
      throw error;
    });
  return compiling;
}
