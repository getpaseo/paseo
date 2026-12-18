import { parseDocument, stringify } from "yaml";

export interface MarkdownFrontMatterRow {
  key: string;
  value: string;
}

/** `prefix + body` is the source, byte for byte. */
export interface MarkdownPreviewDocument {
  /** The byte order mark and the front matter block, exactly as in the source. */
  prefix: string;
  frontMatter: MarkdownFrontMatterRow[];
  /** The Markdown after the prefix. Front matter that does not parse stays in the body. */
  body: string;
}

const BYTE_ORDER_MARK = "\uFEFF";
const FRONT_MATTER_PATTERN = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseMarkdownPreviewDocument(source: string): MarkdownPreviewDocument {
  const match = FRONT_MATTER_PATTERN.exec(source);
  if (!match) {
    return withoutFrontMatter(source);
  }

  try {
    return parseFrontMatter(match, source);
  } catch {
    return withoutFrontMatter(source);
  }
}

/**
 * The source with `body` in place of the document's body. Front matter that ends the file has no
 * line break after its closing `---`, so a body written after it starts on a line of its own.
 */
export function sourceWithBody({
  document,
  body,
  lineSeparator,
}: {
  document: MarkdownPreviewDocument;
  body: string;
  lineSeparator: string;
}): string {
  const { prefix } = document;
  const bodyStartsItsLine = prefix === "" || prefix === BYTE_ORDER_MARK || /[\r\n]$/.test(prefix);
  if (body === "" || bodyStartsItsLine) return prefix + body;
  return prefix + lineSeparator + body;
}

function withoutFrontMatter(source: string): MarkdownPreviewDocument {
  const prefix = source.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
  return { prefix, frontMatter: [], body: source.slice(prefix.length) };
}

function parseFrontMatter(match: RegExpExecArray, source: string): MarkdownPreviewDocument {
  const document = parseDocument(match[1], { schema: "core" });
  if (document.errors.length > 0) {
    return withoutFrontMatter(source);
  }

  const metadata = document.toJS({ maxAliasCount: 100 });
  if (!isMetadataRecord(metadata)) {
    return withoutFrontMatter(source);
  }

  const frontMatter = Object.entries(metadata).map(([key, value]) => ({
    key,
    value: formatFrontMatterValue(value),
  }));

  return {
    prefix: match[0],
    frontMatter,
    body: source.slice(match[0].length),
  };
}

function isMetadataRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatFrontMatterValue(value: unknown): string {
  if (Array.isArray(value) && value.every(isScalar)) {
    return value.map(formatScalar).join(", ");
  }
  if (isScalar(value)) {
    return formatScalar(value);
  }
  return stringify(value).trim();
}

function isScalar(value: unknown): value is string | number | boolean | null {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function formatScalar(value: string | number | boolean | null): string {
  return value === null ? "null" : String(value);
}
