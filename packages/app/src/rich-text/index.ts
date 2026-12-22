// The only entry point of the rich text module. Callers outside `rich-text/` import from
// "@/rich-text"; the `paseo/rich-text-boundary` lint rule enforces it.

export { PromptEditor } from "./prompt/prompt-editor";
export type {
  PromptCursorStyle,
  PromptEditorAppearance,
  PromptModalEditing,
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptLocalFile,
  PromptPaste,
  PromptPastedFile,
  PromptReplaceOptions,
  PromptSelection,
  PromptSnapshot,
  PromptToken,
  PromptTokenizer,
  PromptTokenKind,
} from "./prompt/types";
