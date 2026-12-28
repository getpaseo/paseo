import type { HighlightEngine } from "./highlight-cache";

export async function loadHighlightEngine(): Promise<HighlightEngine> {
  const engine = await import("@getpaseo/highlight");
  // A browser only compiles the WebAssembly engine asynchronously.
  await engine.ensureHighlightReady();
  return engine;
}
