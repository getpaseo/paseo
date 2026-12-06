import { describe, expect, it } from "vitest";

import { createNativeHeadlessTerminal } from "./headless-terminal-state";
import { routeTerminalTouchScroll, type TerminalTouchScrollInput } from "./terminal-touch-scroll";

const ESC = "\x1b";
// The modes Claude Code 2.1 turns on at startup with `"tui": "fullscreen"`.
const CLAUDE_CODE_FULLSCREEN = `${ESC}[?1049h${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1006h`;

async function route(
  output: string,
  gesture: Partial<Omit<TerminalTouchScrollInput, "mode">> = {},
) {
  const terminal = createNativeHeadlessTerminal({ rows: 10, cols: 20 });
  try {
    await terminal.write(output);
    return routeTerminalTouchScroll({
      mode: terminal.getScrollInputMode(),
      direction: "up",
      rows: 1,
      point: { x: 25, y: 35 },
      metrics: { cellWidth: 10, cellHeight: 10 },
      viewport: { rows: 10, cols: 20 },
      ...gesture,
    });
  } finally {
    terminal.dispose();
  }
}

describe("routeTerminalTouchScroll", () => {
  it("scrolls local scrollback in a plain shell", async () => {
    expect(await route("$ ls\r\n")).toEqual({ kind: "scrollback" });
  });

  it("sends nothing for a swipe shorter than a row", async () => {
    expect(await route(CLAUDE_CODE_FULLSCREEN, { rows: 0 })).toEqual({ kind: "ignore" });
  });

  it("sends one SGR wheel report per row to a fullscreen app at the touched cell", async () => {
    expect(await route(CLAUDE_CODE_FULLSCREEN, { rows: 2 })).toEqual({
      kind: "input",
      data: `${ESC}[<64;3;4M${ESC}[<64;3;4M`,
    });
    expect(await route(CLAUDE_CODE_FULLSCREEN, { direction: "down" })).toEqual({
      kind: "input",
      data: `${ESC}[<65;3;4M`,
    });
  });

  it("clamps a touch outside the grid to its last cell", async () => {
    expect(await route(CLAUDE_CODE_FULLSCREEN, { point: { x: 999, y: -5 } })).toEqual({
      kind: "input",
      data: `${ESC}[<64;20;1M`,
    });
  });

  it("picks the touched cell when cells are a fractional number of points wide", async () => {
    expect(
      await route(CLAUDE_CODE_FULLSCREEN, {
        point: { x: 7.5, y: 14.5 },
        metrics: { cellWidth: 22 / 3, cellHeight: 43 / 3 },
      }),
    ).toEqual({ kind: "input", data: `${ESC}[<64;2;2M` });
  });

  it("uses the encoding the app selected", async () => {
    expect(await route(`${ESC}[?1000h`)).toEqual({
      kind: "input",
      data: `${ESC}[M${String.fromCharCode(32 + 64, 32 + 3, 32 + 4)}`,
    });
    expect(await route(`${ESC}[?1000h${ESC}[?1016h`)).toEqual({
      kind: "input",
      data: `${ESC}[<64;25;35M`,
    });
  });

  it("drops a legacy report that would not survive the UTF-8 input path", async () => {
    expect(
      await route(`${ESC}[?1000h`, { point: { x: 960, y: 35 }, viewport: { rows: 10, cols: 200 } }),
    ).toEqual({
      kind: "ignore",
    });
  });

  it("sends arrow keys in the alternate screen when the app does not report the wheel", async () => {
    expect(await route(`${ESC}[?1049h`, { rows: 2 })).toEqual({
      kind: "input",
      data: `${ESC}[A${ESC}[A`,
    });
    expect(await route(`${ESC}[?1049h${ESC}[?1h`, { direction: "down" })).toEqual({
      kind: "input",
      data: `${ESC}OB`,
    });
    // X10 reporting has no wheel events.
    expect(await route(`${ESC}[?1049h${ESC}[?9h`)).toEqual({ kind: "input", data: `${ESC}[A` });
  });

  it("returns to local scrollback once the app turns reporting off or the terminal resets", async () => {
    expect(await route(`${CLAUDE_CODE_FULLSCREEN}${ESC}[?1003l${ESC}[?1049l`)).toEqual({
      kind: "scrollback",
    });
    expect(await route(`${CLAUDE_CODE_FULLSCREEN}${ESC}c`)).toEqual({ kind: "scrollback" });
  });

  it("tracks mouse modes split across output chunks", async () => {
    const terminal = createNativeHeadlessTerminal({ rows: 10, cols: 20 });
    try {
      await terminal.write(`${ESC}[?10`);
      await terminal.write(`03h${ESC}`);
      await terminal.write("[?1006h");
      expect(
        routeTerminalTouchScroll({
          mode: terminal.getScrollInputMode(),
          direction: "up",
          rows: 1,
          point: { x: 0, y: 0 },
          metrics: { cellWidth: 10, cellHeight: 10 },
          viewport: { rows: 10, cols: 20 },
        }),
      ).toEqual({ kind: "input", data: `${ESC}[<64;1;1M` });
    } finally {
      terminal.dispose();
    }
  });
});
