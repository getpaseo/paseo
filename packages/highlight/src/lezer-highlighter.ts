import type { Parser, Tree } from "@lezer/common";
import { highlightTree } from "@lezer/highlight";
import type { HighlightStyle, HighlightToken } from "./types.js";
import { getGrammarForFile } from "./grammars.js";
import { LineTokenWriter, plainLine, previewLineCount, previewOf } from "./line-tokens.js";
import { StreamModeHighlighter } from "./stream-modes.js";
import {
  createSteppedHighlighter,
  highlightEachLineInSteps,
  LINES_PER_UNIT,
  type HighlightSteps,
  type HighlightStepsOptions,
} from "./stepped-highlighter.js";
import { staticSyntaxHighlighter } from "./syntax-roles.js";

/** Parser steps per unit of work: one step shifts or reduces a token. */
const PARSE_STEPS_PER_UNIT = 200;
/**
 * The parser reads the file from its start, so a large file takes a while before any line is
 * highlighted. With `firstLines`, it first parses only as far as those lines and yields them.
 */
function* highlightInSteps(
  code: string,
  filename: string,
  options: HighlightStepsOptions = {},
): HighlightSteps {
  const lines = code.split("\n");
  const grammar = getGrammarForFile(filename);
  if (!grammar) return lines.map(plainLine);

  const previewLines = previewLineCount(options.firstLines, lines.length);
  if (grammar.kind === "stream") {
    // A streaming mode reads line by line and carries its state forward.
    const highlighter = new StreamModeHighlighter(grammar.mode);
    return yield* highlightEachLineInSteps(
      lines,
      (line) => highlighter.highlightLine(line),
      previewLines,
    );
  }
  const parser = grammar.parser;
  if (previewLines > 0) {
    const firstTree = yield* parseInSteps(parser, code, lineOffset(lines, previewLines));
    const first = yield* highlightLinesInSteps(code, lines, firstTree, previewLines);
    yield previewOf(first, lines);
  }
  const tree = yield* parseInSteps(parser, code);
  return yield* highlightLinesInSteps(code, lines, tree, lines.length);
}

function* parseInSteps(
  parser: Parser,
  code: string,
  stopAt?: number,
): Generator<undefined, Tree, void> {
  const parse = parser.startParse(code);
  if (stopAt !== undefined) parse.stopAt(stopAt);
  for (let step = 1; ; step++) {
    const tree = parse.advance();
    if (tree) return tree;
    if (step % PARSE_STEPS_PER_UNIT === 0) yield;
  }
}

/** Highlights the first `lineCount` lines of `code` from its parse `tree`. */
function* highlightLinesInSteps(
  code: string,
  lines: string[],
  tree: Tree,
  lineCount: number,
): Generator<undefined, HighlightToken[][], void> {
  const result: HighlightToken[][] = lines.slice(0, lineCount).map(() => []);
  const tokens = new LineTokenWriter(code, lines, result);
  let chunkFrom = 0;
  for (let first = 0; first < lineCount; first += LINES_PER_UNIT) {
    const last = Math.min(first + LINES_PER_UNIT, lineCount);
    let chunkTo = chunkFrom;
    for (let line = first; line < last; line++) chunkTo += lines[line].length + 1;
    chunkTo = Math.min(chunkTo, code.length);

    let cursor = chunkFrom;
    highlightTree(
      tree,
      staticSyntaxHighlighter,
      (from, to, classes) => {
        tokens.write(cursor, from, null);
        tokens.write(from, to, classes as HighlightStyle);
        cursor = to;
      },
      chunkFrom,
      chunkTo,
    );
    tokens.write(cursor, chunkTo, null);
    chunkFrom = chunkTo;
    yield;
  }

  return tokens.finish();
}

/** The offset where line `lineIndex` starts: past each earlier line and its newline. */
function lineOffset(lines: string[], lineIndex: number): number {
  let offset = 0;
  for (let line = 0; line < lineIndex; line++) offset += lines[line].length + 1;
  return offset;
}

export const { highlightCode, highlightCodeInSteps, highlightLine } =
  createSteppedHighlighter(highlightInSteps);
