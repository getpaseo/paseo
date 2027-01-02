import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { LigaturesAddon } from "@xterm/addon-ligatures/lib/addon-ligatures.mjs";
import { Terminal, type ITheme, type IMarker } from "@xterm/xterm";
import type { TerminalReplayEvent } from "@getpaseo/client";
import type { TerminalCharacterWidths } from "../character-widths";
import {
  type TerminalInputModeState,
  TerminalInputModeTracker,
  terminalInputModeStatesEqual,
} from "@getpaseo/protocol/terminal-input-mode";
import {
  type PendingTerminalModifiers,
  hasPendingTerminalModifiers,
  isAppleHandheldPlatform,
  isTerminalModifierDomKey,
  mergeTerminalModifiers,
  normalizeDomTerminalKey,
  normalizeTerminalTransportKey,
  resolveMacTerminalEditingShortcut,
  shouldInterceptDomTerminalKey,
} from "@/utils/terminal-keys";
import { createTerminalLocalFileLinkProvider } from "../local-links/terminal-local-link-provider";
import type {
  TerminalFindHandle,
  TerminalFindResult,
  TerminalKeyEvent,
  TerminalLocalFileLinkSource,
  TerminalLocalFileLinkTarget,
  TerminalOutputData,
  TerminalReplayCommitResult,
  TerminalResizeEvent,
} from "@/components/terminal-emulator-contract";
import { isFindShortcut, type FindShortcutPlatform } from "@/pane-find/find-shortcut";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { isMacUserAgent } from "@/utils/mac-user-agent";
import { resolveTerminalFontFamily, resolveTerminalFontSize } from "./terminal-font";
import { imageExtension, readTerminalFile, type TerminalFile } from "../file-paste";

const FIND_HIGHLIGHT_LIMIT = 20_000;
const LEADING_CSS_WHITESPACE = /^[ \t\r\n\f]+/;
const wrappedCanvasFontSetters = new WeakSet<(value: string) => void>();

interface CanvasFontRealm {
  document?: Document;
  CanvasRenderingContext2D?: { prototype: CanvasRenderingContext2D };
  OffscreenCanvasRenderingContext2D?: { prototype: OffscreenCanvasRenderingContext2D };
}

function rejectsLeadingCanvasFontWhitespace(targetWindow: CanvasFontRealm): boolean {
  const context = targetWindow.document?.createElement("canvas").getContext("2d");
  if (!context) {
    return false;
  }
  context.font = " normal 24px monospace";
  const withLeadingSpace = context.font;
  context.font = "normal 24px monospace";
  const withoutLeadingSpace = context.font;
  return withLeadingSpace !== withoutLeadingSpace;
}

// @xterm/addon-webgl builds non-italic canvas font strings with a leading space
// (`" normal 16px ..."`). Electron/Chromium builds carrying Chromium's ParseFont
// change without its ConsumeWhitespace follow-up (electron/electron#55616,
// xtermjs/xterm.js#6297) reject leading whitespace on ctx.font and fall back to
// `10px sans-serif`. Probe once per realm and trim leading CSS whitespace only
// when the runtime actually rejects it. Remove once @xterm/addon-webgl trims its
// canvas font strings upstream.
function ensureCanvasFontLeadingWhitespaceFix(targetWindow: CanvasFontRealm): void {
  const primarySet = targetWindow.CanvasRenderingContext2D?.prototype
    ? Object.getOwnPropertyDescriptor(targetWindow.CanvasRenderingContext2D.prototype, "font")?.set
    : undefined;
  if (primarySet && wrappedCanvasFontSetters.has(primarySet)) {
    return;
  }
  if (!rejectsLeadingCanvasFontWhitespace(targetWindow)) {
    return;
  }

  for (const constructor of [
    targetWindow.CanvasRenderingContext2D,
    targetWindow.OffscreenCanvasRenderingContext2D,
  ]) {
    const prototype = constructor?.prototype;
    const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, "font") : undefined;
    if (
      !prototype ||
      !descriptor?.set ||
      !descriptor.configurable ||
      wrappedCanvasFontSetters.has(descriptor.set)
    ) {
      continue;
    }
    const originalSet = descriptor.set;
    const wrappedSet = function (
      this: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
      value: string,
    ): void {
      if (typeof value === "string" && value.length > 0) {
        const firstCode = value.charCodeAt(0);
        if (
          firstCode === 0x20 ||
          firstCode === 0x09 ||
          firstCode === 0x0a ||
          firstCode === 0x0c ||
          firstCode === 0x0d
        ) {
          originalSet.call(this, value.replace(LEADING_CSS_WHITESPACE, ""));
          return;
        }
      }
      originalSet.call(this, value);
    };
    wrappedCanvasFontSetters.add(wrappedSet);
    Object.defineProperty(prototype, "font", {
      ...descriptor,
      set: wrappedSet,
    });
  }
}

export interface TerminalEmulatorRuntimeMountInput {
  root: HTMLDivElement;
  host: HTMLDivElement;
  scrollback: number;
  theme: ITheme;
  fontFamily?: string;
  fontSize?: number;
}

export interface TerminalEmulatorRuntimeCallbacks {
  onFindRequest?: () => void;
  onFindResult?: (result: TerminalFindResult) => void;
  onInput?: (data: string) => Promise<void> | void;
  onResize?: (input: TerminalResizeEvent) => Promise<void> | void;
  onTerminalKey?: (input: TerminalKeyEvent) => Promise<void> | void;
  onPendingModifiersConsumed?: () => Promise<void> | void;
  onOpenExternalUrl?: (url: string) => Promise<void> | void;
  onResolveLocalFileLink?: (
    source: TerminalLocalFileLinkSource,
  ) => Promise<TerminalLocalFileLinkTarget | null> | TerminalLocalFileLinkTarget | null;
  onOpenLocalFileLink?: (
    target: TerminalLocalFileLinkTarget,
    disposition: "main" | "side",
  ) => Promise<void> | void;
  onInputModeChange?: (state: TerminalInputModeState) => Promise<void> | void;
  /** A paste gesture that can carry a file; resolves to null when it carried none. */
  onFilePaste?: (file: Promise<TerminalFile | null>) => void;
}

export interface TerminalResizeRequest {
  forceRefresh?: boolean;
  shouldClaim?: boolean;
  forceClaim?: boolean;
}

export function createTerminalResizeEvent(input: {
  rows: number;
  cols: number;
  shouldClaim: boolean;
  forceClaim: boolean;
}): TerminalResizeEvent {
  return {
    rows: input.rows,
    cols: input.cols,
    shouldClaim: input.shouldClaim,
    forceClaim: input.shouldClaim && input.forceClaim,
  };
}

interface TerminalEmulatorRuntimeDisposables {
  disposeInput: () => void;
  disconnectResizeObserver: () => void;
  removeWindowResize: () => void;
  removeWindowFocus: () => void;
  removeDocumentVisibilityChange: () => void;
  removeVisualViewportResize: () => void;
  clearFitTimeouts: () => void;
  removeFontListeners: () => void;
  removeFilePasteListener: () => void;
  removeImePunctuationListener: () => void;
  removeMiddleClickListeners: () => void;
  removeUserInputListeners: () => void;
  restoreDocumentStyles: () => void;
  restoreViewportStyles: () => void;
  disposeFitAddon: () => void;
  disposeWebglAddon: () => void;
  disposeTerminal: () => void;
}

