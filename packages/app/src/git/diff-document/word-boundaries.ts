import { graphemeBoundaries } from "./model";

export interface SourceWordRange {
  start: number;
  end: number;
}

const enum CharCategory {
  Word = 0,
  Space = 1,
  Other = 2,
}

// Matches CodeMirror's EditorState.charCategorizer: Alphabetic/Number/underscore anywhere in
// the cluster counts as Word, and only all-whitespace clusters count as Space.
const WORD_CHAR_RE = /[\p{Alphabetic}\p{Number}_]/u;
const SPACE_CHAR_RE = /^\s+$/u;

function categorizeCluster(cluster: string): CharCategory {
  if (SPACE_CHAR_RE.test(cluster)) return CharCategory.Space;
  if (WORD_CHAR_RE.test(cluster)) return CharCategory.Word;
  return CharCategory.Other;
}

interface SourceText {
  boundaries: number[];
}

// Word gestures query the same line repeatedly while dragging. Keep a bounded
// set of grapheme boundaries instead of recomputing them on every move.
const SOURCE_CACHE_LIMIT = 8;
const sources = new Map<string, SourceText>();

/**
 * The run around `offset` that a double click selects: a word, a run of
 * whitespace, or a run of punctuation. Runs never cross grapheme boundaries.
 */
export function wordRangeAtOffset(content: string, offset: number): SourceWordRange {
  if (content.length === 0) return { start: 0, end: 0 };
  const { boundaries } = sourceText(content);
  const clusterIndex = clusterIndexAt(boundaries, offset);
  const category = categorizeCluster(clusterText(content, boundaries, clusterIndex));
  let first = clusterIndex;
  while (first > 0 && categorizeCluster(clusterText(content, boundaries, first - 1)) === category) {
    first -= 1;
  }
  let last = clusterIndex;
  while (
    last < boundaries.length - 2 &&
    categorizeCluster(clusterText(content, boundaries, last + 1)) === category
  ) {
    last += 1;
  }
  return { start: boundaries[first], end: boundaries[last + 1] };
}

function sourceText(content: string): SourceText {
  const cached = sources.get(content);
  if (cached) {
    sources.delete(content);
    sources.set(content, cached);
    return cached;
  }
  const source: SourceText = {
    boundaries: graphemeBoundaries(content),
  };
  sources.set(content, source);
  if (sources.size > SOURCE_CACHE_LIMIT) {
    const oldest = sources.keys().next();
    if (!oldest.done) sources.delete(oldest.value);
  }
  return source;
}

function clusterIndexAt(boundaries: readonly number[], offset: number): number {
  let low = 0;
  let high = boundaries.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (boundaries[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

function clusterText(content: string, boundaries: readonly number[], index: number): string {
  return content.slice(boundaries[index], boundaries[index + 1]);
}
