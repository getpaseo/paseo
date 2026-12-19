import type { HighlightToken } from "@getpaseo/highlight/themes";
import { CHANGED_LINE_INDICES, PREVIEW_AFTER, PREVIEW_BEFORE } from "./preview-snippet";

export type PreviewRowType = "context" | "add" | "remove";

export interface PreviewToken {
  key: string;
  style: string | null;
  text: string;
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
      style: token.style,
      text: token.text,
    })),
  };
}

// Interleave the before/after snippet into a single unified diff: unchanged lines
// appear once as context; a changed line emits a "-" removed row (from BEFORE)
// followed by a "+" added row (from AFTER). Tokens carry stable keys so the
// renderer never keys off an array index.
export function buildPreviewRows(): PreviewRow[] {
  const rows: PreviewRow[] = [];
  for (let index = 0; index < PREVIEW_BEFORE.length; index += 1) {
    if (CHANGED_LINE_INDICES.has(index)) {
      rows.push(makeRow(`r-${index}`, "remove", "- ", PREVIEW_BEFORE[index]));
      rows.push(makeRow(`a-${index}`, "add", "+ ", PREVIEW_AFTER[index]));
    } else {
      rows.push(makeRow(`c-${index}`, "context", "  ", PREVIEW_BEFORE[index]));
    }
  }
  return rows;
}
