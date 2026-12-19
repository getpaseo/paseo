// Differential test: the same byte stream goes into xterm.js (what Paseo runs today) and into
// libghostty-vt. Ghostty's replay is then played into a fresh xterm.js, as a Paseo client would,
// and must show what the xterm.js reference shows.
import { beforeAll, describe, expect, it } from "vitest";
import { plainRows } from "./plain-rows.js";
import { loadGhosttyVtModule, type GhosttyVtModule } from "./index.js";
import {
  createXtermReceiver,
  readXtermScreen,
  replayIntoXterm,
  textRows,
  writeAndWait,
  type TerminalCell,
  type XtermScreen,
} from "../test-utils/xterm-receiver.js";

const ROWS = 8;
const COLS = 30;
const ESC = "\x1b";

interface Corpus {
  name: string;
  input: string;
}

const CORPUS: Corpus[] = [
  { name: "plain lines", input: "alpha\r\nbeta\r\ngamma\r\n" },
  { name: "soft wrap", input: `${"0123456789".repeat(7)}\r\nend` },
  {
    name: "scroll into history",
    input: Array.from({ length: 40 }, (_, i) => `n${i}\r\n`).join(""),
  },
  {
    name: "sgr attributes",
    input: `${ESC}[1mbold${ESC}[0m ${ESC}[3mital${ESC}[0m ${ESC}[4mline${ESC}[0m ${ESC}[7minv${ESC}[0m ${ESC}[2mdim${ESC}[0m ${ESC}[9mstrike${ESC}[0m`,
  },
  {
    name: "indexed colors",
    input: `${ESC}[31mred${ESC}[42m on green${ESC}[0m ${ESC}[91;104mbright${ESC}[0m`,
  },
  {
    name: "256 and truecolor",
    input: `${ESC}[38;5;202;48;5;17mx256${ESC}[0m ${ESC}[38;2;10;200;30;48;2;5;5;90mtrue${ESC}[0m`,
  },
  {
    name: "cursor addressing",
    input: `${ESC}[2;5Hat-2-5${ESC}[5;1Hrow5${ESC}[A${ESC}[3Cup${ESC}[2Ddl`,
  },
  {
    name: "erase in line and display",
    input: `abcdefghij\r\nklmnopqrst${ESC}[1;4H${ESC}[K${ESC}[2;3H${ESC}[1K${ESC}[J`,
  },
  { name: "insert and delete", input: `abcdef${ESC}[1;3H${ESC}[2@XY${ESC}[1;2H${ESC}[2P` },
  {
    name: "scroll region",
    input: `${ESC}[2;5r${ESC}[5;1H1\r\n2\r\n3\r\n4\r\n5${ESC}[r${ESC}[8;1Hbottom`,
  },
  { name: "tabs and backspace", input: `a\tb\tc\bX\r\n\tT` },
  { name: "wide and combining", input: `中文字 é ｱ 😀 👨‍👩‍👧 🇰🇷 ❤️ 👋🏽\r\nnext` },
  { name: "wide char at the margin", input: `${"x".repeat(COLS - 1)}中y` },
  { name: "pending wrap then newline", input: `${"y".repeat(COLS)}\r\nz` },
  { name: "auto-wrap off", input: `${ESC}[?7l${"w".repeat(COLS + 5)}\r\nafter${ESC}[?7h` },
  { name: "origin mode", input: `${ESC}[3;6r${ESC}[?6h${ESC}[1;1Horigin${ESC}[?6l` },
  { name: "save and restore cursor", input: `ab${ESC}7\r\ncd${ESC}8EF` },
  {
    name: "application modes",
    input: `${ESC}[?1h${ESC}=${ESC}[?2004h${ESC}[?1000h${ESC}[?1006hhi`,
  },
  { name: "alternate screen enter", input: `main\r\n${ESC}[?1049h${ESC}[HALT${ESC}[2;1Hscreen` },
  {
    name: "alternate screen round trip",
    input: `main\r\n${ESC}[?1049h${ESC}[HALT${ESC}[?1049lback`,
  },
  {
    name: "reverse index and index",
    input: `${ESC}[3;1Hmid${ESC}M${ESC}Mtop${ESC}D${ESC}D${ESC}Dlow`,
  },
  { name: "repeat and erase characters", input: `a${ESC}[5b${ESC}[1;2H${ESC}[3X` },
  {
    name: "osc title and hyperlink",
    input: `${ESC}]0;title${ESC}\\${ESC}]8;;https://x.test${ESC}\\link${ESC}]8;;${ESC}\\ tail`,
  },
];

