// COMPAT(highlightLegacy): added in v0.22.0, remove after 2027-06-19
// The Lezer highlighter, for runtimes without WebAssembly: Hermes on iOS and Android, until those
// apps highlight natively. Delete this entry, `lezer-highlighter.ts` and their tests then.
export { isLanguageSupported } from "./grammars.js";
export { highlightCode, highlightCodeInSteps, highlightLine } from "./lezer-highlighter.js";
