import { beforeAll, describe, expect, it } from "vitest";
import {
  loadGhosttyVtModule,
  type GhosttyVtModule,
  type GhosttyVtCallbacks,
  type GhosttyVtPalette,
  type GhosttyVtProgramStatus,
  type GhosttyVtTerminal,
  type GhosttyVtTerminalOptions,
} from "./index.js";
import { plainRows } from "./plain-rows.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  readXtermScreen,
  replayIntoXterm,
  textRows,
  writeAndWait,
} from "../test-utils/xterm-receiver.js";

const ESC = String.fromCharCode(0x1b);

const DARK: GhosttyVtPalette = {
  foreground: { red: 0xe6, green: 0xe6, blue: 0xe6 },
  background: { red: 0x0b, green: 0x0b, blue: 0x0b },
  cursor: { red: 0xff, green: 0x00, blue: 0x80 },
  colorScheme: "dark",
};
const LIGHT: GhosttyVtPalette = {
  foreground: { red: 0x11, green: 0x11, blue: 0x11 },
  background: { red: 0xfa, green: 0xfa, blue: 0xfa },
  cursor: { red: 0x00, green: 0x00, blue: 0x00 },
  colorScheme: "light",
};

interface Harness {
  terminal: GhosttyVtTerminal;
  replies: string[];
  titles: string[];
  oscs: string[];
  programStatuses: GhosttyVtProgramStatus[];
  recoveries: WebAssembly.RuntimeError[];
}

let ghostty: GhosttyVtModule;

beforeAll(async () => {
  ghostty = await loadGhosttyVtModule();
});

/** Opens a terminal that records what it reports; `callbacks` replace individual recorders. */
function open(
  options: Partial<GhosttyVtTerminalOptions> = {},
  callbacks: Partial<GhosttyVtCallbacks> = {},
): Harness {
  const replies: string[] = [];
  const titles: string[] = [];
  const oscs: string[] = [];
  const programStatuses: GhosttyVtProgramStatus[] = [];
  const recoveries: WebAssembly.RuntimeError[] = [];
  const terminal = ghostty.createTerminal({
    rows: 4,
    cols: 16,
    palette: DARK,
    ...options,
    callbacks: {
      onWritePty: (data) => replies.push(data),
      onTitleChange: (title) => titles.push(title),
      onUnknownOsc: (content) => oscs.push(content),
      onProgramStatus: (status) => programStatuses.push(status),
      onRecovered: (error) => recoveries.push(error),
      ...callbacks,
    },
  });
  return { terminal, replies, titles, oscs, programStatuses, recoveries };
}

/** What the program receives after writing `query`. */
function ask(harness: Harness, query: string): string[] {
  harness.replies.length = 0;
  harness.terminal.write(query);
  return [...harness.replies];
}

function cursorAfter(text: string): { row: number; col: number } {
  const harness = open({ rows: 4, cols: 80 });
  const [reply] = ask(harness, `${text}\x1b[6n`);
  const [, row, col] = new RegExp(`${ESC}\\[(\\d+);(\\d+)R`).exec(reply)!;
  harness.terminal.dispose();
  return { row: Number(row) - 1, col: Number(col) - 1 };
}

function replay(terminal: GhosttyVtTerminal, options?: { scrollbackLines?: number }): string {
  return Buffer.from(terminal.serializeReplay(options)).toString("utf8");
}

describe("grapheme clusters (DEC mode 2027)", () => {
  it("gives each emoji cluster one two-column cell", () => {
    // A, six clusters (emoji, thumbs up, VS16 heart, skin tone, flag, ZWJ family), B.
    expect(cursorAfter("A😀👍❤️👋🏽🇰🇷👨‍👩‍👧B")).toEqual({ row: 0, col: 14 });
  });

  it("keeps ASCII, CJK and combining widths", () => {
    expect(cursorAfter("ABC").col).toBe(3);
    expect(cursorAfter("中文").col).toBe(4);
    expect(cursorAfter("éx").col).toBe(2);
  });

  it("parses text that straddles the internal chunk boundary", () => {
    // 65_535 ASCII bytes then a four-byte emoji: the emoji cannot fit the first chunk.
    const harness = open({ rows: 3, cols: 80 });
    harness.terminal.write(`${"a".repeat(65_535)}😀z`);
    const text = plainRows(harness.terminal).join("");
    expect(text.endsWith("a😀z")).toBe(true);
    expect(text.replaceAll("�", "").length).toBe(text.length);
  });
});

