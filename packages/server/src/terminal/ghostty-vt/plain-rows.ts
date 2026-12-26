// Test support: every row of a terminal as plain text, one entry per row.
import type { GhosttyVtTerminal } from "./index.js";

export function plainRows(
  terminal: GhosttyVtTerminal,
  startRow = 0,
  endRow = terminal.getTotalRows() - 1,
): string[] {
  const lines = terminal.formatPlainRange({ startRow, endRow });
  return Array.from({ length: endRow - startRow + 1 }, (_, index) => lines[index] ?? "");
}
