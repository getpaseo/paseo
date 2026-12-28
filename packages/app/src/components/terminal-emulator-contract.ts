/**
 * What every terminal emulator implements: raw terminal bytes in, user intent out.
 * Keep this free of any emulator library's types so a new target can implement it alone.
 */
import type { Ref } from "react";
import type { TerminalInputModeState } from "@getpaseo/protocol/terminal-input-mode";
import type { InlinePathTarget } from "@/assistant-file-links";
import type { TerminalFile } from "../terminal/file-paste";
import type { TerminalCharacterWidths } from "../terminal/character-widths";
import type { PendingTerminalModifiers, TerminalDataInput } from "../utils/terminal-keys";
import type { TerminalRendererReadyChange } from "../utils/terminal-renderer-readiness";

export type TerminalOutputData = Uint8Array;

/** Colors are CSS color strings. */
export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  selectionForeground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

export interface TerminalFindHandle {
  setWidgetSize(size: { width: number; height: number }): void;
  search(query: string, direction?: "next" | "previous"): void;
  clear(): void;
}

export interface TerminalFindResult {
  resultIndex: number;
  resultCount: number;
  limited: boolean;
  placement: "top" | "bottom";
}

export interface TerminalClipboardWriter {
  writeText: (text: string) => Promise<void>;
}

export interface TerminalResizeEvent {
  rows: number;
  cols: number;
  shouldClaim: boolean;
  forceClaim?: boolean;
}

export interface TerminalKeyEvent {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

export interface TerminalLocalFileLinkSource {
  text: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

export type TerminalLocalFileLinkTarget = InlinePathTarget;

export type TerminalReplayCommitResult = "committed" | "discarded";

export interface TerminalEmulatorHandle {
  find?: TerminalFindHandle;
  writeOutput: (data: TerminalOutputData) => void;
  /**
   * Applies a replay event. On `"end"`, returns a promise settling with `"committed"` once
   * the replacement view is painted/applied, `"discarded"` if cancelled or unmounted, or
   * `undefined` when the renderer ref is not mounted.
   */
  replay: (
    event: import("@getpaseo/client").TerminalReplayEvent,
  ) => Promise<TerminalReplayCommitResult> | void;
  paste: (text: string) => void;
  copySelection: (clipboard: TerminalClipboardWriter) => Promise<string>;
  clear: () => void;
  claimSize: () => void;
  showKeyboard: () => void;
  blur: () => void;
}

export interface TerminalEmulatorProps {
  ref: Ref<TerminalEmulatorHandle>;
  streamKey: string;
  supportsTerminalInputModeReplay: boolean | null;
  characterWidths: TerminalCharacterWidths;
  allowPaste?: boolean;
  testId?: string;
  terminalTheme: TerminalTheme;
  scrollbackLines: number;
  fontFamily?: string;
  fontSize?: number;
  keyboardInset?: number;
  isKeyboardVisible?: boolean;
  swipeGesturesEnabled?: boolean;
  onSwipeLeft?: () => void;
  onSwipeRight?: () => void;
  onFindRequest?: () => void;
  onFindResult?: (result: TerminalFindResult) => void;
  onInput?: (input: TerminalDataInput) => Promise<void> | void;
  onFocus?: () => Promise<void> | void;
  onResize?: (input: TerminalResizeEvent) => Promise<void> | void;
  onTerminalKey?: (input: TerminalKeyEvent) => Promise<void> | void;
  onPendingModifiersConsumed?: () => Promise<void> | void;
  onInputModeChange?: (state: TerminalInputModeState) => Promise<void> | void;
  onSelectionChange?: (hasSelection: boolean) => void;
  onResolveLocalFileLink?: (
    source: TerminalLocalFileLinkSource,
  ) => Promise<TerminalLocalFileLinkTarget | null> | TerminalLocalFileLinkTarget | null;
  onOpenLocalFileLink?: (
    target: TerminalLocalFileLinkTarget,
    disposition: "main" | "side",
  ) => Promise<void> | void;
  onOpenExternalUrl?: (url: string) => Promise<void> | void;
  onRendererReadyChange?: (change: TerminalRendererReadyChange) => void;
  pendingModifiers?: PendingTerminalModifiers;
  focusRequestToken?: number;
  resizeRequestToken?: number;
  onFilePaste?: (file: Promise<TerminalFile | null>) => void;
}