describe("terminal queries", () => {
  it("answers device attributes, status and cursor position", () => {
    const harness = open();
    expect(ask(harness, "\x1b[c")).toEqual(["\x1b[?62;4;22c"]);
    expect(ask(harness, "\x1b[0c")).toEqual(["\x1b[?62;4;22c"]);
    expect(ask(harness, "\x1b[5n")).toEqual(["\x1b[0n"]);
    expect(ask(harness, "\x1b[3;5H\x1b[6n")).toEqual(["\x1b[3;5R"]);
    expect(ask(harness, "\x1b[?6n")).toEqual(["\x1b[?3;5;1R"]);
  });

  it("answers color scheme mode and DSR from the default colors", () => {
    const harness = open();
    expect(ask(harness, "\x1b[?2031$p")).toEqual(["\x1b[?2031;2$y"]);
    expect(ask(harness, "\x1b[?2031h\x1b[?2031$p")).toEqual(["\x1b[?2031;1$y"]);
    expect(ask(harness, "\x1b[?996n")).toEqual(["\x1b[?997;1n"]);
    harness.terminal.setDefaultColors(LIGHT);
    expect(ask(harness, "\x1b[?996n")).toEqual(["\x1b[?997;2n"]);
  });

  it("stays silent on OSC 10/11/12 and DSR 996 when palette is unknown until setDefaultColors is called", () => {
    const harness = open({ palette: undefined });
    expect(ask(harness, "\x1b]10;?\x07\x1b]11;?\x07\x1b]12;?\x07\x1b[?996n\x1b[5n")).toEqual([
      "\x1b[0n",
    ]);
    expect(ask(harness, "\x1b[?2031h\x1b[?2031$p")).toEqual(["\x1b[?2031;1$y"]);
    expect(harness.terminal.isColorSchemeReportingEnabled()).toBe(true);

    harness.terminal.setDefaultColors(LIGHT);
    expect(ask(harness, "\x1b]11;?\x07")).toEqual(["\x1b]11;rgb:fafa/fafa/fafa\x07"]);
    expect(ask(harness, "\x1b[?996n")).toEqual(["\x1b[?997;2n"]);
  });

  it("answers OSC 10, 11 and 12 with the palette, ending the way the query ended", () => {
    const harness = open();
    expect(ask(harness, "\x1b]10;?\x07")).toEqual(["\x1b]10;rgb:e6e6/e6e6/e6e6\x07"]);
    expect(ask(harness, "\x1b]11;?\x1b\\")).toEqual(["\x1b]11;rgb:0b0b/0b0b/0b0b\x1b\\"]);
    expect(ask(harness, "\x1b]12;?\x07")).toEqual(["\x1b]12;rgb:ffff/0000/8080\x07"]);
    harness.terminal.setDefaultColors(LIGHT);
    expect(ask(harness, "\x1b]11;?\x07")).toEqual(["\x1b]11;rgb:fafa/fafa/fafa\x07"]);
  });

  it("answers the Kitty keyboard query once", () => {
    const harness = open();
    expect(ask(harness, "\x1b[>1u\x1b[?u")).toEqual(["\x1b[?1u"]);
  });

  it("reports titles and OSC 633 command completion, and nothing else", () => {
    const harness = open();
    harness.terminal.write("\x1b]0;first\x07\x1b]2;second\x1b\\");
    harness.terminal.write("\x1b]633;D;130\x07\x1b]633;D\x1b\\");
    expect(harness.titles).toEqual(["first", "second"]);
    expect(harness.oscs).toEqual(["633;D;130", "633;D"]);
    expect(harness.replies).toEqual([]);
  });

  it("says whether the program asked for color scheme change reports", () => {
    const harness = open();
    expect(harness.terminal.isColorSchemeReportingEnabled()).toBe(false);
    harness.terminal.write("\x1b[?2031h");
    expect(harness.terminal.isColorSchemeReportingEnabled()).toBe(true);
    harness.terminal.write("\x1b[?2031l");
    expect(harness.terminal.isColorSchemeReportingEnabled()).toBe(false);
    harness.terminal.write("\x1b[?2031h\x1bc");
    expect(harness.terminal.isColorSchemeReportingEnabled()).toBe(false);
  });

  it("writes no color scheme report of its own when the default colors change", () => {
    const harness = open();
    harness.terminal.write("\x1b[?2031h");
    harness.terminal.setDefaultColors(LIGHT);
    expect(harness.replies).toEqual([]);
  });

  it("answers OSC 7501 queries and decodes program status reports", () => {
    const harness = open();
    expect(ask(harness, "\x1b]7501;?\x1b\\")).toEqual([
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
    ]);

    harness.terminal.write(
      "\x1b]7501;state=working:app=claude-code\x1b\\" +
        "\x1b]7501;state=blocked:app=c:kind=permission:msg=QXBwcm92ZSBCYXNo\x1b\\" +
        "\x1b]7501;state=working:id=agents/1:progress=42:title=eA==\x1b\\" +
        "\x1b]7501;state=clear\x1b\\",
    );

    expect(harness.programStatuses).toEqual([
      {
        state: "working",
        kind: null,
        progress: null,
        id: "",
        app: "claude-code",
        title: "",
        message: "",
      },
      {
        state: "blocked",
        kind: "permission",
        progress: null,
        id: "",
        app: "c",
        title: "",
        message: "Approve Bash",
      },
      {
        state: "working",
        kind: null,
        progress: 42,
        id: "agents/1",
        app: "",
        title: "x",
        message: "",
      },
      {
        state: "clear",
        kind: null,
        progress: null,
        id: "",
        app: "",
        title: "",
        message: "",
      },
    ]);
    expect(harness.oscs).toEqual([]);
  });

  it("handles split OSC 7501 sequences, ignores invalid states, and clears on RIS", () => {
    const harness = open();
    harness.terminal.write("\x1b]7501;state=do");
    expect(harness.programStatuses).toEqual([]);
    harness.terminal.write("ne:app=x\x1b\\");
    harness.terminal.write("\x1b]7501;state=nope\x1b\\\x1b]7501;app=x\x1b\\");
    harness.terminal.write("\x1b]7501;state=working:msg=%%%\x1b\\");
    harness.terminal.write("\x1bc");

    expect(harness.programStatuses).toEqual([
      {
        state: "done",
        kind: null,
        progress: null,
        id: "",
        app: "x",
        title: "",
        message: "",
      },
      {
        state: "working",
        kind: null,
        progress: null,
        id: "",
        app: "",
        title: "",
        message: "",
      },
      {
        state: "clear",
        kind: null,
        progress: null,
        id: "",
        app: "",
        title: "",
        message: "",
      },
    ]);
  });
});

