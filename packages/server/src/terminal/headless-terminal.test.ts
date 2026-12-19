import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createHeadlessTerminalEmulator,
  createTerminalVtEngineResolver,
  type HeadlessTerminalEmulator,
  type TerminalVtEngine,
} from "./headless-terminal.js";
import { resolveTerminalPalette } from "./terminal-palette.js";
import { cursorColAfter } from "./test-utils/emulator-cursor.js";

/** Resolves once the emulator has committed the write: ghostty commits at once, xterm later. */
function writeAndWait(
  terminal: Pick<HeadlessTerminalEmulator, "write">,
  data: string,
): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

const EMOJI_ROW = "A😀👍❤️👋🏽🇰🇷👨‍👩‍👧B";
// A, six two-column emoji clusters, B.
const EMOJI_ROW_END_COL = 1 + 6 * 2 + 1;

describe("createHeadlessTerminalEmulator", () => {
  it("gives each emoji cluster one two-column cell", async () => {
    expect(await cursorColAfter(EMOJI_ROW)).toBe(EMOJI_ROW_END_COL);
  });

  it("keeps ASCII and CJK widths", async () => {
    expect(await cursorColAfter("ABC")).toBe(3);
    expect(await cursorColAfter("中文")).toBe(4);
  });

  // The width table is decoded into a Node Buffer when the module loads. A
  // Buffer carved out of Node's shared pool starts at a non-zero byteOffset,
  // and an addon that reads the table header from offset 0 gets wrong widths
  // or fails to load. Whether the pool offset is zero depends on earlier
  // allocations, so the test forces a non-zero offset in a fresh process
  // before the module loads. Zero bytes in front of the table make the
  // misread header deterministic. The addon belongs to the xterm engine, so the process pins it.
  it("decodes widths correctly when Node's buffer pool offset is non-zero", () => {
    const helperUrl = new URL("./test-utils/emulator-cursor.ts", import.meta.url).href;
    const script = `
      Buffer.poolSize = 8 * 1024 * 1024;
      const occupied = Buffer.from(new Uint8Array(3 * 1024 * 1024));
      if (occupied.byteOffset !== 0 || occupied.buffer.byteLength !== Buffer.poolSize) {
        throw new Error("expected a fresh shared pool");
      }
      const { cursorColAfter } = await import(${JSON.stringify(helperUrl)});
      process.stdout.write(String(await cursorColAfter(${JSON.stringify(EMOJI_ROW)}, "xterm")));
    `;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", script],
      { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(String(EMOJI_ROW_END_COL));
  });
});

async function createEmulator(replies: string[], engine?: TerminalVtEngine) {
  return createHeadlessTerminalEmulator({
    rows: 4,
    cols: 20,
    ...(engine ? { engine } : {}),
    palette: resolveTerminalPalette(undefined),
    callbacks: {
      onWritePty: (data) => replies.push(data),
      onTitleChange: () => {},
      onCommandFinished: () => {},
    },
  });
}

describe("createTerminalVtEngineResolver", () => {
  function resolverWithRecorder() {
    const warnings: string[] = [];
    return {
      warnings,
      resolve: createTerminalVtEngineResolver((message) => warnings.push(message)),
    };
  }

  it("uses ghostty unless PASEO_TERMINAL_VT_ENGINE asks for xterm", () => {
    const { resolve, warnings } = resolverWithRecorder();

    expect(resolve({})).toBe("ghostty");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "" })).toBe("ghostty");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "ghostty" })).toBe("ghostty");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "xterm" })).toBe("xterm");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: " XTERM " })).toBe("xterm");
    expect(warnings).toEqual([]);
  });

  it("warns once per unrecognized value and uses ghostty", () => {
    const { resolve, warnings } = resolverWithRecorder();

    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "vte" })).toBe("ghostty");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "vte" })).toBe("ghostty");
    expect(resolve({ PASEO_TERMINAL_VT_ENGINE: "other" })).toBe("ghostty");

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('"vte"');
    expect(warnings[1]).toContain('"other"');
  });

  it("keeps each resolver's warnings to itself", () => {
    const first = resolverWithRecorder();
    const second = resolverWithRecorder();

    first.resolve({ PASEO_TERMINAL_VT_ENGINE: "vte" });
    second.resolve({ PASEO_TERMINAL_VT_ENGINE: "vte" });

    expect(first.warnings).toHaveLength(1);
    expect(second.warnings).toHaveLength(1);
  });
});

describe("retained history", () => {
  async function retainedAfterPrinting(engine: TerminalVtEngine, lines: number): Promise<number> {
    const terminal = await createEmulator([], engine);
    try {
      await writeAndWait(terminal, "line\r\n".repeat(lines));
      return terminal.getRetainedHistoryLines();
    } finally {
      terminal.dispose();
    }
  }

  it("keeps exactly the scrollback limit on xterm", async () => {
    expect(await retainedAfterPrinting("xterm", 12_050)).toBe(10_000);
  });

  // libghostty-vt drops history a page at a time, so a full history keeps a little under the limit.
  it("keeps a page-pruned history just under the scrollback limit on ghostty", async () => {
    const retained = await retainedAfterPrinting("ghostty", 12_050);

    expect(retained).toBeGreaterThanOrEqual(9_500);
    expect(retained).toBeLessThanOrEqual(10_000);
  });

  it("prunes nothing before the limit on either engine", async () => {
    expect(await retainedAfterPrinting("xterm", 3_000)).toBe(2_997);
    expect(await retainedAfterPrinting("ghostty", 3_000)).toBe(2_997);
  });
});

