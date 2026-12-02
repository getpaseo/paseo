import type { TerminalScrollInputMode } from "./headless-terminal-state";
import type { TerminalGridCellMetrics } from "./terminal-grid-metrics";

export interface TerminalTouchScrollInput {
  mode: TerminalScrollInputMode;
  /** `up` reveals earlier output: the finger moved down. */
  direction: "up" | "down";
  rows: number;
  /** The touch point in grid coordinates. */
  point: { x: number; y: number };
  metrics: TerminalGridCellMetrics;
  viewport: { rows: number; cols: number };
}

export type TerminalTouchScrollRoute =
  | { kind: "scrollback" }
  | { kind: "input"; data: string }
  | { kind: "ignore" };

const ESC = "\x1b";
const WHEEL_UP = 64;
const WHEEL_DOWN = 65;
const ASCII_LIMIT = 0x7f;

/**
 * Routes a vertical swipe the way xterm.js routes a touch scroll on web, so a fullscreen app
 * scrolls the same on every client. An app that reports the wheel gets one wheel report per row
 * at the touched cell. The alternate screen has no scrollback, so it gets arrow keys. Everything
 * else scrolls local scrollback.
 */
export function routeTerminalTouchScroll(
  input: TerminalTouchScrollInput,
): TerminalTouchScrollRoute {
  const { mode } = input;
  const rows = Math.max(0, Math.floor(input.rows));
  if (rows === 0) return { kind: "ignore" };
  // X10 reporting carries button presses only.
  if (mode.mouseTracking !== "none" && mode.mouseTracking !== "x10") {
    const report = encodeWheelReport(input);
    return report === null ? { kind: "ignore" } : { kind: "input", data: report.repeat(rows) };
  }
  if (mode.alternateBuffer) {
    const key = `${ESC}${mode.applicationCursorKeys ? "O" : "["}${input.direction === "up" ? "A" : "B"}`;
    return { kind: "input", data: key.repeat(rows) };
  }
  return { kind: "scrollback" };
}

function encodeWheelReport(input: TerminalTouchScrollInput): string | null {
  const { cellWidth, cellHeight } = input.metrics;
  const width = input.viewport.cols * cellWidth;
  const height = input.viewport.rows * cellHeight;
  // Cells can be fractional points wide, so pick the cell before rounding the point.
  const pointX = clamp(input.point.x, 0, width);
  const pointY = clamp(input.point.y, 0, height);
  const col = Math.min(input.viewport.cols, Math.floor(pointX / cellWidth) + 1);
  const row = Math.min(input.viewport.rows, Math.floor(pointY / cellHeight) + 1);
  const x = Math.min(Math.floor(pointX), Math.ceil(width) - 1);
  const y = Math.min(Math.floor(pointY), Math.ceil(height) - 1);
  const button = input.direction === "up" ? WHEEL_UP : WHEEL_DOWN;
  switch (input.mode.mouseEncoding) {
    case "SGR":
      return `${ESC}[<${button};${col};${row}M`;
    case "SGR_PIXELS":
      return `${ESC}[<${button};${x};${y}M`;
    case "DEFAULT": {
      // Terminal input travels as UTF-8 text, so a byte above ASCII would arrive as two bytes.
      // Web xterm sends these as binary instead; past column or row 95 native sends nothing.
      const bytes = [button + 32, col + 32, row + 32];
      if (bytes.some((byte) => byte > ASCII_LIMIT)) return null;
      return `${ESC}[M${String.fromCharCode(...bytes)}`;
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
