import { StringStream } from "@codemirror/language";
import {
  initVim,
  type CM5EditorInterface,
  type CodeMirrorConstructor,
} from "@replit/codemirror-vim-core";
import { getShortcutOs } from "@/utils/shortcut-platform";
import type { PromptSelection } from "@/rich-text";
import type {
  ComposerVimController,
  ComposerVimEditor,
  ComposerVimKey,
  ComposerVimMode,
  ComposerVimStatus,
} from "./types";

// Vim editing for the composer, on web and desktop. The engine is the editor-agnostic
// `@replit/codemirror-vim-core`, the engine inside the file editor's `@replit/codemirror-vim`.
// It talks to a CodeMirror 5 style editor; this file is that editor over the composer's prompt.
// The engine reads some host fields by name, which is why they keep CodeMirror's names:
// `curOp` and its `$`-prefixed bookkeeping, `state.vim` and `_handlers`.

type Vim = ReturnType<typeof initVim>;
type Handler = (...args: unknown[]) => void;

interface Change {
  from: Pos;
  to: Pos;
  /** The inserted lines. */
  text: string[];
  origin?: string;
  removed: string;
  next?: Change;
}

interface Operation {
  $d: number;
  isVimOp?: boolean;
  cursorActivityHandlers?: Handler[];
  cursorActivity?: boolean;
  change?: Change;
  lastChange?: Change;
  changeHandlers?: Handler[];
  $changeStart?: number;
}

interface Marker {
  find(): Pos | undefined;
  clear(): void;
}

class Pos {
  constructor(
    public line: number,
    public ch: number,
  ) {}
}

function copyCursor(pos: Pos): Pos {
  return new Pos(pos.line, pos.ch);
}

