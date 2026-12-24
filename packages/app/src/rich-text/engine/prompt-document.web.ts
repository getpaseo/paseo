import type { JSONContent } from "@tiptap/core";
import { Fragment, Slice, type Node, type Schema } from "@tiptap/pm/model";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import type { TextChange } from "../prompt/text-change";
import type { PromptSelection, PromptToken } from "../prompt/types";
import { markdownDocumentJSON, readMarkdown } from "./markdown-document.web";

// The prompt document: one paragraph per line, holding text and token nodes. A token node is one
// position wide in the document and its whole source text wide in the prompt string, so the
// prompt string is each paragraph's text, token nodes read as their source, joined by "\n". A
// UTF-16 offset into that string maps to one document position; an offset that falls inside a
// token's source maps to one of the token's edges. Text coming in may end its lines with "\r\n"
// or "\r" too.

const LINE_BREAK = "\n";
const ANY_LINE_BREAK = /\r\n?|\n/;

export const TOKEN_NODE = "promptToken";

/** What a token node stores: its exact source text, and what its pill shows. */
export interface TokenAttributes {
  source: string;
  kind: PromptToken["kind"];
  label: string;
  title: string;
}

/** Where an offset inside a token lands: on the nearer edge, or the edge before or after it. */
export type TokenEdge = "nearest" | "before" | "after";

/** An offset into the prompt string, and the edge it takes when it falls inside a token. */
export interface TextPoint {
  offset: number;
  edge: TokenEdge;
}

export function isTokenNode(node: Node | null | undefined): node is Node {
  return node?.type.name === TOKEN_NODE;
}

/** The text a token node stands for in the prompt string. */
export function tokenSource(node: Node): string {
  return tokenAttributesOf(node).source;
}

const TOKEN_KINDS: ReadonlySet<unknown> = new Set<PromptToken["kind"]>([
  "file",
  "command",
  "skill",
]);

function isTokenKind(value: unknown): value is PromptToken["kind"] {
  return TOKEN_KINDS.has(value);
}

/** What a token node stores. Every token node is made from `tokenAttributes`. */
export function tokenAttributesOf(node: Node): TokenAttributes {
  const { source, kind, label, title } = node.attrs;
  if (
    typeof source !== "string" ||
    !isTokenKind(kind) ||
    typeof label !== "string" ||
    typeof title !== "string"
  ) {
    throw new Error("A prompt token node lost its attributes");
  }
  return { source, kind, label, title };
}

export function tokenAttributes(text: string, token: PromptToken): TokenAttributes {
  return {
    source: text.slice(token.start, token.end),
    kind: token.kind,
    label: token.label,
    title: token.title,
  };
}

/** One line's content: its text, with each token in it as a token node. */
interface LineJSONInput {
  line: string;
  /** The line's first offset in the prompt string. */
  lineStart: number;
  /** The line's tokens, with offsets into the prompt string. */
  tokens: readonly PromptToken[];
}

function lineJSON(input: LineJSONInput): JSONContent[] {
  const { line, lineStart, tokens } = input;
  const content: JSONContent[] = [];
  let offset = 0;
  for (const token of tokens) {
    const start = token.start - lineStart;
    const end = token.end - lineStart;
    if (start > offset) content.push({ type: "text", text: line.slice(offset, start) });
    content.push({ type: TOKEN_NODE, attrs: tokenAttributes(line, { ...token, start, end }) });
    offset = end;
  }
  if (offset < line.length) content.push({ type: "text", text: line.slice(offset) });
  return content;
}

/** The document for `text`, with `tokens` (offsets into `text`) as token nodes. */
export function promptDocumentJSON(
  text: string,
  tokens: readonly PromptToken[],
  renderMarkdown = false,
): JSONContent {
  if (renderMarkdown) return markdownDocumentJSON(text, tokens);
  const lines: JSONContent[] = [];
  let lineStart = 0;
  let remaining = tokens;
  for (const line of text.split(ANY_LINE_BREAK)) {
    const lineEnd = lineStart + line.length;
    const inLine = remaining.filter((token) => token.start >= lineStart && token.end <= lineEnd);
    remaining = remaining.filter((token) => token.start >= lineEnd);
    const content = lineJSON({ line, lineStart, tokens: inLine });
    if (content.length === 0) lines.push({ type: "paragraph" });
    else lines.push({ type: "paragraph", content });
    lineStart = lineEnd + 1;
  }
  return { type: "doc", content: lines };
}

