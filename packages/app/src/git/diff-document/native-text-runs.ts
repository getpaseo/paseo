import type { DiffCell, DiffFragment } from "./types";

export interface NativeTextRun {
  color: string;
  left: number;
  text: string;
}

/** Converts syntax ranges into disjoint positioned runs so native paints every glyph once. */
export function nativeTextRuns(cell: DiffCell, fragment: DiffFragment): NativeTextRun[] {
  "worklet";
  const tokens = cell.tokens;
  const tokenCount = tokens.length;
  if (tokenCount === 0) return [];

  const graphemes = fragment.graphemes;
  const graphemeCount = graphemes.length;
  const fragmentStart = fragment.start;
  const fragmentEnd = fragment.end;

  const runs: NativeTextRun[] = [];
  let leftIndex = 0;
  let leftWidth = 0;
  let leftBound = -Infinity;

  for (let tokenIndex = 0; tokenIndex < tokenCount; tokenIndex += 1) {
    const token = tokens[tokenIndex]!;
    const start = token.start > fragmentStart ? token.start : fragmentStart;
    const end = token.end < fragmentEnd ? token.end : fragmentEnd;
    if (end <= start) continue;

    // Fallback for overlapping or unsorted tokens: reset to preserve exact left-to-right width sum.
    if (start < leftBound) {
      leftIndex = 0;
      leftWidth = 0;
    }
    while (leftIndex < graphemeCount && graphemes[leftIndex]!.end <= start) {
      leftWidth += graphemes[leftIndex]!.width;
      leftIndex += 1;
    }
    leftBound = start;
    const left = leftWidth;

    if (graphemeCount > 0 && start <= fragmentStart && end >= fragmentEnd) {
      runs.push({ color: token.color, left, text: fragment.text });
      continue;
    }

    let graphemeIndex = leftIndex;
    while (graphemeIndex < graphemeCount && graphemes[graphemeIndex]!.start < start) {
      graphemeIndex += 1;
    }

    let text = "";
    if (graphemeIndex === leftIndex) {
      // Common path: advance leftIndex/leftWidth alongside text collection so adjacent
      // sorted tokens resume at `end` in a single O(T + G) pass.
      while (graphemeIndex < graphemeCount && graphemes[graphemeIndex]!.end <= end) {
        const grapheme = graphemes[graphemeIndex]!;
        text += grapheme.text;
        leftWidth += grapheme.width;
        graphemeIndex += 1;
      }
      leftIndex = graphemeIndex;
      leftBound = end;
    } else {
      while (graphemeIndex < graphemeCount && graphemes[graphemeIndex]!.end <= end) {
        text += graphemes[graphemeIndex]!.text;
        graphemeIndex += 1;
      }
    }

    runs.push({ color: token.color, left, text });
  }

  return runs;
}
