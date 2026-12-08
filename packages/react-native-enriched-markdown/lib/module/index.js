"use strict";

export { default as EnrichedMarkdownText } from "./native/EnrichedMarkdownText.js";
export function isMarkdownParserReady() {
  return true;
}
export function preloadMarkdownParser() {
  return Promise.resolve();
}
export function getLoadedKaTeX() {
  return null;
}
export function registerKaTeXStyleLoader(_loader) {}
export { DEFAULT_ACCESSIBILITY_LABELS, resolveAccessibilityLabels } from "./accessibilityLabelDefaults.js";
export { EnrichedMarkdownTextInput } from "./EnrichedMarkdownTextInput.js";
//# sourceMappingURL=index.js.map