describe("replay", () => {
  it("leaves the client's palette alone and keeps only entries the program changed", () => {
    const harness = open();
    harness.terminal.write("hello");
    expect(replay(harness.terminal)).not.toContain("\x1b]4;");
    harness.terminal.write("\x1b]4;1;rgb:12/34/56\x07\x1b]4;200;rgb:ab/cd/ef\x07");
    const bytes = replay(harness.terminal);
    expect(bytes.match(new RegExp(`${ESC}\\]4;`, "g"))).toHaveLength(2);
    expect(bytes).toContain("\x1b]4;1;rgb:12/34/56\x1b\\");
    expect(bytes).toContain("\x1b]4;200;rgb:ab/cd/ef\x1b\\");
  });

  it.each([
    ["never set", "hello", ""],
    ["blinking block", "\x1b[1 qhello", "\x1b[1 q"],
    ["steady block", "\x1b[2 qhello", "\x1b[2 q"],
    ["blinking underline", "\x1b[3 qhello", "\x1b[3 q"],
    ["steady underline", "\x1b[4 qhello", "\x1b[4 q"],
    ["blinking bar", "\x1b[5 qhello", "\x1b[5 q"],
    ["steady bar", "\x1b[6 qhello", "\x1b[6 q"],
    ["reset with Ps 0", "\x1b[5 q\x1b[0 qhello", ""],
    ["reset with no Ps", "\x1b[5 q\x1b[ qhello", ""],
    ["reset by RIS", "\x1b[5 q\x1bchello", ""],
    ["set again after RIS", "\x1b[5 q\x1bc\x1b[2 qhello", "\x1b[2 q"],
    ["ignored out-of-range style", "\x1b[3 q\x1b[9 qhello", "\x1b[3 q"],
  ])("replays the cursor shape only when the program chose one: %s", (_name, written, shape) => {
    const harness = open();
    harness.terminal.write(written);
    expect(replay(harness.terminal).match(new RegExp(`${ESC}\\[\\d* q`))?.[0] ?? "").toBe(shape);
  });

  it("tracks a cursor shape split across writes", () => {
    const harness = open();
    harness.terminal.write("a\x1b[");
    harness.terminal.write("4");
    harness.terminal.write(" ");
    harness.terminal.write("qb");
    expect(replay(harness.terminal)).toContain("\x1b[4 q");
    harness.terminal.write("\x1b[0 ");
    harness.terminal.write("q");
    expect(replay(harness.terminal)).not.toMatch(new RegExp(`${ESC}\\[\\d+ q`));
  });

  it("reproduces text, SGR styles, hyperlinks and modes in a client terminal", async () => {
    const harness = open({ rows: 5, cols: 24 });
    harness.terminal.write(
      [
        "\x1b[1;3;38;2;255;128;64mtruecolor\x1b[0m ",
        "\x1b[38;5;196;48;5;21m256\x1b[0m ",
        "\x1b[4:3;58;2;1;2;3mcurly\x1b[0m\r\n",
        "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ 界é🙂\r\n",
        "\x1b[?1h\x1b[?2004h\x1b[?25l\x1b[3;4H",
      ].join(""),
    );
    const bytes = harness.terminal.serializeReplay();
    const client = readXtermScreen(await replayIntoXterm(bytes, { rows: 5, cols: 24 }));
    const rows = textRows(client);
    expect(rows[0]).toBe("truecolor 256 curly");
    expect(rows[1]).toBe("link 界é🙂");
    expect(Buffer.from(bytes).toString()).toMatch(
      new RegExp(`${ESC}\\]8;[^;]*;https://example\\.com${ESC}\\\\link${ESC}\\]8;;${ESC}\\\\`),
    );
    expect(client.rows[0][0]).toMatchObject({ bold: true, italic: true, fg: 16744512, fgMode: 3 });
    expect(client.rows[0][10]).toMatchObject({ fg: 196, fgMode: 2, bg: 21, bgMode: 2 });
    expect(client.rows[0][14].underline).toBe(true);
    expect(client.cursor).toEqual({ row: 2, col: 3 });
    expect(client.modes).toMatchObject({ applicationCursorKeys: true, bracketedPaste: true });
    expect(Buffer.from(bytes).toString()).toContain("\x1b[?25l");
  });

  it("replays SGR and SGR-pixel mouse encoding", () => {
    const sgr = open();
    sgr.terminal.write("\x1b[?1000h\x1b[?1006h");
    expect(replay(sgr.terminal)).toContain("\x1b[?1006h");
    const pixels = open();
    pixels.terminal.write("\x1b[?1003h\x1b[?1016h");
    expect(replay(pixels.terminal)).toContain("\x1b[?1016h");
    expect(replay(pixels.terminal)).toContain("\x1b[?1003h");
  });

  it("keeps a pending wrap pending", async () => {
    const harness = open({ rows: 3, cols: 8 });
    harness.terminal.write("12345678");
    const client = await replayIntoXterm(harness.terminal.serializeReplay(), { rows: 3, cols: 8 });
    expect(readXtermScreen(client).cursor.col).toBe(8);
    await writeAndWait(client, "X");
    harness.terminal.write("X");
    expect(textRows(readXtermScreen(client)).slice(0, 2)).toEqual(["12345678", "X"]);
    expect(plainRows(harness.terminal).slice(0, 2)).toEqual(["12345678", "X"]);
  });

  it("replays soft wraps as wraps while auto-wrap is on, and as rows while it is off", async () => {
    const wrapping = open({ rows: 4, cols: 8 });
    wrapping.terminal.write("0123456789abcdef");
    const wrapped = readXtermScreen(
      await replayIntoXterm(wrapping.terminal.serializeReplay(), { rows: 4, cols: 8 }),
    );
    expect(wrapped.continuesAbove.slice(0, 2)).toEqual([false, true]);

    const clipping = open({ rows: 4, cols: 8 });
    clipping.terminal.write("\x1b[?7l0123456789abcdef");
    const clipped = readXtermScreen(
      await replayIntoXterm(clipping.terminal.serializeReplay(), { rows: 4, cols: 8 }),
    );
    expect(textRows(clipped)[0]).toBe("0123456f");
    expect(clipped.modes.wraparound).toBe(false);
  });

  it("limits history to scrollbackLines", () => {
    const harness = open({ rows: 3, cols: 12 });
    for (let line = 0; line < 20; line++) {
      harness.terminal.write(`line-${line}\r\n`);
    }
    const all = replay(harness.terminal);
    const some = replay(harness.terminal, { scrollbackLines: 4 });
    const none = replay(harness.terminal, { scrollbackLines: 0 });
    expect(all).toContain("line-0\r\n");
    expect(some).not.toContain("line-0");
    expect(some).toContain("line-14");
    expect(some).not.toContain("line-13");
    expect(none).not.toContain("line-17");
    expect(none).toContain("line-18");
    expect(replay(harness.terminal, { scrollbackLines: 10_000 })).toBe(all);
  });
});

