import { PALETTE_SIZE, readAbi, type GhosttyAbi } from "./abi.js";

type WasmFn = (...args: number[]) => number;

const REQUIRED_FUNCTIONS = [
  "ghostty_version",
  "ghostty_type_json",
  "ghostty_wasm_alloc",
  "ghostty_wasm_free",
  "ghostty_wasm_alloc_opaque",
  "ghostty_wasm_free_opaque",
  "ghostty_wasm_take_opaque",
  "ghostty_free",
  "ghostty_terminal_new",
  "ghostty_terminal_free",
  "ghostty_terminal_resize",
  "ghostty_terminal_set",
  "ghostty_terminal_get",
  "ghostty_terminal_vt_write",
  "ghostty_terminal_grid_ref",
  "ghostty_formatter_terminal_new",
  "ghostty_formatter_set",
  "ghostty_formatter_format_alloc",
  "ghostty_formatter_free",
  "ghostty_snapshot_encode_alloc",
  "ghostty_snapshot_decoder_new_buf",
  "ghostty_snapshot_decoder_decode",
  "ghostty_snapshot_decoder_free",
] as const;

type GhosttyFunctions = Record<(typeof REQUIRED_FUNCTIONS)[number], WasmFn>;

export interface GhosttyCompiledModules {
  readonly vt: WebAssembly.Module;
  readonly callbacks: WebAssembly.Module;
  readonly abi: GhosttyAbi;
}

/** Limits on the history every terminal this runtime creates or clones retains. */
export interface GhosttyScrollbackLimits {
  readonly lines: number;
  readonly maxBytes: number;
}

// The callbacks the runtime binds, and the terminal option that carries each. The binary
// supplies their order, so this is the only list of names.
const CALLBACK_OPTION = {
  write_pty: "WRITE_PTY",
  title_changed: "TITLE_CHANGED",
  unknown_sequence: "UNKNOWN_SEQUENCE",
  device_attributes: "DEVICE_ATTRIBUTES",
  color_scheme: "COLOR_SCHEME",
  reset: "RESET",
  program_status: "PROGRAM_STATUS",
} as const satisfies Record<string, keyof GhosttyAbi["option"]>;

export type CallbackName = keyof typeof CALLBACK_OPTION;

const CALLBACK_NAMES = Object.keys(CALLBACK_OPTION) as CallbackName[];

function isCallbackName(name: string): name is CallbackName {
  return Object.hasOwn(CALLBACK_OPTION, name);
}

export interface DeviceAttributesReply {
  conformanceLevel: number;
  features: readonly number[];
  secondaryDeviceType: number;
}

export type GhosttyProgramStatusState = "idle" | "working" | "done" | "blocked" | "error" | "clear";

export type GhosttyProgramStatusKind = "permission" | "question" | "auth";

export interface GhosttyProgramStatus {
  readonly state: GhosttyProgramStatusState;
  readonly kind: GhosttyProgramStatusKind | null;
  readonly progress: number | null;
  readonly id: string;
  readonly app: string;
  readonly title: string;
  readonly message: string;
}

/** What libghostty-vt asks its host for, with the C structs already decoded. */
export interface GhosttyCallbackHandlers {
  writePty(data: string): void;
  titleChanged(): void;
  /** An OSC the parser does not know, such as OSC 633; never called for truncated ones. */
  unknownOsc(content: string): void;
  deviceAttributes(): DeviceAttributesReply;
  colorScheme(): "light" | "dark" | undefined;
  reset(): void;
  programStatus(status: GhosttyProgramStatus): void;
}

const CHUNK_BYTES = 64 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bindFunctions(exports: WebAssembly.Exports): GhosttyFunctions {
  const bound: Partial<GhosttyFunctions> = {};
  for (const name of REQUIRED_FUNCTIONS) {
    const candidate = exports[name];
    if (typeof candidate !== "function") {
      throw new Error(`libghostty-vt does not export ${name}`);
    }
    bound[name] = candidate as WasmFn;
  }
  return bound as GhosttyFunctions;
}

