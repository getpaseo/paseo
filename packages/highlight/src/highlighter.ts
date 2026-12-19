import { StreamTokenizer, type ThemedToken } from "@pierre/highlights/core";
import { startEngine } from "./engine.js";
import { languageForFile } from "./languages.js";
import { LineTokenWriter, plainLine, previewLineCount, previewOf } from "./line-tokens.js";
import { ROLE_THEME, roleOfColor } from "./scope-roles.js";
import {
  createSteppedHighlighter,
  highlightEachLineInSteps,
  LINES_PER_UNIT,
  type HighlightSteps,
  type HighlightStepsOptions,
} from "./stepped-highlighter.js";
import type { HighlightStyle, HighlightToken } from "./types.js";

// The engine attaches the whitespace around a token to it. Code tokens give it back, so only text
// and whole lines carry a style over whitespace.
const KEEPS_WHITESPACE = new Set<HighlightStyle>(["comment", "string", "regexp", "heading"]);

/**
 * The engine reads line by line and carries its state forward, so with `firstLines` those lines are
 * yielded as soon as they are read, and nothing is highlighted twice.
 */
function* highlightInSteps(
  code: string,
  filename: string,
  options: HighlightStepsOptions = {},
): HighlightSteps {
  const lines = code.split("\n");
  const language = languageForFile(filename);
  if (!language) return lines.map(plainLine);
  const previewLines = previewLineCount(options.firstLines, lines.length);
  if (language === "diff") return yield* highlightEachLineInSteps(lines, diffLine, previewLines);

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
  return writer.finish();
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

export const { highlightCode, highlightCodeInSteps, highlightLine } =
  createSteppedHighlighter(highlightInSteps);