describe("alternate screen", () => {
  function openOnAlternateScreen(): Harness {
    const harness = open({ rows: 4, cols: 16 });
    for (let line = 0; line < 30; line++) {
      harness.terminal.write(`primary-${line}\r\n`);
    }
    harness.terminal.write("\x1b[?1049h\x1b[HALT-ONE\r\nALT-TWO\x1b[?1h");
    return harness;
  }

  it("replays primary history behind the alternate screen", async () => {
    const harness = openOnAlternateScreen();
    const client = await replayIntoXterm(harness.terminal.serializeReplay(), { rows: 4, cols: 16 });
    const alternate = readXtermScreen(client);
    expect(alternate.alternateScreen).toBe(true);
    expect(textRows(alternate).slice(0, 2)).toEqual(["ALT-ONE", "ALT-TWO"]);

    await writeAndWait(client, "\x1b[?1049l");
    const primary = textRows(readXtermScreen(client)).filter(Boolean);
    expect(primary[0]).toBe("primary-0");
    expect(primary.at(-1)).toBe("primary-29");
    expect(harness.terminal.getRetainedHistoryLines()).toBe(primary.length - 3);
  });

  it("honors scrollbackLines for the primary screen", async () => {
    const harness = openOnAlternateScreen();
    const client = await replayIntoXterm(harness.terminal.serializeReplay({ scrollbackLines: 5 }), {
      rows: 4,
      cols: 16,
    });
    await writeAndWait(client, "\x1b[?1049l");
    const primary = textRows(readXtermScreen(client)).filter(Boolean);
    expect(primary[0]).toBe("primary-22");
    expect(primary.at(-1)).toBe("primary-29");
  });

  it("replays all retained primary history, not only a screenful or the scratch default", () => {
    const harness = open({ rows: 4, cols: 24 });
    for (let line = 0; line < 3_000; line++) {
      harness.terminal.write(`history-${line}\r\n`);
    }
    harness.terminal.write("\x1b[?1049hALT");
    const bytes = replay(harness.terminal);
    expect(bytes).toContain("history-0\r\n");
    expect(bytes).toContain("history-2999\r\n");
    expect(bytes.match(/history-\d+/g)).toHaveLength(3_000);
  });

  it.each([47, 1047, 1049])(
    "replays the primary screen behind alternate screen mode %i",
    async (mode) => {
      const harness = open({ rows: 3, cols: 10 });
      harness.terminal.write(`a\r\nb\r\nc\r\nd\x1b[?${mode}hALT`);
      const client = await replayIntoXterm(harness.terminal.serializeReplay(), {
        rows: 3,
        cols: 10,
      });
      expect(textRows(readXtermScreen(client)).filter(Boolean)).toEqual([" ALT"]);
      await writeAndWait(client, `\x1b[?${mode}l`);
      expect(textRows(readXtermScreen(client)).filter(Boolean)).toEqual(["a", "b", "c", "d"]);
      expect(harness.terminal.getRetainedHistoryLines()).toBe(1);
    },
  );

  it("counts primary history when the screen switches inside one write", () => {
    const harness = open({ rows: 3, cols: 10 });
    harness.terminal.write("a\r\nb\r\nc\r\nd\r\ne\x1b[?1049hALT");
    const split = open({ rows: 3, cols: 10 });
    split.terminal.write("a\r\nb\r\nc\r\nd\r\ne");
    split.terminal.write("\x1b[?1049hALT");
    expect(split.terminal.getRetainedHistoryLines()).toBe(2);
    expect(harness.terminal.getRetainedHistoryLines()).toBe(2);
  });

  it("does not disturb the live terminal", () => {
    const harness = openOnAlternateScreen();
    const before = plainRows(harness.terminal);
    const first = replay(harness.terminal);
    expect(replay(harness.terminal)).toBe(first);
    expect(plainRows(harness.terminal)).toEqual(before);
    expect(before.slice(0, 2)).toEqual(["ALT-ONE", "ALT-TWO"]);
    harness.terminal.write("\x1b[?1049l");
    expect(plainRows(harness.terminal).at(-2)).toBe("primary-29");
    expect(replay(harness.terminal)).not.toContain("\x1b[?1049h");
  });
});

