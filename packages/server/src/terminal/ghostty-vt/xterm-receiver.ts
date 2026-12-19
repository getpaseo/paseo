// Test support: an xterm.js terminal standing in for the Paseo clients that replay
// what libghostty-vt serializes, and a comparable snapshot of what it shows.
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import xterm from "@xterm/headless";

export interface CellSnapshot {
  char: string;
  fg: string;
  bg: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  dim: boolean;
  inverse: boolean;
  strikethrough: boolean;
}

export interface ScreenSnapshot {
  /** Every buffer row, history first. */
  rows: CellSnapshot[][];
  wrapped: boolean[];
  cursor: { row: number; col: number };
  modes: Record<string, boolean | string>;
  alternateScreen: boolean;
}

export function createXtermTerminal(options: { rows: number; cols: number }): xterm.Terminal {
  const terminal = new xterm.Terminal({
    rows: options.rows,
    cols: options.cols,
    scrollback: 10_000,
    allowProposedApi: true,
  });
  terminal.loadAddon(new UnicodeGraphemesAddon());
  return terminal;
}

export function writeAndWait(terminal: xterm.Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

/** Replays bytes into a fresh xterm.js terminal of the given size. */
export async function replayIntoXterm(
  bytes: Uint8Array,
  size: { rows: number; cols: number },
): Promise<xterm.Terminal> {
  const receiver = createXtermTerminal(size);
  await writeAndWait(receiver, bytes);
  return receiver;
}

export function snapshotXterm(terminal: xterm.Terminal): ScreenSnapshot {
  const buffer = terminal.buffer.active;
  const rows: CellSnapshot[][] = [];
  const wrapped: boolean[] = [];
  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)!;
    wrapped.push(line.isWrapped);
    const cells: CellSnapshot[] = [];
    for (let col = 0; col < terminal.cols; col++) {
      const cell = line.getCell(col)!;
      cells.push({
        char: cell.getWidth() === 0 ? "" : cell.getChars() || " ",
        fg: `${cell.getFgColorMode()}:${cell.getFgColor()}`,
        bg: `${cell.getBgColorMode()}:${cell.getBgColor()}`,
        bold: !!cell.isBold(),
        italic: !!cell.isItalic(),
        underline: !!cell.isUnderline(),
        dim: !!cell.isDim(),
        inverse: !!cell.isInverse(),
        strikethrough: !!cell.isStrikethrough(),
      });
    }
    rows.push(cells);
  }
  const { modes } = terminal;
  return {
    rows,
    wrapped,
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
    alternateScreen: terminal.buffer.active.type === "alternate",
  };
}

export function textRows(snapshot: ScreenSnapshot): string[] {
  return snapshot.rows.map((cells) =>
    cells
      .map((cell) => cell.char)
      .join("")
      .trimEnd(),
  );
}
