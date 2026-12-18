// The only entry point of the rich text module. Callers outside `rich-text/` import from
// "@/rich-text"; the `paseo/rich-text-boundary` lint rule enforces it.

export { MarkdownEditor } from "./markdown/markdown-editor";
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
  PromptSelection,
  PromptSnapshot,
  PromptToken,
  PromptTokenizer,
  PromptTokenKind,
} from "./prompt/types";
export { MARKDOWN_LINK_DESTINATION_ATTRIBUTE } from "./markdown/types";
export type {
  MarkdownBlockCorner,
  MarkdownCodeSpan,
  MarkdownEditorAppearance,
  MarkdownEditorProps,
  MarkdownImage,
  MarkdownLineSeparator,
  MarkdownPoint,
  MarkdownReadOnlyReason,
  MarkdownTextAppearance,
} from "./markdown/types";