function listCallbacks(module: WebAssembly.Module): CallbackName[] {
  const names = WebAssembly.Module.exports(module)
    .filter((entry) => entry.kind === "function")
    .map((entry) => entry.name);
  const known = names.filter(isCallbackName);
  const missing = CALLBACK_NAMES.filter((name) => !known.includes(name));
  if (known.length !== names.length || missing.length > 0) {
    throw new Error(
      `ghostty-callbacks.wasm exports [${names.join(", ")}], expected [${CALLBACK_NAMES.join(", ")}]`,
    );
  }
  return known;
}

function readCString(bytes: Uint8Array, pointer: number): string {
  let end = pointer;
  while (bytes[end] !== 0) {
    end += 1;
  }
  return decoder.decode(bytes.subarray(pointer, end));
}

/** Reads the ABI description once per compiled module. */
export function describeGhosttyModule(vt: WebAssembly.Module): GhosttyAbi {
  const instance = new WebAssembly.Instance(vt, {});
  const functions = bindFunctions(instance.exports);
  const memory = instance.exports.memory as WebAssembly.Memory;
  // A call into the library can grow its memory, which detaches earlier views of it.
  const version = readCString(new Uint8Array(memory.buffer), functions.ghostty_version() >>> 0);
  const typeJsonPointer = functions.ghostty_type_json() >>> 0;
  const json = JSON.parse(readCString(new Uint8Array(memory.buffer), typeJsonPointer)) as {
    library_version?: string;
  };
  if (json.library_version !== version) {
    throw new Error(
      `libghostty-vt reports version ${version} but type JSON ${json.library_version}`,
    );
  }
  return readAbi(json);
}

/**
 * One WebAssembly instance of libghostty-vt with its own linear memory, plus the
 * helpers to call its C ABI. Each terminal owns one, so closing the terminal returns
 * all of its memory to the OS and a trap can only affect that terminal.
 *
 * Memory views are re-read on every access: WebAssembly.Memory.grow detaches the
 * old ArrayBuffer, so a view must never be held across a call into the library.
 */
export class GhosttyRuntime {
  readonly abi: GhosttyAbi;
  private readonly fn: GhosttyFunctions;
  private readonly memory: WebAssembly.Memory;
  private bytesView: Uint8Array;
  private dataView: DataView;
  private chunkPointer = 0;
  private readonly callbackIndex: Record<CallbackName, number>;
  // Position of each callback in the callbacks module's export section. The generator
  // (scripts/build-callbacks-wasm.mjs) numbers its forwarding functions in that order,
  // so the binary is the one definition of the kind numbers.
  private readonly callbackKinds: readonly CallbackName[];
  private pendingCallbackError: unknown;
  private callDepth = 0;
  private readonly scrollback: GhosttyScrollbackLimits;

  constructor(
    compiled: GhosttyCompiledModules,
    handlers: GhosttyCallbackHandlers,
    scrollback: GhosttyScrollbackLimits,
  ) {
    this.scrollback = scrollback;
    this.abi = compiled.abi;
    const instance = new WebAssembly.Instance(compiled.vt, {});
    this.fn = bindFunctions(instance.exports);
    this.memory = instance.exports.memory as WebAssembly.Memory;
    this.bytesView = new Uint8Array(this.memory.buffer);
    this.dataView = new DataView(this.memory.buffer);
    this.callbackKinds = listCallbacks(compiled.callbacks);
    this.callbackIndex = this.installCallbacks(instance, compiled.callbacks, handlers);
  }

