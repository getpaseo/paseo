import type { PromptEditorProps } from "@/rich-text";

// Pills are drawn by the web editor only. The native text input shows a prompt as plain text, so
// there is nothing to render here.
export const renderPromptToken: PromptEditorProps["renderToken"] = undefined;
