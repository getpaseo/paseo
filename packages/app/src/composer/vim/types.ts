import type { PromptSelection, PromptSnapshot, PromptTokenizer } from "@/rich-text";

/** One key press offered to the composer's vim layer, before the editor handles it. */
export interface ComposerVimKey {
  /** The DOM key name, as `PromptKeyEvent.key`. */
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  /** Stops the editor's own handling of the key. */
  preventDefault(): void;
}

/** What the vim layer needs of the composer it edits. Implemented over `MessageInputRef`. */
export interface ComposerVimEditor {
  getSnapshot(): PromptSnapshot;
  /** Replaces the whole prompt and places the selection, as one undo step. */
  replaceText(text: string, selection: PromptSelection): void;
  setSelection(selection: PromptSelection): void;
  undo(): void;
  redo(): void;
  /** How many steps the editor's undo and redo stacks hold. */
  historyDepth(): { undo: number; redo: number };
  /**
   * Reads the pills the editor shows (`@file`, `/command`), so that each is one character for
   * the engine: a motion stops on it and `x` removes it whole.
   */
  tokenize?: PromptTokenizer;
}

export type ComposerVimMode = "insert" | "replace" | "normal" | "visual" | "visual-line";

/** A Visual selection for the editor to draw, with the character the cursor rests on. */
export interface ComposerVimSelection {
  start: number;
  end: number;
  head: number;
  /** Linewise, as `V` selects: the editor draws whole lines. */
  linewise: boolean;
}

export interface ComposerVimStatus {
  mode: ComposerVimMode;
  /** Keys typed so far for an unfinished command, such as `3d` or `"a`. */
  pending: string;
  /** Set in Visual mode. */
  selection?: ComposerVimSelection;
}

/**
 * Vim editing for one composer. The engine is authoritative between key presses: it reads the
 * editor before each key and writes back once per key.
 */
export interface ComposerVimController {
  /** Offers a key press. True when vim took it and the editor must not handle it. */
  handleKey(key: ComposerVimKey): boolean;
  /**
   * True when vim takes the next Escape instead of the interrupt action: it leaves Insert,
   * Replace or Visual mode, or clears a half-typed command. Normal mode with nothing pending takes
   * no Escape, so the interrupt runs there. Only the Escape key is ever gated; the interrupt's
   * button, and a key the user rebound it to, interrupt in every mode.
   */
  consumesEscape(): boolean;
  /** The composer's text was replaced wholesale, such as after a send: start over in Insert. */
  reset(): void;
  /**
   * The editor's selection changed by the user, as a mouse selection does. In Normal mode it
   * becomes a Visual selection, as it does in the file editor.
   */
  selectionChanged(): void;
  getStatus(): ComposerVimStatus;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}