interface TerminalOutputOperation {
  type: "write" | "clear" | "snapshot" | "fit";
  data: TerminalOutputData;
  rows?: number;
  cols?: number;
  suppressInput?: boolean;
  onCommitted?: () => void;
  onDiscarded?: () => void;
}

declare global {
  interface Window {
    __paseoTerminal?: Terminal;
  }
}

export interface TerminalEmulatorRuntimePlatform extends FindShortcutPlatform {
  isAppleHandheld?: boolean;
}

function detectAppleHandheldPlatform(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return isAppleHandheldPlatform({
    userAgent: navigator.userAgent,
    platform: (navigator as Navigator & { platform?: string }).platform,
    maxTouchPoints: navigator.maxTouchPoints,
  });
}

const FIT_TIMEOUT_DELAYS_MS = [0, 16, 48, 120, 250, 500, 1_000, 2_000];
const OUTPUT_OPERATION_TIMEOUT_MS = 5_000;
const EMPTY_TERMINAL_OUTPUT = new Uint8Array(0);
// DOM events xterm turns into typed data on its textarea. Pastes stay suppressed during a
// replay: until the snapshot restores bracketed paste mode, a multi-line paste would run
// line by line in the shell.
const USER_INPUT_EVENT_TYPES = ["keydown", "keypress", "input"] as const;
// xterm sends every printable key it handles straight to the PTY on keydown AND calls
// preventDefault (CoreBrowserTerminal._keyDown), which also cancels Chromium's default text
// insertion. A macOS IME commits punctuation outside composition through that insertion path,
// so with the default handling "." reaches the PTY as "." and never becomes "。". Letting
// these keys bypass xterm's keydown handler lets the IME convert them; xterm's _keyPress or
// _inputEvent forwards the committed text.
const IME_PUNCTUATION_KEYS = new Set([
  ".",
  ",",
  "?",
  ";",
  ":",
  "!",
  "'",
  '"',
  "[",
  "]",
  "{",
  "}",
  "\\",
  "/",
  "`",
  "-",
  "=",
  "+",
  "(",
  ")",
  "*",
  "&",
  "%",
  "$",
  "#",
  "@",
  "~",
  "<",
  ">",
  "^",
  "_",
  "|",
]);
const RESET_TERMINAL_OUTPUT = new Uint8Array([0x1b, 0x63]);
const terminalOutputEncoder = new TextEncoder();

export function encodeTerminalOutput(text: string): TerminalOutputData {
  return terminalOutputEncoder.encode(text);
}

function prependTerminalOutput(
  prefix: TerminalOutputData,
  data: TerminalOutputData,
): TerminalOutputData {
  const output = new Uint8Array(prefix.length + data.length);
  output.set(prefix, 0);
  output.set(data, prefix.length);
  return output;
}

function withOverviewRulerBorderHidden(theme: ITheme): ITheme {
  return {
    ...theme,
    overviewRulerBorder: theme.background ?? "transparent",
  };
}

export interface TerminalClipboard {
  /** Whether the async Clipboard API is usable. Browsers omit it outside secure contexts. */
  isAvailable?(): boolean;
  readText(): Promise<string>;
  read(): Promise<readonly Pick<ClipboardItem, "types" | "getType">[]>;
  writeText(text: string): Promise<void>;
}

function getBrowserClipboard(): Clipboard | undefined {
  return typeof navigator !== "undefined" ? navigator.clipboard : undefined;
}

function rejectUnavailableClipboard(): Promise<never> {
  return Promise.reject(new Error("Clipboard API is unavailable"));
}

const browserClipboard: TerminalClipboard = {
  isAvailable: () => !!getBrowserClipboard(),
  readText: () => getBrowserClipboard()?.readText() ?? rejectUnavailableClipboard(),
  read: () => getBrowserClipboard()?.read() ?? rejectUnavailableClipboard(),
  writeText: (text) => getBrowserClipboard()?.writeText(text) ?? rejectUnavailableClipboard(),
};

async function readClipboardImage(clipboard: TerminalClipboard): Promise<TerminalFile | null> {
  for (const item of await clipboard.read()) {
    const mimeType = item.types.find((type) => type.startsWith("image/"));
    if (mimeType) {
      const blob = await item.getType(mimeType);
      return {
        fileName: `clipboard.${imageExtension(mimeType)}`,
        mimeType,
        bytes: new Uint8Array(await blob.arrayBuffer()),
      };
    }
  }
  return null;
}

/** The file of a paste that carries no text. xterm would paste it as empty text. */
function findFileOnlyPaste(transfer: DataTransfer | null): File | null {
  if (!transfer || transfer.getData("text/plain").length > 0) {
    return null;
  }
  for (const item of Array.from(transfer.items)) {
    if (item.kind === "file") {
      return item.getAsFile();
    }
  }
  return null;
}

// Grapheme widths match the daemon and native buffers. Legacy hosts keep the
// Unicode 11 table web used before. See docs/terminal.md.
function applyCharacterWidths(terminal: Terminal, widths: TerminalCharacterWidths): void {
  terminal.unicode.activeVersion = widths === "graphemes" ? "15-graphemes" : "11";
}

export class TerminalEmulatorRuntime {
  private readonly isAppleHandheld: boolean;

  constructor(
    private readonly options: TerminalEmulatorRuntimePlatform = {
      isMac: isMacUserAgent(),
    },
    private readonly clipboard: TerminalClipboard = browserClipboard,
  ) {
    this.isAppleHandheld = options.isAppleHandheld ?? detectAppleHandheldPlatform();
  }

  private callbacks: TerminalEmulatorRuntimeCallbacks = {};
  private pendingModifiers: PendingTerminalModifiers = {
    ctrl: false,
    shift: false,
    alt: false,
  };
  private characterWidths: TerminalCharacterWidths = "graphemes";
  private allowPaste = true;
  private terminal: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private searchAddon: SearchAddon | null = null;
  private findResult = { resultIndex: -1, resultCount: 0 };
  private findQuery = "";
  private findOutputAnchor: IMarker | undefined;
  private findWidgetSize = { width: 0, height: 0 };

  readonly find: TerminalFindHandle = {
    setWidgetSize: (size) => {
      this.findWidgetSize = size;
      this.emitFindResult();
    },
    search: (query, direction) => {
      this.releaseFindOutputAnchor();
      this.findQuery = query;
      if (this.terminal && !this.searchAddon) this.loadSearchAddon(this.terminal);
      const theme = this.terminal?.options.theme;
      const options = {
        regex: false,
        caseSensitive: false,
        incremental: direction === undefined,
        decorations: {
          matchBorder: theme?.yellow ?? "#b58900",
          matchOverviewRuler: theme?.yellow ?? "#b58900",
          activeMatchBorder: theme?.blue ?? "#268bd2",
          activeMatchColorOverviewRuler: theme?.blue ?? "#268bd2",
        },
      };
      if (direction === "next") this.searchAddon?.findNext(query, options);
      else this.searchAddon?.findPrevious(query, options);
    },
    clear: () => {
      this.releaseFindOutputAnchor();
      this.findQuery = "";
      // clearDecorations leaves the addon's pending refresh alive. Disposal
      // cancels its timers and listeners without touching terminal selection.
      this.searchAddon?.dispose();
      this.searchAddon = null;
      this.findResult = { resultIndex: -1, resultCount: 0 };
      this.emitFindResult();
    },
  };

