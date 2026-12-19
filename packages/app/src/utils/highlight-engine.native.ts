import type { HighlightEngine } from "./highlight-cache";

// COMPAT(highlightLegacy): added in v0.22.0, remove after 2027-06-19
// Hermes has no WebAssembly, so iOS and Android keep the Lezer highlighter.
export function loadHighlightEngine(): Promise<HighlightEngine> {
  return import("@getpaseo/highlight/legacy");
}
