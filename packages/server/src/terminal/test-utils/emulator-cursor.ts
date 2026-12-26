import { createHeadlessTerminalEmulator, type TerminalVtEngine } from "../headless-terminal.js";
import { resolveTerminalPalette } from "../terminal-palette.js";

/** Column the emulator's cursor reaches after `text`, read from its DSR 6 reply. */
export async function cursorColAfter(text: string, engine?: TerminalVtEngine): Promise<number> {
  const replies: string[] = [];
  const terminal = await createHeadlessTerminalEmulator({
    rows: 2,
    cols: 40,
    palette: resolveTerminalPalette(undefined),
    ...(engine ? { engine } : {}),
    callbacks: {
      onWritePty: (data) => replies.push(data),
      onTitleChange: () => {},
      onCommandFinished: () => {},
    },
  });
  try {
    await new Promise<void>((resolve) => terminal.write(`${text}\x1b[6n`, resolve));
    // Reply is ESC [ row ; col R.
    return Number(replies.join("").split(";")[1]?.replace("R", "")) - 1;
  } finally {
    terminal.dispose();
  }
}
