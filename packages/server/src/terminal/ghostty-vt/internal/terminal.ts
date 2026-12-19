import { MODE } from "./abi.js";
import { CursorStyleTracker } from "./cursor-style.js";
import { formatPlainLines, formatReplay } from "./formatter.js";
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

export interface GhosttyVtCaptureOptions {
  /** First line, counted from the top of history. Negative values count from the end. */
  start?: number;
  /** Last line, inclusive. Negative values count from the end. */
  end?: number;
}

export interface GhosttyVtCapture {
  lines: string[];
  /** Lines in history plus the screen. */
  totalLines: number;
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
  // The primary screen's history, remembered because libghostty-vt reports none while
  // the alternate screen is active.
  private primaryHistoryLines = 0;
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
      let from = 0;
      for (const update of this.cursorStyle.find(data)) {
        runtime.write(handle, data.slice(from, update.end));
        this.cursorStyle.set(update.style);
        from = update.end;
      }
      runtime.write(handle, from === 0 ? data : data.slice(from));
      this.rememberPrimaryHistory();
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
      this.rememberPrimaryHistory();
    });
  }

  /**
   * Updates the reported colors. Returns the unsolicited color scheme report to write
   * to the PTY when the program enabled DEC mode 2031 and the scheme changed.
   */
  setPalette(palette: GhosttyVtPalette): { report?: string } {
    const previousScheme = this.palette.colorScheme;
    this.palette = palette;
    return this.read(() => {
      const { runtime, handle } = this.session;
      this.applyColors(runtime, handle);
      const reportsSchemeChanges = runtime.getMode(handle, MODE.REPORT_COLOR_SCHEME);
      if (reportsSchemeChanges && palette.colorScheme !== previousScheme) {
        return { report: `\x1b[?997;${palette.colorScheme === "dark" ? 1 : 2}n` };
      }
      return {};
    });
  }

  /** History lines on the primary screen, also while the alternate screen is active. */
  getRetainedHistoryLines(): number {
    return this.read(() => {
      this.rememberPrimaryHistory();
      return this.primaryHistoryLines;
    });
  }

  /** ANSI that rebuilds the screen, history, modes and cursor in a fresh terminal. */
  serializeReplay(options: GhosttyVtReplayOptions = {}): Uint8Array {
    return this.read(() => {
      const { runtime, handle } = this.session;
      const replay = formatReplay(runtime, handle, {
        scrollbackLines: options.scrollbackLines,
        configureScratch: (scratch) => this.configureScrollback(runtime, scratch),
      });
      const style = this.cursorStyle.style;
      if (style === undefined) {
        return replay;
      }
      const suffix = new TextEncoder().encode(`\x1b[${style} q`);
      const withStyle = new Uint8Array(replay.length + suffix.length);
      withStyle.set(replay);
      withStyle.set(suffix, replay.length);
      return withStyle;
    });
  }

  captureLines(options: GhosttyVtCaptureOptions = {}): GhosttyVtCapture {
    return this.read(() => {
      const { runtime, handle } = this.session;
      const totalLines = runtime.getU32(handle, runtime.abi.data.TOTAL_ROWS, "total rows");
      const first = resolveLineIndex(options.start, totalLines, "start");
      const last = resolveLineIndex(options.end, totalLines, "end");
      if (totalLines === 0 || first > last) {
        return { lines: [], totalLines };
      }
      const lines = formatPlainLines(runtime, handle, {
        firstRow: first,
        lastRow: last,
        unwrap: false,
      });
      // The formatter drops trailing blank rows; a capture keeps one entry per row.
      lines.length = last - first + 1;
      return { lines: Array.from(lines, (line) => line ?? ""), totalLines };
    });
  }

  /** The last `limit` logical (unwrapped) output lines, without leading or trailing blanks. */
  extractLastOutputLines(limit: number): string[] {
    return this.read(() => {
      const { runtime, handle } = this.session;
      const lines = formatPlainLines(runtime, handle, { unwrap: true });
      while (lines.length > 0 && lines[0].trim().length === 0) {
        lines.shift();
      }
      while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) {
        lines.pop();
      }
      return lines.slice(-limit);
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
    this.primaryHistoryLines = 0;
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

  private rememberPrimaryHistory(): void {
    const { runtime, handle } = this.session;
    const { data, screen } = runtime.abi;
    if (runtime.getEnum(handle, data.ACTIVE_SCREEN, "screen") === screen.PRIMARY) {
      this.primaryHistoryLines = runtime.getU32(handle, data.SCROLLBACK_ROWS, "scrollback rows");
    }
  }

  // ---- callbacks from libghostty-vt -------------------------------------------

  private createHandlers(): GhosttyCallbackHandlers {
    return {
      writePty: (data, length) => {
        this.options.callbacks.onWritePty(this.session.runtime.readString(data, length));
      },
      titleChanged: () => {
        const { runtime, handle } = this.session;
        this.options.callbacks.onTitleChange(
          runtime.getString(handle, runtime.abi.data.TITLE, "title"),
        );
      },
      unknownSequence: (sequence) => {
        const { runtime } = this.session;
        const layout = runtime.abi.layout.unknownSequence;
        const view = runtime.view;
        if (view.getUint32(sequence + layout.tag, true) !== runtime.abi.unknownSequenceTagOsc) {
          return;
        }
        if (view.getUint8(sequence + layout.oscTruncated) !== 0) {
          return;
        }
        this.options.callbacks.onUnknownOsc(
          runtime.readString(
            view.getUint32(sequence + layout.oscContentPtr, true),
            view.getUint32(sequence + layout.oscContentLen, true),
          ),
        );
      },
      deviceAttributes: (out) => {
        const { runtime } = this.session;
        const layout = runtime.abi.layout.deviceAttributes;
        const view = runtime.view;
        // Report VT220 with Sixel (4) and the DEC extension set (22): `CSI ? 62 ; 4 ; 22 c`.
        view.setUint16(out + layout.conformanceLevel, DA1_CONFORMANCE_LEVEL, true);
        DA1_FEATURES.forEach((feature, index) => {
          view.setUint16(out + layout.features + index * 2, feature, true);
        });
        view.setUint32(out + layout.numFeatures, DA1_FEATURES.length, true);
        view.setUint16(out + layout.secondaryDeviceType, DA2_DEVICE_TYPE_VT220, true);
        return true;
      },
      colorScheme: (out) => {
        const { runtime } = this.session;
        const { colorScheme } = runtime.abi;
        runtime.view.setUint32(
          out,
          this.palette.colorScheme === "dark" ? colorScheme.DARK : colorScheme.LIGHT,
          true,
        );
        return true;
      },
      reset: () => {
        this.cursorStyle.set(undefined);
      },
    };
  }
}

function resolveLineIndex(
  line: number | undefined,
  totalLines: number,
  fallback: "start" | "end",
): number {
  if (totalLines === 0) {
    return fallback === "start" ? 0 : -1;
  }
  if (line === undefined) {
    return fallback === "start" ? 0 : totalLines - 1;
  }
  const resolved = line < 0 ? totalLines + line : line;
  return Math.min(Math.max(resolved, 0), totalLines - 1);
}
