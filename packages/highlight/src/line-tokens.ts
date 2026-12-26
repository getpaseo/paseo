import type { HighlightStyle, HighlightToken } from "./types.js";

// What the highlighters share, so a change to the token boundaries or to the preview rule reaches
// all of them.

/** Adds `text` to `tokens`, joining it to the last token when they have the same style. */
export function appendToken(
  tokens: HighlightToken[],
  text: string,
  style: HighlightStyle | null,
): void {
  if (text.length === 0) return;
  const last = tokens[tokens.length - 1];
  if (last && last.style === style) last.text += text;
  else tokens.push({ text, style });
}

export function plainLine(line: string): HighlightToken[] {
  return [{ text: line, style: null }];
}

/**
 * A diff colors whole lines, including the `+` and `-` that mark them, so it needs no grammar.
 */
export function diffLine(line: string): HighlightToken[] {
  if (line.startsWith("+")) return [{ text: line, style: "diffAddition" }];
  if (line.startsWith("-")) return [{ text: line, style: "diffDeletion" }];
  if (line.startsWith("@@")) return [{ text: line, style: "meta" }];
  return plainLine(line);
}

/**
 * How many lines to highlight and show first, or 0 for none. Highlighting a prefix first may parse
 * it twice; it pays only when the prefix is a small share of the file.
 */
export function previewLineCount(requested: number | undefined, lineCount: number): number {
  const lines = requested ?? 0;
  return lines > 0 && lines < lineCount / 2 ? lines : 0;
}

/** Every line, the first `highlighted.length` highlighted and the rest plain. */
export function previewOf(highlighted: HighlightToken[][], lines: string[]): HighlightToken[][] {
  return [...highlighted, ...lines.slice(highlighted.length).map(plainLine)];
}

/** Splits styled ranges of the code into per-line tokens, written in order. */
export class LineTokenWriter {
  private line = 0;
  private lineFrom = 0;
  private readonly rows: HighlightToken[][];

  constructor(
    private readonly code: string,
    private readonly lines: string[],
  ) {
    this.rows = lines.map(() => []);
  }

  write(from: number, to: number, style: HighlightStyle | null): void {
    while (from < to) {
      let lineEnd = this.lineFrom + this.lines[this.line].length;
      while (from > lineEnd) {
        this.line++;
        this.lineFrom = lineEnd + 1;
        lineEnd = this.lineFrom + this.lines[this.line].length;
      }
      const end = Math.min(to, lineEnd);
      if (end > from) appendToken(this.rows[this.line], this.code.slice(from, end), style);
      from = end === lineEnd ? lineEnd + 1 : end;
    }
  }

  /**
   * The tokens of the first `lineCount` lines, which must have been written. A line nothing was
   * written to gets an empty one.
   */
  finish(lineCount = this.rows.length): HighlightToken[][] {
    const finished = lineCount === this.rows.length ? this.rows : this.rows.slice(0, lineCount);
    for (const row of finished) {
      if (row.length === 0) row.push({ text: "", style: null });
    }
    return finished;
  }
}
