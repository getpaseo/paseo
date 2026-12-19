import { createHighlightCache } from "./highlight-cache-core";

export * from "./highlight-cache-core";

export const {
  useHighlightEngine,
  useKeyedHighlightedLines,
  getHighlightEngine,
  ensureHighlightEngineLoaded,
  tokenizeToLines,
} = createHighlightCache(
  // COMPAT(highlightLegacy): added in v0.22.0, remove after 2027-06-19
  // Hermes has no WebAssembly, so iOS and Android keep the Lezer highlighter.
  () => import("@getpaseo/highlight/legacy"),
);