function cursorIsBefore(a: Pos, b: Pos): boolean {
  return a.line < b.line || (a.line === b.line && a.ch < b.ch);
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

// Event emitter helpers, as the CodeMirror 5 API the engine expects.
function addListener(
  emitter: { _handlers?: Record<string, Handler[]> },
  type: string,
  f: Handler,
): void {
  const handlers = (emitter._handlers ??= {});
  (handlers[type] ??= []).push(f);
}

function removeListener(
  emitter: { _handlers?: Record<string, Handler[]> },
  type: string,
  f: Handler,
): void {
  const handlers = emitter._handlers?.[type];
  if (!handlers) return;
  const index = handlers.indexOf(f);
  if (index >= 0) handlers.splice(index, 1);
}

function emit(
  emitter: { _handlers?: Record<string, Handler[]> },
  type: string,
  ...args: unknown[]
): void {
  const handlers = emitter._handlers?.[type];
  if (!handlers) return;
  for (let i = 0; i < handlers.length; ++i) handlers[i](...args);
}

const MATCHING: Record<string, string> = {
  "(": ")",
  ")": "(",
  "[": "]",
  "]": "[",
  "{": "}",
  "}": "{",
  "<": ">",
  ">": "<",
};

/**
 * The engine's view of the editor: statics the engine was initialized with, shared by every host.
 */
function createStatics(isMac: boolean): CodeMirrorConstructor {
  const host = (cm: unknown) => cm as ComposerVimHost;
  const commands: Record<string, Handler> = {
    Backspace: (cm) => host(cm).deleteCharBefore(),
    Delete: (cm) => host(cm).deleteCharAfter(),
    Left: (cm) => host(cm).moveCursor(0, -1),
    Right: (cm) => host(cm).moveCursor(0, 1),
    Up: (cm) => host(cm).moveCursor(-1, 0),
    Down: (cm) => host(cm).moveCursor(1, 0),
  };
  const CM: Record<string, unknown> = {
    isMac,
    Pos,
    // The engine creates streams for ex commands with a string alone.
    StringStream: class extends StringStream {
      constructor(string: string) {
        super(string, 2, 0);
      }
    },
    commands: {
      undo: (cm: unknown) => host(cm).historyStep(true),
      redo: (cm: unknown) => host(cm).historyStep(false),
      cursorCharLeft: (cm: unknown) => host(cm).moveCursor(0, -1),
      newlineAndIndent: (cm: unknown) => host(cm).insertNewline(),
    },
    isWordChar: (ch: string) => /[\w$]/.test(ch),
    // Keys the engine replays when `.` repeats an insert that deleted text or moved the caret.
    lookupKey: (key: string, _map: string, handle: (binding: Handler) => void) => {
      const binding =
        commands[key] ?? (key.startsWith("Arrow") ? commands[key.slice(5)] : undefined);
      if (binding) handle(binding);
    },
    on: addListener,
    off: removeListener,
    signal: emit,
    findMatchingTag: () => null,
    findEnclosingTag: () => undefined,
  };
  return CM as unknown as CodeMirrorConstructor;
}

const isMac = getShortcutOs() === "mac";
type VimState = ReturnType<Vim["maybeInitVimState_"]>;

// One engine, built for the first composer that needs it and separate from the file editor's.
// The module is imported statically, so its code ships to every web user; building the engine is
// all that waits for the setting.
let engine: Vim | null = null;
function vimEngine(): Vim {
  if (!engine) {
    engine = initVim(createStatics(isMac));
    // A prompt box has no command line or search prompt to type into, no use for commands that
    // reformat text or write and quit, and no rectangular selection to draw.
    for (const keys of [":", "/", "?", "Q", "Z", "gq", "gc", "=", "<C-v>", "<C-q>"]) {
      engine.unmap(keys, "normal");
    }
  }
  return engine;
}

const OPERATOR_KEYS: Record<string, string> = {
  change: "c",
  changeCase: "g~",
  delete: "d",
  yank: "y",
  indent: ">",
  indentAuto: "=",
  toggleComment: "gc",
  hardWrap: "gq",
};

/** How many editor lines `<C-d>` and `<C-f>` move. The composer has no page height to measure. */
const PAGE_LINES = 10;
const LINE_HEIGHT = 20;
const CHAR_WIDTH = 8;

/** Never loops forever on an editor whose history does not move as expected. */
const MAX_HISTORY_STEPS = 1000;

const PRIVATE_USE = /[\uE000-\uF8FF]/g;

/**
 * One composer's vim state: the engine's buffer, which the engine edits synchronously, and the
 * real editor, which receives the result once per key. The editor is read before every key, so
 * typing in Insert mode, pastes and dictation reach the engine as ordinary changes.
 */
class ComposerVimHost implements ComposerVimController {
  private readonly engine = vimEngine();
  /** True while `handleKey` runs; the buffer is written to the editor once at its end. */
  private handlingKey = false;
  /** True while the host writes to the editor, whose selection reports are then its own. */
  private writing = false;
  private flushScheduled = false;
  private disposed = false;
  /** Bookmarks the engine placed, as offsets, so edits move them like the selection. */
  private readonly bookmarks = new Set<{ offset: number }>();
  /**
   * `u` undoes one vim change, the text typed after an operator included. The editor groups its
   * history its own way, so the host asks it how deep the history is when a change begins and
   * undoes until it is that deep again. `redoTargets` are the depths to reach again on `<C-r>`.
   *
   * The editor's history keeps its last 100 events (prosemirror-history's `depth`, which the
   * prompt editor leaves at the default). Past that the oldest events fall off, a recorded depth
   * no longer names the event it was taken at, and `u` undoes editor steps rather than vim
   * changes.
   */
  private changeStarts: number[] = [];
  private redoTargets: number[] = [];
  private insertStart = 0;
  private inHistoryCommand = false;
  // The CodeMirror 5 surface.
  state: {
    vim: VimState | null;
    keyMap?: string;
    overwrite: boolean;
    dialog?: unknown;
    textwidth?: number;
  } = { vim: null, overwrite: false };
  marks: Record<string, Marker> = {};
  curOp: Operation | null = null;
  options: Record<string, unknown> = {};
  _handlers: Record<string, Handler[]> = {};
  $lastChangeEndOffset = 0;
  private inputField: { _handlers: Record<string, Handler[]> } = { _handlers: {} };
  private readonly listeners = new Set<() => void>();

  private lines: string[] = [""];
  /** The text and the offset of each line start, kept while `lines` is unchanged. */
  private cachedText = "";
  private lineStarts = [0];
  /**
   * Pills: the engine sees each as one character, so that `x`, `w` and `v` treat it as a unit,
   * and a register holds the character and pastes the pill back. The character is private to
   * this host and maps back to the pill's source text. `serializedOf` gives, for each offset in
   * the buffer, the offset in the editor's text.
   */
  private readonly pillCharacters = new Map<string, string>();
  private readonly pillSources = new Map<string, string>();
  private nextPillCode = 0xe000;
  private serializedOf = [0];
  private anchor = new Pos(0, 0);
  private head = new Pos(0, 0);
  /** What the editor was last told, so the host never reads its own writes back as edits. */
  private flushedText = "";
  private flushedSelection: PromptSelection = { start: 0, end: 0 };
  /** False until the editor was first read; its draft at mount is not an edit to record. */
  private synced = false;
  /**
   * The editor changed the text since this host last wrote it, as a send's clear does. Vim's
   * own edits go through `flush`, so an empty prompt after one of those is not a deletion of
   * the whole prompt by vim.
   */
  private editedOutside = false;

  constructor(private readonly editor: ComposerVimEditor) {}

  private get cm(): CM5EditorInterface {
    return this as unknown as CM5EditorInterface;
  }

  // -- Lifecycle -----------------------------------------------------------------------

  start(): this {
    this.engine.enterVimMode(this.cm);
    this.insertStart = this.undoDepth();
    // A prompt starts in Insert mode; Escape is the way back to Normal mode.
    this.enterInsertMode();
    return this;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.engine.leaveVimMode(this.cm);
  }

  selectionChanged(): void {
    const vim = this.state.vim;
    if (!vim || this.handlingKey || this.writing) return;
    // In Normal mode a selection the user draws becomes a Visual selection. In Insert mode the
    // editor handles the selection itself; the engine only reads each run of typing as it ends,
    // so `.` repeats what the file editor repeats: the text since the cursor last moved.
    this.ingest();
    if (vim.insertMode) return;
    this.flush();
    this.notify();
  }

  reset(): void {
    // Deleting the whole prompt with vim keeps the mode; a send or a replaced draft does not,
    // even once the editor's selection change has shown the host the clear.
    const ownDeletion =
      this.synced &&
      !this.editedOutside &&
      this.flushedText === "" &&
      this.editor.getSnapshot().text === "";
    // The buffer already is this empty text. Reloading would forget where the changes began, and
    // the next `u` would undo editor steps rather than the vim change before the deletion.
    if (ownDeletion) {
      this.notify();
      return;
    }
    this.reload();
    if (this.state.vim && !this.state.vim.insertMode) this.enterInsertMode();
    this.flush();
    this.notify();
  }

  /** Leaves Visual mode and any half-typed command first, so `i` is not read as part of it. */
  private enterInsertMode(): void {
    const vim = this.state.vim;
    const pending = vim?.visualMode || vim?.inputState.operator || vim?.inputState.keyBuffer.length;
    if (pending) this.engine.handleKey(this.cm, "<Esc>", "user");
    this.engine.handleKey(this.cm, "i", "user");
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }

  getStatus(): ComposerVimStatus {
    const vim = this.state.vim;
    if (!vim) return { mode: "insert", pending: "" };
    let mode: ComposerVimMode = "normal";
    if (vim.insertMode) mode = this.state.overwrite ? "replace" : "insert";
    else if (vim.visualMode) mode = vim.visualLine ? "visual-line" : "visual";
    const input = vim.inputState;
    // A matched operator and a typed count leave the key buffer; show them as the keys that gave them.
    const operator = input.operator ? (OPERATOR_KEYS[input.operator] ?? input.operator[0]) : "";
    const pending = `${input.prefixRepeat.join("")}${operator}${input.keyBuffer.join("")}`;
    return vim.visualMode
      ? { mode, pending, selection: this.visualSelection(vim) }
      : { mode, pending };
  }

  /** The Visual selection as the editor draws it, with the character the cursor rests on. */
  private visualSelection(vim: VimState): NonNullable<ComposerVimStatus["selection"]> {
    const linewise = vim.visualLine;
    const a = this.indexFromPos(this.anchor);
    const b = this.indexFromPos(this.head);
    const forward = cursorIsBefore(this.anchor, this.head);
    // Linewise selections run from the start of the anchor line to the end of the head line, so
    // the engine keeps the cursor apart from the drawn range: the block stays in its column, on
    // the line itself where the line is shorter. Charwise ones end after the head character when
    // drawn forward, as a selection does, so the cursor rests on that character; at the start of
    // a line it rests on the line itself.
    let head = b;
    if (linewise) head = this.indexFromPos(vim.sel.head);
    else if (forward && this.head.ch > 0) head = Math.max(a, b - 1);
    // The editor paints in its own text, where a pill is as long as its source.
    return {
      start: this.toSerialized(Math.min(a, b)),
      end: this.toSerialized(Math.max(a, b)),
      head: this.toSerialized(head),
      linewise,
    };
  }

  // -- Keys ----------------------------------------------------------------------------

  handleKey(key: ComposerVimKey): boolean {
    const vim = this.state.vim;
    if (!vim) return false;
    this.handlingKey = true;
    let handled = false;
    const wasInsert = vim.insertMode;
    let depthBefore = this.undoDepth();
    try {
      this.ingest();
      depthBefore = this.undoDepth();
      const name = this.engine.vimKeyFromEvent(key as unknown as KeyboardEvent, vim);
      if (!name) return false;
      if (key.key === "Enter") return this.enterKey(key, name, vim);
      if (this.passesThrough(key, name)) return false;
      handled = vim.insertMode
        ? this.insertModeKey(key, name, vim)
        : Boolean(this.engine.multiSelectHandleKey(this.cm, name, "user")) ||
          this.wouldType(key, name);
      if (handled) key.preventDefault();
      return handled;
    } catch (error) {
      console.error("[composer-vim] key failed", error);
      this.reload();
      // An Enter that failed in vim's hands never falls through to sending the prompt.
      return key.key === "Enter" && !vim.insertMode;
    } finally {
      this.handlingKey = false;
      this.curOp = null;
      this.flush();
      this.recordChangeBoundary(wasInsert, depthBefore);
      this.notify();
    }
  }

  /**
   * Enter outside Insert mode. In Insert mode the composer decides, by the send shortcut,
   * between sending and a new line. Normal mode sends on Enter, unless a command is half-typed:
   * Enter is its next key then, as `r<CR>` splits a line, and sending would drop the command.
   * Visual mode and Shift+Enter take no new line. Mod+Enter keeps its meaning in every mode.
   */
  private enterKey(key: ComposerVimKey, name: string, vim: VimState): boolean {
    if (vim.insertMode || key.ctrlKey || key.metaKey) return false;
    const pending = this.getStatus().pending;
    if (vim.visualMode || key.shiftKey || key.altKey || pending.length > 0) {
      key.preventDefault();
      if (pending.length > 0) {
        // Enter after `@` would name a register, which the engine reads as a newline and replaces
        // with the unnamed one: the last yank or delete, replayed as keys. Escape drops the
        // pending command instead.
        this.engine.multiSelectHandleKey(this.cm, pending.endsWith("@") ? "<Esc>" : name, "user");
      }
      return true;
    }
    return false;
  }

  /** A key in Insert mode, where typing stays with the editor, which keeps IME composition. */
  private insertModeKey(key: ComposerVimKey, name: string, vim: VimState): boolean {
    // Replace mode overwrites the character under the caret with what is typed, and its
    // Backspace only moves: the editor cannot do either by itself.
    if (this.state.overwrite && !key.ctrlKey && !key.metaKey) {
      if (name.length === 1) {
        this.overWriteSelection(key.key);
        return true;
      }
      if (key.key === "Backspace") {
        this.moveCursor(0, -1);
        return true;
      }
    }
    // The engine takes the keys that change mode or edit structurally, and the rest of a
    // sequence it has begun.
    if (this.isTyping(key, name, vim)) return false;
    if (key.key === "Backspace" || key.key === "Delete") emit(this.inputField, "keydown", key);
    return Boolean(this.engine.multiSelectHandleKey(this.cm, name, "user"));
  }

  /** Notes where a change began: an edit from Normal mode, or an Insert session, once it ended. */
  private recordChangeBoundary(wasInsert: boolean, depthBefore: number): void {
    const vim = this.state.vim;
    if (!vim) return;
    if (this.inHistoryCommand) {
      this.inHistoryCommand = false;
      return;
    }
    const depth = this.undoDepth();
    let start: number | null = null;
    if (!wasInsert && vim.insertMode) {
      this.insertStart = depthBefore;
    } else if (wasInsert && !vim.insertMode) {
      if (depth !== this.insertStart) start = this.insertStart;
    } else if (!vim.insertMode && depth !== depthBefore) {
      start = depthBefore;
    }
    if (start !== null) {
      this.changeStarts.push(start);
      // A new change leaves nothing to redo, as in Vim: the editor dropped its redo branch, and
      // a target kept from before would name a depth the history never reaches again.
      this.redoTargets = [];
    }
  }

  /** Keys that keep their usual meaning with vim on. */
  private passesThrough(key: ComposerVimKey, name: string): boolean {
    if (/^F\d{1,2}$/.test(key.key) || key.key === "Tab") return true;
    // Copy and paste keep their platform keys outside macOS.
    return !isMac && (name === "<C-c>" || name === "<C-v>");
  }

  /** True for a key the editor would answer with inserted text. */
  private wouldType(key: ComposerVimKey, name: string): boolean {
    return (name.length === 1 || key.key === " ") && !key.ctrlKey && !key.metaKey;
  }

  private isTyping(key: ComposerVimKey, name: string, vim: VimState): boolean {
    return (
      name.length === 1 &&
      !key.ctrlKey &&
      !key.metaKey &&
      vim.inputState.keyBuffer.length === 0 &&
      !vim.expectLiteralNext
    );
  }

  consumesEscape(): boolean {
    // Reads the editor first, as `handleKey` does, so the answer is about the text on screen.
    this.ingest();
    const { mode, pending } = this.getStatus();
    // Escape leaves Insert, Replace and Visual mode and clears a half-typed command. Normal
    // mode with nothing pending takes no Escape, so the interrupt shortcut keeps it.
    return mode !== "normal" || pending.length > 0;
  }

  // -- Reading the editor --------------------------------------------------------------

  /** Adopts what the editor holds beyond what this host last wrote. Returns the change start. */
  private ingest(origin = "+input"): number | null {
    if (!this.synced) {
      this.synced = true;
      this.reload();
      return null;
    }
    const snapshot = this.editor.getSnapshot();
    const buffer = this.readBuffer(snapshot.text);
    const current = this.text();
    let from: number | null = null;
    if (buffer.text !== current) {
      this.editedOutside = true;
      const text = buffer.text;
      const limit = Math.min(current.length, text.length);
      let prefix = 0;
      while (prefix < limit && current.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
      // A change that splits a surrogate pair starts before the pair.
      if (prefix > 0 && isLowSurrogate(text.charCodeAt(prefix))) prefix--;
      let suffix = 0;
      while (
        suffix < limit - prefix &&
        current.charCodeAt(current.length - 1 - suffix) ===
          text.charCodeAt(text.length - 1 - suffix)
      ) {
        suffix++;
      }
      if (suffix > 0 && isHighSurrogate(text.charCodeAt(text.length - 1 - suffix))) suffix--;
      from = prefix;
      const inserted = text.slice(prefix, text.length - suffix);
      const caretBefore = this.indexFromPos(this.head);
      if (origin === "+input" && from !== caretBefore) {
        // An edit away from the caret means the caret moved first, as the arrow keys move it.
        // Vim treats the text before and after that move as separate changes, so the engine
        // hears of the move before the edit.
        this.anchor = this.head = this.posFromIndex(from);
        this.onSelectionChange();
        this.onBeforeEndOperation();
      }
      this.operation(() => {
        this.splice(prefix, current.length - suffix, inserted, origin);
        this.serializedOf = buffer.offsets;
        this.adoptSelection(snapshot.selection);
        this.onSelectionChange();
      });
    } else if (!sameSelection(snapshot.selection, this.flushedSelection)) {
      this.operation(() => {
        this.adoptSelection(snapshot.selection);
        this.onSelectionChange();
      });
    }
    // The editor already shows what was adopted; only later edits are written back.
    this.flushedText = snapshot.text;
    this.flushedSelection = { ...snapshot.selection };
    return from;
  }

  /** Takes the editor's selection as it is, a caret or a range the user drew. */
  private adoptSelection(selection: PromptSelection): void {
    this.anchor = this.posFromIndex(this.toLogical(selection.start));
    this.head = this.posFromIndex(this.toLogical(selection.end));
  }

  /** Forgets the buffer and takes the editor's text and caret as they are. */
  private reload(): void {
    const snapshot = this.editor.getSnapshot();
    const buffer = this.readBuffer(snapshot.text);
    this.serializedOf = buffer.offsets;
    this.replaceLines(buffer.lines);
    this.adoptSelection(snapshot.selection);
    this.flushedText = snapshot.text;
    this.flushedSelection = { ...snapshot.selection };
    this.editedOutside = false;
    this.curOp = null;
    this.bookmarks.clear();
    this.changeStarts = [];
    this.redoTargets = [];
    this.insertStart = this.undoDepth();
  }

  /** Writes the buffer and the selection to the editor. */
  private flush(): void {
    const text = this.expand(this.text());
    const selection = this.selection();
    this.writing = true;
    try {
      if (text !== this.flushedText) {
        this.editor.replaceText(text, selection);
        this.flushedText = text;
        this.flushedSelection = selection;
        this.editedOutside = false;
      } else if (!sameSelection(selection, this.flushedSelection)) {
        this.editor.setSelection(selection);
        this.flushedSelection = selection;
      }
    } finally {
      this.writing = false;
    }
  }

  /**
   * The selection the editor shows: the range the host holds. In Visual mode that is the whole
   * selection, hidden by the editor and painted as a highlight instead, so that copy, screen
   * readers and a drag in progress see the same range the engine acts on.
   */
  private selection(): PromptSelection {
    const a = this.indexFromPos(this.anchor);
    const b = this.indexFromPos(this.head);
    return {
      start: this.toSerialized(Math.min(a, b)),
      end: this.toSerialized(Math.max(a, b)),
    };
  }

  // -- Text model ----------------------------------------------------------------------

  /** The editor's text as the engine sees it, with the offset of each position in the editor's text. */
  private readBuffer(serialized: string): { lines: string[]; text: string; offsets: number[] } {
    // A private-use character outside a pill, such as a pasted Nerd Font glyph, is text. One that
    // equals a pill's character moves that pill first, so the glyph never reads as the pill.
    for (const character of serialized.match(PRIVATE_USE) ?? []) {
      const source = this.pillSources.get(character);
      if (source) this.movePill(source, serialized);
    }
    const tokens = (this.editor.tokenize?.(serialized) ?? []).filter(
      (token) => token.end > token.start,
    );
    let text = "";
    const offsets: number[] = [];
    let last = 0;
    const copy = (from: number, to: number) => {
      text += serialized.slice(from, to);
      for (let offset = from; offset < to; offset++) offsets.push(offset);
    };
    for (const token of tokens) {
      if (token.start < last) continue;
      copy(last, token.start);
      text += this.pillCharacter(serialized.slice(token.start, token.end), serialized);
      offsets.push(token.start);
      last = token.end;
    }
    copy(last, serialized.length);
    offsets.push(serialized.length);
    return { lines: text.split("\n"), text, offsets };
  }

  private pillCharacter(source: string, text: string): string {
    let character = this.pillCharacters.get(source);
    if (!character) {
      character = this.freePillCharacter(text);
      this.pillCharacters.set(source, character);
      this.pillSources.set(character, source);
    }
    return character;
  }

  /** A private-use character that neither `text` holds nor another pill has. */
  private freePillCharacter(text: string): string {
    // The private use area holds 6400 characters; a prompt never has that many distinct pills.
    // A character the prompt uses itself, such as a pasted glyph, is skipped: the engine must not
    // read the glyph as a pill, and `expand` must not replace it with one.
    let character: string;
    do {
      character = String.fromCharCode(this.nextPillCode++);
      if (this.nextPillCode > 0xf8ff) this.nextPillCode = 0xe000;
    } while (text.includes(character) || this.pillSources.has(character));
    return character;
  }

  /** Gives the pill of `source` a character `text` does not hold, in the maps and in the buffer. */
  private movePill(source: string, text: string): void {
    const previous = this.pillCharacters.get(source);
    if (previous === undefined) return;
    const character = this.freePillCharacter(text);
    this.pillCharacters.set(source, character);
    this.pillSources.delete(previous);
    this.pillSources.set(character, source);
    // Every offset stays: the pill keeps its one character, whichever it is.
    this.replaceLines(this.lines.map((line) => line.replaceAll(previous, character)));
  }

  /** The buffer with its pills back as the editor shows them. A glyph the prompt holds stays. */
  private expand(text: string): string {
    return text.replace(PRIVATE_USE, (character) => this.pillSources.get(character) ?? character);
  }

  /** The buffer offset for an offset in the editor's text: a position inside a pill is the pill. */
  private toLogical(serializedOffset: number): number {
    let low = 0;
    let high = this.serializedOf.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.serializedOf[middle] <= serializedOffset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  private toSerialized(logicalOffset: number): number {
    return this.serializedOf[Math.min(Math.max(logicalOffset, 0), this.serializedOf.length - 1)];
  }

  private replaceLines(lines: string[]): void {
    this.lines = lines;
    this.cachedText = lines.join("\n");
    this.lineStarts = [0];
    for (const line of lines) {
      this.lineStarts.push(this.lineStarts[this.lineStarts.length - 1] + line.length + 1);
    }
  }

  private text(): string {
    return this.cachedText;
  }

  firstLine(): number {
    return 0;
  }

  lastLine(): number {
    return this.lines.length - 1;
  }

  lineCount(): number {
    return this.lines.length;
  }

  getLine(row: number): string {
    return this.lines[row] ?? "";
  }

  getRange(start: Pos, end: Pos): string {
    const text = this.text();
    const from = Math.min(this.indexFromPos(start), this.indexFromPos(end));
    const to = Math.max(this.indexFromPos(start), this.indexFromPos(end));
    return text.slice(from, to);
  }

  getValue(): string {
    return this.text();
  }

  setValue(text: string): void {
    this.splice(0, this.text().length, text, "setValue");
    this.setCursor(0, 0);
  }

  indexFromPos(pos: Pos): number {
    // A line past the end is the end of the text.
    if (pos.line >= this.lines.length) return this.cachedText.length;
    const line = Math.max(pos.line, 0);
    const ch = Math.min(Math.max(pos.ch, 0), this.lines[line].length);
    return this.lineStarts[line] + ch;
  }

  posFromIndex(offset: number): Pos {
    const target = Math.min(Math.max(offset, 0), this.cachedText.length);
    // The last line start at or before the offset.
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (this.lineStarts[middle] <= target) low = middle;
      else high = middle - 1;
    }
    return new Pos(low, Math.min(target - this.lineStarts[low], this.lines[low].length));
  }

  clipPos(pos: Pos): Pos {
    // A position past the last line, as the end of a line-wise motion over it, is that line's end.
    if (pos.line >= this.lines.length)
      return new Pos(this.lines.length - 1, this.lines[this.lines.length - 1].length);
    const line = Math.max(pos.line, 0);
    const text = this.lines[line];
    let ch = Math.min(Math.max(pos.ch, 0), text.length);
    // The caret never sits between the two halves of a character outside the BMP.
    if (ch > 0 && isLowSurrogate(text.charCodeAt(ch)) && isHighSurrogate(text.charCodeAt(ch - 1))) {
      ch -= 1;
    }
    return new Pos(line, ch);
  }

  getLineHandle(row: number): { row: number; index: number } {
    return { row, index: this.indexFromPos(new Pos(row, 0)) };
  }

  getLineNumber(handle: { index: number }): number | null {
    const pos = this.posFromIndex(handle.index);
    return pos.ch === 0 ? pos.line : null;
  }

  releaseLineHandles(): void {}

  getLastEditEnd(): Pos {
    return this.posFromIndex(this.$lastChangeEndOffset);
  }

  // -- Selection -----------------------------------------------------------------------

  listSelections(): { anchor: Pos; head: Pos }[] {
    return [{ anchor: copyCursor(this.anchor), head: copyCursor(this.head) }];
  }

  getCursor(p?: "head" | "anchor" | "start" | "end"): Pos {
    const before = cursorIsBefore(this.anchor, this.head);
    if (p === "anchor") return copyCursor(this.anchor);
    if (p === "start") return copyCursor(before ? this.anchor : this.head);
    if (p === "end") return copyCursor(before ? this.head : this.anchor);
    return copyCursor(this.head);
  }

  somethingSelected(): boolean {
    return this.anchor.line !== this.head.line || this.anchor.ch !== this.head.ch;
  }

  getSelection(): string {
    const a = this.indexFromPos(this.anchor);
    const b = this.indexFromPos(this.head);
    return this.text().slice(Math.min(a, b), Math.max(a, b));
  }

  getSelections(): string[] {
    return [this.getSelection()];
  }

  setCursor(line: number | Pos, ch?: number): void {
    if (typeof line === "object") {
      ch = line.ch;
      line = line.line;
    }
    const pos = new Pos(line, ch || 0);
    this.setSelections([{ anchor: pos, head: pos }]);
  }

  setSelection(anchor: Pos, head: Pos, options?: { origin?: string }): void {
    this.setSelections([{ anchor, head }]);
    if (options?.origin === "*mouse") this.onBeforeEndOperation();
  }

  setSelections(ranges: { anchor: Pos; head: Pos }[]): void {
    this.anchor = this.clipPos(ranges[0].anchor);
    this.head = this.clipPos(ranges[0].head);
    this.onSelectionChange();
    this.afterUpdate();
  }

  // -- Edits ----------------------------------------------------------------------------

  replaceRange(text: string, start: Pos, end?: Pos, origin?: string): void {
    const from = this.indexFromPos(start);
    const to = end ? this.indexFromPos(end) : from;
    this.splice(from, to, text, origin);
  }

  replaceSelection(text: string, origin?: string): void {
    const a = this.indexFromPos(this.anchor);
    const b = this.indexFromPos(this.head);
    const start = Math.min(a, b);
    this.splice(start, Math.max(a, b), text, origin ?? "+input");
    // The replacement leaves the caret after the text, as an editor's own replacement does.
    this.setCursor(this.posFromIndex(start + text.length));
  }

  /** One selection, so a replacement for several ranges applies to the first. */
  replaceSelections(replacements: string[]): void {
    this.replaceSelection(replacements[0] ?? "");
  }

  deleteCharBefore(): void {
    const to = this.indexFromPos(this.head);
    this.splice(Math.max(0, to - 1), to, "", "+input");
  }

  deleteCharAfter(): void {
    const from = this.indexFromPos(this.head);
    this.splice(from, Math.min(this.text().length, from + 1), "", "+input");
  }

  moveCursor(lines: number, chars: number): void {
    const head = this.getCursor();
    this.setCursor(this.clipPos(new Pos(head.line + lines, head.ch + chars)));
  }

  insertNewline(): void {
    const head = this.getCursor();
    const indent = /^\s*/.exec(this.getLine(head.line))?.[0] ?? "";
    const at = this.indexFromPos(head);
    this.splice(at, at, `\n${indent}`, "+input");
    this.setCursor(this.posFromIndex(at + 1 + indent.length));
  }

  toggleOverwrite(on: boolean): void {
    this.state.overwrite = on;
  }

  overWriteSelection(text: string): void {
    const head = this.getCursor();
    this.replaceRange(text, head, new Pos(head.line, head.ch + 1), "+input");
    // The cursor moves past the overwritten character, as typing does.
    this.setCursor(head.line, head.ch + 1);
  }

  indentLine(line: number, more?: boolean): void {
    const text = this.getLine(line);
    if (more) {
      this.replaceRange("  ", new Pos(line, 0), new Pos(line, 0), "indent");
    } else {
      const indent = /^(?:\t| {1,2})/.exec(text)?.[0];
      if (indent) this.replaceRange("", new Pos(line, 0), new Pos(line, indent.length), "indent");
    }
  }

  /** Replaces `[from, to)` of the whole text with `inserted`, as one change. */
  private splice(from: number, to: number, inserted: string, origin?: string): void {
    const current = this.text();
    const start = Math.min(Math.max(from, 0), current.length);
    let end = Math.min(Math.max(to, start), current.length);
    // The engine counts UTF-16 units; a character outside the BMP takes two and is removed whole.
    if (end - start === 1 && isHighSurrogate(current.charCodeAt(start))) end += 1;
    // Positions are read against the text as it was, then moved through the change.
    const anchor = this.indexFromPos(this.anchor);
    const head = this.indexFromPos(this.head);
    this.replaceLines((current.slice(0, start) + inserted + current.slice(end)).split("\n"));
    const map = (offset: number): number => {
      if (offset <= start) return offset;
      if (offset >= end) return offset + inserted.length - (end - start);
      return start;
    };
    this.anchor = this.posFromIndex(map(anchor));
    this.head = this.posFromIndex(map(head));
    for (const bookmark of this.bookmarks) bookmark.offset = map(bookmark.offset);
    const change: Change = {
      from: posIn(current, start),
      to: posIn(current, end),
      text: inserted.split("\n"),
      origin,
      removed: current.slice(start, end),
    };
    this.changed(change, start, start + inserted.length);
    // Every position after the edit moved, and an inserted pill has a source of its own length.
    this.serializedOf = this.readBuffer(this.expand(this.text())).offsets;
    this.afterUpdate();
    // The engine also edits outside a key press, as when it pastes from the clipboard.
    if (!this.handlingKey) this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushScheduled || this.disposed) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      if (this.disposed) return;
      // The editor moved on since this buffer was read, as a send or typing does: the buffer is
      // stale, and writing it back would undo what happened. Take the editor as it is instead,
      // as a change from outside: a send's clear must still start the next prompt in Insert mode.
      if (this.editor.getSnapshot().text !== this.flushedText) {
        this.reload();
        this.editedOutside = true;
      } else {
        this.flush();
      }
      this.notify();
    });
  }

  // -- Operations and change bookkeeping, as the CodeMirror 6 adapter does it -------------

  operation<T>(fn: () => T): T {
    if (!this.curOp) this.curOp = { $d: 0 };
    this.curOp.$d++;
    try {
      return fn();
    } finally {
      // A write inside may have ended the operation and a later selection change opened a new
      // one; that one closes here too.
      if (this.curOp) {
        this.curOp.$d--;
        if (this.curOp.$d <= 0) this.onBeforeEndOperation();
      }
    }
  }

  private changed(change: Change, from: number, to: number): void {
    const op = (this.curOp = this.curOp ?? { $d: 0 });
    if (op.$changeStart === undefined || op.$changeStart > from) op.$changeStart = from;
    this.$lastChangeEndOffset = to;
    if (!op.lastChange) {
      op.lastChange = op.change = change;
    } else {
      op.lastChange = op.lastChange.next = change;
    }
    op.changeHandlers ??= this._handlers.change?.slice();
  }

  onSelectionChange(): void {
    const op = (this.curOp = this.curOp ?? { $d: 0 });
    op.cursorActivityHandlers ??= this._handlers.cursorActivity?.slice();
    op.cursorActivity = true;
  }

  /** A write outside a vim operation ends the operation, as a dispatch does in CodeMirror. */
  private afterUpdate(): void {
    if (this.curOp && !this.curOp.isVimOp) this.onBeforeEndOperation();
  }

  onBeforeEndOperation(): void {
    const op = this.curOp;
    let scrollIntoView = false;
    if (op) {
      if (op.change) signalTo(op.changeHandlers, this.cm, op.change);
      if (op.cursorActivity) {
        signalTo(op.cursorActivityHandlers, this.cm);
        if (op.isVimOp) scrollIntoView = true;
      }
      this.curOp = null;
    }
    if (scrollIntoView) this.scrollIntoView();
  }

  on(type: string, f: Handler): void {
    addListener(this, type, f);
  }

  off(type: string, f: Handler): void {
    removeListener(this, type, f);
  }

  signal(type: string, ...args: unknown[]): void {
    emit(this, type, ...args);
  }

  // -- Undo, over the editor's own history ---------------------------------------------

  private undoDepth(): number {
    return this.editor.historyDepth().undo;
  }

  historyStep(back: boolean): void {
    this.inHistoryCommand = true;
    if (this.curOp) this.curOp.$changeStart = undefined;
    const depth = this.undoDepth();
    if (back) {
      const target = this.changeStarts.pop() ?? Math.max(0, depth - 1);
      this.stepHistory(target, () => this.editor.undo());
      // A `u` with nothing left to undo leaves nothing to redo either.
      if (this.undoDepth() !== depth) this.redoTargets.push(depth);
    } else {
      const target = this.redoTargets.pop();
      if (target === undefined) {
        this.editor.redo();
      } else {
        this.stepHistory(target, () => this.editor.redo());
        // The redone change is the next one `u` undoes, if one was redone.
        if (this.undoDepth() !== depth) this.changeStarts.push(depth);
      }
    }
    // Vim puts the cursor at the start of the change it undid.
    const from = this.ingest("undo");
    if (from !== null) this.setCursor(this.posFromIndex(from));
    this.flush();
  }

  /** Steps the history until its undo depth passes `target`, which it may never reach. */
  private stepHistory(target: number, step: () => void): void {
    for (let count = 0; count < MAX_HISTORY_STEPS; count++) {
      const depth = this.undoDepth();
      if (depth === target) return;
      step();
      if (this.undoDepth() === depth) return;
    }
  }

  // -- What the engine asks of a text editor it cannot measure -------------------------

  getOption(name: string): unknown {
    switch (name) {
      case "firstLineNumber":
        return 0;
      case "tabSize":
        return 2;
      case "indentWithTabs":
        return false;
      case "readOnly":
        return false;
      case "theme":
        return "default";
      case "textwidth":
        return 0;
      default:
        return this.options[name];
    }
  }

  setOption(name: string, value: unknown): void {
    this.options[name] = value;
  }

  /** `g0` and `g$` move within the display line, which is the line for a prompt. */
  execCommand(name: string): void {
    const head = this.getCursor();
    if (name === "goLineLeft") this.setCursor(head.line, 0);
    else if (name === "goLineRight") this.setCursor(head.line, this.getLine(head.line).length);
  }

  findPosV(
    start: Pos,
    amount: number,
    unit: "page" | "line",
    goalColumn?: number,
  ): Pos & { hitSide?: boolean } {
    const line = Math.min(
      Math.max(start.line + amount * (unit === "page" ? PAGE_LINES : 1), 0),
      this.lastLine(),
    );
    const pos: Pos & { hitSide?: boolean } = this.clipPos(new Pos(line, goalColumn ?? start.ch));
    pos.hitSide = false;
    return pos;
  }

  charCoords(pos: Pos): { left: number; top: number; bottom: number } {
    const top = pos.line * LINE_HEIGHT;
    return { left: pos.ch * CHAR_WIDTH, top, bottom: top + LINE_HEIGHT };
  }

  coordsChar(coords: { left: number; top: number }): Pos {
    return this.clipPos(
      new Pos(
        Math.round((coords.top - LINE_HEIGHT / 2) / LINE_HEIGHT),
        Math.round(coords.left / CHAR_WIDTH),
      ),
    );
  }

  getScrollInfo(): {
    left: number;
    top: number;
    height: number;
    width: number;
    clientHeight: number;
    clientWidth: number;
  } {
    return {
      left: 0,
      top: 0,
      height: this.lines.length * LINE_HEIGHT,
      width: 80 * CHAR_WIDTH,
      clientHeight: 10 * LINE_HEIGHT,
      clientWidth: 80 * CHAR_WIDTH,
    };
  }

  defaultTextHeight(): number {
    return LINE_HEIGHT;
  }

  // The composer keeps the caret in view itself.
  scrollTo(): void {}
  scrollIntoView(): void {}

  setBookmark(cursor: Pos): Marker {
    const bookmark = { offset: this.indexFromPos(cursor) };
    this.bookmarks.add(bookmark);
    return {
      find: () => (this.bookmarks.has(bookmark) ? this.posFromIndex(bookmark.offset) : undefined),
      clear: () => {
        this.bookmarks.delete(bookmark);
      },
    };
  }

  scanForBracket(
    where: Pos,
    dir: 1 | -1,
    _style: undefined,
    config?: { bracketRegex?: RegExp },
  ): false | { pos: Pos; ch: string } | null {
    const re = config?.bracketRegex ?? /[(){}[\]]/;
    const stack: string[] = [];
    const endLine =
      dir > 0 ? Math.min(where.line + 1000, this.lastLine() + 1) : Math.max(-1, where.line - 1000);
    for (let lineNo = where.line; lineNo !== endLine; lineNo += dir) {
      const line = this.getLine(lineNo);
      if (line.length > 10000) continue;
      let pos = dir > 0 ? 0 : line.length - 1;
      const end = dir > 0 ? line.length : -1;
      if (lineNo === where.line) pos = where.ch - (dir < 0 ? 1 : 0);
      for (; pos !== end; pos += dir) {
        const ch = line.charAt(pos);
        if (!re.test(ch)) continue;
        const match = MATCHING[ch];
        if (match && dir > 0 === "([{<".includes(ch)) stack.push(ch);
        else if (!stack.length) return { pos: new Pos(lineNo, pos), ch };
        else stack.pop();
      }
    }
    return false;
  }

  findMatchingBracket(pos: Pos, options?: { bracketRegex?: RegExp }): { to: Pos | undefined } {
    const re = options?.bracketRegex ?? /[(){}[\]]/;
    const where = this.clipPos(pos);
    const line = this.getLine(where.line);
    let ch = -1;
    for (let i = where.ch; i < line.length; i++) {
      if (re.test(line[i])) {
        ch = i;
        break;
      }
    }
    if (ch < 0) return { to: undefined };
    const symbol = line[ch];
    const partner = MATCHING[symbol];
    const dir = "([{<".includes(symbol) ? 1 : -1;
    let depth = 0;
    for (let lineNo = where.line; lineNo >= 0 && lineNo < this.lines.length; lineNo += dir) {
      const text = this.getLine(lineNo);
      let start = dir > 0 ? 0 : text.length - 1;
      if (lineNo === where.line) start = ch;
      for (let i = start; dir > 0 ? i < text.length : i >= 0; i += dir) {
        const at = text[i];
        if (!re.test(at)) continue;
        if (at === symbol) depth++;
        else if (at === partner && --depth === 0) return { to: new Pos(lineNo, i) };
      }
    }
    return { to: undefined };
  }

  getSearchCursor(query: RegExp | string, pos?: Pos): SearchCursor {
    const source =
      typeof query === "string" ? query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : query.source;
    const flags = new RegExp(source, typeof query === "object" ? query.flags.replace("g", "") : "")
      .flags;
    const re = new RegExp(source, flags.includes("g") ? flags : `${flags}g`);
    const text = this.text();
    const first = this.indexFromPos(
      this.clipPos(new Pos(pos?.line ?? 0, pos?.ch ?? Number.MAX_VALUE)),
    );
    let last: RegExpExecArray | null = null;
    let afterEmpty = false;
    const find = (back: boolean): string | null => {
      if (back) {
        let endAt = first;
        if (last) endAt = afterEmpty ? last.index + last[0].length - 1 : last.index;
        last = null;
        re.lastIndex = 0;
        for (let m = re.exec(text); m && m.index < endAt; m = re.exec(text)) {
          last = m;
          if (m.index === re.lastIndex) re.lastIndex++;
        }
      } else {
        let from = first;
        if (last) from = afterEmpty ? last.index + last[0].length + 1 : last.index + last[0].length;
        re.lastIndex = from;
        last = re.exec(text);
      }
      afterEmpty = Boolean(last && last[0].length === 0);
      return last?.[0] ?? null;
    };
    return {
      findNext: () => find(false),
      findPrevious: () => find(true),
      find,
      from: () => (last ? this.posFromIndex(last.index) : undefined),
      to: () => (last ? this.posFromIndex(last.index + last[0].length) : undefined),
      replace: (replacement: string) => {
        if (!last) return;
        this.splice(last.index, last.index + last[0].length, replacement, "+input");
        last = null;
      },
      get match() {
        return last;
      },
    };
  }

  // Prompts (`:` and `/`) are unmapped, so the engine only notifies.
  openNotification(): () => void {
    return () => {};
  }
  openDialog(): () => void {
    return () => {};
  }
  addOverlay(): null {
    return null;
  }
  removeOverlay(): void {}

  getTokenTypeAt(): "" {
    return "";
  }

  getMode(): { name: string } {
    return { name: "text" };
  }

  getInputField(): { _handlers: Record<string, Handler[]> } {
    return this.inputField;
  }

  getWrapperElement(): { _handlers: Record<string, Handler[]> } {
    return this.inputField;
  }

  focus(): void {}
  blur(): void {}
  foldCode(): void {}
  setSize(): void {}
  refresh(): void {}
  destroy(): void {}
  // One selection, so the engine's multi-selection paths stay unused.
  isInMultiSelectMode(): boolean {
    return false;
  }
  virtualSelectionMode(): boolean {
    return false;
  }
  forEachSelection(command: () => void): void {
    command();
  }
}

interface SearchCursor {
  findNext(): string | null;
  findPrevious(): string | null;
  find(back: boolean): string | null;
  from(): Pos | undefined;
  to(): Pos | undefined;
  replace(text: string): void;
  match: RegExpExecArray | null;
}

function signalTo(handlers: Handler[] | undefined, cm: CM5EditorInterface, change?: Change): void {
  if (!handlers) return;
  for (let i = 0; i < handlers.length; ++i) handlers[i](cm, change);
}

function posIn(text: string, offset: number): Pos {
  const before = text.slice(0, offset);
  const line = before.split("\n").length - 1;
  return new Pos(line, offset - (before.lastIndexOf("\n") + 1));
}

function sameSelection(a: PromptSelection, b: PromptSelection): boolean {
  return a.start === b.start && a.end === b.end;
}

/** Vim editing for one composer, or null where the composer's keys cannot be intercepted. */
export function createComposerVim(editor: ComposerVimEditor): ComposerVimController {
  return new ComposerVimHost(editor).start();
}
