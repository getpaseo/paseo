import type { HighlightStyle } from "./types.js";

// How the Pierre engine's syntax scopes become Paseo's roles. The engine colors tokens from a
// theme, so this theme gives each role its own color, which names the role again in the tokens that
// come back. Every scope is listed, so none falls back to a shorter scope's role by accident.

export const ROLE_SCOPES: Record<HighlightStyle, string[]> = {
  keyword: [
    "keyword",
    "keyword.control",
    "keyword.declaration",
    "keyword.import",
    "keyword.operator",
  ],
  comment: ["comment", "comment.doc", "predictive", "hint"],
  string: ["string", "string.special", "text.literal"],
  number: ["number"],
  literal: ["boolean", "constant", "constant.builtin", "string.special.symbol", "variant"],
  function: ["function", "function.method"],
  definition: ["function.definition"],
  class: ["constructor", "type.class", "selector.class", "tag.component.jsx"],
  type: ["type", "type.builtin", "type.jsdoc", "enum", "namespace"],
  tag: ["tag", "tag.jsx", "selector"],
  attribute: ["attribute", "attribute.jsx", "selector.id"],
  property: ["property", "property.json_key"],
  variable: ["variable", "variable.parameter", "variable.special", "variable.jsdoc", "primary"],
  operator: ["operator"],
  punctuation: [
    "punctuation",
    "punctuation.bracket",
    "punctuation.bracket.html",
    "punctuation.bracket.jsx",
    "punctuation.delimiter",
    "punctuation.delimiter.html",
    "punctuation.delimiter.jsx",
    "punctuation.list_marker",
    "punctuation.markup",
    "punctuation.special",
  ],
  regexp: ["string.regex"],
  escape: ["string.escape"],
  meta: ["preproc", "label", "tag.doctype", "keyword.jsdoc", "selector.pseudo"],
  heading: ["title"],
  link: ["link_text", "link_uri"],
  diffAddition: ["diff.plus"],
  diffDeletion: ["diff.minus"],
};

/** Scopes shown in the plain foreground. */
export const PLAIN_SCOPES = [
  "none",
  "embedded",
  "text.jsx",
  "emphasis",
  "emphasis.strong",
  "emphasis.strong.italic",
  "markup.strikethrough",
  "background",
  "foreground",
];

const FOREGROUND = "#000000";
const rolesByColor = new Map<string, HighlightStyle>();
const syntax = new Map<string, { color: string }>();

for (const scope of PLAIN_SCOPES) syntax.set(scope, { color: FOREGROUND });
for (const role of Object.keys(ROLE_SCOPES) as HighlightStyle[]) {
  const color = `#${(rolesByColor.size + 1).toString(16).padStart(6, "0")}`;
  rolesByColor.set(color, role);
  for (const scope of ROLE_SCOPES[role]) syntax.set(scope, { color });
}

export const ROLE_THEME = {
  name: "paseo-roles",
  appearance: "dark",
  style: { "editor.foreground": FOREGROUND, syntax: Object.fromEntries(syntax) },
};

export function roleOfColor(color: string | undefined): HighlightStyle | null {
  return (color && rolesByColor.get(color)) || null;
}
