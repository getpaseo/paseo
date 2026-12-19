import { StreamTokenizer, type ThemedToken } from "@pierre/highlights/core";
import { startEngine } from "./engine.js";
import { languageForFile } from "./languages.js";
import { LineTokenWriter, plainLine, previewLineCount, previewOf } from "./line-tokens.js";
import { ROLE_THEME, roleOfColor } from "./scope-roles.js";
import type { HighlightStyle, HighlightToken } from "./types.js";

/** Lines highlighted per unit of work. */
const LINES_PER_UNIT = 200;

export interface HighlightStepsOptions {
  /**
   * Highlight this many lines first and yield every line, those highlighted and the rest plain,
   * before highlighting the rest of the file.
   */
  firstLines?: number;
}

/** One unit of work done (`undefined`), or every line with the first ones highlighted. */
export type HighlightStep = HighlightToken[][] | undefined;

// The engine attaches the whitespace around a token to it. Code tokens give it back, so only text
// and whole lines carry a style over whitespace.
const KEEPS_WHITESPACE = new Set<HighlightStyle>(["comment", "string", "regexp", "heading"]);

export function highlightCode(code: string, filename: string): HighlightToken[][] {
  const steps = highlightCodeInSteps(code, filename);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export function highlightLine(line: string, filename: string): HighlightToken[] {
  const result = highlightCode(line, filename);
  return result[0] ?? plainLine(line);
}

/**
 * Highlights `code` one bounded unit of work per `next()`, returning the highlighted lines when
 * done. Drive it under a time budget so a large file does not block the thread.
 *
 * The engine reads line by line and carries its state forward, so with `firstLines` those lines are
 * yielded as soon as they are read, and nothing is highlighted twice.
 */
export function* highlightCodeInSteps(
  code: string,
  filename: string,
  options: HighlightStepsOptions = {},
): Generator<HighlightStep, HighlightToken[][], void> {
  const lines = code.split("\n");
  const language = languageForFile(filename);
  if (!language) return lines.map(plainLine);
  if (language === "diff") return lines.map(diffLine);

  const previewLines = previewLineCount(options.firstLines, lines.length);
  const result: HighlightToken[][] = lines.map(() => []);
  const writer = new LineTokenWriter(code, lines, result);
  let written = 0;

  startEngine();
  const tokenizer = new StreamTokenizer({ lang: language, theme: ROLE_THEME });
  try {
    let from = 0;
    let first = 0;
    while (first < lines.length) {
      const atPreview = first < previewLines;
      const last = Math.min(first + LINES_PER_UNIT, atPreview ? previewLines : lines.length);
      let to = from;
      for (let line = first; line < last; line++) to += lines[line].length + 1;
      to = Math.min(to, code.length);

      const chunk = tokenizer.pushCode(code.slice(from, to));
      if (last === lines.length) chunk.push(...tokenizer.end());
      for (const tokens of chunk) {
        for (const token of tokens) written = writeToken(writer, code, written, token);
      }
      from = to;
      first = last;

      if (first === previewLines) yield previewOf(result.slice(0, previewLines), lines);
      yield;
    }
  } finally {
    tokenizer.dispose();
  }

  writer.write(written, code.length, null);
  for (const line of result) {
    if (line.length === 0) line.push({ text: "", style: null });
  }
  return result;
}

/** Writes `token` and any source text before it, returning where it ends. */
function writeToken(
  writer: LineTokenWriter,
  code: string,
  written: number,
  token: ThemedToken,
): number {
  const from = token.offset;
  const to = from + token.content.length;
  const role = roleOfColor(token.color);
  writer.write(written, from, null);
  if (role === null || KEEPS_WHITESPACE.has(role)) {
    writer.write(from, to, role);
    return to;
  }
  // Compared by character code: this runs once per token, and `trim` would copy each one.
  let start = from;
  while (start < to && isBlank(code.charCodeAt(start))) start++;
  let end = to;
  while (end > start && isBlank(code.charCodeAt(end - 1))) end--;
  writer.write(from, start, null);
  writer.write(start, end, role);
  writer.write(end, to, null);
  return to;
}

function isBlank(charCode: number): boolean {
  return charCode === 32 || charCode === 9 || charCode === 13;
}

/**
 * A diff colors whole lines, including the `+` and `-` that mark them, so it needs no engine.
 */
function diffLine(line: string): HighlightToken[] {
  if (line.startsWith("+")) return [{ text: line, style: "diffAddition" }];
  if (line.startsWith("-")) return [{ text: line, style: "diffDeletion" }];
  if (line.startsWith("@@")) return [{ text: line, style: "meta" }];
  return plainLine(line);
}
