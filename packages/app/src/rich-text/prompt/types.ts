import type { ReactElement, Ref } from "react";

export type PromptCursorStyle = "caret" | "block";

/**
 * What a modal editor, such as vim mode, shows: its cursor as a block, and a Visual selection
 * drawn as a highlight instead of the editor's own selection. The native text input shows none
 * of it.
 */
export interface PromptModalEditing {
  cursor: PromptCursorStyle;
  /** The highlighted range in the prompt, with the offset the cursor rests on. */
  selection?: { start: number; end: number; head: number; linewise: boolean };
}

/** UTF-16 offsets into the prompt string. */
export interface PromptSelection {
  start: number;
  end: number;
}

export interface PromptSnapshot {
  text: string;
  selection: PromptSelection;
}

export type PromptTokenKind = "file" | "command" | "skill";

export interface PromptToken {
  kind: PromptTokenKind;
  /** The token's source text is text.slice(start, end). A pill always serializes to exactly that. */
  start: number;
  end: number;
  /** Text shown in the pill. */
  label: string;
  /** Full value for the tooltip and accessible name, such as the relative path. */
  title: string;
}

/** Pure and synchronous. Tokens are sorted, do not overlap and never span a line break. */
export type PromptTokenizer = (text: string) => readonly PromptToken[];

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
  /**
   * The block a modal editor draws on the character after its caret, in Normal mode, and its
   * dimmer shade between blinks. Applied on the web; unset leaves the caret as it is.
   */
  blockCursorColor?: string;
  blockCursorDimColor?: string;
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
  /** Steps the editor's undo history. The native text input keeps its own and does nothing. */
  undo(): void;
  redo(): void;
  /** How many steps the editor's undo and redo stacks hold; both zero on the native text input. */
  historyDepth(): { undo: number; redo: number };
  /** Clears text and undo history. Keeps focus intent. */
  reset(): void;
}

interface PromptEditorBaseProps {
  ref?: Ref<PromptEditorHandle>;
  /** Text at mount. Uncontrolled afterwards; use the handle to change it. */
  initialText: string;
  /** Changing the key reloads `initialText` and clears undo history. */
  resetKey: string;
  placeholder: string;
  accessibilityLabel: string;
  editable: boolean;
  autoFocus: boolean;
  minHeight: number;
  maxHeight: number;
  /** Fills its container and ignores the height bounds. */
  fullscreen: boolean;
  /** Shows a modal editor's cursor and selection. Omit for the plain editor. */
  modalEditing?: PromptModalEditing;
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
}

/** Renders a pill's content. A pill does not know where it sits, so the token has no offsets. */
export type PromptTokenRenderer = (
  token: Omit<PromptToken, "start" | "end">,
  state: { selected: boolean },
) => ReactElement;

/**
 * A tokenizer comes with the renderer that draws its pills, so no caller can show tokens it has
 * no way to present. Omitting both leaves the prompt as plain text.
 */
export type PromptTokenProps =
  | {
      /** A new identity re-tokenizes the current text without adding an undo step. */
      tokenize: PromptTokenizer;
      renderToken: PromptTokenRenderer;
    }
  | { tokenize?: undefined; renderToken?: PromptTokenRenderer };

export type PromptEditorProps = PromptEditorBaseProps & PromptTokenProps;
