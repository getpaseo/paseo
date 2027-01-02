import "@xterm/xterm/css/xterm.css";
import { page, userEvent } from "@vitest/browser/context";
import type { ITheme } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalInputModeState } from "@getpaseo/protocol/terminal-input-mode";
import { darkTheme, lightTheme } from "@/styles/theme";
import { contrastRatio } from "@/utils/color";
import type { TerminalFile } from "../file-paste";
import {
  encodeTerminalOutput,
  TerminalEmulatorRuntime,
  type TerminalClipboard,
} from "./terminal-emulator-runtime";

vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class WebglAddon {
    activate(): void {}
    dispose(): void {}
    onContextLoss(): void {}
  },
}));

interface TerminalSize {
  rows: number;
  cols: number;
  shouldClaim: boolean;
  forceClaim?: boolean;
}

interface TerminalKeyRecord {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

type BrowserTerminal = TerminalSize & {
  input: (data: string, wasUserInput?: boolean) => void;
  refresh: (start: number, end: number) => void;
  reset: () => void;
};

interface MountedTerminal {
  host: HTMLDivElement;
  root: HTMLDivElement;
  runtime: TerminalEmulatorRuntime;
  inputs: string[];
  sizes: TerminalSize[];
  terminalKeys: TerminalKeyRecord[];
  inputModeChanges: TerminalInputModeState[];
  openedUrls: string[];
  clipboard: FakeClipboard;
  filePastes: Promise<TerminalFile | null>[];
}

class FakeClipboard implements TerminalClipboard {
  text = "";
  textReads = 0;
  image: { mimeType: string; bytes: number[] } | null = null;
  imageReads = 0;

  async readText(): Promise<string> {
    this.textReads += 1;
    return this.text;
  }

  async read(): Promise<readonly Pick<ClipboardItem, "types" | "getType">[]> {
    this.imageReads += 1;
    const image = this.image;
    if (!image) {
      return [];
    }
    return [
      {
        types: ["text/html", image.mimeType],
        getType: async (type: string) => new Blob([new Uint8Array(image.bytes)], { type }),
      },
    ];
  }

  async writeText(text: string): Promise<void> {
    this.text = text;
  }
}

const mountedTerminals: MountedTerminal[] = [];

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
}

function terminalOutput(text: string): Uint8Array {
  return encodeTerminalOutput(text);
}

async function waitFor(input: { predicate: () => boolean; timeoutMs?: number }): Promise<void> {
  const startedAt = performance.now();
  const timeoutMs = input.timeoutMs ?? 2_000;

  while (!input.predicate()) {
    if (performance.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for terminal browser condition");
    }
    await nextFrame();
  }
}

function settleMountRefits(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 2_600));
}

interface CreateTerminalHostInput {
  width: number;
  height: number;
  scrollback?: number;
  isMac?: boolean;
  theme?: ITheme;
}

/** Text typed into xterm's textarea, as the browser reports a typed character. */
function typeText(mounted: MountedTerminal, text: string, options?: { composed?: boolean }): void {
  mounted.host.querySelector(".xterm-helper-textarea")?.dispatchEvent(
    new InputEvent("input", {
      data: text,
      inputType: "insertText",
      bubbles: true,
      composed: options?.composed ?? false,
    }),
  );
}

/** A native paste of plain text into xterm's textarea. */
function pasteText(mounted: MountedTerminal, text: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  mounted.host
    .querySelector(".xterm-helper-textarea")
    ?.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
}

function createTerminalHost(input: CreateTerminalHostInput): MountedTerminal {
  const root = document.createElement("div");
  root.style.width = `${input.width}px`;
  root.style.height = `${input.height}px`;
  root.style.position = "fixed";
  root.style.left = "0";
  root.style.top = "0";
  root.style.overflow = "hidden";

  const host = document.createElement("div");
  host.style.width = "100%";
  host.style.height = "100%";
  root.appendChild(host);
  document.body.appendChild(root);

  const sizes: TerminalSize[] = [];
  const inputs: string[] = [];
  const terminalKeys: TerminalKeyRecord[] = [];
  const inputModeChanges: TerminalInputModeState[] = [];
  const openedUrls: string[] = [];
  const clipboard = new FakeClipboard();
  const filePastes: Promise<TerminalFile | null>[] = [];
  const runtime = new TerminalEmulatorRuntime(
    input.isMac === undefined ? undefined : { isMac: input.isMac },
    clipboard,
  );
  runtime.setCallbacks({
    callbacks: {
      onInput: (data) => {
        inputs.push(data);
      },
      onResize: (size) => {
        sizes.push(size);
      },
      onTerminalKey: (key) => {
        terminalKeys.push(key);
      },
      onInputModeChange: (state) => {
        inputModeChanges.push(state);
      },
      onOpenExternalUrl: (url) => {
        openedUrls.push(url);
      },
      onFilePaste: (file) => {
        filePastes.push(file);
      },
    },
  });
  runtime.mount({
    root,
    host,
    scrollback: input.scrollback ?? 10_000,
    theme: input.theme ?? {
      background: "#0b0b0b",
      foreground: "#e6e6e6",
      cursor: "#e6e6e6",
    },
  });

  const mounted = {
    host,
    root,
    runtime,
    inputs,
    sizes,
    terminalKeys,
    inputModeChanges,
    openedUrls,
    clipboard,
    filePastes,
  };
  mountedTerminals.push(mounted);
  return mounted;
}