let ghostty: GhosttyVtModule;

beforeAll(async () => {
  ghostty = await loadGhosttyVtModule();
});

// xterm.js color modes (cell.getFgColorMode() >> 24).
const PALETTE_16 = 1;
const PALETTE_256 = 2;

/** Ghostty replays SGR 30-37 as 38;5;n, which draws the same color as xterm.js's 16-color mode. */
function sameColors(cell: TerminalCell): TerminalCell {
  const unify = (mode: number | undefined): number | undefined =>
    mode === PALETTE_16 ? PALETTE_256 : mode;
  return { ...cell, fgMode: unify(cell.fgMode), bgMode: unify(cell.bgMode) };
}

function visibleText(snapshot: XtermScreen): string[] {
  return textRows(snapshot).slice(-ROWS);
}

function historyText(snapshot: XtermScreen): string[] {
  return textRows(snapshot).slice(0, -ROWS);
}

function openGhostty(input: string) {
  const terminal = ghostty.createTerminal({
    rows: ROWS,
    cols: COLS,
    palette: {
      foreground: { red: 230, green: 230, blue: 230 },
      background: { red: 10, green: 10, blue: 10 },
      cursor: { red: 255, green: 255, blue: 255 },
      colorScheme: "dark",
    },
    callbacks: { onWritePty: () => {}, onTitleChange: () => {}, onUnknownOsc: () => {} },
  });
  terminal.write(input);
  return terminal;
}

async function openXterm(input: string): Promise<XtermScreen> {
  const reference = createXtermReceiver({ rows: ROWS, cols: COLS });
  await writeAndWait(reference, input);
  return readXtermScreen(reference);
}

describe("ghostty replay seen through xterm.js matches xterm.js", () => {
  it.each(CORPUS)("$name", async ({ input }) => {
    const reference = await openXterm(input);
    const terminal = openGhostty(input);
    const replayed = readXtermScreen(
      await replayIntoXterm(terminal.serializeReplay(), { rows: ROWS, cols: COLS }),
    );

    expect(visibleText(replayed)).toEqual(visibleText(reference));
    expect(historyText(replayed)).toEqual(historyText(reference));
    expect(replayed.cursor).toEqual(reference.cursor);
    expect(replayed.modes).toEqual(reference.modes);
    expect(replayed.alternateScreen).toBe(reference.alternateScreen);

    const screenStart = reference.rows.length - ROWS;
    for (let row = 0; row < ROWS; row++) {
      for (let col = 0; col < COLS; col++) {
        const expected = reference.rows[screenStart + row][col];
        const actual = replayed.rows[replayed.rows.length - ROWS + row][col];
        // A blank cell only matters where a background shows, on either side.
        const blank = expected.char === " " && actual.char === " ";
        if (blank && expected.bgMode === undefined && actual.bgMode === undefined) {
          continue;
        }
        expect(sameColors(actual), `cell ${row},${col}`).toEqual(sameColors(expected));
      }
    }
    terminal.dispose();
  });
});

describe("ghostty capture matches xterm.js", () => {
  it.each(CORPUS)("$name", async ({ input }) => {
    const expected = textRows(await openXterm(input));
    const terminal = openGhostty(input);
    const captured = plainRows(terminal).map((line) => line.trimEnd());
    expect(captured).toEqual(expected);
    terminal.dispose();
  });
});
