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
 * How many lines to highlight and show first, or 0 for none. Highlighting a prefix first costs a
 * Lezer parse twice; it pays only when the prefix is a small share of the file.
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

  constructor(
    private readonly code: string,
    private readonly lines: string[],
    private readonly result: HighlightToken[][],
  ) {}

  write(from: number, to: number, style: HighlightStyle | null): void {
    while (from < to) {
      let lineEnd = this.lineFrom + this.lines[this.line].length;
      while (from > lineEnd) {
        this.line++;
        this.lineFrom = lineEnd + 1;
        lineEnd = this.lineFrom + this.lines[this.line].length;
      }
      const end = Math.min(to, lineEnd);
      if (end > from) appendToken(this.result[this.line], this.code.slice(from, end), style);
      from = end === lineEnd ? lineEnd + 1 : end;
    }
  }

  /**
   * Every line's tokens. Each of the first `lineCount` lines that nothing was written to gets an
   * empty one, so call this before handing those lines to a caller.
   */
  finish(lineCount = this.result.length): HighlightToken[][] {
    for (let index = 0; index < lineCount; index++) {
      const line = this.result[index];
      if (line.length === 0) line.push({ text: "", style: null });
    }
    return this.result;
  }
}
