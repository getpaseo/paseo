import stripAnsi from "strip-ansi";
import type { IBuffer } from "@xterm/headless";

export interface CaptureTerminalLinesOptions {
  start?: number;
  end?: number;
  stripAnsi?: boolean;
}

export interface CaptureTerminalLinesResult {
  lines: string[];
  totalLines: number;
}

function resolveCaptureLineIndex(
  lineNumber: number | undefined,
  totalLines: number,
  fallback: "start" | "end",
): number {
  if (totalLines === 0) {
    return fallback === "start" ? 0 : -1;
  }

  const defaultIndex = fallback === "start" ? 0 : totalLines - 1;
  if (typeof lineNumber !== "number") {
    return defaultIndex;
  }

  const resolvedIndex = lineNumber < 0 ? totalLines + lineNumber : lineNumber;
  if (resolvedIndex < 0) {
    return 0;
  }
  if (resolvedIndex >= totalLines) {
    return totalLines - 1;
  }
  return resolvedIndex;
}

/**
 * Where capture reads its text from. Both VT engines present their rows this way, so one
 * policy decides which rows a capture returns.
 */
export interface TerminalRowSource {
  /** Rows in history plus the screen. */
  readonly totalRows: number;
  /**
   * Plain text of rows `startRow` to `endRow` (0-based, inclusive) with trailing spaces trimmed.
   * May leave out trailing blank rows.
   */
  readRows(startRow: number, endRow: number): string[];
}

export function captureTerminalLines(
  source: TerminalRowSource,
  options: CaptureTerminalLinesOptions = {},
): CaptureTerminalLinesResult {
  const totalLines = source.totalRows;
  const startIndex = resolveCaptureLineIndex(options.start, totalLines, "start");
  const endIndex = resolveCaptureLineIndex(options.end, totalLines, "end");

  if (totalLines === 0 || startIndex > endIndex) {
    return {
      lines: [],
      totalLines,
    };
  }

  const lines = source.readRows(startIndex, endIndex);
  while (lines.length < endIndex - startIndex + 1) {
    lines.push("");
  }
  return {
    lines: options.stripAnsi === false ? lines : lines.map((line) => stripAnsi(line)),
    totalLines,
  };
}

/** The last `limit` of `logicalLines`, after dropping blank lines at both ends. */
export function lastOutputLines(logicalLines: readonly string[], limit: number): string[] {
  let first = 0;
  let last = logicalLines.length;
  while (first < last && logicalLines[first].trim().length === 0) {
    first += 1;
  }
  while (last > first && logicalLines[last - 1].trim().length === 0) {
    last -= 1;
  }
  return logicalLines.slice(first, last).slice(-limit);
}

export function bufferRowSource(buffer: IBuffer): TerminalRowSource {
  return {
    totalRows: buffer.length,
    readRows(startRow, endRow) {
      const rows: string[] = [];
      for (let row = startRow; row <= endRow; row++) {
        rows.push(buffer.getLine(row)!.translateToString(true).trimEnd());
      }
      return rows;
    },
  };
}

/** Screen rows with each soft-wrapped continuation joined onto the row it continues. */
export function bufferLogicalLines(buffer: IBuffer): string[] {
  const logicalLines: string[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) {
      continue;
    }

    const text = line.translateToString(true);
    if (line.isWrapped && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += text;
      continue;
    }
    logicalLines.push(text);
  }
  return logicalLines;
}

export function hasBufferOutput(buffer: IBuffer): boolean {
  for (let row = 0; row < buffer.length; row++) {
    if (buffer.getLine(row)?.translateToString(true).trim()) return true;
  }
  return false;
}
