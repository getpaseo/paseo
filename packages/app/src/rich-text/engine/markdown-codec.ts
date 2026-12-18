import { getSchema, type JSONContent } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import type { MarkdownBlock, MarkdownCodec, ParsedMarkdown } from "../markdown/codec";
import { MARKDOWN_SCHEMA } from "./markdown-schema";

// Reads and writes Markdown with the engine's schema, without a DOM. A block is one top-level
// token of the lexer; its canonical text is what the engine writes after parsing it on its own.

/** A Markdown body as the engine holds it: the attributed source and one node per block. */
export interface MarkdownDocument {
  parsed: ParsedMarkdown;
  nodes: readonly JSONContent[];
}

interface BlockSpan {
  start: number;
  end: number;
}

const LEADING_BLANK_LINES = /^(?:[ \t]*\n)+/;
const TRAILING_BLANK_LINES = /(?:\n[ \t]*)+$/;

// The manager registers the schema's tokenizers on the shared `marked` instance. This codec is the
// app's only user of `marked`, and the only manager.
const manager = new MarkdownManager({ extensions: [...MARKDOWN_SCHEMA] });

const schema = getSchema([...MARKDOWN_SCHEMA]);

export const markdownCodec: MarkdownCodec = {
  parse: (source) => readMarkdown(source)?.parsed ?? null,
  codeLanguages: (source) => fencedCodeLanguages(manager.instance.lexer(source)),
};

interface MarkdownRead {
  source: string;
  document: MarkdownDocument | null;
}

// Opening a file checks it with the codec and then shows it in the editor, both from the same text.
// Keeping the last document read means the editor does not parse it a second time. Only reads of
// several blocks are kept, so the check's own re-parses of single blocks never displace it.
let lastDocument: MarkdownRead | null = null;

/** Null when the source does not split into blocks that each parse to one node. */
export function readMarkdown(source: string): MarkdownDocument | null {
  if (lastDocument?.source === source) return lastDocument.document;
  const document = attributeMarkdown(source);
  if (document && document.nodes.length > 1) lastDocument = { source, document };
  return document;
}

function attributeMarkdown(source: string): MarkdownDocument | null {
  const spans = findBlockSpans(source);
  if (!spans) return null;
  const blocks: MarkdownBlock[] = [];
  const nodes: JSONContent[] = [];
  for (const [index, span] of spans.entries()) {
    const text = source.slice(span.start, span.end);
    const node = parseBlock(text);
    if (!node) return null;
    const next = spans[index + 1]?.start ?? source.length;
    blocks.push({
      source: text,
      separator: source.slice(span.end, next),
      canonical: writeBlock(node),
    });
    nodes.push(node);
  }
  const leading = source.slice(0, spans[0]?.start ?? source.length);
  return { parsed: { leading, blocks }, nodes };
}

/** The canonical Markdown of one top-level node. */
export function writeBlock(node: JSONContent): string {
  const markdown = manager.serialize({ type: "doc", content: [node] });
  return trimBlankLines(markdown);
}

function parseBlock(source: string): JSONContent | null {
  const content = manager.parse(source).content ?? [];
  if (content.length !== 1) return null;
  return fitsSchema(content[0]) ? content[0] : null;
}

/**
 * The upstream parser can emit JSON the editor cannot hold, such as a bare text node inside a list
 * item after a code block. The editor would refuse the document, so the block is not attributable.
 * The schema rejects such content with a RangeError; anything else is a bug and surfaces.
 */
function fitsSchema(node: JSONContent): boolean {
  try {
    schema.nodeFromJSON(node).check();
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/**
 * Where each top-level block's text starts and ends. A token's raw text can carry the blank lines
 * around it; they belong to the separators, so a block is exactly its own lines.
 */
function findBlockSpans(source: string): BlockSpan[] | null {
  const tokens = manager.instance.lexer(source);
  const spans: BlockSpan[] = [];
  let offset = 0;
  for (const token of tokens) {
    const start = offset;
    offset += token.raw.length;
    if (token.type === "space") continue;
    const raw = token.raw;
    const leading = LEADING_BLANK_LINES.exec(raw)?.[0].length ?? 0;
    const trailing = TRAILING_BLANK_LINES.exec(raw.slice(leading))?.[0].length ?? 0;
    const end = start + raw.length - trailing;
    if (start + leading < end) spans.push({ start: start + leading, end });
  }
  return offset === source.length ? spans : null;
}

function trimBlankLines(markdown: string): string {
  return markdown.replace(LEADING_BLANK_LINES, "").replace(TRAILING_BLANK_LINES, "");
}

/** A lexer token, read only for what holds code: code blocks and the tokens nested in containers. */
interface LexedToken {
  type: string;
  lang?: string;
  codeBlockStyle?: string;
  tokens?: readonly LexedToken[];
  items?: readonly LexedToken[];
}

const INFO_STRING_LANGUAGE = /^\S*/;

function fencedCodeLanguages(tokens: readonly LexedToken[]): string[] {
  const languages: string[] = [];
  for (const token of tokens) {
    if (token.type === "code" && token.codeBlockStyle !== "indented") {
      languages.push(INFO_STRING_LANGUAGE.exec(token.lang ?? "")?.[0].toLowerCase() ?? "");
    }
    languages.push(
      ...fencedCodeLanguages(token.tokens ?? []),
      ...fencedCodeLanguages(token.items ?? []),
    );
  }
  return languages;
}
