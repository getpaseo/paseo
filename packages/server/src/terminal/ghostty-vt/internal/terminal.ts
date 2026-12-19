import { MODE } from "./abi.js";
import { CursorStyleTracker } from "./cursor-style.js";
import { countPrimaryHistory, formatPlainLines, formatReplay } from "./formatter.js";
import {
  GhosttyRuntime,
  type GhosttyCallbackHandlers,
  type GhosttyCompiledModules,
} from "./runtime.js";

export interface GhosttyVtRgb {
  readonly red: number;
  readonly green: number;
  readonly blue: number;
}

/** Colors the terminal reports to programs: OSC 10/11/12 and the DSR ?996n color scheme. */
export interface GhosttyVtPalette {
  readonly foreground: GhosttyVtRgb;
  readonly background: GhosttyVtRgb;
  readonly cursor: GhosttyVtRgb;
  readonly colorScheme: "dark" | "light";
}

export interface GhosttyVtCallbacks {
  /** Replies to terminal queries (DA1, DSR, DECRQM, OSC 10/11/12, Kitty `CSI ? u`, ...). */
  onWritePty(data: string): void;
  /** OSC 0 / OSC 2. */
  onTitleChange(title: string): void;
  /** An OSC libghostty-vt does not implement, as the bytes between `ESC ]` and the terminator. */
  onUnknownOsc(content: string): void;
  /**
   * The terminal's WASM instance trapped and was replaced with an empty terminal of the
   * same size and options. The bytes being written when it trapped are lost.
   */
  onRecovered?(error: WebAssembly.RuntimeError): void;
}

export interface GhosttyVtTerminalOptions {
  rows: number;
  cols: number;
  /** Defaults to 10_000. */
  scrollbackLines?: number;
  /** Byte cap on retained history. Upstream defaults to ~10 KB, so this defaults to 16 MiB. */
  scrollbackMaxBytes?: number;
  /** Whether growing the screen reveals history. False for Windows ConPTY. Defaults to true. */
  resizePullScrollback?: boolean;
  palette: GhosttyVtPalette;
  callbacks: GhosttyVtCallbacks;
}

export interface GhosttyVtReplayOptions {
  /** History lines to include above the screen; all retained history when omitted. */
  scrollbackLines?: number;
}

export interface GhosttyVtPlainRange {
  /** First row, counted from the top of history (row 0). */
  startRow: number;
  /** Last row, inclusive. */
  endRow: number;
  /** Join soft-wrapped rows into one line. Defaults to false. */
  unwrap?: boolean;
  /** Strip the trailing spaces a program wrote at the end of each row. Defaults to true. */
  trim?: boolean;
}

const DEFAULT_SCROLLBACK_LINES = 10_000;
const DEFAULT_SCROLLBACK_MAX_BYTES = 16 * 1024 * 1024;
const UNKNOWN_OSC_MAX_BYTES = 2048;
const DA1_CONFORMANCE_LEVEL = 62;
const DA1_FEATURES = [4, 22] as const;
const DA2_DEVICE_TYPE_VT220 = 1;

interface Session {
  readonly runtime: GhosttyRuntime;
  readonly handle: number;
}

/**
 * A VT terminal backed by its own libghostty-vt WebAssembly instance. Parsing is
 * synchronous: once `write` returns, the screen reflects the bytes.
 */
export class GhosttyVtTerminal {
  private session: Session;
  private cols: number;
  private rows: number;
  private palette: GhosttyVtPalette;
  private readonly cursorStyle = new CursorStyleTracker();
  private disposed = false;
  private readonly handlers: GhosttyCallbackHandlers;

  constructor(
    private readonly modules: GhosttyCompiledModules,
    private readonly options: GhosttyVtTerminalOptions,
  ) {
    this.cols = options.cols;
    this.rows = options.rows;
    this.palette = options.palette;
    this.handlers = this.createHandlers();
    this.session = this.createSession();
  }

