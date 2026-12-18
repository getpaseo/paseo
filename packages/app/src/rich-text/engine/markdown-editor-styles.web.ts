import type { MarkdownEditorAppearance, MarkdownTextAppearance } from "../markdown/types";
import { MARKDOWN_CORNER_CLASS, MARKDOWN_QUOTE_BODY_CLASS } from "./markdown-corners.web";

// The Markdown editor's stylesheet. It lays blocks out the way the read-only preview does: a
// column whose blocks are followed by one gap, the last one by none. Every color and size arrives
// as a CSS variable set from the caller's appearance, so this file holds none of its own.

export const MARKDOWN_EDITOR_CLASS = "paseo-markdown-editor";

const STYLE_ID = "paseo-markdown-editor-styles";
const ROOT = `.${MARKDOWN_EDITOR_CLASS}`;
const QUOTE_BODY = `.${MARKDOWN_QUOTE_BODY_CLASS}`;
const CORNER = `.${MARKDOWN_CORNER_CLASS}`;

const STYLESHEET = `
${ROOT} {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  outline-style: none;
  font-family: var(--md-font);
  font-size: var(--md-body-size);
  line-height: var(--md-body-line);
  color: var(--md-body-color);
  caret-color: var(--md-caret);
  overflow-wrap: break-word;
}

${ROOT} ::selection {
  background-color: var(--md-selection);
}

${ROOT} > * {
  margin: 0 0 var(--md-gap) 0;
}

${ROOT} > :last-child,
${ROOT} ${QUOTE_BODY} > :last-child,
${ROOT} li > :last-child,
${ROOT} td > :last-child,
${ROOT} th > :last-child {
  margin-bottom: 0;
}

${ROOT} p {
  margin-top: 0;
}

${ROOT} h1, ${ROOT} h2, ${ROOT} h3, ${ROOT} h4, ${ROOT} h5, ${ROOT} h6 {
  margin-top: 0;
  font-weight: bold;
}
${ROOT} h1 { font-size: var(--md-h1-size); line-height: var(--md-h1-line); color: var(--md-h1-color); }
${ROOT} h2 { font-size: var(--md-h2-size); line-height: var(--md-h2-line); color: var(--md-h2-color); }
${ROOT} h3 { font-size: var(--md-h3-size); line-height: var(--md-h3-line); color: var(--md-h3-color); }
${ROOT} h4 { font-size: var(--md-h4-size); line-height: var(--md-h4-line); color: var(--md-h4-color); }
${ROOT} h5 { font-size: var(--md-h5-size); line-height: var(--md-h5-line); color: var(--md-h5-color); }
${ROOT} h6 { font-size: var(--md-h6-size); line-height: var(--md-h6-line); color: var(--md-h6-color); }

${ROOT} strong { font-weight: bold; }
${ROOT} em { font-style: italic; }
${ROOT} s {
  text-decoration-line: line-through;
  text-decoration-color: var(--md-strike);
}

${ROOT} a {
  color: var(--md-link);
  text-decoration: none;
  overflow-wrap: anywhere;
  cursor: text;
}

${ROOT} code {
  font-family: var(--md-mono);
  font-size: var(--md-inline-code-scale);
  color: var(--md-inline-code-color);
  background-color: var(--md-inline-code-background);
  border: 1px solid var(--md-inline-code-border);
  border-radius: 3px;
  padding: 1px 4px;
  direction: ltr;
  unicode-bidi: embed;
}

${ROOT} pre {
  position: relative;
  margin-top: 0;
  padding: var(--md-code-padding);
  padding-top: max(var(--md-code-padding), var(--md-copy-room-top));
  padding-right: max(var(--md-code-padding), var(--md-copy-room-end));
  border-radius: var(--md-code-radius);
  background-color: var(--md-code-background);
  font-family: var(--md-mono);
  font-size: var(--md-code-size);
  line-height: var(--md-code-line);
  color: var(--md-code-color);
  white-space: pre-wrap;
  overflow-wrap: break-word;
  direction: ltr;
}

${ROOT} pre code {
  font: inherit;
  color: inherit;
  background: none;
  border: none;
  border-radius: 0;
  padding: 0;
}

${ROOT} blockquote {
  position: relative;
  margin-inline: 0;
  margin-top: 0;
  padding: var(--md-quote-padding);
  padding-inline-start: calc(var(--md-quote-gap) + var(--md-quote-padding));
  padding-top: max(var(--md-quote-padding), var(--md-copy-room-top));
  padding-right: max(var(--md-quote-padding), var(--md-copy-room-end));
  border-inline-start: var(--md-quote-border-width) solid var(--md-quote-border);
  background-color: var(--md-quote-background);
  font-size: var(--md-quote-size);
  line-height: var(--md-quote-line);
  color: var(--md-quote-color);
}

${ROOT} ${QUOTE_BODY} > * {
  margin: 0 0 var(--md-gap) 0;
}

/* The caller's corner control positions itself against the block; the corner takes no room. */
${ROOT} ${CORNER} {
  height: 0;
  white-space: normal;
  user-select: none;
  -webkit-user-select: none;
}

${ROOT} ul, ${ROOT} ol {
  margin-top: 0;
  padding-inline-start: var(--md-list-indent);
  list-style-position: outside;
}

${ROOT} li + li {
  margin-top: var(--md-list-spacing);
}

${ROOT} li > p {
  margin: 0;
}

${ROOT} li > ul, ${ROOT} li > ol {
  margin: var(--md-list-spacing) 0 0 0;
}

${ROOT} ul[data-type="taskList"] {
  padding-inline-start: 0;
  list-style: none;
}

${ROOT} li[data-checked] {
  display: flex;
  list-style: none;
}

${ROOT} li[data-checked] > label {
  display: flex;
  flex: none;
  align-items: center;
  height: var(--md-body-line);
  margin-inline-end: 6px;
}

${ROOT} li[data-checked] > label > input {
  width: var(--md-task-size);
  height: var(--md-task-size);
  /* The browser's own start margin, which the read-only preview keeps. */
  margin: 0;
  margin-inline-start: 4px;
  border-radius: var(--md-task-radius);
  accent-color: var(--md-task-checked);
}

${ROOT} li[data-checked] > div {
  flex: 1;
  min-width: 0;
}

${ROOT} li[data-checked] > div > p {
  margin: 0;
}

${ROOT} li[data-checked="true"] > div {
  color: var(--md-task-checked-text);
}

${ROOT} hr {
  width: 100%;
  margin-top: 0;
  border: none;
  border-top: var(--md-rule-height) solid var(--md-rule-color);
}

${ROOT} .tableWrapper {
  margin-top: 0;
  overflow-x: auto;
  overflow-y: hidden;
  border-radius: var(--md-table-radius);
}

${ROOT} table {
  width: 100%;
  border-collapse: collapse;
  border: var(--md-table-border-width) solid var(--md-table-border);
}

${ROOT} th, ${ROOT} td {
  padding: var(--md-cell-padding-vertical) var(--md-cell-padding-horizontal);
  border: var(--md-table-border-width) solid var(--md-table-border);
  text-align: left;
  vertical-align: top;
}

${ROOT} th {
  font-weight: bold;
  background-color: var(--md-table-header-background);
  color: var(--md-table-header-color);
}

${ROOT} th > p, ${ROOT} td > p {
  margin: 0;
}

${ROOT} tr:nth-child(even) {
  background-color: var(--md-table-even-row);
}

${ROOT} tr:nth-child(odd):not(:first-child) {
  background-color: var(--md-table-odd-row);
}

${ROOT} img {
  max-width: 100%;
}
`;