  private replayResize: TerminalResizeRequest | null = null;
  // Begin erases the screen, and a frame can be painted between two writes. The erase waits
  // here to go out in the same write as the first chunk, so the terminal is never blank.
  private replayBegin: Extract<TerminalReplayEvent, { type: "begin" }> | null = null;
  private fitAndEmitResize: ((input?: TerminalResizeRequest) => void) | null = null;
  private lastSize: { rows: number; cols: number } | null = null;
  private cleanup: (() => void) | null = null;
  private outputOperations: TerminalOutputOperation[] = [];
  private inFlightOutputOperation: TerminalOutputOperation | null = null;
  private inFlightOutputOperationTimeout: ReturnType<typeof setTimeout> | null = null;
  // Plain writes are submitted to xterm without waiting, so their onCommitted callbacks are
  // pending until xterm commits the write. unmount() disposes xterm before those fire, so we
  // track them here to flush remaining callbacks and avoid stalling upstream backpressure.
  private pendingWriteCommits = new Set<() => void>();
  // True once a plain write has been submitted to xterm that no later barrier has gated
  // yet. A barrier only needs the sentinel-write gate when this is set; at mount or right
  // after another barrier it's false and the barrier applies immediately, saving a parse
  // cycle of latency. Cleared when a barrier starts (it gates every write before it).
  private hasUngatedWrites = false;
  private readonly inputModeDecoder = new TextDecoder();
  private suppressInput = false;
  // The latest user input event the host saw; its eventPhase is NONE once dispatch ends.
  private userInputEvent: Event | null = null;
  private readonly inputModeTracker = new TerminalInputModeTracker();
  private lastInputModeState: TerminalInputModeState = this.inputModeTracker.getState();
  private themeBackgroundElements: HTMLElement[] = [];
  private compositionView: HTMLElement | null = null;