/**
 * Writes `count` numbered rows, each ended by CRLF. The last CRLF leaves the cursor on a
 * blank row, so a 3-row terminal given 8 rows holds 6 rows of history.
 */
function writeNumberedRows(terminal: GhosttyVtTerminal, count: number): void {
  for (let line = 0; line < count; line++) {
    terminal.write(`row-${line}\r\n`);
  }
}

describe("history and capture", () => {
  function openWithHistory(): Harness {
    const harness = open({ rows: 3, cols: 10 });
    writeNumberedRows(harness.terminal, 8);
    return harness;
  }

  it("counts retained history lines", () => {
    const harness = open({ rows: 3, cols: 10 });
    expect(harness.terminal.getRetainedHistoryLines()).toBe(0);
    writeNumberedRows(harness.terminal, 8);
    expect(harness.terminal.getRetainedHistoryLines()).toBe(6);
  });

  it("prunes history to roughly the configured line limit", () => {
    // libghostty prunes whole pages, so the limit is an estimate that real history overshoots.
    const byDefault = open({ rows: 3, cols: 80 });
    const bounded = open({ rows: 3, cols: 80, scrollbackLines: 1_000 });
    for (const { terminal } of [byDefault, bounded]) {
      writeNumberedRows(terminal, 20_000);
    }
    expect(byDefault.terminal.getRetainedHistoryLines()).toBeGreaterThan(9_000);
    expect(byDefault.terminal.getRetainedHistoryLines()).toBeLessThan(10_500);
    expect(bounded.terminal.getRetainedHistoryLines()).toBeLessThan(3_000);
    expect(plainRows(bounded.terminal).at(-2)).toBe("row-19999");
  });

  it("formats a range of rows by 0-based index, history first", () => {
    const harness = openWithHistory();
    expect(harness.terminal.getTotalRows()).toBe(9);
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: 8 })).toEqual([
      "row-0",
      "row-1",
      "row-2",
      "row-3",
      "row-4",
      "row-5",
      "row-6",
      "row-7",
    ]);
    expect(harness.terminal.formatPlainRange({ startRow: 2, endRow: 3 })).toEqual([
      "row-2",
      "row-3",
    ]);
    expect(harness.terminal.formatPlainRange({ startRow: 6, endRow: 6 })).toEqual(["row-6"]);
  });

  it("omits trailing blank rows, and trailing spaces only when asked to trim", () => {
    const harness = open({ rows: 3, cols: 10 });
    harness.terminal.write("ab  \r\n\r\ncd  ");
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: 2 })).toEqual(["ab", "", "cd"]);
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: 2, trim: false })).toEqual([
      "ab  ",
      "",
      "cd  ",
    ]);
    expect(harness.terminal.formatPlainRange({ startRow: 1, endRow: 2 })).toEqual(["", "cd"]);
    const blank = open({ rows: 3, cols: 10 });
    blank.terminal.write("ab");
    expect(blank.terminal.formatPlainRange({ startRow: 0, endRow: 2 })).toEqual(["ab"]);
  });

  it("rejects rows outside the terminal", () => {
    const harness = openWithHistory();
    for (const range of [
      { startRow: -1, endRow: 2 },
      { startRow: 0, endRow: 9 },
      { startRow: 5, endRow: 2 },
      { startRow: 0.5, endRow: 2 },
    ]) {
      expect(() => harness.terminal.formatPlainRange(range)).toThrow(RangeError);
    }
  });

  it("reads a blank terminal as blank rows with no output", () => {
    const harness = open({ rows: 3, cols: 10 });
    expect(harness.terminal.getTotalRows()).toBe(3);
    expect(plainRows(harness.terminal)).toEqual(["", "", ""]);
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: 2 })).toEqual([]);
    expect(harness.terminal.hasOutput()).toBe(false);
    harness.terminal.write("  \r\n  ");
    expect(harness.terminal.hasOutput()).toBe(false);
    harness.terminal.write("x");
    expect(harness.terminal.hasOutput()).toBe(true);
  });

  it("joins soft-wrapped rows into one line when unwrapping", () => {
    const harness = open({ rows: 4, cols: 10 });
    harness.terminal.write("first\r\n0123456789abcdefghij\r\nlast");
    const last = harness.terminal.getTotalRows() - 1;
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: last, unwrap: true })).toEqual([
      "first",
      "0123456789abcdefghij",
      "last",
    ]);
    expect(harness.terminal.formatPlainRange({ startRow: 0, endRow: last })).toEqual([
      "first",
      "0123456789",
      "abcdefghij",
      "last",
    ]);
  });
});

