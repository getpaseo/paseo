// The only entry point of the rich text module. Callers outside `rich-text/` import from
// "@/rich-text"; the `paseo/rich-text-boundary` lint rule enforces it.

export {
  createPromptLanguage,
  hasPromptCommandCandidate,
  insertPromptCompletion,
  promptCompletion,
  type PromptCommand,
  type PromptCommands,
  type PromptCompletion,
  type PromptLanguage,
} from "./internal/grammar";
export { PromptEditor } from "./prompt/prompt-editor";
export { PromptText } from "./internal/prompt-text";
export { promptMatchRanges } from "./internal/prompt-match-ranges";
export { selectedPromptPills } from "./internal/selected-prompt-pills";
export type {
  PromptEditorAppearance,
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptLocalFile,
  PromptPaste,
  PromptPastedFile,
  PromptReplaceOptions,
  PromptReservedKey,
  PromptSelection,
  PromptSnapshot,
  PromptTextProps,
} from "./prompt/types";
