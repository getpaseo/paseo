// Test support: an xterm.js terminal standing in for a Paseo client that replays what a
// terminal engine serializes, and the one reader that turns what it shows into cells.
import type { TerminalState } from "@getpaseo/protocol/messages";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import xterm from "@xterm/headless";

export type TerminalCell = TerminalState["grid"][number][number];

export interface XtermScreen {
  /** Every buffer row, history first. */
  rows: TerminalCell[][];
  /** Whether each row continues the row above it. */
  continuesAbove: boolean[];
  /** Index of the first visible row: rows before it are history. */
  historyRows: number;
  cursor: { row: number; col: number };
  modes: Record<string, boolean | string>;
  alternateScreen: boolean;
}

export function createXtermReceiver(size: { rows: number; cols: number }): xterm.Terminal {
  const terminal = new xterm.Terminal({
    rows: size.rows,
    cols: size.cols,
    scrollback: 10_000,
    allowProposedApi: true,
  });
  // Clients measure with the grapheme-cluster width table; the receiver must too.
  terminal.loadAddon(new UnicodeGraphemesAddon());
  return terminal;
}

export function writeAndWait(terminal: xterm.Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

/** Replays bytes into a fresh receiver of the given size. */
export async function replayIntoXterm(
  bytes: Uint8Array,
  size: { rows: number; cols: number },
): Promise<xterm.Terminal> {
  const receiver = createXtermReceiver(size);
  await writeAndWait(receiver, bytes);
  return receiver;
}

export function readXtermScreen(terminal: xterm.Terminal): XtermScreen {
  const buffer = terminal.buffer.active;
  const rows: TerminalCell[][] = [];
  const continuesAbove: boolean[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)!;
    continuesAbove.push(line.isWrapped);
    rows.push(Array.from({ length: terminal.cols }, (_, col) => readCell(line.getCell(col)!)));
  }
  const { modes } = terminal;
  return {
    rows,
    continuesAbove,
    historyRows: buffer.baseY,
    cursor: { row: buffer.cursorY, col: buffer.cursorX },
    modes: {
      applicationCursorKeys: modes.applicationCursorKeysMode,
      applicationKeypad: modes.applicationKeypadMode,
      bracketedPaste: modes.bracketedPasteMode,
      mouseTracking: modes.mouseTrackingMode,
      origin: modes.originMode,
      reverseWraparound: modes.reverseWraparoundMode,
      wraparound: modes.wraparoundMode,
    },
    alternateScreen: buffer.type === "alternate",
  };
}

/** Each row's characters with trailing blanks removed. */
export function textRows(screen: Pick<XtermScreen, "rows">): string[] {
  return screen.rows.map((cells) =>
    cells
      .map((cell) => cell.char)
      .join("")
      .trimEnd(),
  );
}

function readCell(cell: xterm.IBufferCell): TerminalCell {
  const fgMode = cell.getFgColorMode() >> 24;
  const bgMode = cell.getBgColorMode() >> 24;
  return {
    char: cell.getWidth() === 0 ? "" : cell.getChars() || " ",
    fg: fgMode ? cell.getFgColor() : undefined,
    bg: bgMode ? cell.getBgColor() : undefined,
    fgMode: fgMode || undefined,
    bgMode: bgMode || undefined,
    bold: !!cell.isBold(),
    italic: !!cell.isItalic(),
    underline: !!cell.isUnderline(),
    dim: !!cell.isDim(),
    inverse: !!cell.isInverse(),
    strikethrough: !!cell.isStrikethrough(),
  };
}
