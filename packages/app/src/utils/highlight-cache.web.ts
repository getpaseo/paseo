import { createHighlightCache } from "./highlight-cache-core";

export * from "./highlight-cache-core";

export const {
  useHighlightEngine,
  useKeyedHighlightedLines,
  getHighlightEngine,
  ensureHighlightEngineLoaded,
  tokenizeToLines,
} = createHighlightCache(async () => {
  const engine = await import("@getpaseo/highlight");
  // A browser only compiles the WebAssembly engine asynchronously.
  await engine.ensureHighlightReady();
  return engine;
});