  // Callback function pointers are indices into __indirect_function_table. Grow it
  // without an init value (table.grow(n, fn) traps on WebKit) and set entries after.
  private installCallbacks(
    vt: WebAssembly.Instance,
    callbacksModule: WebAssembly.Module,
    handlers: GhosttyCallbackHandlers,
  ): Record<CallbackName, number> {
    const callbacks = new WebAssembly.Instance(callbacksModule, {
      env: { cb: (kind: number, a: number, b: number) => this.dispatch(handlers, kind, a, b) },
    });
    const table = vt.exports.__indirect_function_table as WebAssembly.Table;
    const first = table.length;
    table.grow(this.callbackKinds.length);
    const index = {} as Record<CallbackName, number>;
    this.callbackKinds.forEach((name, offset) => {
      table.set(first + offset, callbacks.exports[name]);
      index[name] = first + offset;
    });
    return index;
  }

  // A JS exception unwinding through WASM frames leaves libghostty-vt half way
  // through an operation. Hold ordinary errors until the call returns; a
  // WebAssembly.RuntimeError is a real trap and propagates immediately.
  private dispatch(handlers: GhosttyCallbackHandlers, kind: number, a: number, b: number): number {
    try {
      switch (this.callbackKinds[kind]) {
        case "write_pty":
          handlers.writePty(this.readString(a, b));
          return 0;
        case "title_changed":
          handlers.titleChanged();
          return 0;
        case "unknown_sequence":
          this.decodeUnknownSequence(handlers, a);
          return 0;
        case "device_attributes":
          this.encodeDeviceAttributes(a, handlers.deviceAttributes());
          return 1;
        case "color_scheme": {
          const scheme = handlers.colorScheme();
          if (scheme === undefined) {
            return 0;
          }
          this.view.setUint32(
            a,
            scheme === "dark" ? this.abi.colorScheme.DARK : this.abi.colorScheme.LIGHT,
            true,
          );
          return 1;
        }
        case "reset":
          handlers.reset();
          return 0;
        case "program_status":
          this.decodeProgramStatus(handlers, a);
          return 0;
        default:
          return 0;
      }
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        throw error;
      }
      this.pendingCallbackError ??= error;
      return 0;
    }
  }

  private decodeUnknownSequence(handlers: GhosttyCallbackHandlers, sequence: number): void {
    const layout = this.abi.layout.unknownSequence;
    const view = this.view;
    if (view.getUint32(sequence + layout.tag, true) !== this.abi.unknownSequenceTagOsc) {
      return;
    }
    if (view.getUint8(sequence + layout.oscTruncated) !== 0) {
      return;
    }
    handlers.unknownOsc(
      this.readString(
        view.getUint32(sequence + layout.oscContentPtr, true),
        view.getUint32(sequence + layout.oscContentLen, true),
      ),
    );
  }

  private decodeProgramStatus(handlers: GhosttyCallbackHandlers, statusPtr: number): void {
    const layout = this.abi.layout.programStatus;
    const states = this.abi.programStatusState;
    const kinds = this.abi.programStatusKind;
    const view = this.view;

    const rawState = view.getInt32(statusPtr + layout.state, true);
    let state: GhosttyProgramStatusState;
    switch (rawState) {
      case states.IDLE:
        state = "idle";
        break;
      case states.WORKING:
        state = "working";
        break;
      case states.DONE:
        state = "done";
        break;
      case states.BLOCKED:
        state = "blocked";
        break;
      case states.ERROR:
        state = "error";
        break;
      case states.CLEAR:
        state = "clear";
        break;
      default:
        return;
    }

    const rawKind = view.getInt32(statusPtr + layout.kind, true);
    let kind: GhosttyProgramStatusKind | null = null;
    switch (rawKind) {
      case kinds.PERMISSION:
        kind = "permission";
        break;
      case kinds.QUESTION:
        kind = "question";
        break;
      case kinds.AUTH:
        kind = "auth";
        break;
      default:
        kind = null;
        break;
    }

    const rawProgress = view.getInt8(statusPtr + layout.progress);
    const readField = (field: { ptr: number; len: number }): string =>
      this.readString(
        view.getUint32(statusPtr + field.ptr, true),
        view.getUint32(statusPtr + field.len, true),
      );

    handlers.programStatus({
      state,
      kind,
      progress: rawProgress < 0 ? null : rawProgress,
      id: readField(layout.id),
      app: readField(layout.app),
      title: readField(layout.title),
      message: readField(layout.message),
    });
  }

  private encodeDeviceAttributes(out: number, reply: DeviceAttributesReply): void {
    const layout = this.abi.layout.deviceAttributes;
    const view = this.view;
    view.setUint16(out + layout.conformanceLevel, reply.conformanceLevel, true);
    reply.features.forEach((feature, index) => {
      view.setUint16(out + layout.features + index * 2, feature, true);
    });
    view.setUint32(out + layout.numFeatures, reply.features.length, true);
    view.setUint16(out + layout.secondaryDeviceType, reply.secondaryDeviceType, true);
  }

  /**
   * Runs calls into the library, then rethrows the first error a callback raised. Calls
   * nest: the error surfaces once the outermost call returns, so a callback that throws
   * never discards the rest of the bytes being written.
   */
  call<T>(operation: () => T): T {
    this.callDepth += 1;
    let result: T;
    try {
      result = operation();
    } finally {
      this.callDepth -= 1;
    }
    if (this.callDepth === 0 && this.pendingCallbackError !== undefined) {
      const error = this.pendingCallbackError;
      this.pendingCallbackError = undefined;
      throw error;
    }
    return result;
  }

  // ---- memory ----------------------------------------------------------------

  get bytes(): Uint8Array {
    if (this.bytesView.byteLength === 0) {
      this.bytesView = new Uint8Array(this.memory.buffer);
      this.dataView = new DataView(this.memory.buffer);
    }
    return this.bytesView;
  }

  get view(): DataView {
    // Reading `bytes` refreshes both views after a memory.grow.
    void this.bytes;
    return this.dataView;
  }

  alloc(size: number): number {
    const pointer = this.fn.ghostty_wasm_alloc(size) >>> 0;
    if (pointer === 0) {
      throw new Error(`libghostty-vt could not allocate ${size} bytes`);
    }
    this.bytes.fill(0, pointer, pointer + size);
    return pointer;
  }

  free(pointer: number, size: number): void {
    this.fn.ghostty_wasm_free(pointer, size);
  }

  /** Runs `body` with a zeroed buffer of `size` bytes that is freed afterwards. */
  withBuffer<T>(size: number, body: (pointer: number) => T): T {
    const pointer = this.alloc(size);
    try {
      return body(pointer);
    } finally {
      this.free(pointer, size);
    }
  }

  readString(pointer: number, length: number): string {
    return decoder.decode(this.bytes.subarray(pointer, pointer + length));
  }

  // ---- results ---------------------------------------------------------------

  private check(result: number, what: string): void {
    if (result !== 0) {
      throw new Error(`libghostty-vt ${what} failed with result ${result}`);
    }
  }

  // ---- terminal --------------------------------------------------------------

  /** Reads a handle libghostty-vt wrote through an opaque out-pointer. */
  private takeHandle(create: (slot: number) => number, what: string): number {
    const slot = this.fn.ghostty_wasm_alloc_opaque();
    try {
      this.check(create(slot), what);
      return this.fn.ghostty_wasm_take_opaque(slot) >>> 0;
    } finally {
      this.fn.ghostty_wasm_free_opaque(slot);
    }
  }

  /** A terminal with this runtime's scrollback limits whose callbacks call the handlers. */
  createTerminal(cols: number, rows: number): number {
    const terminal = this.takeHandle(
      (slot) => this.fn.ghostty_terminal_new(0, slot, cols, rows),
      "terminal_new",
    );
    this.applyScrollbackLimits(terminal);
    for (const name of CALLBACK_NAMES) {
      this.setOption(
        terminal,
        this.abi.option[CALLBACK_OPTION[name]],
        this.callbackIndex[name],
        name,
      );
    }
    return terminal;
  }

  private applyScrollbackLimits(terminal: number): void {
    const { option } = this.abi;
    this.setU32Option(
      terminal,
      option.SCROLLBACK_MAX_LINES,
      this.scrollback.lines,
      "scrollback max lines",
    );
    this.setU32Option(
      terminal,
      option.SCROLLBACK_MAX_BYTES,
      this.scrollback.maxBytes,
      "scrollback max bytes",
    );
  }

  freeTerminal(terminal: number): void {
    this.fn.ghostty_terminal_free(terminal);
  }

  resizeTerminal(terminal: number, cols: number, rows: number): void {
    this.call(() =>
      this.check(this.fn.ghostty_terminal_resize(terminal, cols, rows, 0, 0), "resize"),
    );
  }

  /** Parses `text` as UTF-8 VT bytes in bounded chunks so linear memory never balloons. */
  write(terminal: number, text: string): void {
    if (this.chunkPointer === 0) {
      this.chunkPointer = this.alloc(CHUNK_BYTES);
    }
    let offset = 0;
    while (offset < text.length) {
      const source = offset === 0 ? text : text.substring(offset);
      const target = this.bytes.subarray(this.chunkPointer, this.chunkPointer + CHUNK_BYTES);
      const { read, written } = encoder.encodeInto(source, target);
      offset += read;
      this.call(() => this.fn.ghostty_terminal_vt_write(terminal, this.chunkPointer, written));
    }
  }

  // ---- options and data ------------------------------------------------------

  private setOption(terminal: number, option: number, value: number, what: string): void {
    this.check(this.fn.ghostty_terminal_set(terminal, option, value), `set ${what}`);
  }

  private setBoolOption(terminal: number, option: number, value: boolean, what: string): void {
    this.withBuffer(4, (pointer) => {
      this.view.setUint8(pointer, value ? 1 : 0);
      this.setOption(terminal, option, pointer, what);
    });
  }

  private setU32Option(terminal: number, option: number, value: number, what: string): void {
    this.withBuffer(4, (pointer) => {
      this.view.setUint32(pointer, value, true);
      this.setOption(terminal, option, pointer, what);
    });
  }

  private setRgbOption(
    terminal: number,
    option: number,
    color: { red: number; green: number; blue: number },
    what: string,
  ): void {
    const { rgb } = this.abi.layout;
    this.withBuffer(rgb.size, (pointer) => {
      this.view.setUint8(pointer + rgb.red, color.red);
      this.view.setUint8(pointer + rgb.green, color.green);
      this.view.setUint8(pointer + rgb.blue, color.blue);
      this.setOption(terminal, option, pointer, what);
    });
  }

  setModeDefault(terminal: number, mode: number, value: boolean): void {
    const { modeConfig } = this.abi.layout;
    this.withBuffer(modeConfig.size, (pointer) => {
      this.view.setUint16(pointer + modeConfig.mode, mode, true);
      this.view.setUint8(pointer + modeConfig.value, value ? 1 : 0);
      this.setOption(terminal, this.abi.option.MODE_DEFAULT, pointer, `mode ${mode}`);
    });
  }

  private get(terminal: number, data: number, out: number, what: string): void {
    this.check(this.fn.ghostty_terminal_get(terminal, data, out), `get ${what}`);
  }

  private getU32(terminal: number, data: number, what: string): number {
    return this.withBuffer(4, (pointer) => {
      this.get(terminal, data, pointer, what);
      return this.view.getUint32(pointer, true);
    });
  }

  private getEnum(terminal: number, data: number, what: string): number {
    return this.getU32(terminal, data, what);
  }

  getTotalRows(terminal: number): number {
    return this.getU32(terminal, this.abi.data.TOTAL_ROWS, "total rows");
  }

  getRows(terminal: number): number {
    return this.getU32(terminal, this.abi.data.ROWS, "rows");
  }

  getScrollbackRows(terminal: number): number {
    return this.getU32(terminal, this.abi.data.SCROLLBACK_ROWS, "scrollback rows");
  }

  isAlternateScreenActive(terminal: number): boolean {
    return (
      this.getEnum(terminal, this.abi.data.ACTIVE_SCREEN, "screen") === this.abi.screen.ALTERNATE
    );
  }

  setResizePullScrollback(terminal: number, enabled: boolean): void {
    this.setBoolOption(
      terminal,
      this.abi.option.RESIZE_PULL_SCROLLBACK,
      enabled,
      "resize pull scrollback",
    );
  }

  setUnknownOscMaxBytes(terminal: number, bytes: number): void {
    this.setU32Option(terminal, this.abi.option.UNKNOWN_MAX_BYTES, bytes, "unknown max bytes");
  }

  setDefaultColors(
    terminal: number,
    colors: {
      foreground: { red: number; green: number; blue: number };
      background: { red: number; green: number; blue: number };
      cursor: { red: number; green: number; blue: number };
    },
  ): void {
    const { option } = this.abi;
    this.setRgbOption(terminal, option.COLOR_FOREGROUND, colors.foreground, "foreground");
    this.setRgbOption(terminal, option.COLOR_BACKGROUND, colors.background, "background");
    this.setRgbOption(terminal, option.COLOR_CURSOR, colors.cursor, "cursor color");
  }

  getMode(terminal: number, mode: number): boolean {
    const { modeConfig } = this.abi.layout;
    return this.withBuffer(modeConfig.size, (pointer) => {
      this.view.setUint16(pointer + modeConfig.mode, mode, true);
      this.get(terminal, this.abi.data.MODE, pointer, `mode ${mode}`);
      return this.view.getUint8(pointer + modeConfig.value) !== 0;
    });
  }

  private getString(terminal: number, data: number, what: string): string {
    return this.withBuffer(8, (pointer) => {
      this.get(terminal, data, pointer, what);
      const view = this.view;
      return this.readString(view.getUint32(pointer, true), view.getUint32(pointer + 4, true));
    });
  }

  getTitle(terminal: number): string {
    return this.getString(terminal, this.abi.data.TITLE, "title");
  }

  /** The 256 palette colors as packed r,g,b bytes, including the program's changes. */
  getColorPalette(terminal: number): Uint8Array {
    return this.readPalette(terminal, this.abi.data.COLOR_PALETTE);
  }

  /** The 256 palette colors as packed r,g,b bytes, as they were before the program changed any. */
  getOriginalColorPalette(terminal: number): Uint8Array {
    return this.readPalette(terminal, this.abi.data.COLOR_PALETTE_DEFAULT);
  }

  private readPalette(terminal: number, data: number): Uint8Array {
    const { rgb } = this.abi.layout;
    return this.withBuffer(PALETTE_SIZE * rgb.size, (pointer) => {
      this.get(terminal, data, pointer, "palette");
      const packed = new Uint8Array(PALETTE_SIZE * 3);
      for (let index = 0; index < PALETTE_SIZE; index++) {
        const entry = pointer + index * rgb.size;
        packed[index * 3] = this.bytes[entry + rgb.red];
        packed[index * 3 + 1] = this.bytes[entry + rgb.green];
        packed[index * 3 + 2] = this.bytes[entry + rgb.blue];
      }
      return packed;
    });
  }

  // ---- formatter -------------------------------------------------------------

  /** Formats the terminal; `selection` limits it to the screen rows [firstRow, lastRow]. */
  format(
    terminal: number,
    options: {
      format: number;
      extras?: number;
      unwrap: boolean;
      trim: boolean;
      selection?: { firstRow: number; lastRow: number };
    },
  ): Uint8Array {
    const formatter = this.takeHandle(
      (slot) => this.fn.ghostty_formatter_terminal_new(0, slot, terminal),
      "formatter_new",
    );
    try {
      const option = this.abi.formatterOption;
      this.setFormatterU32(formatter, option.EMIT, options.format);
      this.setFormatterU32(formatter, option.UNWRAP, options.unwrap ? 1 : 0);
      this.setFormatterU32(formatter, option.TRIM, options.trim ? 1 : 0);
      if (options.extras !== undefined) {
        this.setFormatterU32(formatter, option.EXTRAS, options.extras);
      }
      if (options.selection) {
        this.selectRows(terminal, formatter, options.selection);
      }
      return this.formatAlloc(formatter);
    } finally {
      this.fn.ghostty_formatter_free(formatter);
    }
  }

  // Bool options are one byte; writing a zeroed u32 keeps the other bytes zero.
  private setFormatterU32(formatter: number, option: number, value: number): void {
    this.withBuffer(4, (pointer) => {
      this.view.setUint32(pointer, value, true);
      this.check(this.fn.ghostty_formatter_set(formatter, option, pointer), "formatter_set");
    });
  }

  private selectRows(
    terminal: number,
    formatter: number,
    rows: { firstRow: number; lastRow: number },
  ): void {
    const { point, selection } = this.abi.layout;
    const cols = this.getU32(terminal, this.abi.data.COLS, "cols");
    const pointOffset = Math.ceil(selection.size / 16) * 16;
    this.withBuffer(pointOffset + point.size, (pointer) => {
      const pointAt = pointer + pointOffset;
      const gridRef = (column: number, row: number, into: number): void => {
        this.view.setUint32(pointAt + point.tag, this.abi.pointTagScreen, true);
        this.view.setUint16(pointAt + point.x, column, true);
        this.view.setUint32(pointAt + point.y, row, true);
        this.check(this.fn.ghostty_terminal_grid_ref(terminal, pointAt, into), "grid_ref");
      };
      gridRef(0, rows.firstRow, pointer + selection.start);
      gridRef(cols - 1, rows.lastRow, pointer + selection.end);
      this.check(
        this.fn.ghostty_formatter_set(formatter, this.abi.formatterOption.SELECTION, pointer),
        "formatter_set selection",
      );
    });
  }

  private formatAlloc(formatter: number): Uint8Array {
    return this.withBuffer(8, (pointer) => {
      this.check(
        this.fn.ghostty_formatter_format_alloc(formatter, 0, pointer, pointer + 4),
        "format",
      );
      const output = this.view.getUint32(pointer, true);
      const length = this.view.getUint32(pointer + 4, true);
      const copy = this.bytes.slice(output, output + length);
      if (output !== 0) {
        this.fn.ghostty_free(0, output, length);
      }
      return copy;
    });
  }

  // ---- snapshot --------------------------------------------------------------

  /**
   * Copies the whole terminal, both screens, into a new terminal in this instance. The
   * copy has no callbacks and carries this runtime's scrollback limits, which a snapshot
   * does not preserve.
   */
  cloneTerminal(terminal: number): number {
    const { pointer, length } = this.withBuffer(8, (slots) => {
      this.check(
        this.fn.ghostty_snapshot_encode_alloc(terminal, 0, slots, slots + 4),
        "snapshot_encode",
      );
      return {
        pointer: this.view.getUint32(slots, true),
        length: this.view.getUint32(slots + 4, true),
      };
    });
    try {
      const snapshotDecoder = this.takeHandle(
        (slot) => this.fn.ghostty_snapshot_decoder_new_buf(0, slot, pointer, length),
        "snapshot_decoder_new",
      );
      try {
        const clone = this.takeHandle(
          (slot) => this.fn.ghostty_snapshot_decoder_decode(snapshotDecoder, slot),
          "snapshot_decode",
        );
        this.applyScrollbackLimits(clone);
        return clone;
      } finally {
        this.fn.ghostty_snapshot_decoder_free(snapshotDecoder);
      }
    } finally {
      this.fn.ghostty_free(0, pointer, length);
    }
  }
}
