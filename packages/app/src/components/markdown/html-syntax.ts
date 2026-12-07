// Shared with HTML normalization so the preview scanner recognizes the same tag grammar.
const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>\x60]+|'[^']*'|"[^"]*"))?`;
export const MARKDOWN_HTML_TAG = String.raw`<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>`;

const TAG_AT_OFFSET = new RegExp(MARKDOWN_HTML_TAG, "iy");
const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/** A complete tag's normalization is local only if it cannot have a paired closer. */
export function readLocalHtmlTag(source: string, offset: number): number | null {
  TAG_AT_OFFSET.lastIndex = offset;
  const match = TAG_AT_OFFSET.exec(source);
  if (!match) return null;
  const raw = match[0];
  const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(raw)![1].toLowerCase();
  return VOID_TAGS.has(name) || raw.endsWith("/>") ? offset + raw.length : null;
}