describe("resize", () => {
  it("lets growing the screen reveal history, unless the PTY keeps its own screen", () => {
    const pulling = open({ rows: 3, cols: 10 });
    const keeping = open({ rows: 3, cols: 10, resizePullScrollback: false });
    for (const { terminal } of [pulling, keeping]) {
      writeNumberedRows(terminal, 8);
      terminal.resize(10, 6);
    }
    expect(pulling.terminal.getRetainedHistoryLines()).toBeLessThan(6);
    expect(keeping.terminal.getRetainedHistoryLines()).toBe(6);
    expect(pulling.terminal.getSize()).toEqual({ cols: 10, rows: 6 });
  });
});

describe("memory", () => {
  it("survives linear memory growth while parsing, answering and serializing", () => {
    const harness = open({ rows: 24, cols: 120 });
    const line = `\x1b[38;2;120;200;255m${"x".repeat(100)}\x1b[0m\r\n`;
    for (let write = 0; write < 40; write++) {
      harness.terminal.write(line.repeat(500));
      expect(ask(harness, "\x1b[5n")).toEqual(["\x1b[0n"]);
    }
    const retained = harness.terminal.getRetainedHistoryLines();
    expect(retained).toBeGreaterThan(9_000);
    expect(retained).toBeLessThan(10_500);
    expect(harness.terminal.serializeReplay().length).toBeGreaterThan(1_000_000);
    expect(harness.terminal.getTotalRows()).toBe(retained + 24);
  });

  it("keeps terminals independent", () => {
    const first = open();
    const second = open();
    first.terminal.write("one");
    second.terminal.write("two\x1b[5 q");
    expect(plainRows(first.terminal)[0]).toBe("one");
    expect(plainRows(second.terminal)[0]).toBe("two");
    expect(replay(first.terminal)).not.toContain("\x1b[5 q");
    second.terminal.dispose();
    first.terminal.write("!");
    expect(plainRows(first.terminal)[0]).toBe("one!");
  });
});

