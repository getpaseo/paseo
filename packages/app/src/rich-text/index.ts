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
} from "./internal/prompt-text";
export { promptLineHeight } from "./internal/line-height";
export { PromptEditor } from "./prompt/prompt-editor";
export type {
  PromptEditorAppearance,
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptLocalFile,
  PromptPaste,
  PromptPastedFile,
  PromptReplaceOptions,
  PromptSelection,
  PromptSnapshot,
} from "./prompt/types";
