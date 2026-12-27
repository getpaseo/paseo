// What highlighting a file takes besides a grammar: which language its name says it is, how a diff
// is colored, and how styled ranges become lines. For a highlighter that brings its own grammars.
// This entry imports no grammar and no engine.
export { FILENAME_ALIAS_NAMES } from "./filename-aliases.js";
export { createLanguageRegistry } from "./language-registry.js";
export {
  diffLine,
  LineTokenWriter,
  plainLine,
  previewLineCount,
  previewOf,
} from "./line-tokens.js";
export { highlightEachLineInSteps } from "./stepped-highlighter.js";
