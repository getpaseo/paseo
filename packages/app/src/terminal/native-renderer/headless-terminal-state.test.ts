import { describe, expect, test } from "vitest";

import { createNativeHeadlessTerminal, type TerminalCellRow } from "./headless-terminal-state";
import { createNativeTerminalBenchmarkPayload } from "./native-terminal-benchmark-payload";

const COLS = 80;

function rowText(row: TerminalCellRow): string {
  return row
    .map((cell) => cell.char)
    .join("")
    .trimEnd();
}

function expectedBenchmarkLine(index: number): string {
  const label = `line ${index.toString().padStart(6, "0")} `;
  const body = "abcdefghijklmnopqrstuvwxyz0123456789 ".repeat(4);
  return (label + body).slice(0, COLS - 1);
}

describe("native headless terminal state", () => {
  test("exposes application cursor key mode from headless xterm", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: COLS });

    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: false,
      encodeWheel: null,
      bracketedPaste: false,
    });
    await terminal.write("\x1b[?1h");
    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: true,
      encodeWheel: null,
      bracketedPaste: false,
    });
    await terminal.write("\x1b[?1l");
    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: false,
      encodeWheel: null,
      bracketedPaste: false,
    });
  });

  test("exposes bracketed paste mode from headless xterm", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: COLS });

    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: false,
      encodeWheel: null,
      bracketedPaste: false,
    });
    await terminal.write("\x1b[?2004h");
    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: false,
      encodeWheel: null,
      bracketedPaste: true,
    });
    await terminal.write("\x1b[?2004l");
    expect(terminal.getInputModeState()).toEqual({
      applicationCursorKeys: false,
      encodeWheel: null,
      bracketedPaste: false,
    });
  });

  test("reads a scrollback window from the active buffer without extracting full scrollback", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: COLS, scrollbackLines: 100 });

    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 80, cols: COLS }),
    );
    const window = terminal.getBufferWindow({ startRow: 70, rowCount: 3 });

    expect({
      startRow: window.startRow,
      rows: window.rows.map(rowText),
    }).toEqual({
      startRow: 70,
      rows: [expectedBenchmarkLine(70), expectedBenchmarkLine(71), expectedBenchmarkLine(72)],
    });
  });

  test("keeps buffer coordinates stable across append-only output before eviction", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: COLS, scrollbackLines: 100 });

    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 5, cols: COLS }),
    );
    const before = terminal.getBufferBounds();
    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 5, lineCount: 5, cols: COLS }),
    );
    const after = terminal.getBufferBounds();

    expect({
      beforeEpoch: before.coordinateEpoch,
      afterEpoch: after.coordinateEpoch,
      grew: after.newestRow > before.newestRow,
    }).toEqual({
      beforeEpoch: before.coordinateEpoch,
      afterEpoch: before.coordinateEpoch,
      grew: true,
    });
  });

  test("advances the oldest stable coordinate when scrollback rows are evicted", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 3, cols: COLS, scrollbackLines: 2 });

    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 8, cols: COLS }),
    );
    const before = terminal.getBufferBounds();
    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 8, lineCount: 4, cols: COLS }),
    );
    const after = terminal.getBufferBounds();

    expect({
      sameRetainedRowCount:
        after.newestRow - after.oldestRow === before.newestRow - before.oldestRow,
      oldestRowAdvanced: after.oldestRow > before.oldestRow,
      sameCoordinateSpace: after.coordinateEpoch === before.coordinateEpoch,
    }).toEqual({
      sameRetainedRowCount: true,
      oldestRowAdvanced: true,
      sameCoordinateSpace: true,
    });
  });

  test("keeps buffer coordinates stable for writes that do not evict a saturated buffer", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 3, cols: COLS, scrollbackLines: 2 });

    await terminal.write(
      createNativeTerminalBenchmarkPayload({ startLine: 0, lineCount: 8, cols: COLS }),
    );
    const before = terminal.getBufferBounds();
    await terminal.write("still on the current row");
    const after = terminal.getBufferBounds();

    expect(after.coordinateEpoch).toEqual(before.coordinateEpoch);
  });

  test("changes buffer coordinate epoch on reset", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: COLS, scrollbackLines: 100 });

    await terminal.write("before reset\r\n");
    const before = terminal.getBufferBounds();
    terminal.reset();
    await terminal.write("after reset\r\n");
    const after = terminal.getBufferBounds();

    expect(after.coordinateEpoch > before.coordinateEpoch).toEqual(true);
  });

  test("preserves xterm's authoritative wide-cell metadata", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 2, cols: 8 });

    await terminal.write("A界B");
    const [row] = terminal.getBufferWindow({ startRow: 0, rowCount: 1 }).rows;

    expect(row.slice(0, 4).map((cell) => ({ char: cell.char, width: cell.width }))).toEqual([
      { char: "A", width: 1 },
      { char: "界", width: 2 },
      { char: " ", width: 0 },
      { char: "B", width: 1 },
    ]);
  });

  // Apple Color Emoji and Noto Color Emoji are two cells wide. The native
  // renderer scales a cluster to its column slot, so a one-column emoji
  // renders at half size. Each emoji cluster must occupy one wide cell.
  test.each([
    ["presentation emoji", "😀"],
    ["thumbs up", "👍"],
    ["check mark", "✅"],
    ["VS16 heart", "❤️"],
    ["skin-tone modifier", "👋🏽"],
    ["regional-indicator flag", "🇰🇷"],
    ["ZWJ family", "👨‍👩‍👧"],
    ["ZWJ technologist", "👩‍💻"],
  ])("gives a %s cluster one two-column cell", async (_name, cluster) => {
    const terminal = createNativeHeadlessTerminal({ rows: 2, cols: 12 });

    await terminal.write(`A${cluster}B`);
    const [row] = terminal.getBufferWindow({ startRow: 0, rowCount: 1 }).rows;

    expect(row.slice(0, 4).map((cell) => ({ char: cell.char, width: cell.width }))).toEqual([
      { char: "A", width: 1 },
      { char: cluster, width: 2 },
      { char: " ", width: 0 },
      { char: "B", width: 1 },
    ]);
    expect(terminal.getViewportState().cursor.col).toBe(4);
  });

  // A host without grapheme widths answers cursor reports and replays with
  // xterm's default table. The native buffer matches it so the cursor lands
  // where the host put it.
  test("measures with xterm's default table for hosts without grapheme widths", async () => {
    const terminal = createNativeHeadlessTerminal({
      rows: 2,
      cols: 12,
      characterWidths: "legacy",
    });

    await terminal.write("A😀B");
    const [row] = terminal.getBufferWindow({ startRow: 0, rowCount: 1 }).rows;

    expect(row.slice(0, 3).map((cell) => ({ char: cell.char, width: cell.width }))).toEqual([
      { char: "A", width: 1 },
      { char: "😀", width: 1 },
      { char: "B", width: 1 },
    ]);
    expect(terminal.getViewportState().cursor.col).toBe(3);
  });

  test("extracts exact 12-field cell shapes for plain text and shared frozen blank padding", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 3, cols: 10 });

    await terminal.write("Hi ");
    const state = terminal.getViewportState();
    const window = terminal.getBufferWindow({ startRow: 0, rowCount: 3 });

    expect(state.grid).toEqual(window.rows);
    expect(state.grid[0]?.[0]).toEqual({
      char: "H",
      width: 1,
      fg: undefined,
      bg: undefined,
      fgMode: undefined,
      bgMode: undefined,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    expect(state.grid[0]?.[1]?.char).toBe("i");

    const explicitSpace = state.grid[0]?.[2];
    const trailingPadding = state.grid[0]?.[9];
    const blankRowCell = state.grid[2]?.[4];
    expect(explicitSpace).toEqual({
      char: " ",
      width: 1,
      fg: undefined,
      bg: undefined,
      fgMode: undefined,
      bgMode: undefined,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    expect(trailingPadding).toBe(explicitSpace);
    expect(blankRowCell).toBe(explicitSpace);
    expect(Object.isFrozen(explicitSpace)).toBe(true);
  });

  test("extracts ANSI 16-color, 256-color, RGB colors, text attributes, and styled spaces accurately", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 3, cols: 20 });

    await terminal.write(
      "\x1b[1;3;4;2;7;9;31;42mA\x1b[0m" +
        "\x1b[38;5;208;48;5;236mB\x1b[0m" +
        "\x1b[38;2;18;52;86;48;2;171;205;239mC\x1b[0m" +
        "\x1b[41m \x1b[0m",
    );

    const [row] = terminal.getBufferWindow({ startRow: 0, rowCount: 1 }).rows;

    expect(row?.[0]).toEqual({
      char: "A",
      width: 1,
      fg: 1,
      bg: 2,
      fgMode: 1,
      bgMode: 1,
      bold: true,
      italic: true,
      underline: true,
      dim: true,
      inverse: true,
      strikethrough: true,
    });
    expect(row?.[1]).toEqual({
      char: "B",
      width: 1,
      fg: 208,
      bg: 236,
      fgMode: 2,
      bgMode: 2,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    expect(row?.[2]).toEqual({
      char: "C",
      width: 1,
      fg: (18 << 16) | (52 << 8) | 86,
      bg: (171 << 16) | (205 << 8) | 239,
      fgMode: 3,
      bgMode: 3,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    // Styled space must keep its background color rather than sharing the default blank cell
    expect(row?.[3]).toEqual({
      char: " ",
      width: 1,
      fg: undefined,
      bg: 1,
      fgMode: undefined,
      bgMode: 1,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    expect(row?.[4]).toEqual({
      char: " ",
      width: 1,
      fg: undefined,
      bg: undefined,
      fgMode: undefined,
      bgMode: undefined,
      bold: false,
      italic: false,
      underline: false,
      dim: false,
      inverse: false,
      strikethrough: false,
    });
    expect(row?.[3]).not.toBe(row?.[4]);
  });

  test("preserves exact cell metadata for default and styled wide CJK and emoji continuation cells", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 2, cols: 12 });

    await terminal.write("界\x1b[1;36m😀\x1b[0m");
    const [row] = terminal.getBufferWindow({ startRow: 0, rowCount: 1 }).rows;

    expect(row?.slice(0, 5)).toEqual([
      {
        char: "界",
        width: 2,
        fg: undefined,
        bg: undefined,
        fgMode: undefined,
        bgMode: undefined,
        bold: false,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        strikethrough: false,
      },
      {
        char: " ",
        width: 0,
        fg: undefined,
        bg: undefined,
        fgMode: undefined,
        bgMode: undefined,
        bold: false,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        strikethrough: false,
      },
      {
        char: "😀",
        width: 2,
        fg: 6,
        bg: undefined,
        fgMode: 1,
        bgMode: undefined,
        bold: true,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        strikethrough: false,
      },
      {
        char: " ",
        width: 0,
        fg: 6,
        bg: undefined,
        fgMode: 1,
        bgMode: undefined,
        bold: true,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        strikethrough: false,
      },
      {
        char: " ",
        width: 1,
        fg: undefined,
        bg: undefined,
        fgMode: undefined,
        bgMode: undefined,
        bold: false,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        strikethrough: false,
      },
    ]);
  });

  test("preserves wrapped line metadata and viewport/window equivalence across mixed content", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 5, cols: 10, scrollbackLines: 20 });

    await terminal.write("0123456789wrapped\r\n\x1b[32mplain\x1b[0m 界\r\n");
    const window = terminal.getBufferWindow({ startRow: 0, rowCount: 5 });
    const viewport = terminal.getViewportState({ firstRow: 0, rowCount: 5 });

    expect(window.startRow).toBe(0);
    expect(window.wrappedRows).toEqual([false, true, false, false, false]);
    expect(window.rows.map(rowText)).toEqual(["0123456789", "wrapped", "plain 界", "", ""]);
    expect(viewport.grid).toEqual(window.rows);
    expect(viewport.rows).toBe(5);
    expect(viewport.cols).toBe(10);
  });
});

test("only sends legacy wheel coordinates that survive UTF-8 transport", async () => {
  const terminal = createNativeHeadlessTerminal({ rows: 5, cols: 100 });
  await terminal.write("\x1b[?1000h");
  const { encodeWheel } = terminal.getInputModeState();
  const wheel = (x: number) =>
    encodeWheel?.({
      direction: "up",
      point: { x, y: 0 },
      viewport: { cols: 100, rows: 5 },
      metrics: { cellWidth: 10, cellHeight: 10 },
    });
  expect(wheel(940)).toBe("\x1b[M\x60\x7f!");
  expect(wheel(950)).toBe("");
  terminal.dispose();
});
