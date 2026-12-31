import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@xterm/addon-clipboard", () => ({
  ClipboardAddon: class ClipboardAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class FitAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-image", () => ({
  ImageAddon: class ImageAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-ligatures/lib/addon-ligatures.mjs", () => ({
  LigaturesAddon: class LigaturesAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class SearchAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-unicode11", () => ({
  Unicode11Addon: class Unicode11Addon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-unicode-graphemes", () => ({
  UnicodeGraphemesAddon: class UnicodeGraphemesAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class WebLinksAddon {
    dispose(): void {}
  },
}));

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class WebglAddon {
    onContextLoss(): void {}
    dispose(): void {}
  },
}));

const terminalConstructorOptions = vi.hoisted(() => ({
  values: [] as unknown[],
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class Terminal {
    rows = 24;
    cols = 80;
    unicode = { activeVersion: "" };
    parser = {
      registerCsiHandler: () => undefined,
    };
    constructor(options: unknown) {
      terminalConstructorOptions.values.push(options);
    }
    loadAddon(): void {}
    registerLinkProvider(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    open(): void {}
    onData(): { dispose: () => void } {
      return { dispose: () => undefined };
    }
    attachCustomKeyEventHandler(): void {}
    dispose(): void {}
    refresh(): void {}
  },
}));

import {
  createTerminalResizeEvent,
  encodeTerminalOutput,
  TerminalEmulatorRuntime,
  type TerminalClipboard,
} from "./terminal-emulator-runtime";

interface StubTerminal {
  write: (data: string | Uint8Array, callback?: () => void) => void;
  reset: () => void;
  resize?: (cols: number, rows: number) => void;
  focus: () => void;
  refresh?: (start: number, end: number) => void;
  clearTextureAtlas?: () => void;
  options?: { theme?: unknown; scrollback?: number; fontFamily?: string; fontSize?: number };
  rows?: number;
  cols?: number;
  _core?: unknown;
}

interface RuntimeFitProbe {
  fitAndEmitResize: (input?: {
    forceRefresh?: boolean;
    shouldClaim?: boolean;
    forceClaim?: boolean;
  }) => void;
}

function createRuntimeWithTerminal(): {
  runtime: TerminalEmulatorRuntime;
  terminal: StubTerminal & {
    resetCalls: number;
  };
  writeCallbacks: Array<() => void>;
  writeTexts: string[];
} {
  const runtime = new TerminalEmulatorRuntime();
  const terminalState = attachStubTerminal(runtime);

  return {
    runtime,
    ...terminalState,
  };
}

function attachStubTerminal(runtime: TerminalEmulatorRuntime): {
  terminal: StubTerminal & {
    resetCalls: number;
  };
  writeCallbacks: Array<() => void>;
  writeTexts: string[];
} {
  const writeCallbacks: Array<() => void> = [];
  const writeTexts: string[] = [];
  let resetCalls = 0;

  const terminal: StubTerminal & { resetCalls: number } = {
    write: (data: string | Uint8Array, callback?: () => void) => {
      const text = decodeTerminalOutput(data);
      // The runtime submits a zero-length sentinel write to gate barrier ops behind the
      // drained write run. Keep its callback (the gate resolves through it) but exclude the
      // empty payload from writeTexts so assertions read like real terminal output.
      if (text.length > 0) {
        writeTexts.push(text);
      }
      if (callback) {
        writeCallbacks.push(callback);
      }
    },
    reset: () => {
      resetCalls += 1;
      terminal.resetCalls = resetCalls;
    },
    resize: () => {},
    focus: () => {},
    refresh: () => {},
    options: { theme: undefined },
    rows: 0,
    cols: 0,
    resetCalls,
  };

  (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;

  return {
    terminal,
    writeCallbacks,
    writeTexts,
  };
}

function terminalOutput(text: string): Uint8Array {
  return encodeTerminalOutput(text);
}

function decodeTerminalOutput(data: string | Uint8Array): string {
  if (typeof data === "string") {
    return data;
  }
  return new TextDecoder().decode(data);
}

describe("terminal-emulator-runtime", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    (globalThis as { window?: { __paseoTerminal?: unknown } }).window = {
      __paseoTerminal: undefined,
    };
    terminalConstructorOptions.values = [];
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
    vi.useRealTimers();
  });

  it.each([
    { isMac: true, ctrlKey: true, metaKey: false, opensFind: false },
    { isMac: true, ctrlKey: false, metaKey: true, opensFind: true },
    { isMac: false, ctrlKey: true, metaKey: false, opensFind: true },
    { isMac: false, ctrlKey: false, metaKey: true, opensFind: false },
    { isMac: true, ctrlKey: false, metaKey: true, shiftKey: true, opensFind: false },
    { isMac: true, ctrlKey: false, metaKey: true, altKey: true, opensFind: false },
    { isMac: false, ctrlKey: true, metaKey: false, shiftKey: true, opensFind: false },
    { isMac: false, ctrlKey: true, metaKey: false, altKey: true, opensFind: false },
    { isMac: true, ctrlKey: true, metaKey: true, opensFind: false },
    { isMac: false, ctrlKey: true, metaKey: true, opensFind: false },
  ])(
    "routes Find with isMac=$isMac ctrl=$ctrlKey meta=$metaKey shift=$shiftKey alt=$altKey",
    ({ isMac, ctrlKey, metaKey, shiftKey = false, altKey = false, opensFind }) => {
      const runtime = new TerminalEmulatorRuntime({ isMac });
      let findRequests = 0;
      let prevented = false;
      let stopped = false;
      runtime.setCallbacks({
        callbacks: {
          onFindRequest: () => {
            findRequests += 1;
          },
        },
      });
      const event = {
        type: "keydown",
        key: "f",
        ctrlKey,
        metaKey,
        shiftKey,
        altKey,
        isComposing: false,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
      } as KeyboardEvent;

      let passedToXterm: boolean | undefined;
      runtime.attachKeyEventHandler({
        attachCustomKeyEventHandler: (handler) => {
          passedToXterm = handler(event);
        },
        hasSelection: () => false,
        getSelection: () => "",
        paste: () => {},
        input: () => {},
        scrollToBottom: () => {},
      });
      expect(passedToXterm).toBe(!opensFind);
      expect(findRequests).toBe(opensFind ? 1 : 0);
      expect(prevented).toBe(opensFind);
      expect(stopped).toBe(opensFind);
    },
  );

  it("drains contiguous plain writes without waiting for each commit, gating a clear behind them", () => {
    const { runtime, terminal, writeCallbacks, writeTexts } = createRuntimeWithTerminal();
    const committed: string[] = [];

    runtime.write({
      data: terminalOutput("first"),
      onCommitted: () => {
        committed.push("first");
      },
    });
    runtime.write({
      data: terminalOutput("second"),
      onCommitted: () => {
        committed.push("second");
      },
    });
    runtime.clear({
      onCommitted: () => {
        committed.push("clear");
      },
    });
    runtime.write({
      data: terminalOutput("third"),
      onCommitted: () => {
        committed.push("third");
      },
    });

    // Both plain writes are submitted back-to-back; neither waited on the other's callback.
    // The clear and the write after it stay queued behind the barrier gate (sentinel write).
    expect(writeTexts).toEqual(["first", "second"]);
    expect(terminal.resetCalls).toBe(0);
    expect(committed).toEqual([]);

    // writeCallbacks: [0]=first, [1]=second, [2]=barrier-gate sentinel.
    writeCallbacks[0]?.();
    writeCallbacks[1]?.();
    expect(committed).toEqual(["first", "second"]);
    expect(terminal.resetCalls).toBe(0);

    // Resolving the sentinel releases the clear, which resets and then drains "third".
    writeCallbacks[2]?.();
    expect(committed).toEqual(["first", "second", "clear"]);
    expect(terminal.resetCalls).toBe(1);
    expect(writeTexts).toEqual(["first", "second", "third"]);

    // "third" still commits through its own write callback.
    writeCallbacks[3]?.();
    expect(committed).toEqual(["first", "second", "clear", "third"]);
  });

  it("unblocks queued replay writes if a begin barrier never commits", () => {
    vi.useFakeTimers();
    const { runtime, writeTexts } = createRuntimeWithTerminal();
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("stuck") });
    runtime.replay({ type: "data", data: terminalOutput("next") });
    expect(writeTexts).toEqual(["\x1bcstuck"]);
    vi.advanceTimersByTime(5000);
    expect(writeTexts).toEqual(["\x1bcstuck", "next"]);
  });

  it("reports input mode changes from terminal output and resets them on snapshots", () => {
    const { runtime, writeCallbacks } = createRuntimeWithTerminal();
    const inputModeChanges: Array<{
      kittyKeyboardFlags: number;
      win32InputMode: boolean;
      bracketedPaste: boolean;
    }> = [];
    runtime.setCallbacks({
      callbacks: {
        onInputModeChange: (state) => {
          inputModeChanges.push({
            kittyKeyboardFlags: state.kittyKeyboardFlags,
            win32InputMode: state.win32InputMode,
            bracketedPaste: Boolean(state.bracketedPaste),
          });
        },
      },
    });

    runtime.write({ data: terminalOutput("\x1b[>7u") });
    runtime.replay({ type: "begin", rows: 2, cols: 8 });
    runtime.replay({ type: "data", data: terminalOutput("\x1b[?2004h") });
    // The plain write reports kitty flags synchronously during drain; the snapshot resets
    // them only after its barrier gate (the sentinel write callback) resolves.
    expect(inputModeChanges).toEqual([
      { kittyKeyboardFlags: 7, win32InputMode: false, bracketedPaste: false },
    ]);

    // Commit the plain write, then the sentinel that gates the snapshot.
    writeCallbacks[0]();
    expect(inputModeChanges).toHaveLength(1);
    writeCallbacks[1]();

    expect(inputModeChanges).toEqual([
      { kittyKeyboardFlags: 7, win32InputMode: false, bracketedPaste: false },
      { kittyKeyboardFlags: 0, win32InputMode: false, bracketedPaste: true },
    ]);
  });

  it("exposes the tracked input mode state", () => {
    const { runtime } = createRuntimeWithTerminal();

    runtime.write({ data: terminalOutput("\x1b[?2004h") });

    expect(runtime.getInputModeState()).toMatchObject({
      bracketedPaste: true,
    });
  });

  it("commits each drained plain write through its own xterm callback", () => {
    const { runtime, writeTexts, writeCallbacks } = createRuntimeWithTerminal();
    const committed: string[] = [];

    runtime.write({
      data: terminalOutput("first"),
      onCommitted: () => {
        committed.push("first");
      },
    });
    runtime.write({
      data: terminalOutput("second"),
      onCommitted: () => {
        committed.push("second");
      },
    });

    // Both submitted without waiting; each commits independently when its callback fires.
    expect(writeTexts).toEqual(["first", "second"]);
    expect(committed).toEqual([]);

    writeCallbacks[1]?.();
    expect(committed).toEqual(["second"]);

    writeCallbacks[0]?.();
    expect(committed).toEqual(["second", "first"]);
  });

  it("keeps replay reset and data after preceding writes, without interleaving", () => {
    const { runtime, terminal, writeTexts, writeCallbacks } = createRuntimeWithTerminal();
    runtime.write({ data: terminalOutput("before-a") });
    runtime.write({ data: terminalOutput("before-b") });
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("snap") });
    runtime.replay({ type: "end" });
    expect(writeTexts).toEqual(["before-a", "before-b"]);
    writeCallbacks[2]?.();
    expect(writeTexts).toEqual(["before-a", "before-b", "\x1bcsnap"]);
    expect(terminal.resetCalls).toBe(0);
  });

  it("applies a barrier immediately when no writes precede it, suppressing input at once", () => {
    const { runtime, writeCallbacks } = createRuntimeWithTerminal();
    const readSuppressInput = () =>
      (runtime as unknown as { suppressInput: boolean }).suppressInput;

    expect(readSuppressInput()).toBe(false);

    // No plain writes precede this barrier (mount), so there is nothing to gate: it starts
    // at once with no sentinel, flipping suppressInput synchronously.
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("snap") });
    expect(readSuppressInput()).toBe(true);

    // writeCallbacks[0] is the barrier's own snapshot write; committing it restores input.
    writeCallbacks[0]?.();
    expect(readSuppressInput()).toBe(false);
  });

  it("gates a barrier behind a preceding plain write before suppressing input", () => {
    const { runtime, writeCallbacks } = createRuntimeWithTerminal();
    const readSuppressInput = () =>
      (runtime as unknown as { suppressInput: boolean }).suppressInput;

    // A plain write is now ungated, so the following barrier must wait on the sentinel.
    runtime.write({ data: terminalOutput("output") });
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("snap") });

    // The plain write commits first. Only the following sentinel opens the barrier.
    expect(readSuppressInput()).toBe(false);
    writeCallbacks[0]();
    expect(readSuppressInput()).toBe(false);
    writeCallbacks[1]();
    expect(readSuppressInput()).toBe(true);

    // Committing the barrier's snapshot write restores input.
    writeCallbacks[2]();
    expect(readSuppressInput()).toBe(false);
  });

  it("commits pending output operations during unmount to avoid deadlock", () => {
    const { runtime } = createRuntimeWithTerminal();
    const onCommittedA = vi.fn();
    const onCommittedB = vi.fn();

    runtime.write({
      data: terminalOutput("a"),
      onCommitted: onCommittedA,
    });
    runtime.write({
      data: terminalOutput("b"),
      onCommitted: onCommittedB,
    });

    runtime.unmount();

    expect(onCommittedA).toHaveBeenCalledTimes(1);
    expect(onCommittedB).toHaveBeenCalledTimes(1);
  });

  it("clears ungated writes on unmount so remount replay begins immediately", () => {
    const { runtime } = createRuntimeWithTerminal();
    runtime.write({ data: terminalOutput("before unmount") });
    runtime.unmount();
    const remounted = attachStubTerminal(runtime);
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("restored screen") });
    expect(remounted.writeTexts).toEqual(["\x1bcrestored screen"]);
  });

  it("parses replay chunks serially without synchronously resetting the terminal", () => {
    const { runtime, terminal, writeTexts, writeCallbacks } = createRuntimeWithTerminal();
    runtime.replay({ type: "begin", rows: 2, cols: 8 });
    runtime.replay({ type: "data", data: terminalOutput("hi") });
    runtime.replay({ type: "data", data: terminalOutput("\r\n$") });
    runtime.replay({ type: "end" });
    expect(terminal.resetCalls).toBe(0);
    // A frame can be painted between two writes, so the erase never goes out alone.
    expect(writeTexts).toEqual(["\x1bchi"]);
    writeCallbacks[0]?.();
    expect(writeTexts).toEqual(["\x1bchi", "\r\n$"]);
  });

  it("erases the terminal when the replay has nothing to draw", () => {
    const { runtime, writeTexts } = createRuntimeWithTerminal();
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "end" });
    expect(writeTexts).toEqual(["\x1bc"]);
  });

  it("restores worker-rendered ANSI through the replay lifecycle", async () => {
    const { runtime, terminal, writeTexts, writeCallbacks } = createRuntimeWithTerminal();
    let result: string | undefined;
    runtime.replay({ type: "begin" });
    runtime.replay({ type: "data", data: terminalOutput("restored screen") });
    const done = (async () => {
      result = (await runtime.replay({ type: "end" })) ?? undefined;
    })();
    await Promise.resolve();
    expect(result).toBeUndefined();
    writeCallbacks[0]?.();
    await done;
    expect(result).toBe("committed");
    expect(terminal.resetCalls).toBe(0);
    expect(writeTexts).toEqual(["\x1bcrestored screen"]);
  });

  it("reports discarded on replay end when unmounted or torn down, and drops pending begin on clear", async () => {
    const unmounted = new TerminalEmulatorRuntime();
    unmounted.replay({ type: "begin" });
    await expect(unmounted.replay({ type: "end" })).resolves.toBe("discarded");

    const { runtime: tornDown } = createRuntimeWithTerminal();
    tornDown.replay({ type: "begin" });
    tornDown.replay({ type: "data", data: terminalOutput("pending") });
    const interrupted = tornDown.replay({ type: "end" });
    tornDown.unmount();
    await expect(interrupted).resolves.toBe("discarded");

    const { runtime, writeTexts } = createRuntimeWithTerminal();
    runtime.replay({ type: "begin" });
    await new Promise<void>((resolve) => runtime.clear({ onCommitted: resolve }));
    runtime.replay({ type: "data", data: terminalOutput("after clear") });
    expect(writeTexts).toEqual(["after clear"]);
  });

  it("forces a refit when resize is requested", () => {
    const runtime = new TerminalEmulatorRuntime();
    const fitAndEmitResize = vi.fn();

    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = fitAndEmitResize;

    runtime.resize();
    runtime.resize({ forceRefresh: true, shouldClaim: false });

    expect(fitAndEmitResize).toHaveBeenNthCalledWith(1, undefined);
    expect(fitAndEmitResize).toHaveBeenNthCalledWith(2, {
      forceRefresh: true,
      shouldClaim: false,
    });
  });

  it("marks explicit resize claims as forced so another client can reclaim the same size", () => {
    expect(
      createTerminalResizeEvent({
        rows: 34,
        cols: 181,
        shouldClaim: true,
        forceClaim: true,
      }),
    ).toEqual({
      rows: 34,
      cols: 181,
      shouldClaim: true,
      forceClaim: true,
    });
  });

  it("updates terminal theme without remounting", () => {
    const runtime = new TerminalEmulatorRuntime();
    const refresh = vi.fn();
    const terminal: StubTerminal = {
      write: () => {},
      reset: () => {},
      focus: () => {},
      refresh,
      options: { theme: { background: "before" } },
      rows: 12,
      cols: 40,
    };
    (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;

    runtime.setTheme({ theme: { background: "after" } as never });

    expect(terminal.options?.theme).toEqual({
      background: "after",
      overviewRulerBorder: "after",
    });
    expect(refresh).toHaveBeenCalledWith(0, 11);
  });

  it("updates terminal scrollback without remounting", () => {
    const runtime = new TerminalEmulatorRuntime();
    const refresh = vi.fn();
    const terminal: StubTerminal = {
      write: () => {},
      reset: () => {},
      focus: () => {},
      refresh,
      options: { scrollback: 10_000 },
      rows: 12,
      cols: 40,
    };
    (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;

    runtime.setScrollback({ lines: 42_000 });

    expect(terminal.options?.scrollback).toBe(42_000);
    expect(refresh).toHaveBeenCalledWith(0, 11);
  });

  it("updates terminal font without remounting", () => {
    const runtime = new TerminalEmulatorRuntime();
    const refresh = vi.fn();
    const fitAndEmitResize = vi.fn();
    const terminal: StubTerminal = {
      write: () => {},
      reset: () => {},
      focus: () => {},
      refresh,
      options: { fontFamily: "before", fontSize: 13 },
      rows: 12,
      cols: 40,
    };
    (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;
    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = fitAndEmitResize;

    runtime.setFont({ fontFamily: "  Menlo  ", fontSize: 18 });

    expect(terminal.options?.fontFamily).toBe("Menlo");
    expect(terminal.options?.fontSize).toBe(18);
    expect(fitAndEmitResize).toHaveBeenCalledWith({
      forceRefresh: true,
      shouldClaim: false,
    });
    expect(refresh).toHaveBeenCalledWith(0, 11);
  });

  it("passively refits when the page becomes visible again", () => {
    const runtime = new TerminalEmulatorRuntime();
    const fitAndEmitResize = vi.fn();

    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = fitAndEmitResize;
    (globalThis as { document?: { visibilityState?: string } }).document = {
      visibilityState: "visible",
    };

    (
      runtime as unknown as {
        handleVisibilityRestore: () => void;
      }
    ).handleVisibilityRestore();

    expect(fitAndEmitResize).toHaveBeenCalledWith({
      forceRefresh: true,
      shouldClaim: false,
    });
  });

  it("repairs the renderer when the page becomes visible again", () => {
    const runtime = new TerminalEmulatorRuntime();
    const fitAndEmitResize = vi.fn();
    const refresh = vi.fn();
    const clearTextureAtlas = vi.fn();
    const handleDevicePixelRatioChange = vi.fn();
    const handleResize = vi.fn();
    const terminal: StubTerminal = {
      write: () => {},
      reset: () => {},
      focus: () => {},
      refresh,
      clearTextureAtlas,
      rows: 12,
      cols: 40,
      _core: {
        _renderService: {
          _renderer: {
            value: {
              _canvas: { width: 200, height: 100 },
              _devicePixelRatio: window.devicePixelRatio,
              dimensions: { device: { canvas: { width: 400, height: 200 } } },
              handleDevicePixelRatioChange,
              handleResize,
            },
          },
        },
      },
    };
    (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;
    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = fitAndEmitResize;
    (globalThis as { document?: { visibilityState?: string } }).document = {
      visibilityState: "visible",
    };

    (
      runtime as unknown as {
        handleVisibilityRestore: () => void;
      }
    ).handleVisibilityRestore();

    expect(handleDevicePixelRatioChange).toHaveBeenCalled();
    expect(handleResize).toHaveBeenCalledWith(40, 12);
    expect(clearTextureAtlas).toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledWith(0, 11);
  });

  it("skips the backing-store repair when the canvas is already current", () => {
    const runtime = new TerminalEmulatorRuntime();
    const handleDevicePixelRatioChange = vi.fn();
    const handleResize = vi.fn();
    const dpr = window.devicePixelRatio;
    const width = 400 * dpr;
    const height = 200 * dpr;
    const terminal: StubTerminal = {
      write: () => {},
      reset: () => {},
      focus: () => {},
      refresh: () => {},
      clearTextureAtlas: () => {},
      rows: 12,
      cols: 40,
      _core: {
        _renderService: {
          _renderer: {
            value: {
              _canvas: { width, height },
              _devicePixelRatio: dpr,
              dimensions: { device: { canvas: { width, height } } },
              handleDevicePixelRatioChange,
              handleResize,
            },
          },
        },
      },
    };
    (runtime as unknown as { terminal: StubTerminal }).terminal = terminal;
    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = vi.fn();
    (globalThis as { document?: { visibilityState?: string } }).document = {
      visibilityState: "visible",
    };

    (
      runtime as unknown as {
        handleVisibilityRestore: () => void;
      }
    ).handleVisibilityRestore();

    expect(handleDevicePixelRatioChange).not.toHaveBeenCalled();
    expect(handleResize).not.toHaveBeenCalled();
  });

  it("does not refit while the page is still hidden", () => {
    const runtime = new TerminalEmulatorRuntime();
    const fitAndEmitResize = vi.fn();

    (runtime as unknown as RuntimeFitProbe).fitAndEmitResize = fitAndEmitResize;
    (globalThis as { document?: { visibilityState?: string } }).document = {
      visibilityState: "hidden",
    };

    (
      runtime as unknown as {
        handleVisibilityRestore: () => void;
      }
    ).handleVisibilityRestore();

    expect(fitAndEmitResize).not.toHaveBeenCalled();
  });
});

describe("terminal-emulator-runtime clipboard shortcuts", () => {
  type KeyHandler = (event: KeyboardEvent) => boolean;

  function createClipboard(available: boolean) {
    return {
      isAvailable: () => available,
      readText: vi.fn(async () => "clipboard text"),
      read: vi.fn(async () => []),
      writeText: vi.fn(async (_text: string) => undefined),
    } satisfies TerminalClipboard;
  }

  function attachKeyHandler(input: { clipboard: TerminalClipboard; selection: string }) {
    const runtime = new TerminalEmulatorRuntime({ isMac: false }, input.clipboard);
    let handler: KeyHandler | null = null;
    const paste = vi.fn();
    runtime.attachKeyEventHandler({
      attachCustomKeyEventHandler: (next: KeyHandler) => {
        handler = next;
      },
      hasSelection: () => input.selection.length > 0,
      getSelection: () => input.selection,
      paste,
      input: vi.fn(),
      scrollToBottom: vi.fn(),
    });
    if (!handler) throw new Error("key handler was not attached");
    return { handler: handler as KeyHandler, paste };
  }

  function ctrlKey(key: string) {
    const preventDefault = vi.fn();
    const event = {
      type: "keydown",
      key,
      isComposing: false,
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      preventDefault,
      stopPropagation: vi.fn(),
    } as unknown as KeyboardEvent;
    return { event, preventDefault };
  }

  it("leaves Ctrl+C with a selection to the native copy event without the Clipboard API", () => {
    const clipboard = createClipboard(false);
    const { handler } = attachKeyHandler({ clipboard, selection: "selected text" });
    const { event, preventDefault } = ctrlKey("c");

    expect(handler(event)).toBe(false);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("leaves Ctrl+V to the native paste event without the Clipboard API", () => {
    const clipboard = createClipboard(false);
    const { handler, paste } = attachKeyHandler({ clipboard, selection: "" });
    const { event, preventDefault } = ctrlKey("v");

    expect(handler(event)).toBe(false);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
  });

  it("lets xterm send ^C for Ctrl+C without a selection when the Clipboard API is missing", () => {
    const clipboard = createClipboard(false);
    const { handler } = attachKeyHandler({ clipboard, selection: "" });
    const { event, preventDefault } = ctrlKey("c");

    expect(handler(event)).toBe(true);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("copies and pastes through the Clipboard API when it is available", async () => {
    const clipboard = createClipboard(true);
    const { handler, paste } = attachKeyHandler({ clipboard, selection: "selected text" });

    const copy = ctrlKey("c");
    expect(handler(copy.event)).toBe(false);
    expect(clipboard.writeText).toHaveBeenCalledWith("selected text");
    expect(copy.preventDefault).not.toHaveBeenCalled();

    const pasteKey = ctrlKey("v");
    expect(handler(pasteKey.event)).toBe(false);
    expect(pasteKey.preventDefault).toHaveBeenCalledTimes(1);
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(paste).toHaveBeenCalledWith("clipboard text"));
  });
});
