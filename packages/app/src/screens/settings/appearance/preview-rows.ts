import type { HighlightToken } from "@getpaseo/highlight/themes";
import { PREVIEW_LINES } from "./preview-snippet";

export type PreviewRowType = "context" | "add" | "remove";

export interface PreviewToken extends HighlightToken {
  key: string;
}

export interface PreviewRow {
  key: string;
  type: PreviewRowType;
  marker: string;
  tokens: PreviewToken[];
}

function makeRow(
  key: string,
  type: PreviewRowType,
  marker: string,
  line: HighlightToken[],
): PreviewRow {
  return {
    key,
    type,
    marker,
    tokens: line.map((token, index) => ({
      key: `${key}-${index}`,
      text: token.text,
      style: token.style,
    })),
  };
}

// Lay the snippet out as a unified diff: a line that stays the same appears once as context; a
// changed line emits a "-" removed row followed by a "+" added row. Tokens carry stable keys so the
// renderer never keys off an array index.
export function buildPreviewRows(): PreviewRow[] {
  return PREVIEW_LINES.flatMap((line, index) => {
    if (line.kind === "context") return [makeRow(`c-${index}`, "context", "  ", line.tokens)];
    return [
      makeRow(`r-${index}`, "remove", "- ", line.before),
      makeRow(`a-${index}`, "add", "+ ", line.after),
    ];
  });
}
