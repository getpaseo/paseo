import type { Ref } from "react";
import type { TextProps } from "react-native";
import type { PromptLanguage } from "../internal/grammar";

/** UTF-16 offsets into the prompt string. */
export interface PromptSelection {
  start: number;
  end: number;
}

export interface PromptSnapshot {
  text: string;
  selection: PromptSelection;
}

export interface PromptKeyEvent {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  snapshot: PromptSnapshot;
  /** Stops the editor's own handling of this key. */
  preventDefault(): void;
}

/**
 * A pasted file. Browsers hand over its bytes. iOS and Android hand over a local file, described
 * by the same fields the platform clipboard reports.
 */
export type PromptPastedFile = { kind: "blob"; file: File } | ({ kind: "uri" } & PromptLocalFile);

/** A file the iOS or Android clipboard saved locally, with the fields the platform reports. */
export interface PromptLocalFile {
  uri: string;
  fileName: string;
  fileSize: number;
  type: string;
}

export interface PromptPaste {
  text: string;
  html: string | null;
  files: readonly PromptPastedFile[];
}

export interface PromptEditorAppearance {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  textColor: string;
  placeholderColor: string;
  /** Applied on the web. The native text input keeps the caret in `textColor`. */
  caretColor: string;
  /** Applied on the web. The native text input keeps the platform's selection color. */
  selectionColor: string;
}

/**
 * Handle methods change the prompt for the caller. They never call `onChangeText` or
 * `onSelectionChange`; the caller already knows what it asked for.
 */
export interface PromptReplaceOptions {
  /**
   * Whether the edit is one step in the editor's Undo history. The web editor records it unless
   * this is `false`. The native text input keeps its own history out of it unless this is `true`.
   */
  undoable?: boolean;
}

export interface PromptEditorHandle {
  focus(): void;
  blur(): void;
  isFocused(): boolean;
  getText(): string;
  getSnapshot(): PromptSnapshot;
  /**
   * Turns the current text into `text`, as one undo step where `options.undoable` allows it.
   */
  replaceText(text: string, selection?: PromptSelection, options?: PromptReplaceOptions): void;
  setSelection(selection: PromptSelection): void;
  /** Clears text and undo history. Keeps focus intent. */
  reset(): void;
}

/**
 * Keys the caller wants captured before the editor handles them (for example on a UI thread where
 * `onKeyPress` arrives asynchronously). `Shift+Enter` is never captured by `"Enter"`.
 */
export type PromptReservedKey = "Enter" | "Mod+Enter" | "ArrowUp" | "ArrowDown" | "Tab" | "Escape";

export interface PromptEditorProps {
  ref?: Ref<PromptEditorHandle>;
  /** Text at mount. Uncontrolled afterwards; use the handle to change it. */
  initialText: string;
  /** Changing the key reloads `initialText` and clears undo history. */
  resetKey: string;
  /**
   * Another key is another document: it shows `initialText`, and nothing typed into the previous
   * one reaches `onChangeText`. The editor may replace its input, so focus does not carry over.
   */
  documentKey: string;
  placeholder: string;
  accessibilityLabel: string;
  editable: boolean;
  autoFocus: boolean;
  minHeight: number;
  maxHeight: number;
  /** Fills its container and ignores the height bounds. */
  fullscreen: boolean;
  appearance: PromptEditorAppearance;
  /**
   * Space kept clear at the end of every line for controls the caller draws over the editor.
   * A tap in that space still reaches the editor.
   */
  trailingInset: number;
  /**
   * Plain Enter never inserts a line; the caller acts on it in `onKeyPress`. Shift+Enter still
   * inserts one. Where key presses cannot be cancelled, this is the only way to keep Enter.
   */
  reserveEnter: boolean;
  /**
   * Keys captured synchronously before the editor handles them, offered to `onKeyPress`.
   * Complements `reserveEnter` for keys beyond plain Enter.
   */
  reservedKeys?: readonly PromptReservedKey[];
  onChangeText(text: string): void;
  onSelectionChange(selection: PromptSelection): void;
  /** Called before the editor handles a key. Never called during an IME composition. */
  onKeyPress?(event: PromptKeyEvent): void;
  /**
   * Return the text to insert, or null when the caller consumed the paste. Where the platform
   * pastes text itself, only pasted files are reported and the return value is ignored.
   */
  onPaste?(paste: PromptPaste): string | null;
  /** The platform could not read pasted content. */
  onPasteError?(message: string): void;
  onFocus(): void;
  onBlur(): void;
  /**
   * Reports how many lines the text renders, wrapping included. Past the lines that fit in
   * `maxHeight` the count may stop early, but never below that many. Omit when the count is not
   * needed: some platforms lay the text out a second time to count.
   */
  onRenderedLinesChange?(lines: number): void;
  testID?: string;
  /**
   * What the text means: the files, commands and skills shown as pills. A pill always reads back as
   * its exact source text. Omit to show the prompt as plain text, as the native text input always
   * does. A new identity reads the current text again without adding an undo step.
   */
  prompt?: PromptLanguage;
}

/** A sent prompt, shown read-only. */
export type PromptTextProps = Pick<TextProps, "style" | "testID"> & {
  /** The prompt exactly as sent. */
  source: string;
  /**
   * What the text means: the files, commands and skills shown as pills. The end of `source`
   * completes a command name. Native platforms show `source` as written.
   */
  prompt: PromptLanguage;
};
