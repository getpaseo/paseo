import type { Blockquote, Code, List, ListItem, RootContent } from "mdast";
import { matchListMarkerAt } from "../block-scan";

export type FenceContainer = Blockquote | List | ListItem;

export interface CutFence {
  node: Code;
  /** The quotes and lists around the fence, outermost first. */
  containers: readonly FenceContainer[];
}

/** What a line repeats to stay in a container: a quote mark, or a list item's columns. */
type ContainerPrefix = { kind: "quote" } | { kind: "item"; columns: number };

/** Lines of one container without its indentation. Quote marks are counted, and put back at the end. */
interface Part {
  quotes: number;
  lines: string[];
  /** Closes a fence that only the container's end closed, which `lines` no longer show. */
  fenceEnd: string | null;
}

const TAB_STOP = 4;
const LINE_ENDING = /\r\n|\n|\r/;

/** Draws nothing, and ends the list before it so that the next one keeps its own numbers. */
const LIST_BREAK = "[paseo:list-end]: <#>";

function expandTabs(line: string): string {
  let expanded = "";
  for (const char of line)
    expanded += char === "\t" ? " ".repeat(TAB_STOP - (expanded.length % TAB_STOP)) : char;
  return expanded;
}

/** Drops leading columns. A tab that reaches past them leaves its remaining columns as spaces. */
function dropColumns(line: string, columns: number): string {
  let column = 0;
  let offset = 0;
  while (column < columns && offset < line.length) {
    column += line[offset] === "\t" ? TAB_STOP - (column % TAB_STOP) : 1;
    offset++;
  }
  return " ".repeat(Math.max(0, column - columns)) + line.slice(offset);
}

function indentAt(line: string, column: number): number {
  let end = column;
  while (line[end] === " ") end++;
  return end - column;
}

/** The column after a quote mark and its optional space, or `null` on a line that omits the mark. */
function skipQuoteMark(line: string, column: number): number | null {
  const mark = column + indentAt(line, column);
  if (line[mark] !== ">") return null;
  return line[mark + 1] === " " ? mark + 2 : mark + 1;
}

/** Where the containers' content starts on a later line, which may omit prefixes in a paragraph. */
function continuationColumn(line: string, prefixes: readonly ContainerPrefix[]): number {
  let column = 0;
  for (const prefix of prefixes) {
    if (prefix.kind === "item") {
      column += Math.min(prefix.columns, indentAt(line, column));
      continue;
    }
    const next = skipQuoteMark(line, column);
    if (next === null) return column;
    column = next;
  }
  return column;
}

/** Where the containers' content starts on a line that opens a block, and maybe the containers. */
function openingColumn(line: string, prefixes: readonly ContainerPrefix[]): number {
  let column = 0;
  for (const prefix of prefixes)
    column =
      prefix.kind === "item" ? column + prefix.columns : (skipQuoteMark(line, column) ?? column);
  return column;
}

/** The columns a list item takes from its lines, counted from its parent's content. */
function itemColumns(source: string, item: ListItem, parents: readonly ContainerPrefix[]): number {
  const { offset, column } = item.position!.start;
  const lineStart = offset! - (column - 1);
  const [line] = source.slice(lineStart).split(LINE_ENDING, 1);
  const expanded = expandTabs(line).trimEnd();
  const markerColumn = expandTabs(source.slice(lineStart, offset)).length;
  const marker = matchListMarkerAt(expanded, markerColumn, expanded.length, 0, {
    allowEmpty: true,
  })!;
  return markerColumn + marker.contentIndent - openingColumn(expanded, parents);
}

/** The parser can end a list after the quote mark of the next block, which is not the list's line. */
function containerEnd(source: string, container: FenceContainer): number {
  const { offset, column } = container.position!.end;
  const [restOfLine] = source.slice(offset).split(LINE_ENDING, 1);
  return restOfLine.trim() ? offset! - (column - 1) : offset!;
}

