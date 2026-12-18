// The only entry point of the rich text module. Callers outside `rich-text/` import from
// "@/rich-text"; the `paseo/rich-text-boundary` lint rule enforces it.

export { PromptEditor } from "./prompt/prompt-editor";
export type {
  PromptEditorAppearance,
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptLocalFile,
  PromptPaste,
  PromptPastedFile,
  PromptRect,
  PromptReplaceOptions,
  PromptSelection,
  PromptSnapshot,
  PromptToken,
  PromptTokenizer,
  PromptTokenKind,
} from "./prompt/types";