  getSize(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  /** Feeds PTY output to the terminal. */
  write(data: string): void {
    if (this.disposed) {
      return;
    }
    this.mutate(() => {
      const { runtime, handle } = this.session;
      // One call: a callback error surfaces after every byte, on both sides of a cursor
      // shape change, has been parsed.
      runtime.call(() => {
        let from = 0;
        for (const update of this.cursorStyle.find(data)) {
          runtime.write(handle, data.slice(from, update.end));
          this.cursorStyle.set(update.style);
          from = update.end;
        }
        runtime.write(handle, from === 0 ? data : data.slice(from));
      });
    });
  }

  resize(cols: number, rows: number): void {
    if (this.disposed) {
      return;
    }
    this.mutate(() => {
      this.session.runtime.resizeTerminal(this.session.handle, cols, rows);
      this.cols = cols;
      this.rows = rows;
    });
  }

  /**
   * Sets the default foreground, background and cursor colors that OSC 10/11/12 queries
   * report, and the color scheme that DSR `CSI ? 996 n` and DEC mode 2031 report.
   */
  setDefaultColors(palette: GhosttyVtPalette): void {
    this.palette = palette;
    this.read(() => {
      this.applyColors(this.session.runtime, this.session.handle);
    });
  }

  /** Whether the program asked to be told when the color scheme changes (DEC mode 2031). */
  isColorSchemeReportingEnabled(): boolean {
    return this.read(() =>
      this.session.runtime.getMode(this.session.handle, MODE.REPORT_COLOR_SCHEME),
    );
  }

  /** History lines on the primary screen, also while the alternate screen is active. */
  getRetainedHistoryLines(): number {
    return this.read(() => {
      const { runtime, handle } = this.session;
      return countPrimaryHistory(runtime, handle, (scratch) =>
        this.configureScrollback(runtime, scratch),
      );
    });
  }

  /** ANSI that rebuilds the screen, history, modes and cursor in a fresh terminal. */
  serializeReplay(options: GhosttyVtReplayOptions = {}): Uint8Array {
    return this.read(() => {
      const { runtime, handle } = this.session;
      const style = this.cursorStyle.style;
      return formatReplay(runtime, handle, {
        scrollbackLines: options.scrollbackLines,
        configureScratch: (scratch) => this.configureScrollback(runtime, scratch),
        suffix: style === undefined ? undefined : `\x1b[${style} q`,
      });
    });
  }

  /** Rows in history plus the screen. */
  getTotalRows(): number {
    return this.read(() => {
      const { runtime, handle } = this.session;
      return runtime.getU32(handle, runtime.abi.data.TOTAL_ROWS, "total rows");
    });
  }

  /**
   * Plain text of rows `startRow` to `endRow` (0-based, inclusive), one entry per line.
   * Trailing blank rows are always omitted, so there can be fewer entries than rows.
   */
  formatPlainRange(range: GhosttyVtPlainRange): string[] {
    return this.read(() => {
      const { runtime, handle } = this.session;
      const totalRows = runtime.getU32(handle, runtime.abi.data.TOTAL_ROWS, "total rows");
      const { startRow, endRow } = range;
      if (
        !Number.isInteger(startRow) ||
        !Number.isInteger(endRow) ||
        startRow < 0 ||
        endRow >= totalRows ||
        startRow > endRow
      ) {
        throw new RangeError(`rows ${startRow}..${endRow} are outside 0..${totalRows - 1}`);
      }
      return formatPlainLines(runtime, handle, {
        firstRow: startRow,
        lastRow: endRow,
        unwrap: range.unwrap ?? false,
        trim: range.trim ?? true,
      });
    });
  }

  /** True if any line of the active screen or its history contains non-whitespace text. */
  hasOutput(): boolean {
    return this.read(() => {
      const { runtime, handle } = this.session;
      return formatPlainLines(runtime, handle, { unwrap: false }).some(
        (line) => line.trim().length > 0,
      );
    });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.session.runtime.freeTerminal(this.session.handle);
    // Dropping the runtime releases its whole linear memory to the garbage collector.
  }

  // ---- traps -----------------------------------------------------------------

  // A WebAssembly.RuntimeError means libghostty-vt trapped (for example an upstream
  // panic). The instance cannot be trusted afterwards, but it is private to this
  // terminal: replace it and keep the process, and every other terminal, running.
  private mutate(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) {
        throw error;
      }
      this.recover(error);
    }
  }

  private read<T>(operation: () => T): T {
    this.assertLive();
    try {
      return operation();
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        this.recover(error);
      }
      throw error;
    }
  }

  private recover(error: WebAssembly.RuntimeError): void {
    this.session = this.createSession();
    this.cursorStyle.set(undefined);
    this.options.callbacks.onRecovered?.(error);
  }

  private assertLive(): void {
    if (this.disposed) {
      throw new Error("GhosttyVtTerminal is disposed");
    }
  }

  // ---- session ---------------------------------------------------------------

  private createSession(): Session {
    const runtime = new GhosttyRuntime(this.modules, this.handlers);
    const handle = runtime.createTerminal(this.cols, this.rows);
    const { option } = runtime.abi;
    this.configureScrollback(runtime, handle);
    // The official WASM build compiles Kitty graphics out (setting the image storage
    // limit returns UNSUPPORTED), so images are never stored and cost no memory.
    runtime.setBoolOption(
      handle,
      option.RESIZE_PULL_SCROLLBACK,
      this.options.resizePullScrollback ?? true,
      "resize pull scrollback",
    );
    // Grapheme clustering is a reset default so RIS keeps it.
    runtime.setModeDefault(handle, MODE.GRAPHEME_CLUSTER, true);
    this.applyColors(runtime, handle);
    runtime.setU32Option(
      handle,
      option.UNKNOWN_MAX_BYTES,
      UNKNOWN_OSC_MAX_BYTES,
      "unknown max bytes",
    );
    runtime.setCallback(handle, option.WRITE_PTY, "write_pty", "write_pty");
    runtime.setCallback(handle, option.TITLE_CHANGED, "title_changed", "title_changed");
    runtime.setCallback(handle, option.UNKNOWN_SEQUENCE, "unknown_sequence", "unknown_sequence");
    runtime.setCallback(handle, option.DEVICE_ATTRIBUTES, "device_attributes", "device_attributes");
    runtime.setCallback(handle, option.COLOR_SCHEME, "color_scheme", "color_scheme");
    runtime.setCallback(handle, option.RESET, "reset", "reset");
    return { runtime, handle };
  }

  private configureScrollback(runtime: GhosttyRuntime, handle: number): void {
    const { option } = runtime.abi;
    runtime.setU32Option(
      handle,
      option.SCROLLBACK_MAX_LINES,
      this.options.scrollbackLines ?? DEFAULT_SCROLLBACK_LINES,
      "scrollback max lines",
    );
    runtime.setU32Option(
      handle,
      option.SCROLLBACK_MAX_BYTES,
      this.options.scrollbackMaxBytes ?? DEFAULT_SCROLLBACK_MAX_BYTES,
      "scrollback max bytes",
    );
  }

  private applyColors(runtime: GhosttyRuntime, handle: number): void {
    const { option } = runtime.abi;
    runtime.setRgbOption(handle, option.COLOR_FOREGROUND, this.palette.foreground, "foreground");
    runtime.setRgbOption(handle, option.COLOR_BACKGROUND, this.palette.background, "background");
    runtime.setRgbOption(handle, option.COLOR_CURSOR, this.palette.cursor, "cursor color");
  }

  // ---- callbacks from libghostty-vt -------------------------------------------

  private createHandlers(): GhosttyCallbackHandlers {
    return {
      writePty: (data) => {
        this.options.callbacks.onWritePty(data);
      },
      titleChanged: () => {
        const { runtime, handle } = this.session;
        this.options.callbacks.onTitleChange(
          runtime.getString(handle, runtime.abi.data.TITLE, "title"),
        );
      },
      unknownOsc: (content) => {
        this.options.callbacks.onUnknownOsc(content);
      },
      // VT220 with Sixel (4) and the DEC extension set (22): `CSI ? 62 ; 4 ; 22 c`.
      deviceAttributes: () => ({
        conformanceLevel: DA1_CONFORMANCE_LEVEL,
        features: DA1_FEATURES,
        secondaryDeviceType: DA2_DEVICE_TYPE_VT220,
      }),
      colorScheme: () => this.palette.colorScheme,
      reset: () => {
        this.cursorStyle.set(undefined);
      },
    };
  }
}
