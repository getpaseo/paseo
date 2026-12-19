import type { HighlightStyle, HighlightToken } from "./types.js";

// What the Lezer and the streaming highlighters share, so a change to the token boundaries or to
// the preview rule reaches both.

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