describe("engine option", () => {
  // DECXCPR carries a page number only in libghostty-vt's reply.
  async function privateCursorReply(engine: TerminalVtEngine, processEngine: string) {
    vi.stubEnv("PASEO_TERMINAL_VT_ENGINE", processEngine);
    try {
      const replies: string[] = [];
      const terminal = await createEmulator(replies, engine);
      try {
        await writeAndWait(terminal, "\x1b[?6n");
        return replies.join("");
      } finally {
        terminal.dispose();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it("builds xterm when asked, whatever the process environment says", async () => {
    expect(await privateCursorReply("xterm", "ghostty")).toBe("\x1b[?1;1R");
  });

  it("builds ghostty when asked, whatever the process environment says", async () => {
    expect(await privateCursorReply("ghostty", "xterm")).toBe("\x1b[?1;1;1R");
  });
});

describe("the ghostty engine after a WASM trap", () => {
  it("replays no input modes from the screen it lost", async () => {
    const terminal = await createHeadlessTerminalEmulator({
      rows: 4,
      cols: 20,
      engine: "ghostty",
      palette: resolveTerminalPalette(undefined),
      callbacks: {
        onWritePty: () => {
          throw new WebAssembly.RuntimeError("unreachable");
        },
        onTitleChange: () => {},
        onCommandFinished: () => {},
      },
    });
    try {
      await writeAndWait(terminal, "\x1b[>1u");
      expect(terminal.getInputModePreamble()).toBe("\x1b[=1;1u");

      // The reply to this query traps; the Kitty flags set above go with the old screen.
      await writeAndWait(terminal, "\x1b[5n\x1b[>2u");

      expect(terminal.getInputModePreamble()).toBe("");
    } finally {
      terminal.dispose();
    }
  });
});

describe.each(["ghostty", "xterm"] as const)("the %s engine", (engine) => {
  it("answers a Kitty keyboard query exactly once", async () => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies, engine);
    try {
      await writeAndWait(terminal, "\x1b[>1u\x1b[?u");

      expect(replies).toEqual(["\x1b[?1u"]);
    } finally {
      terminal.dispose();
    }
  });

  it.each([
    ["OSC 4", "\x1b]4;1;?\x07"],
    ["OSC 4 terminated by ST", "\x1b]4;1;?\x1b\\"],
    ["OSC 21", "\x1b]21;foreground=?\x07"],
    ["XTVERSION", "\x1b[>q"],
  ])("sends no reply to an %s query", async (_name, query) => {
    const replies: string[] = [];
    const terminal = await createEmulator(replies, engine);
    try {
      // The status report answers last, so anything the query replied with is already in.
      await writeAndWait(terminal, `${query}\x1b[5n`);

      expect(replies).toEqual(["\x1b[0n"]);
    } finally {
      terminal.dispose();
    }
  });

  it.each([10, 11, 12])(
    "ends the OSC %i color reply with ST for a BEL-terminated query",
    async (code) => {
      const replies: string[] = [];
      const terminal = await createEmulator(replies, engine);
      try {
        await writeAndWait(terminal, `\x1b]${code};?\x07`);

        expect(replies).toHaveLength(1);
        expect(replies[0]).toMatch(new RegExp(`^\\x1b\\]${code};rgb:[0-9a-f/]+\\x1b\\\\$`));
      } finally {
        terminal.dispose();
      }
    },
  );

  it("reports the input modes the program enabled for replay", async () => {
    const terminal = await createEmulator([], engine);
    try {
      expect(terminal.getInputModePreamble()).toBe("");

      await writeAndWait(terminal, "\x1b[>1u");

      expect(terminal.getInputModePreamble()).toBe("\x1b[=1;1u");
    } finally {
      terminal.dispose();
    }
  });

  it("captures the requested rows, padding blank trailing rows", async () => {
    const terminal = await createEmulator([], engine);
    try {
      await writeAndWait(terminal, "one\r\ntwo   \r\n");

      expect(terminal.captureLines()).toEqual({ lines: ["one", "two", "", ""], totalLines: 4 });
      expect(terminal.captureLines({ start: -3, end: 99 }).lines).toEqual(["two", "", ""]);
      expect(terminal.captureLines({ start: 2, end: 1 }).lines).toEqual([]);
    } finally {
      terminal.dispose();
    }
  });

  it("returns the last logical output lines without blank lines around them", async () => {
    const terminal = await createEmulator([], engine);
    try {
      const wrapped = "x".repeat(25);
      await writeAndWait(terminal, `\r\n\r\nfirst\r\n${wrapped}\r\nlast\r\n\r\n`);

      expect(terminal.extractLastOutputLines(2)).toEqual([wrapped, "last"]);
      expect(terminal.extractLastOutputLines(10)).toEqual(["first", wrapped, "last"]);
    } finally {
      terminal.dispose();
    }
  });

  it("reports a color scheme change only while the program asked for reports", async () => {
    const terminal = await createEmulator([], engine);
    try {
      const light = resolveTerminalPalette({ background: "#ffffff", foreground: "#000000" });
      const dark = resolveTerminalPalette(undefined);

      expect(terminal.setPalette(light)).toEqual({});
      await writeAndWait(terminal, "\x1b[?2031h");

      expect(terminal.setPalette(dark)).toEqual({ report: "\x1b[?997;1n" });
      expect(terminal.setPalette(dark)).toEqual({});
      await writeAndWait(terminal, "\x1b[?2031l");
      expect(terminal.setPalette(light)).toEqual({});
    } finally {
      terminal.dispose();
    }
  });
});
