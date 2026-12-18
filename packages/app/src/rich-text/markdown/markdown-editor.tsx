import type { ReactElement } from "react";
import type { MarkdownEditorProps } from "./types";

// Native has no Markdown editor; callers render the read-only preview there and never mount this.

export function MarkdownEditor(props: MarkdownEditorProps): ReactElement {
  return props.fallback;
}