export function installMarkdownEditorStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = STYLESHEET;
  document.head.append(style);
}

function textVariables(name: string, text: MarkdownTextAppearance): string[] {
  return [
    `--md-${name}-size: ${text.fontSize}px`,
    `--md-${name}-line: ${text.lineHeight}px`,
    `--md-${name}-color: ${text.color}`,
  ];
}

/** Inline style of the editable element: the appearance as CSS variables. */
export function markdownEditorStyle(appearance: MarkdownEditorAppearance): string {
  const { codeBlock, blockquote, inlineCode, list, taskList, table, thematicBreak } = appearance;
  const declarations = [
    `--md-font: ${appearance.fontFamily}`,
    `--md-mono: ${appearance.monoFontFamily}`,
    ...textVariables("body", appearance.body),
    ...appearance.headings.flatMap((heading, index) => textVariables(`h${index + 1}`, heading)),
    `--md-gap: ${appearance.blockGap}px`,
    `--md-link: ${appearance.linkColor}`,
    `--md-strike: ${appearance.strikethroughColor}`,
    `--md-caret: ${appearance.caretColor}`,
    `--md-selection: ${appearance.selectionColor}`,
    `--md-copy-room-top: ${appearance.blockCopyRoom.top}px`,
    `--md-copy-room-end: ${appearance.blockCopyRoom.end}px`,
    `--md-inline-code-scale: ${inlineCode.fontScale}em`,
    `--md-inline-code-color: ${inlineCode.color}`,
    `--md-inline-code-background: ${inlineCode.backgroundColor}`,
    `--md-inline-code-border: ${inlineCode.borderColor}`,
    ...textVariables("code", codeBlock),
    `--md-code-background: ${codeBlock.backgroundColor}`,
    `--md-code-radius: ${codeBlock.borderRadius}px`,
    `--md-code-padding: ${codeBlock.padding}px`,
    ...textVariables("quote", blockquote),
    `--md-quote-background: ${blockquote.backgroundColor}`,
    `--md-quote-border: ${blockquote.borderColor}`,
    `--md-quote-border-width: ${blockquote.borderWidth}px`,
    `--md-quote-padding: ${blockquote.padding}px`,
    `--md-quote-gap: ${blockquote.gap}px`,
    `--md-list-indent: ${list.indent}px`,
    `--md-list-spacing: ${list.itemSpacing}px`,
    `--md-task-size: ${taskList.checkboxSize}px`,
    `--md-task-radius: ${taskList.checkboxRadius}px`,
    `--md-task-checked: ${taskList.checkedColor}`,
    `--md-task-checked-text: ${taskList.checkedTextColor}`,
    `--md-table-border: ${table.borderColor}`,
    `--md-table-border-width: ${table.borderWidth}px`,
    `--md-table-radius: ${table.borderRadius}px`,
    `--md-cell-padding-vertical: ${table.cellPaddingVertical}px`,
    `--md-cell-padding-horizontal: ${table.cellPaddingHorizontal}px`,
    `--md-table-header-background: ${table.headerBackgroundColor}`,
    `--md-table-header-color: ${table.headerColor}`,
    `--md-table-even-row: ${table.evenRowBackgroundColor}`,
    `--md-table-odd-row: ${table.oddRowBackgroundColor}`,
    `--md-rule-color: ${thematicBreak.color}`,
    `--md-rule-height: ${thematicBreak.height}px`,
  ];
  return declarations.join("; ");
}
