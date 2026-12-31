import { findPattern } from "../pattern";
import type { FindReport } from "./message-surfaces";

/** One laid-out line of a text, as `onTextLayout` reports it. */
export interface TextLine {
  text: string;
  y: number;
  height: number;
}

function matchesOf(text: string, query: string): RegExpExecArray[] {
  const pattern = findPattern(query);
  return pattern ? [...text.matchAll(pattern)] : [];
}

/** The match count of a plain text, and the text split around its `activeIndex`th match. */
export function findInText(text: string, query: string, activeIndex: number) {
  const matches = matchesOf(text, query);
  const match = matches[activeIndex];
  return {
    count: matches.length,
    active: match
      ? {
          before: text.slice(0, match.index),
          match: match[0],
          after: text.slice(match.index + match[0].length),
        }
      : null,
  };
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

/** A text's find report, or null while it has a highlight to place and no layout to place it. */
export function textFindReport(
  text: string,
  query: string,
  activeIndex: number,
  lines: TextLine[] | null,
): FindReport | null {
  const matches = matchesOf(text, query);
  const count = matches.length;
  const match = matches[activeIndex];
  if (!match) return { query, count };
  if (!lines) return null;
  const line = lineAt(text, lines, match.index);
  return {
    query,
    count,
    activeIndex,
    ...(line ? { activeRect: { top: line.y, height: line.height } } : {}),
  };
}