export function promptDocument(
  schema: Schema,
  text: string,
  tokens: readonly PromptToken[],
  renderMarkdown = false,
): Node {
  return schema.nodeFromJSON(promptDocumentJSON(text, tokens, renderMarkdown));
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

/**
 * Text to put inside a paragraph. Each line break splits the paragraph it lands in. The text goes
 * in as text; the editor turns the tokens in it into token nodes afterwards.
 */
export function promptSlice(schema: Schema, text: string, renderMarkdown = false): Slice {
  if (text === "") return Slice.empty;
  if (renderMarkdown) return Slice.maxOpen(promptDocument(schema, text, [], true).content);
  return new Slice(Fragment.from(paragraphs(schema, text)), 1, 1);
}

export function promptText(doc: Node): string {
  if (doc.attrs.renderMarkdown) return readMarkdown(doc).text;
  return doc.textBetween(0, doc.content.size, LINE_BREAK);
}

/** The text of a copied or dragged piece of the document. */
export function sliceText(slice: Slice): string {
  return slice.content.textBetween(0, slice.content.size, LINE_BREAK);
}

export function textBetween(doc: Node, from: number, to: number): string {
  if (doc.attrs.renderMarkdown)
    return promptText(doc).slice(offsetOf(doc, from), offsetOf(doc, to));
  return doc.textBetween(from, to, LINE_BREAK);
}

export function isEmptyPrompt(doc: Node): boolean {
  return doc.childCount === 1 && doc.firstChild?.content.size === 0;
}

export function offsetOf(doc: Node, position: number): number {
  if (doc.attrs.renderMarkdown) return readMarkdown(doc).offsets[position] ?? 0;
  return doc.textBetween(0, position, LINE_BREAK).length;
}

/** Text length of an inline node: a text node's text, a token node's source. */
function inlineLength(node: Node): number {
  if (node.isText) return node.text?.length ?? 0;
  if (isTokenNode(node)) return tokenSource(node).length;
  return 0;
}

/** Whether `inside`, an offset into a token `length` long, lands after the token. */
function landsAfter(inside: TextPoint, length: number): boolean {
  if (inside.edge === "before") return false;
  if (inside.edge === "after") return true;
  return inside.offset * 2 > length;
}

/** The position of `offset` within one line, counted from the line's first position. */
function positionInLine(line: Node, point: TextPoint): number {
  let position = 0;
  let remaining = point.offset;
  for (let index = 0; index < line.childCount; index += 1) {
    const child = line.child(index);
    const length = inlineLength(child);
    if (child.isText) {
      if (remaining <= length) return position + remaining;
    } else if (remaining === 0) {
      return position;
    } else if (remaining < length) {
      return (
        position +
        (landsAfter({ offset: remaining, edge: point.edge }, length) ? child.nodeSize : 0)
      );
    }
    remaining -= length;
    position += child.nodeSize;
  }
  return position;
}

/** The document position of a text offset, clamped to the text. Inside a token it takes the nearer edge. */
export function positionOf(doc: Node, offset: number): number {
  return positionAt(doc, { offset, edge: "nearest" });
}

/** The document position of a text point, clamped to the text. */
export function positionAt(doc: Node, point: TextPoint): number {
  if (doc.attrs.renderMarkdown) {
    const read = readMarkdown(doc);
    const offset = Math.max(0, Math.min(point.offset, read.text.length));
    const position = read.positions[offset] ?? doc.content.size - 1;
    return TextSelection.near(doc.resolve(position), point.edge === "before" ? -1 : 1).from;
  }
  let remaining = Math.max(0, point.offset);
  let position = 0;
  for (let index = 0; index < doc.childCount; index += 1) {
    const line = doc.child(index);
    const length = line.textContent.length;
    if (remaining <= length) {
      return position + 1 + positionInLine(line, { offset: remaining, edge: point.edge });
    }
    remaining -= length + 1;
    position += line.nodeSize;
  }
  return doc.content.size - 1;
}

/** A replacement of document positions `from`..`to` with plain text. */
export interface DocumentChange {
  from: number;
  to: number;
  insert: string;
}

interface DocumentChangeInput {
  doc: Node;
  /** The prompt string `doc` holds. */
  text: string;
  change: TextChange;
}

/**
 * Where a change to the prompt string lands in the document. A change that starts or ends inside a
 * token takes in the whole token, so the token is rewritten as text and read again.
 */
export function documentChange(input: DocumentChangeInput): DocumentChange {
  const { doc, text, change } = input;
  const from = positionAt(doc, { offset: change.start, edge: "before" });
  const to = positionAt(doc, { offset: change.end, edge: "after" });
  const before = text.slice(offsetOf(doc, from), change.start);
  const after = text.slice(change.end, offsetOf(doc, to));
  return { from, to, insert: before + change.insert + after };
}

export function promptSelection(state: EditorState): PromptSelection {
  const { from, to } = state.selection;
  const start = offsetOf(state.doc, from);
  if (from === to) return { start, end: start };
  return { start, end: start + textBetween(state.doc, from, to).length };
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
