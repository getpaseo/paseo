import { DEFAULT_TERMINAL_INPUT_MODE_STATE } from "@getpaseo/protocol/terminal-input-mode";
import React, { act, createRef, useImperativeHandle, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import type {
  TerminalEmulatorHandle,
  TerminalEmulatorProps,
  TerminalFindHandle,
  TerminalLocalFileLinkSource,
  TerminalTheme,
} from "@/components/terminal-emulator-contract";
import { i18n } from "@/i18n/i18next";
import type { ClaimedShortcut } from "@/keyboard";
import type {
  InputModeChange,
  SearchResult,
  SessionConfig,
} from "../../../../paseo-ghostty-terminal/src";
import {
  createGpuiTerminalEmulator,
  type GhosttySurfaceHandle,
  type GhosttySurfaceProps,
  type TextSpan,
} from ".";

// A different color for each, so that one in another's place shows.
const THEME = {
  background: "#000001",
  foreground: "#000002",
  cursor: "#000003",
  cursorAccent: "#000004",
  selectionBackground: "#000005",
  selectionForeground: "#000006",
  black: "#000010",
  red: "#000011",
  green: "#000012",
  yellow: "#000013",
  blue: "#000014",
  magenta: "#000015",
  cyan: "#000016",
  white: "#000017",
  brightBlack: "#000018",
  brightRed: "#000019",
  brightGreen: "#00001a",
  brightYellow: "#00001b",
  brightBlue: "#00001c",
  brightMagenta: "#00001d",
  brightCyan: "#00001e",
  brightWhite: "#00001f",
} satisfies TerminalTheme;

/** The native terminal, recording what it is asked to do. */
function createTerminalHost() {
  const calls: unknown[][] = [];
  const modeListeners = new Set<(change: InputModeChange) => void>();
  const searchListeners = new Set<(result: SearchResult) => void>();
  const shortcutListeners = new Set<(shortcuts: readonly ClaimedShortcut[]) => void>();
  let surface: GhosttySurfaceProps | null = null;
  let selection = "";
  let creation = Promise.resolve();
  let replayEndCommit = Promise.resolve();
  let nextCreationError: Error | null = null;

  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
    };

  const handle: GhosttySurfaceHandle = {
    focus: record("focus"),
    blur: record("blur"),
    paste: record("paste"),
    showLinks: record("showLinks"),
  };

  function Surface(props: GhosttySurfaceProps) {
    useLayoutEffect(() => {
      surface = props;
      return () => {
        surface = null;
      };
    });
    useImperativeHandle(props.ref, () => handle, []);
    return null;
  }

  const TerminalEmulator = createGpuiTerminalEmulator({
    native: {
      createSession: async (sessionId: string, config: SessionConfig) => {
        calls.push(["createSession", sessionId, config]);
        if (nextCreationError) {
          const error = nextCreationError;
          nextCreationError = null;
          throw error;
        }
        const pending = creation;
        creation = Promise.resolve();
        await pending;
      },
      destroySession: record("destroySession"),
      writeOutput: record("writeOutput"),
      replayBegin: record("replayBegin"),
      replayData: record("replayData"),
      replayEnd: async (sessionId: string) => {
        calls.push(["replayEnd", sessionId]);
        const pending = replayEndCommit;
        replayEndCommit = Promise.resolve();
        await pending;
      },
      resize: record("resize"),
      setTheme: record("setTheme"),
      clear: record("clear"),
      getSelection: async () => selection,
      search: record("search"),
      clearSearch: record("clearSearch"),
      onSearchResult: (listener) => {
        searchListeners.add(listener);
        return () => void searchListeners.delete(listener);
      },
      onInputModeChange: (listener) => {
        modeListeners.add(listener);
        return () => void modeListeners.delete(listener);
      },
    },
    Surface,
    openExternalUrl: async (url) => record("openInBrowser")(url),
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
    /** Leaves the next terminal unfinished until the returned function is called. */
    holdNextCreation(): () => void {
      let finish = () => {};
      creation = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return () => finish();
    },
    holdNextReplayEnd(): () => void {
      let finish = () => {};
      replayEndCommit = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return () => finish();
    },
    failNextCreation(error: Error): void {
      nextCreationError = error;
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
    reportSearch(result: Partial<SearchResult>) {
      for (const listener of searchListeners) {
        listener({
          sessionId: surface?.sessionId ?? "",
          query: "",
          resultCount: 0,
          resultIndex: -1,
          matchRow: -1,
          matchEndColumn: -1,
          columns: 80,
          rows: 24,
          ...result,
        });
      }
    },
    bindShortcuts(shortcuts: readonly ClaimedShortcut[]) {
      for (const listener of shortcutListeners) listener(shortcuts);
    },
    listeners: () => modeListeners.size + shortcutListeners.size + searchListeners.size,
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
    onSelectionChange: (hasSelection) => void events.push(["selection", hasSelection]),
    onFindResult: (result) => void events.push(["find", result]),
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
    find(): TerminalFindHandle {
      if (!ref.current?.find) throw new Error("The terminal cannot be searched");
      return ref.current.find;
    },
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
        host.surface().onGridResize({ cols, rows });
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
            foreground: 0x02,
            background: 0x01,
            cursor: 0x03,
            // Black to bright white, in the terminal's color order.
            ansi: Array.from({ length: 16 }, (_, index) => 0x10 + index),
            selectionBackground: 0xff000005,
            selectionForeground: 0x06,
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

  it("says nothing for a terminal created after its stream was replaced", async () => {
    const terminal = mount();
    const finishFirst = terminal.host.holdNextCreation();
    await terminal.render();
    await terminal.measure(80, 24);

    await terminal.update({ streamKey: "two" });
    await terminal.measure(90, 30);
    await act(async () => finishFirst());

    expect(terminal.named("resize")).toEqual([
      { cols: 90, rows: 30, shouldClaim: false, forceClaim: false },
    ]);
    expect(terminal.named("ready")).toEqual([{ streamKey: "two", isReady: true }]);
  });

  it("retries creating the terminal on the next size after a failure", async () => {
    const terminal = mount();
    terminal.host.failNextCreation(new Error("boom"));
    await terminal.render();
    await terminal.measure(80, 24);

    expect(terminal.host.named("createSession")).toHaveLength(1);
    expect(terminal.named("ready")).toEqual([]);

    await terminal.measure(90, 30);

    expect(terminal.host.named("createSession")).toHaveLength(2);
    expect(terminal.named("ready")).toEqual([{ streamKey: "one", isReady: true }]);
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

  it("replays at the recorded size, returns to the view's size, and resolves once replayEnd commits", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const id = terminal.host.surface().sessionId;
    terminal.host.calls.length = 0;
    const finishReplayEnd = terminal.host.holdNextReplayEnd();
    let result: string | undefined;

    act(() => {
      terminal.handle().replay({ type: "begin", cols: 120, rows: 40 });
      terminal.handle().replay({ type: "data", data: new Uint8Array([1, 2]) });
    });
    await terminal.measure(90, 30);
    let replayEnd!: ReturnType<TerminalEmulatorHandle["replay"]>;
    act(() => {
      replayEnd = terminal.handle().replay({ type: "end" });
      terminal.handle().writeOutput(new Uint8Array([3]));
    });
    const done = (async () => {
      result = (await replayEnd) ?? undefined;
    })();
    await Promise.resolve();
    expect(result).toBeUndefined();
    finishReplayEnd();
    await done;
    expect(result).toBe("committed");

    expect(terminal.host.calls).toEqual([
      ["replayBegin", id],
      ["resize", id, 120, 40],
      ["replayData", id, new Uint8Array([1, 2])],
      ["resize", id, 90, 30],
      ["replayEnd", id],
      ["writeOutput", id, new Uint8Array([3])],
    ]);
  });

  it("reports discarded when a session stops before replayEnd finishes", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const finishReplayEnd = terminal.host.holdNextReplayEnd();

    let replayEnd!: ReturnType<TerminalEmulatorHandle["replay"]>;
    act(() => {
      terminal.handle().replay({ type: "begin", cols: 80, rows: 24 });
      replayEnd = terminal.handle().replay({ type: "end" });
    });
    await terminal.update({ streamKey: "two" });
    finishReplayEnd();

    await expect(replayEnd).resolves.toBe("discarded");
  });

  it("forwards input, focus, paste, copy and theme changes", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const written: string[] = [];
    const clipboard = { writeText: async (text: string) => void written.push(text) };

    await act(async () => {
      terminal.host.surface().onInput("\x03");
      terminal.host.surface().onFocus();
      terminal.handle().paste("hello");
      terminal.handle().showKeyboard();
      terminal.handle().blur();
      terminal.handle().clear();
      expect(await terminal.handle().copySelection(clipboard)).toBe("");
      terminal.host.select("picked");
      expect(await terminal.handle().copySelection(clipboard)).toBe("picked");
    });
    expect(terminal.host.named("focus")).toHaveLength(1);
    await terminal.update({ terminalTheme: { ...THEME, background: "#ffffff" } });
    await terminal.update({ focusRequestToken: 1 });

    expect(written).toEqual(["picked"]);
    expect(terminal.named("input")).toEqual([{ data: "\x03", source: "terminal" }]);
    expect(terminal.events.filter(([name]) => name === "focus")).toHaveLength(1);
    expect(terminal.host.named("paste")).toEqual([["paste", "hello"]]);
    expect(terminal.host.named("focus")).toHaveLength(2);
    expect(terminal.host.named("blur")).toHaveLength(1);
    expect(terminal.host.named("clear")).toHaveLength(1);
    expect(terminal.host.named("setTheme").at(-1)?.[2]).toMatchObject({ background: 0xffffff });
    expect(terminal.host.named("createSession")).toHaveLength(1);
  });

  it("passes the view's selection changes on", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    act(() => {
      terminal.host.surface().onSelectionChange(true);
      terminal.host.surface().onSelectionChange(false);
    });

    expect(terminal.named("selection")).toEqual([true, false]);
  });

  it("gives the terminal the theme's selection colors", async () => {
    const terminal = mount({
      terminalTheme: { ...THEME, selectionBackground: "rgba(255, 255, 255, 0.2)" },
    });
    await terminal.render();
    await terminal.measure(80, 24);

    expect(terminal.host.named("createSession")[0]?.[2]).toMatchObject({
      theme: { selectionBackground: 0x33ffffff, selectionForeground: 0x000006 },
    });

    await terminal.update({ terminalTheme: { ...THEME, selectionForeground: "#000007" } });

    expect(terminal.host.named("setTheme").at(-1)?.[2]).toMatchObject({
      selectionBackground: 0xff000005,
      selectionForeground: 0x000007,
    });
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
      { code: "KeyF", shift: false, alt: false, ctrl: true, meta: false },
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

  it("keeps the terminal mounted while host input-mode replay support is still unknown", async () => {
    const terminal = mount({ supportsTerminalInputModeReplay: null });

    await terminal.render();
    await terminal.measure(80, 24);

    expect(container.textContent).not.toContain(i18n.t("workspace.terminal.updateHost"));
    expect(terminal.host.named("createSession")).toHaveLength(1);
    expect(terminal.named("ready")).toEqual([{ streamKey: "one", isReady: true }]);
  });

  it("searches its terminal as the find bar asks", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    const id = terminal.host.surface().sessionId;

    act(() => {
      terminal.find().search("err");
      terminal.find().search("err", "previous");
      terminal.find().search("err", "next");
      terminal.find().clear();
    });

    expect(terminal.host.named("search")).toEqual([
      ["search", id, "err", "current"],
      ["search", id, "err", "previous"],
      ["search", id, "err", "next"],
    ]);
    expect(terminal.host.named("clearSearch")).toEqual([["clearSearch", id]]);
    expect(terminal.named("find")).toEqual([
      { resultIndex: -1, resultCount: 0, limited: false, placement: "top" },
    ]);
  });

  it("ends the search when the query is emptied", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    act(() => {
      terminal.find().search("err");
      terminal.find().search("");
    });
    act(() => terminal.host.reportSearch({ query: "err", resultCount: 3, resultIndex: 2 }));

    expect(terminal.host.named("search")).toHaveLength(1);
    expect(terminal.host.named("clearSearch")).toHaveLength(1);
    expect(terminal.named("find")).toEqual([
      { resultIndex: -1, resultCount: 0, limited: false, placement: "top" },
    ]);
  });

  it("reports only the results of its own terminal's current query", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);

    act(() => {
      terminal.find().search("e");
      terminal.find().search("er");
    });
    act(() => {
      terminal.host.reportSearch({ query: "e", resultCount: 9, resultIndex: 8 });
      terminal.host.reportSearch({ sessionId: "another", query: "er", resultCount: 5 });
      terminal.host.reportSearch({ query: "er", resultCount: 3, resultIndex: 2 });
    });

    expect(terminal.named("find")).toEqual([
      { resultIndex: 2, resultCount: 3, limited: false, placement: "top" },
    ]);
  });

  it("moves the find bar down while it would cover the current match", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    act(() => {
      // Cells of 10 by 20, and a bar over the four top rows' right 30 columns.
      terminal.host.surface().onViewResize({ width: 800, height: 480 });
      terminal.find().setWidgetSize({ width: 300, height: 80 });
      terminal.find().search("err");
    });
    const report = (matchRow: number, matchEndColumn: number) =>
      act(() =>
        terminal.host.reportSearch({
          query: "err",
          resultCount: 1,
          resultIndex: 0,
          matchRow,
          matchEndColumn,
        }),
      );

    report(3, 51);
    report(4, 51);
    report(3, 50);
    report(-1, -1);

    expect(terminal.named("find")).toMatchObject([
      { placement: "bottom" },
      { placement: "top" },
      { placement: "top" },
      { placement: "top" },
    ]);
  });

  it("stops listening for results once its stream is replaced", async () => {
    const terminal = mount();
    await terminal.render();
    await terminal.measure(80, 24);
    act(() => terminal.find().search("err"));
    const first = terminal.host.surface().sessionId;

    await terminal.update({ streamKey: "two" });
    act(() => terminal.host.reportSearch({ sessionId: first, query: "err", resultCount: 3 }));

    expect(terminal.named("find")).toEqual([]);
  });

  /** A view told of a hovered line, answering as the native one would. */
  async function hover(
    text: string,
    options: Partial<TerminalEmulatorProps> & { hyperlinks?: [string, string][] } = {},
  ) {
    const { hyperlinks = [], ...props } = options;
    const opened: unknown[][] = [];
    const terminal = mount({
      onOpenExternalUrl: (url) => void opened.push(["url", url]),
      onOpenLocalFileLink: (target, disposition) => void opened.push(["file", target, disposition]),
      ...props,
    });
    await terminal.render();
    await terminal.measure(80, 24);
    const spanOf = (needle: string) => {
      const start = text.indexOf(needle);
      return { start, end: start + needle.length };
    };
    const tell = (line: number, told = text) =>
      act(async () => {
        terminal.host.surface().onLinkLine({
          line,
          text: told,
          hyperlinks: hyperlinks.map(([uri, needle]) => {
            const { start, end } = spanOf(needle);
            return { uri, start, end };
          }),
        });
      });
    await tell(1);

    /** The linked text the view was last told to underline. */
    const links = (): string[] => {
      const [, , spans] = terminal.host.named("showLinks").at(-1) as [string, number, TextSpan[]];
      return spans.map(({ start, end }) => text.slice(start, end)).sort();
    };
    const click = (needle: string, side = false, line = 1) =>
      act(async () => {
        terminal.host.surface().onLinkClick({ line, offset: text.indexOf(needle), side });
      });
    return { terminal, opened, links, click, tell };
  }

  const asTarget = ({ text, path }: TerminalLocalFileLinkSource) => ({ raw: text, path });
  const resolveAsFile = async (source: TerminalLocalFileLinkSource) => asTarget(source);

  it("links the URLs of a line, without the punctuation around them", async () => {
    const line = await hover(
      "👉 see https://paseo.sh/docs?q=1#a, (http://localhost:8081/x) and http:// nothing.",
    );

    expect(line.links()).toEqual(["http://localhost:8081/x", "https://paseo.sh/docs?q=1#a"]);
    await line.click("https://paseo.sh", true);
    expect(line.opened).toEqual([["url", "https://paseo.sh/docs?q=1#a"]]);
  });

  it("opens the target of an OSC 8 link, whatever its text says", async () => {
    const line = await hover("docs and https://shown.example", {
      hyperlinks: [
        ["https://docs.example", "docs"],
        ["https://real.example", "https://shown.example"],
      ],
    });

    expect(line.links()).toEqual(["docs", "https://shown.example"]);
    await line.click("docs");
    await line.click("https://shown");
    expect(line.opened).toEqual([
      ["url", "https://docs.example"],
      ["url", "https://real.example"],
    ]);
  });

  it("ignores an OSC 8 link that is not to the web", async () => {
    const line = await hover("run this or https://paseo.sh", {
      hyperlinks: [
        ["javascript:alert(1)", "run"],
        ["file:///etc/passwd", "this"],
        ["mailto:a@b.c", "https://paseo.sh"],
      ],
    });

    // The text is still a link if it is one by itself.
    expect(line.links()).toEqual(["https://paseo.sh"]);
    await line.click("https://");
    expect(line.opened).toEqual([["url", "https://paseo.sh"]]);
  });

  it("links the files the workspace resolves, and opens them beside on request", async () => {
    const asked: unknown[] = [];
    const target = { raw: "src/app.ts:12:3", path: "/w/src/app.ts", lineStart: 12 };
    const line = await hover("at src/app.ts:12:3 and missing.ts, see https://x.example/a.ts", {
      onResolveLocalFileLink: async (source) => {
        asked.push(source);
        return source.path === "src/app.ts" ? target : null;
      },
    });

    expect(asked).toContainEqual({ text: "src/app.ts:12:3", path: "src/app.ts", lineStart: 12 });
    expect(line.links()).toEqual(["https://x.example/a.ts", "src/app.ts:12:3"]);
    await line.click("src/app.ts");
    await line.click("src/app.ts", true);
    expect(line.opened).toEqual([
      ["file", target, "main"],
      ["file", target, "side"],
    ]);
  });

  it("shows URLs while files are still being looked for", async () => {
    const line = await hover("src/app.ts https://paseo.sh", {
      onResolveLocalFileLink: () => new Promise(() => {}),
    });

    expect(line.links()).toEqual(["https://paseo.sh"]);
  });

  /** A workspace that answers about a file only when released. */
  function slowWorkspace() {
    const asked: TerminalLocalFileLinkSource[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resolveFile = async (source: TerminalLocalFileLinkSource) => {
      asked.push(source);
      await released;
      return asTarget(source);
    };
    return { asked, resolveFile, release: () => act(async () => release()) };
  }

  it("drops files resolved for a line the pointer has left", async () => {
    const workspace = slowWorkspace();
    const line = await hover("open src/old.ts", {
      onResolveLocalFileLink: workspace.resolveFile,
    });
    expect(workspace.asked).toMatchObject([{ path: "src/old.ts" }]);
    await line.tell(2, "nothing here");

    await workspace.release();

    expect(line.terminal.host.named("showLinks").at(-1)).toEqual(["showLinks", 2, []]);
    await line.click("src/old.ts");
    await line.click("src/old.ts", false, 2);
    expect(line.opened).toEqual([]);
  });

  it("drops files resolved for a stream that was replaced", async () => {
    const workspace = slowWorkspace();
    const line = await hover("open src/old.ts", {
      onResolveLocalFileLink: workspace.resolveFile,
    });
    expect(workspace.asked).toMatchObject([{ path: "src/old.ts" }]);
    const shown = line.terminal.host.named("showLinks").length;
    await line.terminal.update({ streamKey: "two" });

    await workspace.release();

    expect(line.terminal.host.named("showLinks")).toHaveLength(shown);
  });

  it("keeps the other links of a line when resolving a file fails", async () => {
    const line = await hover("src/app.ts https://paseo.sh", {
      onResolveLocalFileLink: async () => {
        throw new Error("the daemon is gone");
      },
    });

    expect(line.links()).toEqual(["https://paseo.sh"]);
  });

  it("opens a URL in the browser when the app gives no opener", async () => {
    const line = await hover("https://paseo.sh", { onOpenExternalUrl: undefined });

    await line.click("https://");

    expect(line.terminal.host.named("openInBrowser")).toEqual([
      ["openInBrowser", "https://paseo.sh"],
    ]);
  });

  it("asks for no files when the app cannot resolve them", async () => {
    const line = await hover("src/app.ts", { onResolveLocalFileLink: undefined });

    expect(line.links()).toEqual([]);
  });

  it("resolves a file with the workspace the app has now", async () => {
    const line = await hover("src/app.ts", { onResolveLocalFileLink: async () => null });
    await line.terminal.update({ onResolveLocalFileLink: resolveAsFile });

    await line.tell(2);

    expect(line.links()).toEqual(["src/app.ts"]);
  });
});
