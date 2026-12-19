import { EXTRA, MODE, PALETTE_SIZE } from "./abi.js";
import type { GhosttyRuntime } from "./runtime.js";

// The client owns the palette (its theme), so a replay carries only the entries the
// program itself changed. EXTRAS_ALL would dump all 256 of Ghostty's own defaults.
const REPLAY_EXTRAS = EXTRA.ALL & ~EXTRA.PALETTE;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface ReplayRequest {
  /** History lines to include above the screen; all of it when omitted. */
  readonly scrollbackLines?: number;
  /** Applies the owner's scrollback limits to the scratch terminal used for alternate-screen replay. */
  readonly configureScratch: (scratch: number) => void;
  /** Appended after the screen, e.g. the cursor shape, so the caller never copies the replay. */
  readonly suffix?: string;
}

/**
 * ANSI that rebuilds the terminal: screen, history, modes, cursor, hyperlinks and the
 * palette entries the program changed.
 */
export function formatReplay(
  runtime: GhosttyRuntime,
  terminal: number,
  request: ReplayRequest,
): Uint8Array {
  const parts: Uint8Array[] = [encoder.encode(formatMutatedPalette(runtime, terminal))];
  if (
    runtime.getEnum(terminal, runtime.abi.data.ACTIVE_SCREEN, "screen") ===
    runtime.abi.screen.ALTERNATE
  ) {
    // The formatter only sees the active screen. Rebuild the primary screen, and its
    // history, from a copy of the terminal, then let the live alternate screen follow.
    withPrimaryScreen(runtime, terminal, request.configureScratch, (primary) => {
      parts.push(formatScreen(runtime, primary, request.scrollbackLines));
    });
  }
  parts.push(formatScreen(runtime, terminal, request.scrollbackLines));
  if (request.suffix) {
    parts.push(encoder.encode(request.suffix));
  }
  return concat(parts);
}

/** History lines of the primary screen, also while the alternate screen is active. */
export function countPrimaryHistory(
  runtime: GhosttyRuntime,
  terminal: number,
  configureScratch: (scratch: number) => void,
): number {
  const { data } = runtime.abi;
  if (runtime.getEnum(terminal, data.ACTIVE_SCREEN, "screen") === runtime.abi.screen.PRIMARY) {
    return runtime.getU32(terminal, data.SCROLLBACK_ROWS, "scrollback rows");
  }
  return withPrimaryScreen(runtime, terminal, configureScratch, (primary) =>
    runtime.getU32(primary, data.SCROLLBACK_ROWS, "scrollback rows"),
  );
}

// A program enters the alternate screen with 47, 1047 or 1049, and only the matching
// reset clears that mode, so a replay that left through 1049l would still say 47 is set.
function leaveAlternateScreen(runtime: GhosttyRuntime, terminal: number): string {
  const entered = [MODE.ALT_SCREEN, MODE.ALT_SCREEN_CLEAR, MODE.ALT_SCREEN_SAVE_CURSOR].filter(
    (mode) => runtime.getMode(terminal, mode),
  );
  return entered.map((mode) => `\x1b[?${mode}l`).join("");
}

// The library reports only the active screen, so the primary screen behind an alternate
// one is read from a copy that has left the alternate screen. The live terminal is untouched.
function withPrimaryScreen<T>(
  runtime: GhosttyRuntime,
  terminal: number,
  configureScratch: (scratch: number) => void,
  body: (primary: number) => T,
): T {
  const scratch = runtime.cloneTerminal(terminal);
  try {
    configureScratch(scratch);
    runtime.write(scratch, leaveAlternateScreen(runtime, terminal));
    return body(scratch);
  } finally {
    runtime.freeTerminal(scratch);
  }
}

function formatScreen(
  runtime: GhosttyRuntime,
  terminal: number,
  scrollbackLines: number | undefined,
): Uint8Array {
  const { data } = runtime.abi;
  const totalRows = runtime.getU32(terminal, data.TOTAL_ROWS, "total rows");
  const rows = runtime.getU32(terminal, data.ROWS, "rows");
  const firstRow =
    scrollbackLines === undefined ? 0 : Math.max(0, totalRows - rows - scrollbackLines);
  return runtime.format(terminal, {
    format: runtime.abi.formatterFormat.VT,
    extras: REPLAY_EXTRAS,
    // Unwrapped rows are only valid to replay while the receiver auto-wraps.
    unwrap: runtime.getMode(terminal, MODE.WRAPAROUND),
    trim: false,
    selection: firstRow === 0 ? undefined : { firstRow, lastRow: totalRows - 1 },
  });
}

function formatMutatedPalette(runtime: GhosttyRuntime, terminal: number): string {
  const { data } = runtime.abi;
  const current = runtime.getPalette(terminal, data.COLOR_PALETTE);
  const original = runtime.getPalette(terminal, data.COLOR_PALETTE_DEFAULT);
  const hex = (value: number): string => value.toString(16).padStart(2, "0");
  let osc = "";
  for (let index = 0; index < PALETTE_SIZE; index++) {
    const at = index * 3;
    const changed =
      current[at] !== original[at] ||
      current[at + 1] !== original[at + 1] ||
      current[at + 2] !== original[at + 2];
    if (changed) {
      osc += `\x1b]4;${index};rgb:${hex(current[at])}/${hex(current[at + 1])}/${hex(current[at + 2])}\x1b\\`;
    }
  }
  return osc;
}

export interface PlainRequest {
  readonly firstRow?: number;
  readonly lastRow?: number;
  /** Join soft-wrapped rows into one logical line. */
  readonly unwrap: boolean;
  /** Strip the trailing spaces a program wrote at the end of each row. Defaults to true. */
  readonly trim?: boolean;
}

/** Plain text of the active screen and its history, one entry per line, trailing blanks trimmed. */
export function formatPlainLines(
  runtime: GhosttyRuntime,
  terminal: number,
  request: PlainRequest,
): string[] {
  const bytes = runtime.format(terminal, {
    format: runtime.abi.formatterFormat.PLAIN,
    unwrap: request.unwrap,
    trim: request.trim ?? true,
    selection:
      request.firstRow === undefined || request.lastRow === undefined
        ? undefined
        : { firstRow: request.firstRow, lastRow: request.lastRow },
  });
  return decoder.decode(bytes).split("\n");
}

function concat(parts: Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}
