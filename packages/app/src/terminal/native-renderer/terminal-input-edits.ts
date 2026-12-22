import type { PaseoTerminalInputEdit } from "../../../modules/paseo-terminal/terminal-input-view";

export type TerminalInputEdit = PaseoTerminalInputEdit;

const CJK_COMPOSITION_PATTERN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u;

// Only the terminal pane knows whether an edit went through unchanged or was
// consumed as a shortcut, queued, or dropped. A DEL must never undo the latter.
export function createTerminalEditState() {
  let lastSequence = 0;
  let composing = false;
  let sentSuffix = "";
  let desynced = false;

  function invalidate(): void {
    sentSuffix = "";
  }

  function reset(): void {
    invalidate();
    composing = false;
    desynced = false;
  }

  function accept(sequence: number): boolean {
    if (sequence <= lastSequence) return false;
    if (sequence !== lastSequence + 1) invalidate();
    lastSequence = sequence;
    return true;
  }

  function apply(edit: TerminalInputEdit, dispatch: (data: string) => boolean): void {
    // Keep virtual keys blocked until the final candidate has been delivered.
    if (edit.composing) composing = true;
    switch (edit.kind) {
      case "reset":
        reset();
        break;
      case "composition":
        break;
      case "invalidate":
        invalidate();
        break;
      case "return":
        if (!composing) {
          reset();
          dispatch("\r");
        }
        break;
      case "delete":
        if (!composing) applyText(edit, dispatch);
        break;
      case "edit":
        applyText(edit, dispatch);
        break;
    }
    // A confirmed candidate is final. When automatic rewrites are already
    // disabled, keep the new suffix solely for explicit Backspace.
    if (composing && !desynced) invalidate();
    composing = edit.composing;
  }

  function applyText(edit: TerminalInputEdit, dispatch: (data: string) => boolean): void {
    const { removed, inserted } = edit;
    if (/[\r\n]/.test(inserted)) {
      invalidate();
      return;
    }

    function write(data: string, nextSuffix: string): void {
      const sent = dispatch(data);
      sentSuffix = sent ? nextSuffix : "";
    }

    const append = edit.kind === "edit" && removed.length === 0;
    // A terminal can act on a control (e.g. Tab completion) instead of
    // inserting it. No part of that payload is safe to rub out later.
    const containsControl = /\p{Cc}/u.test(inserted);
    if (append) {
      if (!inserted) return;
      const nextSuffix = sentSuffix + inserted;
      write(inserted, containsControl ? "" : nextSuffix);
      return;
    }

    const matches = removed.length > 0 && sentSuffix.endsWith(removed);
    const backspace = edit.kind === "delete" && inserted.length === 0;
    if (backspace) {
      // A real Backspace also works with an empty input (e.g. shell history).
      // After a swallowed rewrite only newly sent text can safely be erased.
      if (desynced && !matches) return;
      const remaining = sentSuffix.slice(0, -removed.length);
      write("\x7f", matches ? remaining : "");
      return;
    }

    // Some IMEs rewrite a syllable (ㅎ → 하 → 한) without marking it.
    // Ordinary autocorrect must never rub out what the terminal already has.
    const synchronized = matches && !desynced && !composing;
    const canRewrite = synchronized && !containsControl && CJK_COMPOSITION_PATTERN.test(inserted);
    if (!canRewrite) {
      invalidate();
      desynced = true;
      return;
    }
    const rubout = "\x7f".repeat(Array.from(removed).length);
    write(rubout + inserted, sentSuffix.slice(0, -removed.length) + inserted);
  }

  return { accept, apply, invalidate, reset, isComposing: () => composing };
}

export type TerminalEditState = ReturnType<typeof createTerminalEditState>;
export type TerminalEditHandler = (state: TerminalEditState, edit: TerminalInputEdit) => void;

interface TerminalEditActions {
  cancelFilePastes: () => void;
  clearModifiers: () => void;
}

interface TerminalEditDelivery {
  state: TerminalEditState;
  edit: TerminalInputEdit;
  dispatch: (data: string) => boolean;
}

/** The toolbar and async clipboard belong to the pane, not the native editor. */
export function createTerminalEditSession({
  cancelFilePastes,
  clearModifiers,
}: TerminalEditActions) {
  let current: TerminalEditState | null = null;
  let pendingPaste: (() => boolean) | null = null;

  function reset(): void {
    current?.reset();
    current = null;
    clearModifiers();
    // The pane owns file cancellation so it can report uploads lost on disconnect.
    pendingPaste = null;
  }

  function receive({ state, edit, dispatch }: TerminalEditDelivery): void {
    if (!state.accept(edit.sequence)) return;
    if (current && current !== state) reset();
    current = state;
    // The first marked edit can already commit a prefix (even a literal "c").
    const startedComposing = !state.isComposing() && edit.composing;
    if (startedComposing || edit.kind === "reset") {
      pendingPaste = null;
      clearModifiers();
      cancelFilePastes();
    }
    state.apply(edit, (data) => {
      if (pendingPaste && data === "\r") return false;
      return dispatch(data);
    });
  }

  function allowAction(key: string | null): boolean {
    if (current?.isComposing()) return false;
    if (key === "Enter") {
      if (pendingPaste) return false;
      current?.reset();
    } else {
      current?.invalidate();
    }
    return true;
  }

  function beginPaste(): (() => boolean) | null {
    if (pendingPaste || !allowAction(null)) return null;
    // A stale read must not finish a newer paste, even after unmark or refocus.
    function finish(): boolean {
      if (pendingPaste !== finish) return false;
      pendingPaste = null;
      return allowAction(null);
    }
    pendingPaste = finish;
    return finish;
  }

  return { receive, reset, allowAction, beginPaste };
}
