// A small, syntax-rich TypeScript change rendered as a unified diff in the appearance preview.
// The lines are pre-tokenized, so the preview paints highlighted on its first frame without
// loading a highlighter. A line that stays the same is written once; a line that changes holds its
// before and after together. A test holds the result to the output of `highlightCode`, so a change
// to the highlighter shows up there.

import type { HighlightStyle, HighlightToken } from "@getpaseo/highlight/themes";

export type PreviewLine =
  | { kind: "context"; tokens: HighlightToken[] }
  | { kind: "change"; before: HighlightToken[]; after: HighlightToken[] };

function token(text: string, style: HighlightStyle | null = null): HighlightToken {
  return { text, style };
}

export const PREVIEW_LINES: PreviewLine[] = [
  { kind: "context", tokens: [token("// Format a price for display", "comment")] },
  {
    kind: "change",
    before: [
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
    after: [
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
  },
  {
    kind: "context",
    tokens: [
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
  },
  {
    kind: "change",
    before: [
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
    after: [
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
  },
  { kind: "context", tokens: [token("}", "punctuation")] },
];
