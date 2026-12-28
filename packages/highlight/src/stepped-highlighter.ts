import { plainLine, previewOf } from "./line-tokens.js";
import type { HighlightToken } from "./types.js";

// What every highlighter does around its own reading of the code: the units of work it splits
// into, and the functions a caller gets.

/** Lines highlighted per unit of work. */
export const LINES_PER_UNIT = 200;

export interface HighlightStepsOptions {
  /**
   * Highlight this many lines first and yield every line, those highlighted and the rest plain,
   * before highlighting the rest of the file.
   */
  firstLines?: number;
}

/** One unit of work done (`undefined`), or every line with the first ones highlighted. */
type HighlightStep = HighlightToken[][] | undefined;

export type HighlightSteps = Generator<HighlightStep, HighlightToken[][], void>;

/**
 * The offset in `code` just past lines `first` up to `last`, newlines included, where line `first`
 * starts at `from`.
 */
export function offsetAfterLines(
  code: string,
  lines: string[],
  from: number,
  first: number,
  last: number,
): number {
  let offset = from;
  for (let line = first; line < last; line++) offset += lines[line].length + 1;
  // The last line may have no newline.
  return Math.min(offset, code.length);
}

/**
 * A highlighter's public functions over its stepped highlight.
 *
 * `highlightCodeInSteps` highlights `code` one bounded unit of work per `next()`, returning the
 * highlighted lines when done. Drive it under a time budget so a large file does not block the
 * thread. A caller that stops before it is done must close it with `steps.return([])`, which
 * releases what the highlighter holds between steps.
 */
export function createSteppedHighlighter(
  highlightCodeInSteps: (
    code: string,
    filename: string,
    options?: HighlightStepsOptions,
  ) => HighlightSteps,
) {
  function highlightCode(code: string, filename: string): HighlightToken[][] {
    const steps = highlightCodeInSteps(code, filename);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  }

  function highlightLine(line: string, filename: string): HighlightToken[] {
    return highlightCode(line, filename)[0] ?? plainLine(line);
  }

  return { highlightCode, highlightCodeInSteps, highlightLine };
}

/**
 * For a highlighter that reads one line at a time: the first lines come out of the same pass as
 * the rest, so nothing is read twice.
 */
export function* highlightEachLineInSteps(
  lines: string[],
  highlight: (line: string) => HighlightToken[],
  previewLines: number,
): HighlightSteps {
  const result: HighlightToken[][] = [];
  for (const line of lines) {
    result.push(highlight(line));
    if (result.length === previewLines) yield previewOf(result, lines);
    if (result.length % LINES_PER_UNIT === 0) yield;
  }
  return result;
}
