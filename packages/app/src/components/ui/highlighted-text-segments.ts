import {
  fuzzyPolicyForToken,
  matchRanges,
  scoreMatch,
  tokenizeQuery,
  type MatchRange,
  type TextFieldsOptions,
} from "@getpaseo/protocol/search/text-match";

export interface HighlightSegment {
  /** Offset into the source text; unique per segment, so it doubles as a key. */
  start: number;
  text: string;
  marked: boolean;
}

function prepareHighlightTokens(query: string, typoTolerant: boolean, subsequence?: boolean) {
  return tokenizeQuery(query).map((token) => ({
    token,
    options: { fuzzy: typoTolerant ? fuzzyPolicyForToken(token) : null, subsequence },
  }));
}

// Keep only the most recently painted query. Result rows share the same token preparation.
let highlightQuery:
  | {
      query: string;
      typoTolerant: boolean;
      subsequence: boolean | undefined;
      tokens: ReturnType<typeof prepareHighlightTokens>;
    }
  | undefined;

/**
 * Splits text into marked and unmarked runs. Ranges are clamped and skipped
 * rather than trusted: they arrive over the wire, and a stale one must not slice
 * a title into gibberish.
 */
export function toHighlightSegments(
  text: string,
  ranges: readonly MatchRange[],
): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(range.start, cursor);
    const end = Math.min(start + range.length, text.length);
    if (end <= start) continue;
    if (start > cursor) {
      segments.push({ start: cursor, text: text.slice(cursor, start), marked: false });
    }
    segments.push({ start, text: text.slice(start, end), marked: true });
    cursor = end;
  }
  if (cursor < text.length) {
    segments.push({ start: cursor, text: text.slice(cursor), marked: false });
  }
  return segments;
}

/**
 * Best-effort presentation of each query token in this field, independently of other fields.
 * Pass the same options the list was matched with, so a mark never claims a match the list did
 * not make.
 */
export function findHighlightRanges(
  query: string,
  text: string,
  options: TextFieldsOptions = {},
): MatchRange[] {
  const { typoTolerant = false, subsequence } = options;
  if (
    highlightQuery?.query !== query ||
    highlightQuery.typoTolerant !== typoTolerant ||
    highlightQuery.subsequence !== subsequence
  ) {
    highlightQuery = {
      query,
      typoTolerant,
      subsequence,
      tokens: prepareHighlightTokens(query, typoTolerant, subsequence),
    };
  }
  const ranges: MatchRange[] = [];
  for (const entry of highlightQuery.tokens) {
    const score = scoreMatch(entry.token, text, entry.options);
    if (score) {
      for (const range of matchRanges(entry.token, text, score)) ranges.push(range);
    }
  }
  if (ranges.length < 2) return ranges;
  ranges.sort((left, right) => left.start - right.start);
  let count = 1;
  for (let index = 1; index < ranges.length; index++) {
    const range = ranges[index]!;
    const last = ranges[count - 1]!;
    if (range.start <= last.start + last.length) {
      last.length = Math.max(last.length, range.start + range.length - last.start);
    } else {
      ranges[count++] = range;
    }
  }
  ranges.length = count;
  return ranges;
}
