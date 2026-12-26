import type { CSSProperties } from "react";
import type { PromptEditorProps } from "../prompt/types";

// The prompt editor's stylesheet. Colors arrive as CSS variables set from the caller's appearance,
// so this file holds no color of its own.

export const PROMPT_EDITOR_CLASS = "paseo-prompt-editor";

const STYLE_ID = "paseo-prompt-editor-styles";

const STYLESHEET = `
.${PROMPT_EDITOR_CLASS} {
  position: relative;
  box-sizing: border-box;
  width: 100%;
  outline-style: none;
  caret-color: var(--paseo-prompt-caret);
}

.${PROMPT_EDITOR_CLASS} p {
  margin: 0;
}

.${PROMPT_EDITOR_CLASS} ::selection {
  background-color: var(--paseo-prompt-selection);
}

/* The placeholder is not text, so the text box's content never includes it. */
.${PROMPT_EDITOR_CLASS}[data-empty]::before {
  content: attr(aria-placeholder);
  position: absolute;
  inset: 0;
  padding-right: inherit;
  overflow: hidden;
  color: var(--paseo-prompt-placeholder);
  pointer-events: none;
}
`;

export function installPromptEditorStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = STYLESHEET;
  document.head.append(style);
}

export type PromptEditorLayout = Pick<
  PromptEditorProps,
  "appearance" | "minHeight" | "maxHeight" | "fullscreen" | "trailingInset"
>;

/** Inline style of the editable element. */
export function promptEditorStyle(layout: PromptEditorLayout): string {
  const { appearance } = layout;
  const declarations = [
    `color: ${appearance.textColor}`,
    `font-family: ${appearance.fontFamily}`,
    `font-size: ${appearance.fontSize}px`,
    `line-height: ${appearance.lineHeight}px`,
    `--paseo-prompt-caret: ${appearance.caretColor}`,
    `--paseo-prompt-selection: ${appearance.selectionColor}`,
    `--paseo-prompt-placeholder: ${appearance.placeholderColor}`,
    "overflow-y: auto",
    `padding-right: ${layout.trailingInset}px`,
    ...heightDeclarations(layout),
  ];
  return declarations.join("; ");
}

/** Fullscreen fills the space it is given; otherwise the editor grows between its bounds. */
function heightDeclarations(layout: PromptEditorLayout): string[] {
  if (layout.fullscreen) return ["flex: 1 1 0%", "min-height: 0"];
  return [
    "flex-shrink: 1",
    `min-height: ${layout.minHeight}px`,
    `max-height: ${layout.maxHeight}px`,
  ];
}

const HOST_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flexShrink: 1,
  width: "100%",
};

const FULLSCREEN_HOST_STYLE: CSSProperties = { ...HOST_STYLE, flex: "1 1 0%", minHeight: 0 };

/** Inline style of the element that hosts the editable element. */
export function promptHostStyle({
  fullscreen,
}: Pick<PromptEditorProps, "fullscreen">): CSSProperties {
  if (fullscreen) return FULLSCREEN_HOST_STYLE;
  return HOST_STYLE;
}
