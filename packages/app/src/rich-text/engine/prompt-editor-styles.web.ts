import type { CSSProperties } from "react";
import type { PromptEditorProps } from "../prompt/types";

// The prompt editor's stylesheet. Colors arrive as CSS variables set from the caller's appearance,
// so this file holds no color of its own.

export const PROMPT_EDITOR_CLASS = "paseo-prompt-editor";
/** On a character the cursor covers as a block, and on the editable element while it does. */
export const BLOCK_CURSOR_CLASS = "paseo-prompt-block-cursor";
export const BLOCK_CURSOR_ON_CLASS = `${BLOCK_CURSOR_CLASS}-on`;
/** The block where there is no character to cover: an empty line. */
export const BLOCK_CURSOR_EMPTY_CLASS = `${BLOCK_CURSOR_CLASS}-empty`;
/** The block on a pill, which is a node of its own: the chip takes the shading. */
export const BLOCK_CURSOR_PILL_CLASS = `${BLOCK_CURSOR_CLASS}-pill`;
/** On a band of a Visual selection, on the layer that holds the bands, and on the editable
 * element while there is a selection. */
export const VISUAL_CLASS = "paseo-prompt-visual";
export const VISUAL_LAYER_CLASS = `${VISUAL_CLASS}-layer`;
export const VISUAL_ON_CLASS = `${VISUAL_CLASS}-on`;
/** A selected pill: the chip takes the selection's shading. */
export const VISUAL_PILL_CLASS = `${VISUAL_CLASS}-pill`;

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

/* A modal editor's Normal mode: the character after the caret is the cursor. */
.${PROMPT_EDITOR_CLASS}.${BLOCK_CURSOR_ON_CLASS},
.${PROMPT_EDITOR_CLASS}.${BLOCK_CURSOR_ON_CLASS} * {
  caret-color: transparent !important;
}

/* The block blinks between its two shades; the character under it stays, and a still image
   always shows a cursor. The two names are the same animation, so a move that switches them
   restarts the blink. */
.${BLOCK_CURSOR_CLASS} {
  background-color: var(--paseo-prompt-block-cursor);
  border-radius: 0;
  animation: 1.2s steps(1) infinite;
}

.${BLOCK_CURSOR_CLASS}.blink-a {
  animation-name: paseo-prompt-cursor-blink-a;
}

.${BLOCK_CURSOR_CLASS}.blink-b {
  animation-name: paseo-prompt-cursor-blink-b;
}

/* On a pill, the block and the selection shade the chip itself: over its fill, under its label.
   The classes land on the pill node's outer element, which only wraps; the chip is the element
   inside it that carries the token's kind. */
.${BLOCK_CURSOR_CLASS}:has([data-token-kind]) {
  background-color: transparent;
  outline: none;
  animation: none;
}

.${VISUAL_PILL_CLASS} [data-token-kind] {
  box-shadow: inset 0 0 0 999px var(--paseo-prompt-selection);
}

.${BLOCK_CURSOR_PILL_CLASS} [data-token-kind] {
  box-shadow: inset 0 0 0 999px var(--paseo-prompt-block-cursor);
}

.${BLOCK_CURSOR_PILL_CLASS}.blink-a [data-token-kind] {
  animation: paseo-prompt-cursor-blink-pill-a 1.2s steps(1) infinite;
}

.${BLOCK_CURSOR_PILL_CLASS}.blink-b [data-token-kind] {
  animation: paseo-prompt-cursor-blink-pill-b 1.2s steps(1) infinite;
}

.${PROMPT_EDITOR_CLASS}:not(:focus) .${BLOCK_CURSOR_PILL_CLASS} [data-token-kind] {
  box-shadow: none;
  outline: 1px solid var(--paseo-prompt-block-cursor);
  animation: none;
}

/* Without focus the block is an outline; the character stays visible, unlike CodeMirror's copy. */
.${PROMPT_EDITOR_CLASS}:not(:focus) .${BLOCK_CURSOR_CLASS} {
  background-color: transparent;
  outline: solid 1px var(--paseo-prompt-block-cursor);
  animation: none;
}

/* A cell one character wide that takes no space, so switching modes never reflows. */
.${BLOCK_CURSOR_EMPTY_CLASS} {
  display: inline-block;
  width: 0.6em;
  height: 1lh;
  margin-right: -0.6em;
  vertical-align: top;
}

/* A Visual selection is painted under the text, as the file editor paints it; the editor's own
   selection stays hidden meanwhile. */
.${VISUAL_LAYER_CLASS} {
  position: absolute;
  overflow: hidden;
  pointer-events: none;
}

.${VISUAL_CLASS} {
  position: absolute;
  background-color: var(--paseo-prompt-selection);
}

.${PROMPT_EDITOR_CLASS}.${VISUAL_ON_CLASS} ::selection {
  background-color: transparent;
}

@keyframes paseo-prompt-cursor-blink-a {
  50% {
    background-color: var(--paseo-prompt-block-cursor-dim);
  }
}

@keyframes paseo-prompt-cursor-blink-b {
  50% {
    background-color: var(--paseo-prompt-block-cursor-dim);
  }
}

@keyframes paseo-prompt-cursor-blink-pill-a {
  50% {
    box-shadow: inset 0 0 0 999px var(--paseo-prompt-block-cursor-dim);
  }
}

@keyframes paseo-prompt-cursor-blink-pill-b {
  50% {
    box-shadow: inset 0 0 0 999px var(--paseo-prompt-block-cursor-dim);
  }
}

/* Under reduced motion the block rests on its brighter shade. The doubled class outranks the
   two blink names. */
@media (prefers-reduced-motion: reduce) {
  .${BLOCK_CURSOR_CLASS}.${BLOCK_CURSOR_CLASS},
  .${BLOCK_CURSOR_PILL_CLASS}.${BLOCK_CURSOR_PILL_CLASS} [data-token-kind] {
    animation: none;
  }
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

/**
 * Inline style of the element that hosts the editable element. It carries the color variables,
 * so the editable element and the Visual selection layer beside it inherit the same ones.
 */
export function promptHostStyle({
  fullscreen,
  appearance,
}: Pick<PromptEditorProps, "fullscreen" | "appearance">): CSSProperties {
  const style = fullscreen ? FULLSCREEN_HOST_STYLE : HOST_STYLE;
  return {
    ...style,
    "--paseo-prompt-selection": appearance.selectionColor,
    "--paseo-prompt-block-cursor": appearance.blockCursorColor ?? "transparent",
    "--paseo-prompt-block-cursor-dim": appearance.blockCursorDimColor ?? "transparent",
  } as CSSProperties;
}
