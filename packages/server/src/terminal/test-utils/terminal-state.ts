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
