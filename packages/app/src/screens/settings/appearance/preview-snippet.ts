// A small, syntax-rich TypeScript change rendered as a unified diff in the appearance preview.
// The snippets are pre-tokenized, so the preview paints highlighted on its first frame without
// loading a highlighter. BEFORE and AFTER are aligned 1:1 (5 lines each); only the indices in
// CHANGED_LINE_INDICES differ, so the diff tints land on matching rows. A test holds both to the
// output of `highlightCode`, so a change to the highlighter shows up there.

import type { HighlightStyle, HighlightToken } from "@getpaseo/highlight/themes";

function token(text: string, style: HighlightStyle | null = null): HighlightToken {
  return { text, style };
}

export const PREVIEW_BEFORE: HighlightToken[][] = [
  [token("// Format a price for display", "comment")],
  [
    token("export", "keyword"),
    token(" "),
    token("function", "keyword"),
    token(" "),
    token("formatPrice", "definition"),
    token("(", "punctuation"),
    token("cents", "definition"),
    token(":", "punctuation"),
    token(" "),
    token("number", "type"),
    token(")", "punctuation"),
    token(" "),
    token("{", "punctuation"),
  ],
  [
    token("  "),
    token("const", "keyword"),
    token(" "),
    token("amount", "definition"),
    token(" "),
    token("=", "operator"),
    token(" "),
    token("cents", "variable"),
    token(" "),
    token("/", "operator"),
    token(" "),
    token("100", "number"),
    token(";", "punctuation"),
  ],
  [
    token("  "),
    token("return", "keyword"),
    token(" "),
    token('"$"', "string"),
    token(" "),
    token("+", "operator"),
    token(" "),
    token("amount", "variable"),
    token(";", "punctuation"),
  ],
  [token("}", "punctuation")],
];

export const PREVIEW_AFTER: HighlightToken[][] = [
  [token("// Format a price for display", "comment")],
  [
    token("export", "keyword"),
    token(" "),
    token("function", "keyword"),
    token(" "),
    token("formatPrice", "definition"),
    token("(", "punctuation"),
    token("cents", "definition"),
    token(":", "punctuation"),
    token(" "),
    token("number", "type"),
    token("):", "punctuation"),
    token(" "),
    token("string", "type"),
    token(" "),
    token("{", "punctuation"),
  ],
  [
    token("  "),
    token("const", "keyword"),
    token(" "),
    token("amount", "definition"),
    token(" "),
    token("=", "operator"),
    token(" "),
    token("cents", "variable"),
    token(" "),
    token("/", "operator"),
    token(" "),
    token("100", "number"),
    token(";", "punctuation"),
  ],
  [
    token("  "),
    token("return", "keyword"),
    token(" "),
    token("`$", "string"),
    token("${", "punctuation"),
    token("amount", "variable"),
    token(".", "operator"),
    token("toFixed", "function"),
    token("(", "punctuation"),
    token("2", "number"),
    token(")}", "punctuation"),
    token("`", "string"),
    token(";", "punctuation"),
  ],
  [token("}", "punctuation")],
];

export const CHANGED_LINE_INDICES: ReadonlySet<number> = new Set([1, 3]);
