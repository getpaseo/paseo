import { expect } from "vitest";
import type { TerminalState } from "@getpaseo/protocol/messages";
import type { LocalTerminalSession } from "../terminal.js";
import { readXtermScreen, replayIntoXterm } from "./xterm-receiver.js";

/** Observe the public ANSI replay using a real receiver; no production cell extraction API. */
export async function readTerminalState(session: LocalTerminalSession): Promise<TerminalState> {
  const { metadata, data } = session.serializeReplay();
  const terminal = await replayIntoXterm(data, metadata);
  try {
    const screen = readXtermScreen(terminal);
    const { rows, historyRows } = screen;
    const wrapped = rows.map((_, i) => screen.continuesAbove[i + 1] === true);
    return {
      rows: terminal.rows,
      cols: terminal.cols,
      grid: rows.slice(historyRows),
      scrollback: rows.slice(0, historyRows),
      gridWrapped: wrapped.slice(historyRows),
      scrollbackWrapped: wrapped.slice(0, historyRows),
      cursor: screen.cursor,
      ...(session.getTitle() ? { title: session.getTitle() } : {}),
    };
  } finally {
    terminal.dispose();
  }
}

type TerminalCell = TerminalState["grid"][number][number];

/**
 * The cell's color is palette entry `index`. Replay writes it as one of the 16 ANSI colors
 * (mode 1) or as the same entry in 256-color form (mode 2); both paint the same color.
 */
export function expectPaletteColor(cell: TerminalCell, channel: "fg" | "bg", index: number): void {
  expect(cell[channel]).toBe(index);
  expect([1, 2]).toContain(cell[channel === "fg" ? "fgMode" : "bgMode"]);
}