  private handleVisibilityRestore = (): void => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") {
      return;
    }

    this.fitAndEmitResize?.({ forceRefresh: true, shouldClaim: false });
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        this.fitAndEmitResize?.({ forceRefresh: true, shouldClaim: false });
      });
    }
  };

  setCallbacks(input: { callbacks: TerminalEmulatorRuntimeCallbacks }): void {
    this.callbacks = input.callbacks;
  }

  setPendingModifiers(input: { pendingModifiers: PendingTerminalModifiers }): void {
    this.pendingModifiers = input.pendingModifiers;
  }

  setCharacterWidths(input: { widths: TerminalCharacterWidths }): void {
    this.characterWidths = input.widths;
    const terminal = this.terminal;
    if (!terminal) {
      return;
    }
    applyCharacterWidths(terminal, input.widths);
    this.refreshVisibleRows();
  }

  private loadSearchAddon(terminal: Terminal): void {
    const searchAddon = new SearchAddon({ highlightLimit: FIND_HIGHLIGHT_LIMIT });
    terminal.loadAddon(searchAddon);
    this.searchAddon = searchAddon;
    searchAddon.onDidChangeResults((result) => {
      this.findResult = result;
      this.emitFindResult();
    });
  }

  private releaseFindOutputAnchor(): void {
    this.findOutputAnchor?.dispose();
    this.findOutputAnchor = undefined;
  }

  private preserveFindViewport(terminal: Terminal): void {
    if (!this.findQuery || this.findResult.resultCount === 0 || this.findOutputAnchor) return;
    const buffer = terminal.buffer.active;
    this.findOutputAnchor = terminal.registerMarker(
      buffer.viewportY - buffer.baseY - buffer.cursorY,
    );
  }

  attachKeyEventHandler(
    terminal: Pick<
      Terminal,
      | "attachCustomKeyEventHandler"
      | "hasSelection"
      | "getSelection"
      | "paste"
      | "input"
      | "scrollToBottom"
    >,
  ): void {
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.isComposing) {
        return true;
      }

      if (this.handleFindShortcut(event)) return false;

      if (
        !this.options.isMac &&
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey
      ) {
        return !this.handleCtrlClipboardShortcut(terminal, event);
      }

      if (this.maybeSendMacEditingShortcut(terminal, event)) {
        return false;
      }

      const normalizedKey = normalizeDomTerminalKey(event.key);
      if (!normalizedKey || isTerminalModifierDomKey(event.key)) {
        return true;
      }

      if (
        !shouldInterceptDomTerminalKey({
          key: normalizedKey,
          ctrlKey: event.ctrlKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          pendingModifiers: this.pendingModifiers,
          enhancedInputActive: this.inputModeTracker.supportsModifiedEnter(),
          isAppleHandheld: this.isAppleHandheld,
        })
      ) {
        return true;
      }

      const modifiers = mergeTerminalModifiers({
        pendingModifiers: this.pendingModifiers,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
      });
      this.callbacks.onTerminalKey?.({
        key: normalizeTerminalTransportKey(normalizedKey),
        ...modifiers,
      });

      if (hasPendingTerminalModifiers(this.pendingModifiers)) {
        this.callbacks.onPendingModifiersConsumed?.();
      }

      event.preventDefault();
      event.stopPropagation();
      return false;
    });
  }

  /** Returns true when a non-Mac Ctrl+C / Ctrl+V clipboard shortcut was handled. */
  private handleCtrlClipboardShortcut(
    terminal: Pick<Terminal, "hasSelection" | "getSelection" | "paste">,
    event: KeyboardEvent,
  ): boolean {
    const key = event.key.toLowerCase();
    // Without the Clipboard API (e.g. plain http on a LAN address), the browser's native
    // copy/paste events still fire and xterm handles them, so leave the default action.
    const clipboardAvailable = this.clipboard.isAvailable?.() ?? true;

    // Ctrl+C: copy selection to clipboard if text is selected, otherwise let xterm send SIGINT
    if (key === "c" && terminal.hasSelection()) {
      if (clipboardAvailable) {
        void this.clipboard.writeText(terminal.getSelection());
      }
      return true;
    }

    // Ctrl+V: paste clipboard text, or the clipboard image when there is no text
    if (key === "v") {
      if (!this.allowPaste) {
        event.preventDefault();
        return true;
      }
      if (clipboardAvailable) {
        event.preventDefault();
        this.pasteClipboard(terminal);
      }
      return true;
    }

    return false;
  }

  private handleFindShortcut(event: KeyboardEvent): boolean {
    if (!isFindShortcut(event, this.options) || !this.callbacks.onFindRequest) return false;
    event.preventDefault();
    event.stopPropagation();
    this.callbacks.onFindRequest();
    return true;
  }

  private findWidgetCoversSelection(): boolean {
    if (!this.findQuery) return false;
    const terminal = this.terminal;
    const element = terminal?.element;
    const screen = element?.querySelector(".xterm-screen");
    const selection = terminal?.getSelectionPosition();
    if (!terminal || !element || !screen || !selection) return false;
    const root = element.getBoundingClientRect();
    const grid = screen.getBoundingClientRect();
    const cellWidth = grid.width / terminal.cols;
    const cellHeight = grid.height / terminal.rows;
    const firstRow = terminal.buffer.active.viewportY;
    const top = grid.top + (selection.start.y - firstRow) * cellHeight;
    const bottom = grid.top + (selection.end.y - firstRow + 1) * cellHeight;
    // A wrapped selection can occupy the right edge on its intermediate rows.
    const rightCol = selection.start.y === selection.end.y ? selection.end.x : terminal.cols;
    const right = grid.left + rightCol * cellWidth;
    return (
      top < root.top + this.findWidgetSize.height &&
      bottom > root.top &&
      right > root.right - this.findWidgetSize.width
    );
  }

  private emitFindResult(): void {
    const placement = this.findWidgetCoversSelection() ? "bottom" : "top";
    this.callbacks.onFindResult?.({
      ...this.findResult,
      limited: this.findResult.resultCount >= FIND_HIGHLIGHT_LIMIT,
      placement,
    });
  }

  getInputModeState(): TerminalInputModeState {
    return this.inputModeTracker.getState();
  }

  private maybeSendMacEditingShortcut(
    terminal: Pick<Terminal, "input" | "scrollToBottom">,
    event: KeyboardEvent,
  ): boolean {
    if (!this.options.isMac || hasPendingTerminalModifiers(this.pendingModifiers)) {
      return false;
    }
    const editingShortcutData = resolveMacTerminalEditingShortcut(event);
    if (editingShortcutData === null) {
      return false;
    }
    // Routed through terminal.input() so the data takes the same path as typed
    // keys: onData -> callbacks.onInput, selection clearing included.
    terminal.input(editingShortcutData, true);
    terminal.scrollToBottom();
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  mount(input: TerminalEmulatorRuntimeMountInput): void {
    this.unmount();

    input.host.innerHTML = "";
    this.lastSize = null;
    this.inputModeTracker.reset();
    this.emitInputModeChange();

    const openExternalLink = (event: MouseEvent, uri: string) => {
      event.preventDefault();
      void this.callbacks.onOpenExternalUrl?.(uri);
    };
    const terminal = new Terminal({
      allowProposedApi: true,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "bar",
      fontFamily: resolveTerminalFontFamily(input.fontFamily),
      fontSize: resolveTerminalFontSize(input.fontSize),
      // OSC 8 hyperlinks; without a handler xterm prompts and calls window.open().
      linkHandler: { activate: openExternalLink },
      lineHeight: 1.0,
      macOptionIsMeta: true,
      // The Light palette keeps white and bright white as cell backgrounds too, so leave the
      // palette alone and let xterm raise low-contrast foreground text at render time (WCAG AA).
      minimumContrastRatio: 4.5,
      rescaleOverlappingGlyphs: true,
      scrollbar: {
        width: 8,
      },
      scrollback: input.scrollback,
      theme: withOverviewRulerBorderHidden(input.theme),
      // The daemon owns DEC 2031 and DSR 996: it tracks the mode and reports each
      // palette switch once. xterm would otherwise send its own unsolicited
      // ESC[?997;Nn on every theme change, which no query suppression can catch.
      vtExtensions: { colorSchemeQuery: false },
    });
    const fitAddon = new FitAddon();
    let webglAddon: WebglAddon | null = null;
    let imageAddon: ImageAddon | null = null;
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(new Unicode11Addon());
    terminal.loadAddon(new UnicodeGraphemesAddon());
    applyCharacterWidths(terminal, this.characterWidths);
    terminal.loadAddon(new WebLinksAddon(openExternalLink));
    const localFileLinkProvider = terminal.registerLinkProvider(
      createTerminalLocalFileLinkProvider(terminal, {
        resolveLink: async (source) => {
          const target = await this.callbacks.onResolveLocalFileLink?.(source);
          return target ?? null;
        },
        openLink: (target, disposition) => {
          void this.callbacks.onOpenLocalFileLink?.(target, disposition);
        },
      }),
    );
    this.loadSearchAddon(terminal);
    terminal.onWriteParsed(() => {
      // Even a bottom viewport is an inspected location while searching. A
      // marker follows buffer trimming; output writes remain batched normally.
      const anchor = this.findOutputAnchor;
      if (anchor && !anchor.isDisposed) terminal.scrollToLine(anchor.line);
      // A parser turn may yield with submitted writes still queued. Commit
      // callbacks identify completion; plain writes still submit back-to-back.
      if (this.pendingWriteCommits.size === 0) this.releaseFindOutputAnchor();
    });
    terminal.onScroll(() => {
      if (this.findQuery) this.emitFindResult();
    });
    terminal.loadAddon(new ClipboardAddon());
    try {
      terminal.loadAddon(new LigaturesAddon());
    } catch {
      // Ligatures require Font Access API or compatible environment
    }
    terminal.open(input.host);
    this.themeBackgroundElements = this.collectThemeBackgroundElements(input);
    this.compositionView = input.host.querySelector<HTMLElement>(".xterm .composition-view");
    this.applyThemeBackground(input.theme);
    this.applyCompositionViewTheme(input.theme);

    const disposeImageAddon = (): void => {
      try {
        imageAddon?.dispose();
      } catch {
        // ignore
      }
      imageAddon = null;
    };
    const disposeWebglRenderer = (): void => {
      if (!webglAddon) {
        return;
      }
      try {
        webglAddon.dispose();
      } catch {
        // ignore
      }
      webglAddon = null;
      disposeImageAddon();
      // WebGL and DOM renderers can have different cell dimensions.
      this.fitAndEmitResize?.({ forceRefresh: true, shouldClaim: false });
    };

    // Browser xterm is a renderer only; it never replies to terminal protocol queries.
    // Replies live on the daemon (one process boundary from the PTY) so they arrive
    // before the foreground app exits, instead of racing back over the websocket.
    // Re-registered after the image addon loads so our handlers stay last in the
    // LIFO dispatch (the image addon registers its own {final:"c"} for sixel DA1).
    const registerProtocolQuerySuppression = (): void => {
      terminal.parser.registerCsiHandler({ final: "c" }, () => true);
      terminal.parser.registerCsiHandler({ prefix: ">", final: "c" }, () => true);
      terminal.parser.registerCsiHandler({ prefix: "=", final: "c" }, () => true);
      terminal.parser.registerCsiHandler({ prefix: ">", final: "q" }, () => true);
      terminal.parser.registerCsiHandler({ final: "n" }, () => true);
      terminal.parser.registerCsiHandler({ prefix: "?", final: "n" }, () => true);
      terminal.parser.registerCsiHandler({ final: "R" }, () => true);
      terminal.parser.registerCsiHandler({ intermediates: "$", final: "p" }, () => true);
      terminal.parser.registerCsiHandler(
        { prefix: "?", intermediates: "$", final: "p" },
        () => true,
      );
      terminal.parser.registerDcsHandler({ intermediates: "$", final: "q" }, () => true);
      for (const code of [10, 11, 12]) {
        terminal.parser.registerOscHandler(code, (data) => data.trim() === "?");
      }
      // OSC 4 carries "index;spec" pairs. A pair whose spec is "?" is a palette query;
      // pairs that set colors still reach xterm when the sequence has no query.
      terminal.parser.registerOscHandler(4, (data) =>
        data
          .split(";")
          .filter((_, position) => position % 2 === 1)
          .some((spec) => spec.trim() === "?"),
      );
    };
    registerProtocolQuerySuppression();

    let webglAddonRaf: number | null = requestAnimationFrame(() => {
      webglAddonRaf = null;
      try {
        disposeWebglRenderer();
        ensureCanvasFontLeadingWhitespaceFix(input.host.ownerDocument.defaultView ?? window);
        webglAddon = new WebglAddon();
        webglAddon.onContextLoss(() => {
          disposeWebglRenderer();
        });
        terminal.loadAddon(webglAddon);
        imageAddon = new ImageAddon();
        terminal.loadAddon(imageAddon);
        registerProtocolQuerySuppression();
        this.fitAndEmitResize?.({ forceRefresh: true, shouldClaim: false });
      } catch {
        disposeWebglRenderer();
      }
    });

    const restoreDocumentStyles = this.applyDocumentBoundsStyles({
      root: input.root,
    });
    const restoreViewportStyles = this.applyViewportTouchStyles({
      host: input.host,
    });

    this.terminal = terminal;
    this.fitAddon = fitAddon;
    window.__paseoTerminal = terminal;

    const fitAndEmitResize = (resizeInput?: TerminalResizeRequest): void => {
      if (this.deferReplayResize(resizeInput)) return;
      const forceRefresh = resizeInput?.forceRefresh ?? false;
      const shouldClaim = resizeInput?.shouldClaim ?? true;
      const forceClaim = resizeInput?.forceClaim ?? false;
      const currentTerminal = this.terminal;
      const currentFitAddon = this.fitAddon;
      if (!currentTerminal || !currentFitAddon) {
        return;
      }

      if (input.root.offsetWidth === 0 || input.root.offsetHeight === 0) {
        return;
      }

      try {
        currentFitAddon.fit();
      } catch {
        return;
      }

      const nextRows = currentTerminal.rows;
      const nextCols = currentTerminal.cols;
      const previous = this.lastSize;
      if (
        !forceRefresh &&
        !forceClaim &&
        previous &&
        previous.rows === nextRows &&
        previous.cols === nextCols
      ) {
        return;
      }

      this.lastSize = { rows: nextRows, cols: nextCols };
      this.refreshVisibleRows();
      this.callbacks.onResize?.(
        createTerminalResizeEvent({
          rows: nextRows,
          cols: nextCols,
          shouldClaim,
          forceClaim,
        }),
      );
    };
    this.fitAndEmitResize = fitAndEmitResize;

    fitAndEmitResize({ forceRefresh: true, shouldClaim: false });

    // xterm reports what the user types and the replies it generates while parsing
    // through the same onData. Replies only come out of parsing a write, never while a
    // user input event is dispatching, so typing survives a replay that suppresses them.
    const recordUserInputEvent = (event: Event): void => {
      this.userInputEvent = event;
    };
    for (const type of USER_INPUT_EVENT_TYPES) {
      input.host.addEventListener(type, recordUserInputEvent, true);
    }
    const inputDisposable = terminal.onData((data) => {
      if (this.suppressInput && !this.isDispatchingUserInput()) {
        return;
      }
      this.callbacks.onInput?.(data);
    });

    this.attachKeyEventHandler(terminal);

    // Cmd+V and context-menu paste arrive as DOM paste events. Suppress all pastes
    // while not live (before bracketed paste mode is known), and take file-only pastes
    // before xterm's own listener consumes them as empty text.
    const filePasteHandler = (event: ClipboardEvent): void => {
      if (!this.allowPaste) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const onFilePaste = this.callbacks.onFilePaste;
      const file = findFileOnlyPaste(event.clipboardData);
      if (!onFilePaste || !file) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onFilePaste(readTerminalFile(file));
    };
    input.host.addEventListener("paste", filePasteHandler, true);

    const imePunctuationHandler = (event: KeyboardEvent): void => {
      if (!this.shouldDeferMacImePunctuation(event)) {
        return;
      }
      // Stop xterm's keydown handler only; Chromium's default insertion must still run.
      event.stopPropagation();
    };
    input.host.addEventListener("keydown", imePunctuationHandler, true);

    // Chromium pastes the Linux primary selection on middle-button release.
    // If xterm sent the press to the PTY, the application owns that gesture.
    let middlePressReported = false;
    const recordMiddlePress = (event: MouseEvent): void => {
      if (event.button === 1) {
        middlePressReported = !event.shiftKey && terminal.modes.mouseTrackingMode !== "none";
      }
    };
    const cancelReportedMiddleRelease = (event: MouseEvent): void => {
      if (event.button === 1 && middlePressReported) {
        middlePressReported = false;
        event.preventDefault();
      }
    };
    const terminalElement = terminal.element;
    if (navigator.platform.includes("Linux")) {
      terminalElement?.addEventListener("mousedown", recordMiddlePress, true);
      terminalElement?.addEventListener("mouseup", cancelReportedMiddleRelease, true);
    }

    const resizeObserver = new ResizeObserver(() => {
      fitAndEmitResize({ shouldClaim: false });
    });
    resizeObserver.observe(input.root);
    resizeObserver.observe(input.host);

    const windowResizeHandler = () => {
      fitAndEmitResize({ shouldClaim: false });
    };
    window.addEventListener("resize", windowResizeHandler);
    const windowFocusHandler = () => {
      this.handleVisibilityRestore();
    };
    window.addEventListener("focus", windowFocusHandler);

    const documentVisibilityChangeHandler = () => {
      this.handleVisibilityRestore();
    };
    document.addEventListener("visibilitychange", documentVisibilityChangeHandler);

    const visualViewport = window.visualViewport;
    const visualViewportResizeHandler = () => {
      fitAndEmitResize({ shouldClaim: false });
    };
    visualViewport?.addEventListener("resize", visualViewportResizeHandler);

    const fitTimeouts = FIT_TIMEOUT_DELAYS_MS.map((delayMs) =>
      window.setTimeout(() => {
        fitAndEmitResize({ forceRefresh: true, shouldClaim: false });
      }, delayMs),
    );

    const fontSet = document.fonts;
    const fontReadyHandler = () => {
      fitAndEmitResize({ forceRefresh: true, shouldClaim: false });
    };
    fontSet?.addEventListener?.("loadingdone", fontReadyHandler);
    void fontSet?.ready
      .then(() => {
        fitAndEmitResize({ forceRefresh: true, shouldClaim: false });
        return;
      })
      .catch(() => {
        // no-op
      });

    window.setTimeout(() => {
      fitAndEmitResize({ forceRefresh: true, shouldClaim: false });
    }, 0);

    this.processOutputQueue();

    const disposables: TerminalEmulatorRuntimeDisposables = {
      disposeInput: () => {
        inputDisposable.dispose();
      },
      disconnectResizeObserver: () => {
        resizeObserver.disconnect();
      },
      removeWindowResize: () => {
        window.removeEventListener("resize", windowResizeHandler);
      },
      removeWindowFocus: () => {
        window.removeEventListener("focus", windowFocusHandler);
      },
      removeDocumentVisibilityChange: () => {
        document.removeEventListener("visibilitychange", documentVisibilityChangeHandler);
      },
      removeVisualViewportResize: () => {
        visualViewport?.removeEventListener("resize", visualViewportResizeHandler);
      },
      clearFitTimeouts: () => {
        for (const handle of fitTimeouts) {
          window.clearTimeout(handle);
        }
      },
      removeFontListeners: () => {
        fontSet?.removeEventListener?.("loadingdone", fontReadyHandler);
      },
      removeFilePasteListener: () => {
        input.host.removeEventListener("paste", filePasteHandler, true);
      },
      removeImePunctuationListener: () => {
        input.host.removeEventListener("keydown", imePunctuationHandler, true);
      },
      removeMiddleClickListeners: () => {
        terminalElement?.removeEventListener("mousedown", recordMiddlePress, true);
        terminalElement?.removeEventListener("mouseup", cancelReportedMiddleRelease, true);
      },
      removeUserInputListeners: () => {
        for (const type of USER_INPUT_EVENT_TYPES) {
          input.host.removeEventListener(type, recordUserInputEvent, true);
        }
        this.userInputEvent = null;
      },
      restoreDocumentStyles,
      restoreViewportStyles,
      disposeFitAddon: () => {
        fitAddon.dispose();
      },
      disposeWebglAddon: () => {
        if (webglAddonRaf !== null) {
          cancelAnimationFrame(webglAddonRaf);
          webglAddonRaf = null;
        }
        disposeWebglRenderer();
        disposeImageAddon();
      },
      disposeTerminal: () => {
        localFileLinkProvider.dispose();
        terminal.dispose();
      },
    };

    this.cleanup = () => {
      disposables.disposeInput();
      disposables.disconnectResizeObserver();
      disposables.removeWindowResize();
      disposables.removeWindowFocus();
      disposables.removeDocumentVisibilityChange();
      disposables.removeVisualViewportResize();
      disposables.clearFitTimeouts();
      disposables.removeFontListeners();
      disposables.removeFilePasteListener();
      disposables.removeImePunctuationListener();
      disposables.removeMiddleClickListeners();
      disposables.removeUserInputListeners();
      disposables.disposeFitAddon();
      disposables.disposeWebglAddon();
      disposables.disposeTerminal();
      disposables.restoreDocumentStyles();
      disposables.restoreViewportStyles();
    };
  }

  write(input: {
    data: TerminalOutputData;
    suppressInput?: boolean;
    onCommitted?: () => void;
  }): void {
    if (input.data.length === 0) {
      input.onCommitted?.();
      return;
    }
    this.outputOperations.push({
      type: "write",
      data: input.data,
      suppressInput: input.suppressInput ?? false,
      ...(input.onCommitted ? { onCommitted: input.onCommitted } : {}),
    });
    this.processOutputQueue();
  }

  clear(input?: { onCommitted?: () => void }): void {
    this.replayBegin = null;
    this.outputOperations.push({
      type: "clear",
      data: EMPTY_TERMINAL_OUTPUT,
      suppressInput: false,
      ...(input?.onCommitted ? { onCommitted: input.onCommitted } : {}),
    });
    this.processOutputQueue();
  }

  setAllowPaste(allowPaste: boolean): void {
    this.allowPaste = allowPaste;
  }

  paste(text: string): void {
    if (!this.allowPaste) {
      return;
    }
    this.terminal?.paste(text);
  }

  private isDispatchingUserInput(): boolean {
    return (this.userInputEvent?.eventPhase ?? Event.NONE) !== Event.NONE;
  }

  private pasteClipboard(terminal: Pick<Terminal, "paste">): void {
    const text = this.clipboard.readText().catch(() => "");
    const onFilePaste = this.callbacks.onFilePaste;
    // Report the gesture now so it keeps its place among earlier file pastes.
    const file = text.then((value) => {
      if (value) {
        terminal.paste(value);
        return null;
      }
      return onFilePaste ? readClipboardImage(this.clipboard).catch(() => null) : null;
    });
    onFilePaste?.(file);
  }

  replay(event: TerminalReplayEvent): Promise<TerminalReplayCommitResult> | void {
    if (event.type === "begin") {
      this.replayResize ??= { shouldClaim: false };
      this.replayBegin = event;
      return;
    }
    const begin = this.replayBegin;
    this.replayBegin = null;
    const data = event.type === "data" ? event.data : EMPTY_TERMINAL_OUTPUT;
    if (begin) {
      this.restoreOutput({ data, rows: begin.rows, cols: begin.cols });
    } else if (event.type === "data") {
      this.write({ data, suppressInput: true });
    }
    if (event.type === "end") {
      if (!this.terminal) return Promise.resolve("discarded");
      return new Promise<TerminalReplayCommitResult>((resolve) => {
        this.outputOperations.push({
          type: "fit",
          data: EMPTY_TERMINAL_OUTPUT,
          onCommitted: () => resolve("committed"),
          onDiscarded: () => resolve("discarded"),
        });
        this.processOutputQueue();
      });
    }
  }

  private restoreOutput(input: {
    data: TerminalOutputData;
    rows?: number;
    cols?: number;
    onCommitted?: () => void;
  }): void {
    this.outputOperations.push({
      type: "snapshot",
      data: prependTerminalOutput(RESET_TERMINAL_OUTPUT, input.data),
      rows: input.rows,
      cols: input.cols,
      suppressInput: true,
      ...(input.onCommitted ? { onCommitted: input.onCommitted } : {}),
    });
    this.processOutputQueue();
  }

  private deferReplayResize(input?: TerminalResizeRequest): boolean {
    if (!this.replayResize) return false;
    this.replayResize = {
      forceRefresh: this.replayResize.forceRefresh || input?.forceRefresh,
      shouldClaim: this.replayResize.shouldClaim || (input?.shouldClaim ?? true),
      forceClaim: this.replayResize.forceClaim || input?.forceClaim,
    };
    return true;
  }

  resize(input?: TerminalResizeRequest): void {
    this.fitAndEmitResize?.(input);
  }

  setTheme(input: { theme: ITheme }): void {
    const terminal = this.terminal;
    if (!terminal) {
      return;
    }

    try {
      terminal.options.theme = withOverviewRulerBorderHidden(input.theme);
    } catch {
      // ignore
      return;
    }

    this.applyThemeBackground(input.theme);
    this.applyCompositionViewTheme(input.theme);
    this.refreshVisibleRows();
  }

  setScrollback(input: { lines: number }): void {
    const terminal = this.terminal;
    if (!terminal) {
      return;
    }

    try {
      terminal.options.scrollback = input.lines;
    } catch {
      // ignore
      return;
    }

    this.refreshVisibleRows();
  }

  setFont(input: { fontFamily?: string; fontSize?: number }): void {
    const terminal = this.terminal;
    if (!terminal) {
      return;
    }

    try {
      terminal.options.fontFamily = resolveTerminalFontFamily(input.fontFamily);
      terminal.options.fontSize = resolveTerminalFontSize(input.fontSize);
    } catch {
      // ignore
      return;
    }

    this.fitAndEmitResize?.({ forceRefresh: true, shouldClaim: false });
    this.refreshVisibleRows();
  }

  focus(input?: { forceRefocus?: boolean }): void {
    const terminal = this.terminal;
    if (!terminal) {
      return;
    }
    terminal.textarea?.removeAttribute("virtualkeyboardpolicy");
    if (input?.forceRefocus) {
      terminal.blur();
    }
    terminal.focus();
  }

  suppressAutomaticKeyboard(): void {
    // Android Chrome can reopen the keyboard during a drag after Back leaves the input
    // focused. Manual policy prevents that without closing an already open keyboard.
    this.terminal?.textarea?.setAttribute("virtualkeyboardpolicy", "manual");
  }

  blur(): void {
    this.terminal?.blur();
  }

  private refreshVisibleRows(): void {
    const terminal = this.terminal;
    if (!terminal || terminal.rows <= 0) {
      return;
    }

    try {
      terminal.refresh(0, terminal.rows - 1);
    } catch {
      // ignore
    }
  }

  private collectThemeBackgroundElements(input: {
    root: HTMLDivElement;
    host: HTMLDivElement;
  }): HTMLElement[] {
    return [
      input.root,
      input.host,
      ...Array.from(
        input.host.querySelectorAll<HTMLElement>(".xterm, .xterm-screen, .xterm-viewport"),
      ),
    ];
  }

  private applyThemeBackground(theme: ITheme): void {
    const background = theme.background ?? "#0b0b0b";
    for (const element of this.themeBackgroundElements) {
      element.style.backgroundColor = background;
    }
  }

  private shouldDeferMacImePunctuation(event: KeyboardEvent): boolean {
    if (!this.options.isMac || this.isAppleHandheld) {
      return false;
    }
    if (
      isImeComposingKeyboardEvent(event) ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      hasPendingTerminalModifiers(this.pendingModifiers) ||
      !IME_PUNCTUATION_KEYS.has(event.key)
    ) {
      return false;
    }
    return event.target === this.terminal?.textarea;
  }

  private applyCompositionViewTheme(theme: ITheme): void {
    // xterm's stylesheet hardcodes black/white on the composition overlay, which draws a
    // mismatched black box against light and custom terminal themes.
    const view = this.compositionView;
    if (!view) {
      return;
    }
    view.style.backgroundColor = theme.background ?? "#0b0b0b";
    view.style.color = theme.foreground ?? "#ffffff";
    view.style.textDecoration = "underline";
    view.style.textUnderlineOffset = "0.12em";
  }

  unmount(): void {
    this.releaseFindOutputAnchor();
    this.clearInFlightOutputTimeout();
    const inFlightOperation = this.inFlightOutputOperation;
    this.inFlightOutputOperation = null;
    if (inFlightOperation) {
      if (inFlightOperation.onDiscarded) inFlightOperation.onDiscarded();
      else inFlightOperation.onCommitted?.();
    }
    const pendingOperations = this.outputOperations.splice(0, this.outputOperations.length);
    for (const operation of pendingOperations) {
      if (operation.onDiscarded) operation.onDiscarded();
      else operation.onCommitted?.();
    }
    for (const commit of Array.from(this.pendingWriteCommits)) {
      commit();
    }
    this.hasUngatedWrites = false;
    this.replayResize = null;
    this.replayBegin = null;

    this.cleanup?.();
    this.cleanup = null;
    if (window.__paseoTerminal === this.terminal) {
      window.__paseoTerminal = undefined;
    }
    this.terminal = null;
    this.searchAddon = null;
    this.findQuery = "";
    this.findResult = { resultIndex: -1, resultCount: 0 };
    this.fitAddon = null;
    this.fitAndEmitResize = null;
    this.lastSize = null;
    this.themeBackgroundElements = [];
    this.compositionView = null;
    this.suppressInput = false;
    this.inputModeDecoder.decode();
    this.inputModeTracker.reset();
    this.emitInputModeChange();
  }

  // A barrier op mutates terminal geometry or toggles suppressInput and must apply in
  // isolation: clear/snapshot reset/resize the terminal, and any write carrying
  // suppressInput flips input handling around the commit. Plain writes are fast-pathed.
  private isBarrierOperation(operation: TerminalOutputOperation): boolean {
    return operation.type !== "write" || Boolean(operation.suppressInput);
  }

  private processOutputQueue(): void {
    if (this.inFlightOutputOperation) {
      return;
    }

    const terminal = this.terminal;
    if (!terminal) {
      return;
    }

    // Fast path: drain contiguous plain writes back-to-back without waiting for each
    // write's completion callback. xterm buffers internally and parses in submission
    // order, so serializing one frame per parse tick only adds latency under burst.
    while (this.outputOperations[0] && !this.isBarrierOperation(this.outputOperations[0])) {
      const writeOperation = this.outputOperations.shift();
      if (!writeOperation) {
        break;
      }
      this.submitWrite(terminal, writeOperation);
    }

    const operation = this.outputOperations.shift();
    if (!operation) {
      return;
    }

    // The next op is a barrier. Before clear()/reset()/resize() touches the terminal, any
    // ungated plain writes still parsing in xterm's buffer must finish — otherwise a
    // synchronous reset could interleave with them. When none are ungated (mount, or right
    // after another barrier) there is nothing to wait for, so apply the barrier at once.
    if (!this.hasUngatedWrites) {
      this.startBarrierOperation(terminal, operation);
      return;
    }
    // Otherwise a zero-length sentinel write commits after every outstanding write, so
    // waiting on its callback gates the barrier behind them. Plain writes never wait.
    let started = false;
    const startBarrier = () => {
      // unmount() clears the in-flight op and disposes the terminal while we wait on the
      // sentinel; bail if either changed so we don't reset/resize a torn-down terminal.
      if (started || this.inFlightOutputOperation !== operation || this.terminal !== terminal) {
        return;
      }
      started = true;
      this.clearInFlightOutputTimeout();
      this.startBarrierOperation(terminal, operation);
    };
    this.inFlightOutputOperation = operation;
    this.inFlightOutputOperationTimeout = setTimeout(startBarrier, OUTPUT_OPERATION_TIMEOUT_MS);
    try {
      terminal.write(EMPTY_TERMINAL_OUTPUT, startBarrier);
    } catch {
      startBarrier();
    }
  }

  private submitWrite(terminal: Terminal, operation: TerminalOutputOperation): void {
    this.preserveFindViewport(terminal);
    // Synchronous per-write tracking must run in frame order; doing it here in the drain
    // loop preserves that ordering even though the writes are submitted without waiting.
    const text = this.inputModeDecoder.decode(operation.data, { stream: true });
    const result = this.inputModeTracker.feed(text);
    if (result.changed) {
      this.emitInputModeChange();
    }
    this.hasUngatedWrites = true;
    const onCommitted = operation.onCommitted;
    const commit = () => {
      if (!this.pendingWriteCommits.delete(commit)) {
        return;
      }
      onCommitted?.();
    };
    this.pendingWriteCommits.add(commit);
    try {
      terminal.write(operation.data, commit);
    } catch {
      commit();
    }
  }

  private startBarrierOperation(terminal: Terminal, operation: TerminalOutputOperation): void {
    this.inFlightOutputOperation = operation;
    // This barrier gates every write submitted before it (the sentinel guaranteed they
    // parsed, or there were none), so the next barrier can skip the sentinel until the
    // next write arrives.
    this.hasUngatedWrites = false;
    const previousSuppressInput = this.suppressInput;
    if (operation.suppressInput) {
      this.suppressInput = Boolean(operation.suppressInput);
    }
    const finalizeOperation = (expectedOperation: TerminalOutputOperation) => {
      if (this.inFlightOutputOperation !== expectedOperation) {
        return;
      }
      this.inFlightOutputOperation = null;
      this.clearInFlightOutputTimeout();
      this.suppressInput = previousSuppressInput;
      expectedOperation.onCommitted?.();
      this.processOutputQueue();
    };

    if (operation.type === "fit") {
      // xterm resize flushes its write buffer synchronously. Leave the parser's
      // commit callback before fitting, or that flush consumes the next write.
      queueMicrotask(() => {
        if (this.inFlightOutputOperation !== operation || this.terminal !== terminal) return;
        const resize = this.replayResize ?? { shouldClaim: false };
        this.replayResize = null;
        this.fitAndEmitResize?.(resize);
        finalizeOperation(operation);
      });
      return;
    }

    if (operation.type === "clear") {
      this.inputModeDecoder.decode();
      this.inputModeTracker.reset();
      this.emitInputModeChange();
      terminal.reset();
      if (!this.replayResize) {
        finalizeOperation(operation);
        return;
      }
      queueMicrotask(() => {
        if (this.inFlightOutputOperation !== operation || this.terminal !== terminal) return;
        const resize = this.replayResize ?? { shouldClaim: false };
        this.replayResize = null;
        this.fitAndEmitResize?.(resize);
        finalizeOperation(operation);
      });
      return;
    }

    if (operation.type === "snapshot") {
      this.replayResize ??= { shouldClaim: false };
      this.inputModeDecoder.decode();
      this.inputModeTracker.reset();
      try {
        if (
          typeof operation.cols === "number" &&
          typeof operation.rows === "number" &&
          (terminal.cols !== operation.cols || terminal.rows !== operation.rows)
        ) {
          terminal.resize(operation.cols, operation.rows);
        }
      } catch {
        // Draw the restored output at the current size.
      }
    }

    const data = operation.data;
    this.inputModeTracker.feed(this.inputModeDecoder.decode(data, { stream: true }));
    this.emitInputModeChange();
    this.inFlightOutputOperationTimeout = setTimeout(() => {
      finalizeOperation(operation);
    }, OUTPUT_OPERATION_TIMEOUT_MS);

    try {
      terminal.write(data, () => {
        finalizeOperation(operation);
      });
    } catch {
      finalizeOperation(operation);
    }
  }

  private clearInFlightOutputTimeout(): void {
    if (!this.inFlightOutputOperationTimeout) {
      return;
    }
    clearTimeout(this.inFlightOutputOperationTimeout);
    this.inFlightOutputOperationTimeout = null;
  }

  private emitInputModeChange(): void {
    const state = this.inputModeTracker.getState();
    if (terminalInputModeStatesEqual(state, this.lastInputModeState)) {
      return;
    }
    this.lastInputModeState = state;
    this.callbacks.onInputModeChange?.(state);
  }

  private applyDocumentBoundsStyles(input: { root: HTMLDivElement }): () => void {
    const documentElement = document.documentElement;
    const body = document.body;
    const rootContainer = input.root.parentElement;

    const previousDocumentElementOverflow = documentElement.style.overflow;
    const previousDocumentElementWidth = documentElement.style.width;
    const previousDocumentElementHeight = documentElement.style.height;
    const previousDocumentElementTextSizeAdjust =
      documentElement.style.getPropertyValue("text-size-adjust");
    const previousDocumentElementWebkitTextSizeAdjust = documentElement.style.getPropertyValue(
      "-webkit-text-size-adjust",
    );

    const previousBodyOverflow = body.style.overflow;
    const previousBodyWidth = body.style.width;
    const previousBodyHeight = body.style.height;
    const previousBodyMargin = body.style.margin;
    const previousBodyPadding = body.style.padding;
    const previousBodyTextSizeAdjust = body.style.getPropertyValue("text-size-adjust");
    const previousBodyWebkitTextSizeAdjust = body.style.getPropertyValue(
      "-webkit-text-size-adjust",
    );

    const previousRootOverflow = rootContainer?.style.overflow ?? "";
    const previousRootWidth = rootContainer?.style.width ?? "";
    const previousRootHeight = rootContainer?.style.height ?? "";

    documentElement.style.overflow = "hidden";
    documentElement.style.width = "100%";
    documentElement.style.height = "100%";
    documentElement.style.setProperty("text-size-adjust", "100%");
    documentElement.style.setProperty("-webkit-text-size-adjust", "100%");

    body.style.overflow = "hidden";
    body.style.width = "100%";
    body.style.height = "100%";
    body.style.margin = "0";
    body.style.padding = "0";
    body.style.setProperty("text-size-adjust", "100%");
    body.style.setProperty("-webkit-text-size-adjust", "100%");

    if (rootContainer) {
      rootContainer.style.overflow = "hidden";
      rootContainer.style.width = "100%";
      rootContainer.style.height = "100%";
    }

    return () => {
      documentElement.style.overflow = previousDocumentElementOverflow;
      documentElement.style.width = previousDocumentElementWidth;
      documentElement.style.height = previousDocumentElementHeight;
      documentElement.style.setProperty("text-size-adjust", previousDocumentElementTextSizeAdjust);
      documentElement.style.setProperty(
        "-webkit-text-size-adjust",
        previousDocumentElementWebkitTextSizeAdjust,
      );

      body.style.overflow = previousBodyOverflow;
      body.style.width = previousBodyWidth;
      body.style.height = previousBodyHeight;
      body.style.margin = previousBodyMargin;
      body.style.padding = previousBodyPadding;
      body.style.setProperty("text-size-adjust", previousBodyTextSizeAdjust);
      body.style.setProperty("-webkit-text-size-adjust", previousBodyWebkitTextSizeAdjust);

      if (rootContainer) {
        rootContainer.style.overflow = previousRootOverflow;
        rootContainer.style.width = previousRootWidth;
        rootContainer.style.height = previousRootHeight;
      }
    };
  }

  private applyViewportTouchStyles(input: { host: HTMLDivElement }): () => void {
    const viewportElement = input.host.querySelector<HTMLElement>(".xterm-viewport");

    const previousViewportOverscroll = viewportElement?.style.overscrollBehavior ?? "";
    const previousViewportTouchAction = viewportElement?.style.touchAction ?? "";
    const previousViewportOverflowY = viewportElement?.style.overflowY ?? "";
    const previousViewportOverflowX = viewportElement?.style.overflowX ?? "";
    const previousViewportPointerEvents = viewportElement?.style.pointerEvents ?? "";
    const previousViewportWebkitOverflowScrolling =
      viewportElement?.style.getPropertyValue("-webkit-overflow-scrolling") ?? "";
    if (viewportElement) {
      viewportElement.style.overscrollBehavior = "none";
      viewportElement.style.touchAction = "pan-y";
      viewportElement.style.overflowY = "auto";
      viewportElement.style.overflowX = "hidden";
      viewportElement.style.pointerEvents = "auto";
      viewportElement.style.setProperty("-webkit-overflow-scrolling", "touch");
    }

    return () => {
      if (viewportElement) {
        viewportElement.style.overscrollBehavior = previousViewportOverscroll;
        viewportElement.style.touchAction = previousViewportTouchAction;
        viewportElement.style.overflowY = previousViewportOverflowY;
        viewportElement.style.overflowX = previousViewportOverflowX;
        viewportElement.style.pointerEvents = previousViewportPointerEvents;
        viewportElement.style.setProperty(
          "-webkit-overflow-scrolling",
          previousViewportWebkitOverflowScrolling,
        );
      }
    };
  }
}
