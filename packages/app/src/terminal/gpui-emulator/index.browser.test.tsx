import { DEFAULT_TERMINAL_INPUT_MODE_STATE } from "@getpaseo/protocol/terminal-input-mode";
import React, { act, createRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import type {
  TerminalEmulatorHandle,
  TerminalEmulatorProps,
  TerminalTheme,
} from "@/components/terminal-emulator-contract";
import { i18n } from "@/i18n/i18next";
import type { ClaimedShortcut } from "@/keyboard";
import type { InputModeChange, SessionConfig } from "../../../../paseo-ghostty-terminal/src";
import { createGpuiTerminalEmulator, type GhosttySurfaceProps } from ".";

const COLORS = [
  "background",
  "foreground",
  "cursor",
  "cursorAccent",
  "selectionBackground",
  "selectionForeground",
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;
const THEME = Object.fromEntries(
  COLORS.map((name) => [name, "#102030"]),
) as unknown as TerminalTheme;

/** The native terminal, recording what it is asked to do. */
function createTerminalHost() {
  const calls: unknown[][] = [];
  const modeListeners = new Set<(change: InputModeChange) => void>();
  const shortcutListeners = new Set<(shortcuts: readonly ClaimedShortcut[]) => void>();
  const view = {} as never;
  let surface: GhosttySurfaceProps | null = null;
  let selection = "";

  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
    };

  function Surface(props: GhosttySurfaceProps) {
    surface = props;
    useImperativeHandle(props.ref, () => view, []);
    return null;
  }

  const TerminalEmulator = createGpuiTerminalEmulator({
    native: {
      createSession: async (sessionId: string, config: SessionConfig) => {
        calls.push(["createSession", sessionId, config]);
      },
      destroySession: record("destroySession"),
      writeOutput: record("writeOutput"),
      replayBegin: record("replayBegin"),
      replayData: record("replayData"),
      replayEnd: record("replayEnd"),
      resize: record("resize"),
      setTheme: record("setTheme"),
      clear: record("clear"),
      getSelection: async () => selection,
      onInputModeChange: (listener) => {
        modeListeners.add(listener as (change: InputModeChange) => void);
        return { remove: () => modeListeners.delete(listener as never) } as never;
      },
    },
    Surface: Surface as unknown as Parameters<typeof createGpuiTerminalEmulator>[0]["Surface"],
    commands: {
      focus: () => calls.push(["focus"]),
      blur: () => calls.push(["blur"]),
      paste: (_view, text) => calls.push(["paste", text]),
    },
    toExactArrayBuffer: (data) => data.slice().buffer,
    subscribeAppShortcuts: (listener) => {
      shortcutListeners.add(listener);
      listener([]);
      return () => shortcutListeners.delete(listener);
    },
  });

  return {
    TerminalEmulator,
    calls,
    named: (name: string) => calls.filter(([call]) => call === name),
    surface(): GhosttySurfaceProps {
      if (!surface) throw new Error("The terminal view is not mounted");
      return surface;
    },
    select(text: string) {
      selection = text;
    },
    reportModes(change: Partial<InputModeChange>) {
      for (const listener of modeListeners) {
        listener({
          sessionId: surface?.sessionId ?? "",
          bracketedPaste: false,
          focusReporting: false,
          mouseTracking: false,
          alternateScreen: false,
          kittyKeyboardFlags: 0,
          ...change,
        });
      }
    },
    bindShortcuts(shortcuts: readonly ClaimedShortcut[]) {
      for (const listener of shortcutListeners) listener(shortcuts);
    },
    listeners: () => modeListeners.size + shortcutListeners.size,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(initial: Partial<TerminalEmulatorProps> = {}) {
  const host = createTerminalHost();
  const ref = createRef<TerminalEmulatorHandle>();
  const events: unknown[][] = [];
  let props: TerminalEmulatorProps = {
    ref,
    streamKey: "one",
    supportsTerminalInputModeReplay: true,
    characterWidths: "graphemes",
    terminalTheme: THEME,
    scrollbackLines: 1000,
    onResize: (event) => void events.push(["resize", event]),
    onRendererReadyChange: (change) => void events.push(["ready", change]),
    onInput: (input) => void events.push(["input", input]),
    onFocus: () => void events.push(["focus"]),
    onInputModeChange: (state) => void events.push(["modes", state]),
    ...initial,
  };
  let active = true;
  async function render() {
    await act(async () => {
      root.render(
        <RetainedPanelActivity active={active}>
          <host.TerminalEmulator {...props} />
        </RetainedPanelActivity>,
      );
    });
  }
  return {
    host,
    events,
    named: (name: string) => events.filter(([event]) => event === name).map(([, value]) => value),
    handle(): TerminalEmulatorHandle {
      if (!ref.current) throw new Error("The terminal has no handle");
      return ref.current;
    },
    render,
    async update(next: Partial<TerminalEmulatorProps>) {
      props = { ...props, ...next };
      await render();
    },
    async setActive(next: boolean) {
      active = next;
      await render();
    },
    async measure(cols: number, rows: number) {
      await act(async () => {
        host.surface().onTerminalResize?.({ nativeEvent: { cols, rows } } as never);
      });
    },
  };
}

describe("GPUI terminal emulator", () => {
  it("creates the terminal at the measured size, then reports it ready", async () => {
    const terminal = mount();
    await terminal.render();
    expect(terminal.host.named("createSession")).toEqual([]);

    await terminal.measure(100, 30);

    const { sessionId } = terminal.host.surface();
    expect(terminal.host.named("createSession")).toEqual([
      [
        "createSession",
        sessionId,
        {
          cols: 100,
          rows: 30,
          characterWidths: "graphemes",
          scrollbackLines: 1000,
          theme: {
            foreground: 0x102030,
            background: 0x102030,
            cursor: 0x102030,
            ansi: Array(16).fill(0x102030),
          },
        },
      ],
    ]);
    expect(terminal.events.filter(([name]) => name !== "modes")).toEqual([
      ["resize", { cols: 100, rows: 30, shouldClaim: false, forceClaim: false }],
      ["ready", { streamKey: "one", isReady: true }],
    ]);
  });

  it("gives each stream its own terminal and readiness", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const first = terminal.host.surface().sessionId;

    await terminal.update({ streamKey: "two" });
    const second = terminal.host.surface().sessionId;
    await terminal.measure(80, 24);

    expect(second).not.toBe(first);
    expect(terminal.host.named("destroySession")).toEqual([["destroySession", first]]);
    expect(terminal.named("ready")).toEqual([
      { streamKey: "one", isReady: true },
      { streamKey: "one", isReady: false },
      { streamKey: "two", isReady: true },
    ]);
  });

  it("resizes the terminal and claims the size only when asked", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    await terminal.measure(90, 20);
    act(() => terminal.handle().claimSize());
    await terminal.update({ resizeRequestToken: 1 });

    expect(terminal.host.named("resize")).toEqual([
      ["resize", terminal.host.surface().sessionId, 90, 20],
    ]);
    expect(terminal.named("resize").slice(1)).toEqual([
      { cols: 90, rows: 20, shouldClaim: false, forceClaim: false },
      { cols: 90, rows: 20, shouldClaim: true, forceClaim: true },
      { cols: 90, rows: 20, shouldClaim: false, forceClaim: false },
    ]);
  });

  it("replays at the recorded size and returns to the view's size", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const id = terminal.host.surface().sessionId;
    terminal.host.calls.length = 0;

    act(() => {
      terminal.handle().replay({ type: "begin", cols: 120, rows: 40 });
      terminal.handle().replay({ type: "data", data: new Uint8Array([1, 2]) });
    });
    await terminal.measure(90, 30);
    act(() => {
      terminal.handle().replay({ type: "end" });
      terminal.handle().writeOutput(new Uint8Array([3]));
    });

    expect(terminal.host.calls).toEqual([
      ["replayBegin", id],
      ["resize", id, 120, 40],
      ["replayData", id, new Uint8Array([1, 2]).buffer],
      ["resize", id, 90, 30],
      ["replayEnd", id],
      ["writeOutput", id, new Uint8Array([3]).buffer],
    ]);
  });

  it("forwards input, focus, paste, copy and theme changes", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const written: string[] = [];
    const clipboard = { writeText: async (text: string) => void written.push(text) };

    await act(async () => {
      terminal.host.surface().onTerminalInput?.({ nativeEvent: { data: "\x03" } } as never);
      terminal.host.surface().onFocus?.({} as never);
      terminal.handle().paste("hello");
      terminal.handle().showKeyboard();
      terminal.handle().blur();
      terminal.handle().clear();
      expect(await terminal.handle().copySelection(clipboard)).toBe("");
      terminal.host.select("picked");
      expect(await terminal.handle().copySelection(clipboard)).toBe("picked");
    });
    await terminal.update({ terminalTheme: { ...THEME, background: "#000000" } });
    await terminal.update({ focusRequestToken: 1 });

    expect(written).toEqual(["picked"]);
    expect(terminal.named("input")).toEqual([{ data: "\x03", source: "terminal" }]);
    expect(terminal.events.filter(([name]) => name === "focus")).toHaveLength(1);
    expect(terminal.host.named("paste")).toEqual([["paste", "hello"]]);
    expect(terminal.host.named("focus")).toHaveLength(2);
    expect(terminal.host.named("blur")).toHaveLength(1);
    expect(terminal.host.named("clear")).toHaveLength(1);
    expect(terminal.host.named("setTheme").at(-1)?.[2]).toMatchObject({ background: 0x000000 });
    expect(terminal.host.named("createSession")).toHaveLength(1);
  });

  it("reports the input modes of its own terminal", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    act(() => {
      terminal.host.reportModes({ sessionId: "another", bracketedPaste: true });
      terminal.host.reportModes({ bracketedPaste: true, kittyKeyboardFlags: 1 });
    });

    expect(terminal.named("modes")).toEqual([
      DEFAULT_TERMINAL_INPUT_MODE_STATE,
      { bracketedPaste: true, kittyKeyboardFlags: 1, win32InputMode: false },
    ]);
  });

  it("keeps the view's app shortcuts current and lets go on unmount", async () => {
    const terminal = mount();
    await terminal.render();

    act(() =>
      terminal.host.bindShortcuts([
        { code: "KeyK", shift: false, alt: false, meta: true },
        { code: "KeyT", shift: true, alt: false, ctrl: true },
      ]),
    );

    expect(terminal.host.surface().appShortcuts).toEqual([
      { code: "KeyK", shift: false, alt: false, ctrl: false, meta: true },
      { code: "KeyT", shift: true, alt: false, ctrl: true, meta: false },
    ]);
    act(() => root.render(null));
    expect(terminal.host.listeners()).toBe(0);
  });

  it("stays attached to a hidden tab without presenting it", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    await terminal.setActive(false);
    act(() => terminal.handle().writeOutput(new Uint8Array([1])));

    expect(terminal.host.surface().presented).toBe(false);
    expect(terminal.host.named("writeOutput")).toHaveLength(1);
    expect(terminal.host.named("destroySession")).toEqual([]);
  });

  it("asks for a host update instead of drawing a terminal it cannot drive", async () => {
    const terminal = mount({ supportsTerminalInputModeReplay: false });

    await terminal.render();

    expect(container.textContent).toBe(i18n.t("workspace.terminal.updateHost"));
    expect(terminal.named("ready")).toEqual([{ streamKey: "one", isReady: false }]);
    expect(terminal.host.calls).toEqual([]);
  });
});
