import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createHeadlessTerminalEmulator } from "./headless-terminal.js";
import { resolveTerminalPalette } from "./terminal-palette.js";

const EMOJI_ROW = "A😀👍❤️👋🏽🇰🇷👨‍👩‍👧B";
// A, six two-column emoji clusters, B.
const EMOJI_ROW_END_COL = 1 + 6 * 2 + 1;

async function cursorColAfter(text: string): Promise<number> {
  const replies: string[] = [];
  const terminal = createHeadlessTerminalEmulator({
    rows: 2,
    cols: 40,
    palette: resolveTerminalPalette(undefined),
    callbacks: {
      onWritePty: (data) => replies.push(data),
      onTitleChange: () => {},
      onCommandFinished: () => {},
      getColorScheme: () => "dark",
    },
  });
  try {
    // The cursor position report is the emulator's public view of its cursor.
    await new Promise<void>((resolve) => terminal.write(`${text}\x1b[6n`, resolve));
    // Reply is ESC [ row ; col R.
    return Number(replies.join("").split(";")[1]?.replace("R", "")) - 1;
  } finally {
    terminal.dispose();
  }
}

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
  // misread header deterministic.
  it("decodes widths correctly when Node's buffer pool offset is non-zero", () => {
    const moduleUrl = new URL("./headless-terminal.ts", import.meta.url).href;
    const paletteUrl = new URL("./terminal-palette.ts", import.meta.url).href;
    const script = `
      Buffer.poolSize = 8 * 1024 * 1024;
      const occupied = Buffer.from(new Uint8Array(3 * 1024 * 1024));
      if (occupied.byteOffset !== 0 || occupied.buffer.byteLength !== Buffer.poolSize) {
        throw new Error("expected a fresh shared pool");
      }
      const { createHeadlessTerminalEmulator } = await import(${JSON.stringify(moduleUrl)});
      const { resolveTerminalPalette } = await import(${JSON.stringify(paletteUrl)});
      let reply = "";
      const terminal = createHeadlessTerminalEmulator({
        rows: 2,
        cols: 40,
        palette: resolveTerminalPalette(undefined),
        callbacks: {
          onWritePty: (data) => { reply += data; },
          onTitleChange: () => {},
          onCommandFinished: () => {},
          getColorScheme: () => "dark",
        },
      });
      await new Promise((resolve) => terminal.write(${JSON.stringify(EMOJI_ROW)} + "\\x1b[6n", resolve));
      process.stdout.write(String(Number(/;(\\d+)R/.exec(reply)[1]) - 1));
      terminal.dispose();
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
