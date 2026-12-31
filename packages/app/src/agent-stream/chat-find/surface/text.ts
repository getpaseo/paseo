import { findPattern } from "../pattern";
import type { FindReport } from "./message-surfaces";

/** One laid-out line of a text, as `onTextLayout` reports it. */
export interface TextLine {
  text: string;
  y: number;
  height: number;
}

function lineAt(text: string, lines: TextLine[], offset: number): TextLine | undefined {
  let end = 0;
  // Lines leave out the breaks between them, so each is found again in the source.
  return lines.find((line) => {
    const start = text.indexOf(line.text, end);
    end = Math.max(start, end) + line.text.length;
    return offset < end;
  });
}

/**
 * A plain text searched for `query`: the text split around its `activeIndex`th match, and the
 * find report, which is null while there is a highlight to place and no layout to place it.
 */
export function searchText(
  text: string,
  query: string,
  activeIndex: number,
  lines: TextLine[] | null,
): {
  active: { before: string; match: string; after: string } | null;
  report: FindReport | null;
} {
  const pattern = findPattern(query);
  const matches = pattern ? [...text.matchAll(pattern)] : [];
  const count = matches.length;
  const match = matches[activeIndex];
  if (!match) return { active: null, report: { query, count } };
  const active = {
    before: text.slice(0, match.index),
    match: match[0],
    after: text.slice(match.index + match[0].length),
  };
  if (!lines) return { active, report: null };
  const line = lineAt(text, lines, match.index);
  return {
    active,
    report: {
      query,
      count,
      activeIndex,
      ...(line ? { activeRect: { top: line.y, height: line.height } } : {}),
    },
  };
}
