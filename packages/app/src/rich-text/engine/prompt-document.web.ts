import type { JSONContent } from "@tiptap/core";
import { Fragment, Slice, type Node, type Schema } from "@tiptap/pm/model";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import type { PromptSelection, PromptSnapshot } from "../prompt/types";

// The prompt document: one paragraph per line, text only. The prompt string is the paragraphs'
// text joined by "\n", and a UTF-16 offset into that string maps to one document position. Text
// coming in may end its lines with "\r\n" or "\r" too.

const LINE_BREAK = "\n";
const ANY_LINE_BREAK = /\r\n?|\n/;

export function promptDocumentJSON(text: string): JSONContent {
  return {
    type: "doc",
    content: text.split(ANY_LINE_BREAK).map(paragraphJSON),
  };
}

/** A paragraph holding `line`; an empty line is a paragraph with no content. */
function paragraphJSON(line: string): JSONContent {
  if (!line) return { type: "paragraph" };
  return { type: "paragraph", content: [{ type: "text", text: line }] };
}

export function promptDocument(schema: Schema, text: string): Node {
  return schema.nodeFromJSON(promptDocumentJSON(text));
}

/** A text node for `line`; an empty line has none. */
function textNode(schema: Schema, line: string): Node | null {
  if (!line) return null;
  return schema.text(line);
}

function paragraphs(schema: Schema, text: string): Node[] {
  return text
    .split(ANY_LINE_BREAK)
    .map((line) => schema.nodes.paragraph.create(null, textNode(schema, line)));
}

/** Text to put inside a paragraph. Each line break splits the paragraph it lands in. */
export function promptSlice(schema: Schema, text: string): Slice {
  if (text === "") return Slice.empty;
  return new Slice(Fragment.from(paragraphs(schema, text)), 1, 1);
}

export function promptText(doc: Node): string {
  return doc.textBetween(0, doc.content.size, LINE_BREAK);
}

/** The text of a copied or dragged piece of the document. */
export function sliceText(slice: Slice): string {
  return slice.content.textBetween(0, slice.content.size, LINE_BREAK);
}

export function textBetween(doc: Node, from: number, to: number): string {
  return doc.textBetween(from, to, LINE_BREAK);
}

export function isEmptyPrompt(doc: Node): boolean {
  return doc.childCount === 1 && doc.firstChild?.content.size === 0;
}

function offsetOf(doc: Node, position: number): number {
  return doc.textBetween(0, position, LINE_BREAK).length;
}

/** The document position of a text offset, clamped to the text. */
export function positionOf(doc: Node, offset: number): number {
  let remaining = Math.max(0, offset);
  let position = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const line = doc.child(index);
    const length = line.content.size;
    if (remaining <= length) return position + 1 + remaining;
    remaining -= length + 1;
    position += line.nodeSize;
  }
  return doc.content.size - 1;
}

export function promptSelection(state: EditorState): PromptSelection {
  const { from, to } = state.selection;
  const start = offsetOf(state.doc, from);
  if (from === to) return { start, end: start };
  return { start, end: start + textBetween(state.doc, from, to).length };
}

export function promptSnapshot(state: EditorState): PromptSnapshot {
  return { text: promptText(state.doc), selection: promptSelection(state) };
}

export function selectionAt(doc: Node, selection: PromptSelection): TextSelection {
  return TextSelection.create(
    doc,
    positionOf(doc, selection.start),
    positionOf(doc, selection.end),
  );
}

export function endOf(text: string): PromptSelection {
  return { start: text.length, end: text.length };
}