describe("failures", () => {
  it("replaces a trapped instance without touching other terminals", () => {
    const sibling = open();
    sibling.terminal.write("sibling");
    let trapNext = true;
    const trapping: Harness = open(
      { rows: 5, cols: 20 },
      {
        onWritePty: (data) => {
          if (trapNext) {
            trapNext = false;
            throw new WebAssembly.RuntimeError("unreachable");
          }
          trapping.replies.push(data);
        },
      },
    );
    const { terminal } = trapping;
    terminal.write("lost\x1b[5 q");

    terminal.write("\x1b[5n");

    expect(trapping.recoveries).toHaveLength(1);
    expect(terminal.getSize()).toEqual({ cols: 20, rows: 5 });
    expect(plainRows(terminal)).toEqual(["", "", "", "", ""]);
    expect(Buffer.from(terminal.serializeReplay()).toString()).not.toContain(" q");
    terminal.write("recovered\x1b[5n");
    expect(plainRows(terminal)[0]).toBe("recovered");
    expect(trapping.replies).toEqual(["\x1b[0n"]);
    expect(plainRows(sibling.terminal)[0]).toBe("sibling");
  });

  it("rebuilds a terminal that trapped during a resize at the new size", () => {
    let trapNext = false;
    const trapping: Harness = open(
      { rows: 4, cols: 16 },
      {
        onWritePty: (data) => {
          if (trapNext) {
            trapNext = false;
            throw new WebAssembly.RuntimeError("unreachable");
          }
          trapping.replies.push(data);
        },
      },
    );
    const { terminal } = trapping;
    // In-band size reports make the resize itself write a reply to the PTY.
    terminal.write("\x1b[?2048h");
    trapping.replies.length = 0;
    trapNext = true;

    terminal.resize(30, 9);

    expect(trapping.recoveries).toHaveLength(1);
    expect(terminal.getSize()).toEqual({ cols: 30, rows: 9 });
    expect(plainRows(terminal)).toHaveLength(9);
    terminal.write("x".repeat(30));
    expect(plainRows(terminal)[0]).toBe("x".repeat(30));
  });

  it("surfaces an ordinary callback error only after every byte is parsed", () => {
    const harness = open(
      { rows: 3, cols: 20 },
      {
        onWritePty: () => {
          throw new Error("pty is gone");
        },
      },
    );
    // The query comes before a cursor shape change, which splits the write in two.
    expect(() => harness.terminal.write("A\x1b[5nB\x1b[5 qC")).toThrow("pty is gone");
    expect(plainRows(harness.terminal)[0]).toBe("ABC");
    expect(replay(harness.terminal)).toContain("\x1b[5 q");
    // And before a 64 KiB chunk boundary.
    expect(() => harness.terminal.write(`\x1b[5n${"x".repeat(70_000)}Z`)).toThrow("pty is gone");
    expect(plainRows(harness.terminal).join("").endsWith("xZ")).toBe(true);
    // The error is reported once.
    expect(() => harness.terminal.write("ok")).not.toThrow();
  });

  it("ignores writes after dispose and rejects reads", () => {
    const harness = open();
    harness.terminal.dispose();
    harness.terminal.dispose();
    expect(() => harness.terminal.write("x")).not.toThrow();
    expect(() => harness.terminal.serializeReplay()).toThrow("disposed");
  });
});

