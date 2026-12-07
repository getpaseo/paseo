import { readLocalHtmlTag } from "@/components/markdown/html-syntax";
import {
  matchListMarkerAt,
  measureIndentAt,
  stripBlockquotesAt,
  type BlockLine,
} from "@/components/markdown/block-scan";

/** Definitions are document-global, including those in quote/list containers. */
export function hasMarkdownDefinition(
  source: string,
  line: Extract<BlockLine, { kind: "text" }>,
  end: number,
): boolean {
  let cursor = line.afterQuotes;
  for (;;) {
    const quote = stripBlockquotesAt(source, cursor, end);
    cursor = quote.offset;
    const marker = matchListMarkerAt(source, cursor, end, line.containerIndent + 3, {
      allowEmpty: true,
    });
    if (!marker) break;
    cursor = marker.markerEnd;
  }
  const indent = measureIndentAt(source, cursor, end);
  if (indent.spaces > line.containerIndent + 3 || source[indent.offset] !== "[") return false;
  // CommonMark labels have at most 999 characters and may continue onto another line.
  // Bound the lookahead even for an unmatched '[' in a very long paragraph.
  return /^\[(?:\\[^\r\n]|[^[\]\\]){1,999}\]:/u.test(
    source.slice(indent.offset, indent.offset + 2004),
  );
}

/** Pair equal-length runs once, rather than repeatedly searching an unmatched suffix. */
function codeSpanEnds(line: string): Map<number, number> {
  const runs = [...line.matchAll(/`+/g)];
  const nextRun = new Map<number, number>();
  const ends = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index];
    const length = run[0].length;
    const next = nextRun.get(length);
    if (next !== undefined) ends.set(run.index, next);
    nextRun.set(length, run.index + length);
  }
  return ends;
}

/** Skip literal code, autolinks and local HTML; retain potentially cross-block HTML. */
export function hasPairedMarkdownHtml(line: string): boolean {
  if (!line.includes("<")) return false;
  const codeEnds = codeSpanEnds(line);
  for (let offset = 0; offset < line.length; ) {
    if (line[offset] === "\\") {
      offset += 2;
      continue;
    }
    if (line[offset] === "`") {
      const end = codeEnds.get(offset);
      if (end !== undefined) {
        offset = end;
        continue;
      }
      while (line[offset] === "`") offset++;
      continue;
    }
    if (line[offset] !== "<") {
      offset++;
      continue;
    }
    if (line.startsWith("<!--", offset)) {
      const end = line.indexOf("-->", offset + 4);
      if (end < 0) return true;
      offset = end + 3;
      continue;
    }
    const rest = line.slice(offset);
    const autolink = /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^@\s<>]+@[^@\s<>]+)>/.exec(rest);
    if (autolink) {
      offset += autolink[0].length;
      continue;
    }
    const localEnd = readLocalHtmlTag(line, offset);
    if (localEnd !== null) {
      offset = localEnd;
      continue;
    }
    if (/^<(?:[!?]|\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$))/.test(rest)) return true;
    offset++;
  }
  return false;
}