/** The column where code starts on each line of the fenced blocks in a range, by line number. */
function codeColumnsIn(
  source: string,
  root: FenceContainer,
  from: number,
  to: number,
): Map<number, number> {
  const columns = new Map<number, number>();
  function visit(node: RootContent): void {
    const { start, end } = node.position!;
    if (end.offset! <= from || start.offset! >= to) return;
    if ("children" in node) node.children.forEach(visit);
    if (node.type !== "code" || !/[`~]/.test(source[start.offset!])) return;
    const codeColumn = expandTabs(
      source.slice(start.offset! - (start.column - 1), start.offset),
    ).length;
    for (let line = start.line + 1; line <= end.line; line++) columns.set(line, codeColumn);
  }
  visit(root);
  return columns;
}

function containerPrefixes(
  source: string,
  containers: readonly FenceContainer[],
): ContainerPrefix[] {
  const prefixes: ContainerPrefix[] = [];
  for (const container of containers) {
    if (container.type === "blockquote") prefixes.push({ kind: "quote" });
    if (container.type === "listItem")
      prefixes.push({ kind: "item", columns: itemColumns(source, container, prefixes) });
  }
  return prefixes;
}

/**
 * A line without its containers' prefixes. Its indentation becomes spaces, because a tab that moves
 * changes width. That ends at `codeColumn` inside a fence, where a tab belongs to the code.
 */
function unwrapLine(
  line: string,
  prefixes: readonly ContainerPrefix[],
  codeColumn = Number.POSITIVE_INFINITY,
): string {
  const expanded = expandTabs(line);
  const column = continuationColumn(expanded, prefixes);
  const indent = Math.min(indentAt(expanded, column), Math.max(0, codeColumn - column));
  return " ".repeat(indent) + dropColumns(line, column + indent);
}

/**
 * Writes the number an item had in its whole list, which is not always the one in its source.
 * `lines` starts at the item. Its other lines move with the marker when the number gets longer.
 */
function renumberItem(lines: string[], lineCount: number, number: number): string[] {
  const first = lines[0].replace(/\d+/, (written) => String(number).padStart(written.length, "0"));
  const growth = " ".repeat(first.length - lines[0].length);
  return lines.map((line, index) => {
    if (index === 0) return first;
    return line && index < lineCount ? growth + line : line;
  });
}

/**
 * The line that closes the fence a container ends in, or `null` if there is none or it has its own.
 * `lines` run to the container's end, and `startLine` is the number of the first one.
 */
function missingFenceEnd(
  lines: readonly string[],
  startLine: number,
  container: FenceContainer,
  prefixes: readonly ContainerPrefix[],
): string | null {
  const last = container.children.at(-1);
  if (last?.type !== "code" || last.position!.start.line < startLine) return null;
  const [opening, ...rest] = lines
    .slice(last.position!.start.line - startLine)
    .map((line) => unwrapLine(line, prefixes).trimEnd());
  const fence = opening?.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
  if (!fence) return null;
  const ending = rest.findLast((line) => line)?.match(/^ {0,3}(`+|~+)$/)?.[1];
  return ending?.startsWith(fence) ? null : fence;
}

function trimBlankLines(lines: string[]): string[] {
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) return [];
  return lines.slice(first, lines.findLastIndex((line) => line.trim()) + 1);
}

/** What follows `child` in one of its containers, before the container ends. */
function partAfter({
  text,
  startLine,
  container,
  child,
  prefixes,
  codeColumns,
}: {
  text: string;
  startLine: number;
  container: FenceContainer | null;
  child: FenceContainer | Code;
  prefixes: readonly ContainerPrefix[];
  codeColumns: ReadonlyMap<number, number>;
}): Part {
  const sourceLines = text.split(LINE_ENDING);
  if (!container) return { quotes: 0, lines: trimBlankLines(sourceLines), fenceEnd: null };

  const quotes = prefixes.filter((prefix) => prefix.kind === "quote").length;
  const lines = trimBlankLines(
    sourceLines.map((line, index) =>
      unwrapLine(line, prefixes, codeColumns.get(startLine + index)),
    ),
  );
  const fenceEnd = missingFenceEnd(sourceLines, startLine, container, prefixes);
  if (container.type !== "list" || !container.ordered) return { quotes, lines, fenceEnd };

  const index = container.children.indexOf(child as ListItem) + 1;
  const nextItem = container.children.at(index);
  if (!nextItem || lines.length === 0) return { quotes, lines, fenceEnd };
  const { start, end } = nextItem.position!;
  return {
    quotes,
    lines: renumberItem(lines, end.line - start.line + 1, (container.start ?? 1) + index),
    fenceEnd,
  };
}

function joinParts(parts: readonly Part[]): string {
  const output: string[] = [];
  function push(quotes: number, lines: readonly string[]): void {
    const marks = "> ".repeat(quotes);
    output.push(...lines.map((line) => (line ? marks + line : marks.trimEnd())));
  }
  parts.forEach(({ quotes, lines }, index) => {
    const previous = parts[index - 1];
    if (previous?.fenceEnd) push(previous.quotes, [previous.fenceEnd]);
    if (previous) push(quotes, ["", LIST_BREAK, ""]);
    push(quotes, lines);
  });
  return output.join("\n");
}

/**
 * The Markdown from a cut fence to `end`, as a document of its own.
 *
 * The fence's list items are still open there, and Markdown cannot continue one without drawing its
 * marker again. So each list's remaining content loses the list's indentation, keeps its numbers,
 * and is one level less nested for every item left behind. Quotes stay quotes.
 */
export function markdownAfterFence(
  source: string,
  { node, containers }: CutFence,
  end: number,
): string {
  let from = node.position!.end.offset!;
  if (containers.length === 0) return source.slice(from, end);

  const codeColumns = codeColumnsIn(source, containers[0], from, end);
  let startLine = node.position!.end.line;
  const parts: Part[] = [];
  // Innermost first, which is the order they end in. The document is around all of them.
  for (let depth = containers.length; depth >= 0; depth--) {
    const container = depth > 0 ? containers[depth - 1] : null;
    const to = container ? Math.min(containerEnd(source, container), end) : end;
    const text = source.slice(from, to);
    const part = partAfter({
      text,
      startLine,
      container,
      child: containers[depth] ?? node,
      prefixes: containerPrefixes(source, containers.slice(0, depth)),
      codeColumns,
    });
    if (part.lines.length > 0) parts.push(part);
    startLine += text.split(LINE_ENDING).length - 1;
    from = to;
  }
  return joinParts(parts);
}