describe("loading", () => {
  const wasmDirectory = new URL("./wasm/", import.meta.url);

  async function readBinaries() {
    const { readFile } = await import("node:fs/promises");
    return {
      vtWasm: await readFile(new URL("ghostty-vt.wasm", wasmDirectory)),
      callbacksWasm: await readFile(new URL("ghostty-callbacks.wasm", wasmDirectory)),
    };
  }

  it("uses the binaries it is given and reads no directory", async () => {
    const embedded = await loadGhosttyVtModule({
      ...(await readBinaries()),
      wasmDirectory: "/nonexistent/ghostty-vt",
    });
    expect(embedded.version).toBe(ghostty.version);
  });

  it("fails when the directory it is given has no assets", async () => {
    await expect(loadGhosttyVtModule({ wasmDirectory: "/nonexistent/ghostty-vt" })).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("reads assets from the directory it is given, as a path or a URL with or without a slash", async () => {
    const { writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { pathToFileURL } = await import("node:url");
    const directory = await createTempDir("ghostty-vt-assets-");
    try {
      const { vtWasm, callbacksWasm } = await readBinaries();
      await writeFile(join(directory, "ghostty-vt.wasm"), vtWasm);
      await writeFile(join(directory, "ghostty-callbacks.wasm"), callbacksWasm);
      const sources = [directory, pathToFileURL(directory), pathToFileURL(`${directory}/`)];
      for (const source of sources) {
        const loaded = await loadGhosttyVtModule({ wasmDirectory: source });
        expect(loaded.version).toBe(ghostty.version);
      }
    } finally {
      await removeTempDir(directory);
    }
  });
});
