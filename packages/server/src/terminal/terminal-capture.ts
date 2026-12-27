import stripAnsi from "strip-ansi";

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
 * Where capture reads its text from, so one policy decides which rows a capture returns.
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