function latestSize(sizes: TerminalSize[]): TerminalSize {
  const size = sizes.at(-1);
  if (!size) {
    throw new Error("Terminal did not report a size");
  }
  return size;
}

function expectNoForcedSameSizeClaim(input: {
  sizes: TerminalSize[];
  startIndex: number;
  baseline: TerminalSize;
}): void {
  const forcedSameSizeClaims = input.sizes
    .slice(input.startIndex)
    .filter(
      (size) =>
        size.rows === input.baseline.rows &&
        size.cols === input.baseline.cols &&
        size.shouldClaim &&
        size.forceClaim,
    );
  expect(forcedSameSizeClaims).toEqual([]);
}

function getBrowserTerminal(): BrowserTerminal {
  const terminal = window.__paseoTerminal as BrowserTerminal | undefined;
  if (!terminal) {
    throw new Error("Expected xterm to be exposed for browser test inspection");
  }
  return terminal;
}

interface DispatchTerminalKeyInput {
  host: HTMLElement;
  key: string;
  keyCode?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

function dispatchTerminalKey(input: DispatchTerminalKeyInput): boolean {
  const textarea = input.host.querySelector<HTMLTextAreaElement>("textarea");
  if (!textarea) {
    throw new Error("Expected xterm textarea to be mounted");
  }
  textarea.focus();
  const event = new KeyboardEvent("keydown", {
    key: input.key,
    shiftKey: input.shiftKey ?? false,
    ctrlKey: input.ctrlKey ?? false,
    altKey: input.altKey ?? false,
    metaKey: input.metaKey ?? false,
    isComposing: input.isComposing ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (input.keyCode !== undefined) {
    // Synthetic KeyboardEvents always report keyCode 0; xterm's fallback encoder
    // switches on keyCode, so hardware-like events need it filled in.
    Object.defineProperty(event, "keyCode", { value: input.keyCode });
  }
  return textarea.dispatchEvent(event);
}

/** An OSC 8 hyperlink, the escape sequence CLIs such as gh and ls --hyperlink print. */
function hyperlink(input: { url: string; text: string }): string {
  return `\x1b]8;;${input.url}\x1b\\${input.text}\x1b]8;;\x1b\\`;
}

function writeLines(mounted: MountedTerminal, lines: string[]): Promise<void> {
  return new Promise((resolve) => {
    mounted.runtime.write({
      data: terminalOutput(lines.map((line) => `${line}\r\n`).join("")),
      onCommitted: resolve,
    });
  });
}

function cssColorToHex(value: string): string {
  const channels = (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  if (channels.length !== 3 || !channels.every(Number.isFinite)) {
    return value;
  }
  return `#${channels.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
}

interface RenderedText {
  color: string;
  backgroundColor: string;
  contrast: number;
}

/** Reads the colors xterm actually painted for the span holding `token`. */
function renderedText(
  mounted: MountedTerminal,
  token: string,
  fallbackBackground: string,
): RenderedText {
  const rows = mounted.host.querySelector<HTMLElement>(".xterm-rows");
  const span = [...(rows?.querySelectorAll<HTMLSpanElement>("span") ?? [])].find((entry) =>
    (entry.textContent ?? "").includes(token),
  );
  if (!rows || !span) {
    throw new Error(`Expected a rendered span containing ${token}`);
  }
  const style = getComputedStyle(span);
  const transparent =
    style.backgroundColor === "rgba(0, 0, 0, 0)" || style.backgroundColor === "transparent";
  const backgroundColor = transparent ? fallbackBackground : style.backgroundColor;
  return {
    color: style.color,
    backgroundColor,
    contrast: contrastRatio(cssColorToHex(style.color), cssColorToHex(backgroundColor)),
  };
}

async function expectReadableText(input: {
  mounted: MountedTerminal;
  token: string;
  background: string;
}): Promise<RenderedText> {
  await waitFor({
    predicate: () =>
      input.mounted.host.querySelector(".xterm-rows")?.textContent?.includes(input.token) ?? false,
    timeoutMs: 4_000,
  });
  const rendered = renderedText(input.mounted, input.token, input.background);
  expect(
    rendered.contrast,
    `${input.token} measured ${rendered.color} on ${rendered.backgroundColor} (${rendered.contrast.toFixed(2)}:1)`,
  ).toBeGreaterThanOrEqual(4.5);
  return rendered;
}

async function clickTerminalLink(input: {
  host: HTMLElement;
  row: number;
  col: number;
}): Promise<void> {
  const terminal = getBrowserTerminal();
  const screen = input.host.querySelector<HTMLElement>(".xterm-screen");
  if (!screen) {
    throw new Error("Expected xterm screen to be mounted");
  }
  const position = {
    x: (input.col + 0.5) * (screen.clientWidth / terminal.cols),
    y: (input.row + 0.5) * (screen.clientHeight / terminal.rows),
  };
  await userEvent.hover(screen, { position });
  await waitFor({
    predicate: () => input.host.querySelector(".xterm-cursor-pointer") !== null,
  });
  await userEvent.click(screen, { position });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const mounted of mountedTerminals.splice(0)) {
    mounted.runtime.unmount();
    mounted.root.remove();
  }
});

describe("terminal emulator runtime in a real browser", () => {
  it("passes configured scrollback to xterm", async () => {
    await page.viewport(900, 600);
    createTerminalHost({ width: 720, height: 360, scrollback: 42_000 });

    await waitFor({
      predicate: () => window.__paseoTerminal !== undefined,
    });

    expect(window.__paseoTerminal?.options.scrollback).toBe(42_000);
  });

  it("themes the IME composition view with the active terminal colors", async () => {
    await page.viewport(900, 600);
    const light = lightTheme.colors.terminal;
    const dark = darkTheme.colors.terminal;
    const mounted = createTerminalHost({ width: 720, height: 360, theme: light });

    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });
    const view = mounted.host.querySelector<HTMLElement>(".composition-view");
    expect(view).not.toBeNull();
    expect(cssColorToHex(getComputedStyle(view!).backgroundColor)).toBe(
      light.background.toLowerCase(),
    );
    expect(cssColorToHex(getComputedStyle(view!).color)).toBe(light.foreground.toLowerCase());
    expect(getComputedStyle(view!).textDecorationLine).toBe("underline");

    mounted.runtime.setTheme({ theme: dark });

    expect(cssColorToHex(getComputedStyle(view!).backgroundColor)).toBe(
      dark.background.toLowerCase(),
    );
    expect(cssColorToHex(getComputedStyle(view!).color)).toBe(dark.foreground.toLowerCase());
  });

  it("lets macOS IMEs commit full-width punctuation through Chromium's insertion path", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: true });

    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });

    expect(dispatchTerminalKey({ host: mounted.host, key: ".", keyCode: 190 })).toBe(true);
    expect(mounted.inputs).toEqual([]);
    typeText(mounted, "。", { composed: true });
    expect(mounted.inputs).toEqual(["。"]);

    // Shifted curly braces also commit full-width punctuation in Chinese/Japanese IMEs.
    expect(
      dispatchTerminalKey({ host: mounted.host, key: "{", keyCode: 219, shiftKey: true }),
    ).toBe(true);
    typeText(mounted, "「", { composed: true });
    expect(mounted.inputs).toEqual(["。", "「"]);
  });

  it("still delivers ordinary English punctuation once on macOS", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: true });

    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });
    mounted.runtime.focus();

    await userEvent.keyboard(".,/?{{}");
    expect(mounted.inputs.join("")).toBe(".,/?{}");
  });

  it("keeps non-mac, modified, pending-modifier, and composing punctuation on xterm's keydown path", async () => {
    await page.viewport(900, 600);
    const nonMac = createTerminalHost({ width: 720, height: 360, isMac: false });
    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });
    expect(dispatchTerminalKey({ host: nonMac.host, key: ".", keyCode: 190 })).toBe(false);
    expect(nonMac.inputs).toEqual(["."]);

    const mac = createTerminalHost({ width: 720, height: 360, isMac: true });
    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });

    // Hardware modifier shortcuts (e.g. Ctrl+[ -> ESC) keep xterm's keydown handling.
    expect(dispatchTerminalKey({ host: mac.host, key: "[", keyCode: 219, ctrlKey: true })).toBe(
      false,
    );
    expect(mac.inputs).toEqual(["\x1b"]);

    // Pending modifier chips still intercept punctuation keys through attachKeyEventHandler.
    mac.runtime.setPendingModifiers({
      pendingModifiers: { ctrl: true, alt: false, shift: false },
    });
    expect(dispatchTerminalKey({ host: mac.host, key: "[", keyCode: 219 })).toBe(false);
    expect(mac.terminalKeys).toEqual([
      { key: "[", ctrl: true, alt: false, shift: false, meta: false },
    ]);
    mac.runtime.setPendingModifiers({
      pendingModifiers: { ctrl: false, alt: false, shift: false },
    });

    // Active IME composition (either isComposing or keyCode 229 independently) stays on xterm's
    // keydown path so CompositionHelper continues handling the session.
    mac.inputs.length = 0;
    expect(dispatchTerminalKey({ host: mac.host, key: ".", keyCode: 190, isComposing: true })).toBe(
      false,
    );
    expect(mac.inputs).toEqual(["."]);

    mac.inputs.length = 0;
    const textarea = mac.host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    let textareaSawKeyCode229 = false;
    textarea.addEventListener(
      "keydown",
      () => {
        textareaSawKeyCode229 = true;
      },
      { once: true },
    );
    dispatchTerminalKey({ host: mac.host, key: ".", keyCode: 229, isComposing: false });
    expect(textareaSawKeyCode229).toBe(true);
    expect(mac.inputs).toEqual([]);
  });

  it("keeps iPad Safari reporting a Mac platform on xterm's keydown path", async () => {
    await page.viewport(900, 600);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
    );
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(5);

    const ipad = createTerminalHost({ width: 720, height: 360 });
    await waitFor({ predicate: () => window.__paseoTerminal !== undefined });

    expect(dispatchTerminalKey({ host: ipad.host, key: ".", keyCode: 190 })).toBe(false);
    expect(ipad.inputs).toEqual(["."]);
  });

  it("updates scrollback on the mounted xterm", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, scrollback: 10_000 });

    await waitFor({
      predicate: () => window.__paseoTerminal !== undefined,
    });
    const terminal = window.__paseoTerminal;

    mounted.runtime.setScrollback({ lines: 42_000 });

    expect(window.__paseoTerminal).toBe(terminal);
    expect(window.__paseoTerminal?.options.scrollback).toBe(42_000);
  });

  it("does not claim PTY ownership from passive mount refits", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await settleMountRefits();

    expect(mounted.sizes.length).toBeGreaterThan(1);
    expect(mounted.sizes.filter((size) => size.shouldClaim)).toEqual([]);

    const settledSize = latestSize(mounted.sizes);
    mounted.runtime.resize({ forceClaim: true, shouldClaim: true });

    expect(mounted.sizes.filter((size) => size.shouldClaim)).toEqual([
      { ...settledSize, shouldClaim: true, forceClaim: true },
    ]);
  });

  it("reports a larger PTY size when the terminal container grows", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 360, height: 180 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    const initialSize = latestSize(mounted.sizes);

    mounted.root.style.width = "720px";
    mounted.root.style.height = "360px";
    await nextFrame();
    mounted.runtime.resize({ forceRefresh: true, shouldClaim: true });

    await waitFor({
      predicate: () => {
        const size = latestSize(mounted.sizes);
        return size.cols > initialSize.cols && size.rows > initialSize.rows;
      },
    });

    const grownSize = latestSize(mounted.sizes);
    expect(grownSize.cols).toBeGreaterThan(initialSize.cols);
    expect(grownSize.rows).toBeGreaterThan(initialSize.rows);
    expect(grownSize.shouldClaim).toBe(true);
  });

  it("keeps passive container measurements local after another client can claim", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 360, height: 180 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await settleMountRefits();
    const initialSize = latestSize(mounted.sizes);
    mounted.sizes.length = 0;

    mounted.root.style.width = "720px";
    mounted.root.style.height = "360px";

    await waitFor({
      predicate: () =>
        mounted.sizes.some((size) => size.cols > initialSize.cols && size.rows > initialSize.rows),
    });

    expect(mounted.sizes.filter((size) => size.shouldClaim)).toEqual([]);
  });

  it("keeps visual viewport keyboard refits passive", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 360, height: 180 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await settleMountRefits();
    mounted.sizes.length = 0;

    mounted.root.style.width = "720px";
    mounted.root.style.height = "360px";
    expect(window.visualViewport).not.toBeNull();
    window.visualViewport?.dispatchEvent(new Event("resize"));

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    expect(mounted.sizes.filter((size) => size.shouldClaim)).toEqual([]);
  });

  it("keeps browser window refits passive", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 360, height: 180 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await settleMountRefits();
    mounted.sizes.length = 0;

    mounted.root.style.width = "720px";
    mounted.root.style.height = "360px";
    window.dispatchEvent(new Event("resize"));

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    expect(mounted.sizes.filter((size) => size.shouldClaim)).toEqual([]);
  });

  it("does not force-claim a same-size resize while forwarding ordinary terminal input", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    const sizeCount = mounted.sizes.length;
    const sizeBeforeInput = latestSize(mounted.sizes);
    const terminal = getBrowserTerminal();

    terminal.input("a", true);

    await waitFor({ predicate: () => mounted.inputs.length > 0 });

    expect(mounted.inputs.at(-1)).toBe("a");
    expectNoForcedSameSizeClaim({
      sizes: mounted.sizes,
      startIndex: sizeCount,
      baseline: sizeBeforeInput,
    });
  });

  it("pastes through xterm's input producer", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    mounted.runtime.paste("legacy renderer paste");

    await waitFor({ predicate: () => mounted.inputs.length > 0 });
    expect(mounted.inputs).toEqual(["legacy renderer paste"]);
  });

  it.skipIf(!navigator.platform.includes("Linux")).each([
    {
      mode: "mouse tracking",
      sequence: "\x1b[?1000h\x1b[?1006h",
      shiftKey: false,
      reportsMouse: true,
    },
    { mode: "shell", sequence: "", shiftKey: false, reportsMouse: false },
    {
      mode: "forced selection",
      sequence: "\x1b[?1000h\x1b[?1006h",
      shiftKey: true,
      reportsMouse: false,
    },
  ])(
    "routes a middle click in $mode to one input path",
    async ({ sequence, shiftKey, reportsMouse }) => {
      const mounted = createTerminalHost({ width: 720, height: 360 });
      await new Promise<void>((resolve) =>
        mounted.runtime.write({ data: terminalOutput(sequence + "ready"), onCommitted: resolve }),
      );
      const screen = mounted.host.querySelector(".xterm-screen")!;
      const bounds = screen.getBoundingClientRect();
      const mouse = {
        button: 1,
        bubbles: true,
        cancelable: true,
        shiftKey,
        clientX: bounds.x + 2,
        clientY: bounds.y + 2,
      };

      screen.dispatchEvent(new MouseEvent("mousedown", { ...mouse, buttons: 4 }));
      const release = new MouseEvent("mouseup", mouse);
      screen.dispatchEvent(release);

      expect(mounted.inputs).toEqual(reportsMouse ? ["\x1b[<1;1;1M", "\x1b[<1;1;1m"] : []);
      expect(release.defaultPrevented).toBe(reportsMouse);
    },
  );

  it("pastes clipboard text on Ctrl+V without reading the clipboard image", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: false });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    mounted.clipboard.text = "clipboard text";
    mounted.clipboard.image = { mimeType: "image/png", bytes: [1, 2, 3] };

    dispatchTerminalKey({ host: mounted.host, key: "v", ctrlKey: true });

    expect(mounted.filePastes).toHaveLength(1);
    await expect(mounted.filePastes[0]).resolves.toBeNull();
    expect(mounted.inputs).toEqual(["clipboard text"]);
    expect(mounted.clipboard.imageReads).toBe(0);
  });

  it("hands the clipboard image to onFilePaste on Ctrl+V when there is no text", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: false });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    mounted.clipboard.image = { mimeType: "image/jpeg", bytes: [1, 2, 3] };

    dispatchTerminalKey({ host: mounted.host, key: "v", ctrlKey: true });

    expect(mounted.filePastes).toHaveLength(1);
    await expect(mounted.filePastes[0]).resolves.toEqual({
      fileName: "clipboard.jpg",
      mimeType: "image/jpeg",
      bytes: new Uint8Array([1, 2, 3]),
    });
    expect(mounted.inputs).toEqual([]);
  });

  it("takes file-only paste events at xterm's input before xterm pastes empty text", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    });

    mounted.host.querySelector(".xterm-helper-textarea")!.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(mounted.filePastes).toHaveLength(1);
    await expect(mounted.filePastes[0]).resolves.toEqual({
      fileName: "shot.png",
      mimeType: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    });
    await nextFrame();
    expect(mounted.inputs).toEqual([]);
  });

  it("leaves paste events with text to xterm", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "echo hi");
    transfer.items.add(new File([new Uint8Array([1])], "shot.png", { type: "image/png" }));

    mounted.host
      .querySelector(".xterm-helper-textarea")!
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }),
      );

    await waitFor({ predicate: () => mounted.inputs.length > 0 });
    expect(mounted.inputs).toEqual(["echo hi"]);
    expect(mounted.filePastes).toEqual([]);
  });

  it("refreshes visible rows on a forced same-size resize", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    const terminal = getBrowserTerminal();
    const refreshCalls: Array<[number, number]> = [];
    const originalRefresh = terminal.refresh.bind(terminal);
    terminal.refresh = (start, end) => {
      refreshCalls.push([start, end]);
      originalRefresh(start, end);
    };

    mounted.runtime.resize({ forceRefresh: true, shouldClaim: false });

    await waitFor({ predicate: () => refreshCalls.length > 0 });
    expect(refreshCalls.at(-1)).toEqual([0, terminal.rows - 1]);
  });

  it("intercepts Shift+Enter only after enhanced terminal input mode is active", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    dispatchTerminalKey({
      host: mounted.host,
      key: "Enter",
      shiftKey: true,
    });
    await nextFrame();

    expect(mounted.terminalKeys).toEqual([]);

    mounted.runtime.write({ data: terminalOutput("\x1b[>7u") });
    await waitFor({
      predicate: () =>
        mounted.inputModeChanges.some(
          (state) => state.kittyKeyboardFlags === 7 && !state.win32InputMode,
        ),
    });

    dispatchTerminalKey({
      host: mounted.host,
      key: "Enter",
      shiftKey: true,
    });
    await nextFrame();

    expect(mounted.terminalKeys).toEqual([
      {
        key: "Enter",
        ctrl: false,
        shift: true,
        alt: false,
        meta: false,
      },
    ]);

    mounted.terminalKeys.length = 0;
    mounted.runtime.write({ data: terminalOutput("\x1b[=0;0u\x1b[?9001h") });
    await waitFor({
      predicate: () =>
        mounted.inputModeChanges.some(
          (state) => state.kittyKeyboardFlags === 0 && state.win32InputMode,
        ),
    });

    dispatchTerminalKey({
      host: mounted.host,
      key: "Enter",
      shiftKey: true,
    });
    await nextFrame();

    expect(mounted.terminalKeys).toEqual([
      {
        key: "Enter",
        ctrl: false,
        shift: true,
        alt: false,
        meta: false,
      },
    ]);

    const sizeCount = mounted.sizes.length;
    const sizeBeforeKey = latestSize(mounted.sizes);
    mounted.terminalKeys.length = 0;

    dispatchTerminalKey({
      host: mounted.host,
      key: "Enter",
      shiftKey: true,
    });
    await nextFrame();

    expect(mounted.terminalKeys).toEqual([
      {
        key: "Enter",
        ctrl: false,
        shift: true,
        alt: false,
        meta: false,
      },
    ]);
    expectNoForcedSameSizeClaim({
      sizes: mounted.sizes,
      startIndex: sizeCount,
      baseline: sizeBeforeKey,
    });
  });

  it("translates mac editing shortcuts into shell editing sequences", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: true });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    dispatchTerminalKey({ host: mounted.host, key: "ArrowRight", keyCode: 39 });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowLeft", keyCode: 37, metaKey: true });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowRight", keyCode: 39, metaKey: true });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowLeft", keyCode: 37, altKey: true });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowRight", keyCode: 39, altKey: true });
    dispatchTerminalKey({ host: mounted.host, key: "Backspace", keyCode: 8, metaKey: true });
    await nextFrame();

    expect(mounted.inputs).toEqual([
      "\x1b[C", // plain arrow keeps xterm's default encoding
      "\x01", // cmd+left -> line start
      "\x05", // cmd+right -> line end
      "\x1bb", // option+left -> word back
      "\x1bf", // option+right -> word forward
      "\x15", // cmd+backspace -> kill line
    ]);
    expect(mounted.terminalKeys).toEqual([]);
  });

  it.each([true, false])("keeps pending modifier chips authoritative (isMac=%s)", async (isMac) => {
    const mounted = createTerminalHost({ width: 720, height: 360, isMac });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    mounted.runtime.setPendingModifiers({
      pendingModifiers: { ctrl: true, alt: false, shift: false },
    });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowLeft", keyCode: 37, altKey: true });
    await nextFrame();
    expect(mounted.inputs).toEqual([]);
    expect(mounted.terminalKeys).toEqual([
      { key: "ArrowLeft", ctrl: true, alt: true, shift: false, meta: false },
    ]);
  });

  it("keeps cmd+shift+arrow free for app-level shortcuts", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: true });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    dispatchTerminalKey({
      host: mounted.host,
      key: "ArrowRight",
      keyCode: 39,
      metaKey: true,
      shiftKey: true,
    });
    await nextFrame();

    expect(mounted.inputs).toEqual([]);
    expect(mounted.terminalKeys).toEqual([]);
  });

  it("does not remap modified arrows on non-mac platforms", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360, isMac: false });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    dispatchTerminalKey({ host: mounted.host, key: "ArrowRight", keyCode: 39, metaKey: true });
    dispatchTerminalKey({ host: mounted.host, key: "ArrowRight", keyCode: 39, altKey: true });
    await nextFrame();

    // Meta+arrow is ignored by xterm; alt+arrow takes xterm's generic encoding.
    expect(mounted.inputs).toEqual(["\x1b[1;3C"]);
  });

  it.each([
    { name: "DA1", bytes: "\x1b[c" },
    { name: "DA1-zero", bytes: "\x1b[0c" },
    { name: "DA2", bytes: "\x1b[>c" },
    { name: "DA3", bytes: "\x1b[=c" },
    { name: "XTVERSION", bytes: "\x1b[>q" },
    { name: "DSR-5", bytes: "\x1b[5n" },
    { name: "DSR-6", bytes: "\x1b[6n" },
    { name: "DSR-?6", bytes: "\x1b[?6n" },
    { name: "DSR-?996-color-scheme", bytes: "\x1b[?996n" },
    { name: "DECRQM", bytes: "\x1b[1$p" },
    { name: "DECRQM-?", bytes: "\x1b[?1$p" },
    { name: "DECRQM-?2031", bytes: "\x1b[?2031$p" },
    { name: "DECRQSS", bytes: "\x1bP$qm\x1b\\" },
    { name: "OSC-10-foreground-color", bytes: "\x1b]10;?\x07" },
    { name: "OSC-11-background-color", bytes: "\x1b]11;?\x07" },
    { name: "OSC-12-cursor-color", bytes: "\x1b]12;?\x07" },
    { name: "OSC-4-palette-color", bytes: "\x1b]4;0;?\x07\x1b]4;15;?\x07" },
  ])("does not emit a PTY input reply for $name", async ({ bytes }) => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    mounted.runtime.write({ data: terminalOutput(bytes) });
    await nextFrame();
    await nextFrame();

    expect(mounted.inputs).toEqual([]);
  });

  // The daemon owns DEC 2031: it sends one ESC[?997;Nn per palette switch. A browser
  // report on top of that delivers the switch twice.
  it("does not emit a PTY input report when the theme changes under DEC 2031", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    const writeCommitted = (bytes: string) =>
      new Promise<void>((resolve) =>
        mounted.runtime.write({ data: terminalOutput(bytes), onCommitted: resolve }),
      );

    mounted.runtime.setTheme({ theme: { background: "#ffffff", foreground: "#1a1a1e" } });
    await writeCommitted("\x1b[?2031h");
    mounted.runtime.setTheme({ theme: { background: "#181b1a", foreground: "#fafafa" } });
    mounted.runtime.setTheme({ theme: { background: "#ffffff", foreground: "#1a1a1e" } });
    await writeCommitted("\x1b]11;#000000\x07");
    await nextFrame();

    expect(mounted.inputs).toEqual([]);
  });

  it("replays snapshots without synchronously resetting the visible terminal", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    const terminal = getBrowserTerminal();
    const originalReset = terminal.reset.bind(terminal);
    const reset = vi.fn(originalReset);
    terminal.reset = reset;

    mounted.runtime.replay({ type: "begin", rows: terminal.rows, cols: terminal.cols });
    mounted.runtime.replay({ type: "data", data: terminalOutput("prompt") });
    mounted.runtime.replay({ type: "end" });
    expect(reset).not.toHaveBeenCalled();
    await nextFrame();
  });

  it("opens OSC 8 hyperlinks the same way as plain-text URLs", async () => {
    await page.viewport(900, 600);
    const mounted = createTerminalHost({ width: 720, height: 360 });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    await writeLines(mounted, [
      hyperlink({ url: "https://example.com/osc8", text: "example" }),
      "https://example.com/plain",
    ]);

    await clickTerminalLink({ host: mounted.host, row: 1, col: 4 });
    await clickTerminalLink({ host: mounted.host, row: 0, col: 2 });

    expect(mounted.openedUrls).toEqual(["https://example.com/plain", "https://example.com/osc8"]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("keeps ANSI white, bright white, and yellow text readable in the light terminal", async () => {
    await page.viewport(900, 600);
    const theme = lightTheme.colors.terminal;
    const mounted = createTerminalHost({ width: 720, height: 360, theme });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await writeLines(mounted, [
      "\x1b[37mWHITE_TEXT\x1b[0m \x1b[97mBRIGHT_WHITE_TEXT\x1b[0m \x1b[33mYELLOW_TEXT\x1b[0m",
    ]);
    for (const token of ["WHITE_TEXT", "BRIGHT_WHITE_TEXT", "YELLOW_TEXT"]) {
      await expectReadableText({ mounted, token, background: theme.background ?? "#ffffff" });
    }
  });

  it("keeps ANSI black text readable in the dark terminal", async () => {
    await page.viewport(900, 600);
    const theme = darkTheme.colors.terminal;
    const mounted = createTerminalHost({ width: 720, height: 360, theme });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await writeLines(mounted, ["\x1b[30mBLACK_TEXT\x1b[0m"]);
    await expectReadableText({
      mounted,
      token: "BLACK_TEXT",
      background: theme.background ?? "#181b1a",
    });
  });

  it("keeps a white cell background white and its black text readable", async () => {
    await page.viewport(900, 600);
    const theme = lightTheme.colors.terminal;
    const mounted = createTerminalHost({ width: 720, height: 360, theme });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await writeLines(mounted, ["\x1b[30;47mBLACK_ON_WHITE_CELL\x1b[0m"]);
    const rendered = await expectReadableText({
      mounted,
      token: "BLACK_ON_WHITE_CELL",
      background: theme.background ?? "#ffffff",
    });
    expect(rendered.backgroundColor, "white cell backgrounds keep their palette color").toBe(
      "rgb(255, 255, 255)",
    );
  });

  it("keeps the dark terminal's readable ANSI white colors unchanged", async () => {
    await page.viewport(900, 600);
    const theme = darkTheme.colors.terminal;
    const mounted = createTerminalHost({ width: 720, height: 360, theme });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    await writeLines(mounted, ["\x1b[37mWHITE_TEXT\x1b[0m \x1b[97mBRIGHT_WHITE_TEXT\x1b[0m"]);
    const white = await expectReadableText({
      mounted,
      token: "WHITE_TEXT",
      background: theme.background ?? "#181b1a",
    });
    const brightWhite = await expectReadableText({
      mounted,
      token: "BRIGHT_WHITE_TEXT",
      background: theme.background ?? "#181b1a",
    });
    expect(cssColorToHex(white.color)).toBe(theme.white.toLowerCase());
    expect(cssColorToHex(brightWhite.color)).toBe(theme.brightWhite.toLowerCase());
  });
});

describe("incremental replay lifecycle", () => {
  it.each(["clear", "remount"] as const)(
    "recovers live input after interrupted replay and %s",
    async (cleanup) => {
      const mounted = createTerminalHost({ width: 720, height: 360 });
      mounted.runtime.replay({ type: "begin", rows: 30, cols: 120 });
      mounted.root.style.width = "360px";
      mounted.runtime.resize({ shouldClaim: false });
      mounted.runtime.replay({ type: "data", data: terminalOutput("interrupted") });
      if (cleanup === "clear")
        await new Promise<void>((resolve) => mounted.runtime.clear({ onCommitted: resolve }));
      else {
        mounted.runtime.unmount();
        mounted.runtime.mount({
          root: mounted.root,
          host: mounted.host,
          scrollback: 1000,
          theme: {},
        });
      }
      await new Promise<void>((resolve) =>
        mounted.runtime.write({ data: terminalOutput("live"), onCommitted: resolve }),
      );
      getBrowserTerminal().input("user-input", true);
      expect(mounted.inputs).toContain("user-input");
      expect(getBrowserTerminal().cols).toBeLessThan(60);
    },
  );

  it("suppresses generated replies until queued replay chunks commit after end", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    mounted.runtime.replay({ type: "begin" });
    mounted.runtime.replay({ type: "data", data: terminalOutput("\x1b[18t") });
    mounted.runtime.replay({ type: "data", data: terminalOutput("\x1b[18t") });
    mounted.runtime.replay({ type: "end" });
    await new Promise<void>((resolve) =>
      mounted.runtime.write({ data: terminalOutput("committed"), onCommitted: resolve }),
    );
    expect(mounted.inputs).toEqual([]);
    await new Promise<void>((resolve) =>
      mounted.runtime.write({ data: terminalOutput("\x1b[18t"), onCommitted: resolve }),
    );
    expect(mounted.inputs).toHaveLength(1);
    expect(mounted.inputs[0]?.startsWith("\x1b[8;")).toBe(true);
  });

  it("keeps what the user types, but not pastes, while a replay is still parsing", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    await waitFor({ predicate: () => mounted.sizes.length > 0 });
    mounted.runtime.replay({ type: "begin" });
    mounted.runtime.replay({ type: "data", data: terminalOutput("\x1b]4;1;?\x07restored") });
    mounted.runtime.replay({ type: "end" });

    typeText(mounted, "a");
    pasteText(mounted, "echo one\necho two\n");
    typeText(mounted, "f");
    await new Promise<void>((resolve) =>
      mounted.runtime.write({ data: terminalOutput("live"), onCommitted: resolve }),
    );

    expect(mounted.inputs).toEqual(["a", "f"]);
  });

  it("suppresses DOM, shortcut, and imperative pastes while allowPaste is false, while keeping typed keys", async () => {
    const mounted = createTerminalHost({
      width: 720,
      height: 360,
      isMac: false,
    });
    mounted.clipboard.text = "echo from-clipboard\nrm -rf /tmp/nope\n";
    await waitFor({ predicate: () => mounted.sizes.length > 0 });

    mounted.runtime.setAllowPaste(false);
    typeText(mounted, "a");
    pasteText(mounted, "echo one\necho two\n");
    mounted.runtime.paste("echo imperative\n");
    const textarea = mounted.host.querySelector(".xterm-helper-textarea");
    expect(textarea).not.toBeNull();
    const ctrlV = new KeyboardEvent("keydown", {
      key: "v",
      code: "KeyV",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea!.dispatchEvent(ctrlV);
    expect(ctrlV.defaultPrevented).toBe(true);
    expect(mounted.clipboard.textReads).toBe(0);
    typeText(mounted, "b");
    expect(mounted.inputs).toEqual(["a", "b"]);

    mounted.runtime.setAllowPaste(true);
    pasteText(mounted, "echo live\n");
    expect(mounted.inputs).toEqual(["a", "b", "echo live\r"]);
  });

  it("measures emoji clusters with the daemon's grapheme widths and copies them intact", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    const text = "A😀B❤️C👋🏽D👨‍👩‍👧E";
    await new Promise<void>((resolve) =>
      mounted.runtime.write({ data: terminalOutput(text), onCommitted: resolve }),
    );

    const terminal = window.__paseoTerminal;
    if (!terminal) {
      throw new Error("Expected the browser terminal to be mounted");
    }
    const line = terminal.buffer.active.getLine(terminal.buffer.active.cursorY);
    const cells = Array.from({ length: 13 }, (_, col) => {
      const cell = line?.getCell(col);
      return { chars: cell?.getChars(), width: cell?.getWidth() };
    });

    expect(cells).toEqual([
      { chars: "A", width: 1 },
      { chars: "😀", width: 2 },
      { chars: "", width: 0 },
      { chars: "B", width: 1 },
      { chars: "❤️", width: 2 },
      { chars: "", width: 0 },
      { chars: "C", width: 1 },
      { chars: "👋🏽", width: 2 },
      { chars: "", width: 0 },
      { chars: "D", width: 1 },
      { chars: "👨‍👩‍👧", width: 2 },
      { chars: "", width: 0 },
      { chars: "E", width: 1 },
    ]);
    expect(terminal.buffer.active.cursorX).toBe(13);

    terminal.select(0, terminal.buffer.active.cursorY, 13);
    expect(terminal.getSelection()).toBe(text);
  });

  // A host without grapheme widths answers cursor reports and replays with its
  // own table. The web client keeps the Unicode 11 table it used before.
  it("measures with the legacy table for hosts without grapheme widths", async () => {
    const mounted = createTerminalHost({ width: 720, height: 360 });
    const terminal = window.__paseoTerminal;
    if (!terminal) {
      throw new Error("Expected the browser terminal to be mounted");
    }
    const buffer = terminal.buffer;
    async function cursorAfter(text: string): Promise<number> {
      await new Promise<void>((resolve) =>
        mounted.runtime.write({ data: terminalOutput(`\r\n${text}`), onCommitted: resolve }),
      );
      return buffer.active.cursorX;
    }

    mounted.runtime.setCharacterWidths({ widths: "legacy" });
    expect([await cursorAfter("A😀B"), await cursorAfter("A❤️B")]).toEqual([4, 3]);

    mounted.runtime.setCharacterWidths({ widths: "graphemes" });
    expect([await cursorAfter("A😀B"), await cursorAfter("A❤️B")]).toEqual([4, 4]);
  });
});

it("restores fitted web geometry after replay before live output", async () => {
  const mounted = createTerminalHost({ width: 720, height: 360 });
  await settleMountRefits();
  const local = latestSize(mounted.sizes);
  mounted.runtime.replay({ type: "begin", rows: 30, cols: 120 });
  mounted.runtime.replay({ type: "data", data: terminalOutput("x".repeat(100)) });
  mounted.runtime.replay({ type: "end" });
  await new Promise<void>((resolve) =>
    mounted.runtime.write({ data: terminalOutput("LIVE"), onCommitted: resolve }),
  );
  expect(getBrowserTerminal().cols).toBe(latestSize(mounted.sizes).cols);
  expect(getBrowserTerminal().cols).toBeLessThan(120);
  expect(getBrowserTerminal().rows).toBe(local.rows);
  mounted.runtime.resize({ forceClaim: true, shouldClaim: true });
  expect(getBrowserTerminal().cols).toBe(latestSize(mounted.sizes).cols);
});

it("defers layout fit until all replay chunks commit", async () => {
  const mounted = createTerminalHost({ width: 720, height: 360 });
  await settleMountRefits();
  mounted.runtime.replay({ type: "begin", rows: 30, cols: 120 });
  mounted.runtime.replay({ type: "data", data: terminalOutput("first") });
  await waitFor({ predicate: () => getBrowserTerminal().cols === 120 });
  mounted.root.style.width = "360px";
  mounted.runtime.resize({ shouldClaim: true, forceClaim: true, forceRefresh: true });
  await nextFrame();
  expect(getBrowserTerminal().cols).toBe(120);
  mounted.runtime.replay({ type: "data", data: terminalOutput("\x1b[2;110Hsecond") });
  mounted.runtime.replay({ type: "end" });
  await new Promise<void>((resolve) =>
    mounted.runtime.write({ data: terminalOutput("LIVE"), onCommitted: resolve }),
  );
  expect(getBrowserTerminal().cols).toBe(latestSize(mounted.sizes).cols);
  expect(getBrowserTerminal().cols).toBeLessThan(60);
  expect(latestSize(mounted.sizes)).toMatchObject({ shouldClaim: true, forceClaim: true });
  mounted.runtime.resize({ shouldClaim: true, forceClaim: true });
  expect(getBrowserTerminal().cols).toBe(latestSize(mounted.sizes).cols);
});
