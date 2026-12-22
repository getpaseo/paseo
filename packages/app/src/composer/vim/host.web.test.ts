import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PromptSelection, PromptSnapshot, PromptTokenizer } from "@/rich-text";
import { createComposerVim } from "./host.web";
import type { ComposerVimController, ComposerVimEditor, ComposerVimKey } from "./types";

// The vim host over an in-memory editor: the engine edits the host's buffer, and each key leaves
// the editor with the text and selection the key produced.

class MemoryEditor implements ComposerVimEditor {
  text = "";
  selection: PromptSelection = { start: 0, end: 0 };
  private done: PromptSnapshot[] = [];
  private undone: PromptSnapshot[] = [];

  getSnapshot(): PromptSnapshot {
    return { text: this.text, selection: { ...this.selection } };
  }

  replaceText(text: string, selection: PromptSelection): void {
    this.done.push(this.getSnapshot());
    this.undone = [];
    this.text = text;
    this.selection = { ...selection };
  }

  setSelection(selection: PromptSelection): void {
    this.selection = { ...selection };
  }

  undo(): void {
    const previous = this.done.pop();
    if (!previous) return;
    this.undone.push(this.getSnapshot());
    this.text = previous.text;
    this.selection = previous.selection;
  }

  redo(): void {
    const next = this.undone.pop();
    if (!next) return;
    this.done.push(this.getSnapshot());
    this.text = next.text;
    this.selection = next.selection;
  }

  historyDepth(): { undo: number; redo: number } {
    return { undo: this.done.length, redo: this.undone.length };
  }

  tokenize = pillTokenizer;

  /** Types as the editor does in Insert mode, without the engine seeing the keys. */
  type(text: string): void {
    const { start } = this.selection;
    this.replaceText(this.text.slice(0, start) + text + this.text.slice(start), {
      start: start + text.length,
      end: start + text.length,
    });
  }

  /** Places the caret the way a click does. */
  click(offset: number): void {
    this.setSelection({ start: offset, end: offset });
  }
}

/** Pills as the composer's tokenizer reports them: an `@word` is a file pill. */
const pillTokenizer: PromptTokenizer = (text) =>
  [...text.matchAll(/@[^\s]+/g)].map((match) => ({
    kind: "file" as const,
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
    label: match[0],
    title: match[0],
  }));

let editor: MemoryEditor;
let vim: ComposerVimController;
let prevented = 0;

function press(key: string, modifiers: Partial<ComposerVimKey> = {}): boolean {
  prevented = 0;
  return vim.handleKey({
    key,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...modifiers,
    preventDefault: () => {
      prevented += 1;
    },
  });
}

function keys(sequence: string): void {
  for (const key of sequence.split(" ")) press(key);
}

function load(text: string, caret = text.length): void {
  editor.text = text;
  editor.click(caret);
}

function expectText(text: string, start: number, end = start): void {
  expect(editor.text).toBe(text);
  expect(editor.selection).toEqual({ start, end });
}

function mode(): string {
  return vim.getStatus().mode;
}

/**
 * Starting a macro recording builds its status label as a DOM element, which Node has no `document`
 * for. Lends the engine one for the moment, and takes it back.
 */
function withDocument(run: () => void): void {
  const global = globalThis as { document?: unknown };
  const had = Object.prototype.hasOwnProperty.call(global, "document");
  const previous = global.document;
  global.document = {
    createElement: () => ({ appendChild() {}, setAttribute() {}, style: {} }),
    createTextNode: () => ({}),
  };
  try {
    run();
  } finally {
    if (had) global.document = previous;
    else delete global.document;
  }
}

beforeEach(() => {
  editor = new MemoryEditor();
  vim = createComposerVim(editor);
});

afterEach(() => {
  vim.dispose();
});

describe("composer vim host", () => {
  it("starts in Insert mode and lets typing through to the editor", () => {
    expect(mode()).toBe("insert");
    expect(press("a")).toBe(false);
    expect(prevented).toBe(0);
    editor.type("a");
    expect(editor.text).toBe("a");
  });

  it("Escape leaves Insert mode; Enter sends from Normal mode and is taken in Visual mode", () => {
    editor.type("hello");
    expect(press("Escape")).toBe(true);
    expect(prevented).toBe(1);
    expect(mode()).toBe("normal");
    // In Normal mode with nothing pending vim takes no Escape: the interrupt shortcut keeps it.
    expect(vim.consumesEscape()).toBe(false);
    expect(press("Escape")).toBe(false);
    // Normal mode sends on Enter through the composer; Shift+Enter would type a line and is
    // taken instead. Visual mode takes Enter. Mod+Enter keeps its meaning everywhere.
    expect(press("Enter")).toBe(false);
    expect(press("Enter", { ctrlKey: true })).toBe(false);
    expect(press("Enter", { shiftKey: true })).toBe(true);
    keys("v");
    expect(press("Enter")).toBe(true);
    expect(press("Enter", { metaKey: true })).toBe(false);
    press("Escape");
  });

  it("Enter finishes a half-typed command instead of sending", () => {
    load("ab\ncd");
    press("Escape");
    keys("g g");
    // `r` waits for the character to replace with; `<CR>` is a line break, as in Vim.
    expect(press("r")).toBe(true);
    expect(press("Enter")).toBe(true);
    expect(prevented).toBe(1);
    expect(editor.text).toBe("\nb\ncd");
    expect(vim.getStatus().pending).toBe("");
    expect(mode()).toBe("normal");
  });

  it("Enter is taken while an operator waits for its motion", () => {
    load("ab\ncd");
    press("Escape");
    keys("g g d");
    expect(vim.getStatus().pending).toBe("d");
    // The engine has no operator-pending meaning for `<CR>` and drops the operator, as Vim drops
    // one followed by an invalid motion. What matters is that the prompt is not sent.
    expect(press("Enter")).toBe(true);
    expect(prevented).toBe(1);
    expect(vim.getStatus().pending).toBe("");
    expectText("ab\ncd", 0);
  });

  it("Enter drops a pending `@` instead of replaying a register as keys", () => {
    load("one two");
    press("Escape");
    keys("0 y i w");
    press("@");
    expect(vim.getStatus().pending).toBe("@");
    // Enter would name a register, which the engine reads as a newline and replaces with the
    // unnamed one: "one", replayed as Normal-mode keys. Escape drops the command instead.
    expect(press("Enter")).toBe(true);
    expect(prevented).toBe(1);
    expect(vim.getStatus().pending).toBe("");
    expectText("one two", 0);
    expect(mode()).toBe("normal");
  });

  it("moves by words and lines", () => {
    load("one two three\nfour five");
    press("Escape");
    keys("g g");
    expectText("one two three\nfour five", 0);
    keys("w");
    expectText("one two three\nfour five", 4);
    keys("w e");
    expectText("one two three\nfour five", 12);
    keys("b");
    expectText("one two three\nfour five", 8);
    keys("$");
    expectText("one two three\nfour five", 12);
    keys("0");
    expectText("one two three\nfour five", 0);
    keys("j");
    expectText("one two three\nfour five", 14);
    keys("k g g");
    expectText("one two three\nfour five", 0);
    keys("G");
    expectText("one two three\nfour five", 14);
  });

  it("yanks and puts the last line, whose line-wise motion ends past the buffer", () => {
    load("", 0);
    press("Escape");
    editor.type("hello");
    keys("y y p");
    expectText("hello\nhello", 6);
  });

  it("takes Escape only where vim uses it", () => {
    load("alpha beta", 0);
    press("Escape");
    // Normal mode with nothing pending: the interrupt shortcut applies.
    expect(vim.consumesEscape()).toBe(false);
    keys("d");
    expect(vim.consumesEscape()).toBe(true);
    press("Escape");
    keys("v");
    expect(vim.consumesEscape()).toBe(true);
    press("Escape");
    keys("i");
    expect(vim.consumesEscape()).toBe(true);
    press("Escape");
    expect(vim.consumesEscape()).toBe(false);
  });

  it("deletes, yanks and puts lines and words", () => {
    load("alpha beta\ngamma delta\nepsilon");
    press("Escape");
    keys("g g d d");
    expectText("gamma delta\nepsilon", 0);
    keys("y y p");
    expectText("gamma delta\ngamma delta\nepsilon", 12);
    keys("g g d w");
    expectText("delta\ngamma delta\nepsilon", 0);
    keys("j $ x");
    expectText("delta\ngamma delt\nepsilon", 15);
  });

  it("changes and yanks text objects", () => {
    load("foo(bar, baz) qux", 5);
    press("Escape");
    keys("0 y i w");
    expectText("foo(bar, baz) qux", 0);
    keys("$ p");
    expect(editor.text).toBe("foo(bar, baz) quxfoo");
    keys("0 w w w d i w");
    expectText("foo(bar baz) quxfoo", 7);
    keys("0 w d a (");
    expectText("foo quxfoo", 3);
  });

  it("operates on a visual selection", () => {
    load("hello world");
    press("Escape");
    keys("0 v e d");
    expectText(" world", 0);
    keys("V d");
    expectText("", 0);
    // Deleting to an empty buffer keeps Normal mode; only a send starts over in Insert.
    expect(mode()).toBe("normal");
  });

  it("repeats the last change, including text typed in Insert mode", () => {
    load("one two three");
    press("Escape");
    keys("0 c i w");
    expect(mode()).toBe("insert");
    editor.type("1");
    press("Escape");
    expectText("1 two three", 0);
    // `.` repeats the whole change, the typed text included.
    keys("w .");
    expectText("1 1 three", 2);
    keys("w .");
    expectText("1 1 1", 4);
  });

  it("takes counts", () => {
    load("abcdefgh");
    press("Escape");
    keys("0 3 x");
    expectText("defgh", 0);
    keys("2 d a w");
    expectText("", 0);
  });

  it("undoes one vim change per u, over the editor's history", () => {
    load("one two three");
    press("Escape");
    keys("0 c w");
    editor.type("X");
    press("Escape");
    expectText("X two three", 0);
    // The change and the text typed after it are one change, although the editor holds two steps.
    keys("u");
    expectText("one two three", 0);
    keys("w x x x");
    expectText("one  three", 4);
    keys("u");
    expectText("one o three", 4);
    keys("u");
    expectText("one wo three", 4);
    keys("u");
    expectText("one two three", 4);
    // Redo reapplies the last undone change: the first `x`, which removed the `t`.
    press("r", { ctrlKey: true });
    expectText("one wo three", 4);
  });

  it("takes no redo target from a u that had nothing left to undo", () => {
    load("ab");
    press("Escape");
    keys("0 x");
    expectText("b", 0);
    keys("u");
    expectText("ab", 0);
    // Nothing to undo: the redo stack still holds the `x`, and one `<C-r>` reaches it.
    keys("u u u");
    expectText("ab", 0);
    press("r", { ctrlKey: true });
    expectText("b", 0);
  });

  it("forgets the redo branch on a new change, so the next u is not swallowed", () => {
    load("abc");
    press("Escape");
    keys("0 x u");
    expectText("abc", 0);
    keys("0 x");
    expectText("bc", 0);
    // A new change after the undo leaves nothing to redo: the editor's redo stack was dropped
    // with it, and no stale target may record a step that did not happen.
    press("r", { ctrlKey: true });
    expectText("bc", 0);
    keys("u");
    expectText("abc", 0);
  });

  it("swaps characters, replaces and joins", () => {
    load("ab\ncd");
    press("Escape");
    keys("g g ~ ~");
    expectText("AB\ncd", 2);
    keys("J");
    expectText("AB cd", 2);
    keys("0 r z");
    expectText("zB cd", 0);
  });

  it("opens lines and appends", () => {
    load("one");
    press("Escape");
    keys("0 o");
    expect(mode()).toBe("insert");
    expect(editor.selection).toEqual({ start: 4, end: 4 });
    editor.type("two");
    press("Escape");
    keys("g g A");
    editor.type("!");
    press("Escape");
    expect(editor.text).toBe("one!\ntwo");
  });

  it("finds characters and brackets", () => {
    load("foo(bar) baz", 0);
    press("Escape");
    keys("f b ;");
    expectText("foo(bar) baz", 9);
    keys(",");
    expectText("foo(bar) baz", 4);
    // % matches the bracket that follows the cursor.
    keys("%");
    expectText("foo(bar) baz", 3);
  });

  it("searches for the word under the cursor", () => {
    load("cat dog cat", 0);
    press("Escape");
    keys("*");
    expectText("cat dog cat", 8);
    keys("n");
    expectText("cat dog cat", 0);
  });

  it("records and replays a macro with an insert", () => {
    load("a1\na2\na3");
    press("Escape");
    withDocument(() => keys("g g q a"));
    keys("x j q");
    expectText("1\na2\na3", 2);
    keys("@ a");
    expectText("1\n2\na3", 4);
  });

  it("adopts edits made outside the engine, such as a paste or a click", () => {
    load("hello");
    press("Escape");
    keys("0");
    editor.type("say ");
    keys("w");
    expectText("say hello", 8);
    editor.click(7);
    keys("x");
    expectText("say helo", 7);
    // A send clears the composer outside the engine; the composer asks for a fresh start.
    editor.text = "";
    editor.click(0);
    vim.reset();
    expect(press("h")).toBe(false);
    expect(mode()).toBe("insert");
  });

  it("starts the next prompt in Insert mode after the composer was cleared", () => {
    load("done");
    press("Escape");
    load("");
    vim.reset();
    expect(mode()).toBe("insert");
    expect(press("h")).toBe(false);
  });

  it("turns a selection made with the mouse into Visual mode, as the editor does", () => {
    load("hello world");
    press("Escape");
    // The editor reports the selection the user drew.
    editor.setSelection({ start: 0, end: 5 });
    vim.selectionChanged();
    expect(vim.getStatus()).toMatchObject({
      mode: "visual",
      selection: { start: 0, end: 5, head: 4 },
    });
    keys("d");
    expectText(" world", 0);
  });

  it("leaves a selection the user made in Insert mode to the editor's own Backspace", () => {
    editor.setSelection({ start: 0, end: 0 });
    editor.type("hello world");
    editor.setSelection({ start: 0, end: 5 });
    vim.selectionChanged();
    expect(mode()).toBe("insert");
    expect(press("Backspace")).toBe(false);
    expect(prevented).toBe(0);
    // The host wrote nothing, so the browser deletes the selection itself.
    expect(editor.selection).toEqual({ start: 0, end: 5 });
    expect(editor.text).toBe("hello world");
  });

  it("reports the Visual selection for the editor to draw, and the cursor's character", () => {
    load("hello world");
    press("Escape");
    keys("0 v e");
    expect(vim.getStatus()).toMatchObject({
      mode: "visual",
      selection: { start: 0, end: 5, head: 4, linewise: false },
    });
    keys("e");
    expect(vim.getStatus().selection).toMatchObject({ start: 0, end: 11, head: 10 });
    // Backwards, the cursor rests on the first selected character.
    // `o` moves the cursor to the other end without changing the range.
    keys("o");
    expect(vim.getStatus().selection).toMatchObject({ start: 0, end: 11, head: 0 });
    press("Escape");
    keys("V");
    expect(vim.getStatus()).toMatchObject({
      mode: "visual-line",
      selection: { start: 0, end: 11, head: 0, linewise: true },
    });
    press("Escape");
    expect(vim.getStatus().selection).toBeUndefined();
  });

  it("keeps the cursor's column in a linewise selection, as Vim does", () => {
    load("ab\n\ncd");
    press("Escape");
    keys("g g l V");
    // The drawn selection is the whole line; the cursor keeps column 1.
    expect(vim.getStatus()).toMatchObject({
      mode: "visual-line",
      selection: { start: 0, end: 2, head: 1, linewise: true },
    });
    // An empty line has no column 1: the cursor rests on the line itself.
    keys("j");
    expect(vim.getStatus().selection).toMatchObject({ start: 0, end: 3, head: 3 });
    // On a line long enough, the column comes back.
    keys("j");
    expect(vim.getStatus().selection).toMatchObject({ start: 0, end: 6, head: 5 });
  });

  it("overwrites in Replace mode, where Backspace only moves", () => {
    load("abc");
    press("Escape");
    keys("0 R");
    expect(mode()).toBe("replace");
    expect(press("x")).toBe(true);
    expectText("xbc", 1);
    press("y");
    expectText("xyc", 2);
    press("Backspace");
    expectText("xyc", 1);
    press("Escape");
    expect(mode()).toBe("normal");
    // One vim change: the whole replace session.
    keys("u");
    expectText("abc", 0);
  });

  it("treats a pill as one character, which a motion stops on and x removes whole", () => {
    load("see @src/a.ts now", 4);
    press("Escape");
    // Leaving Insert moves onto the character before the caret: the space.
    expectText("see @src/a.ts now", 3);
    keys("w");
    expectText("see @src/a.ts now", 4);
    keys("x");
    expectText("see  now", 4);
    keys("u");
    expectText("see @src/a.ts now", 4);
    keys("0 w");
    expectText("see @src/a.ts now", 4);
    keys("w");
    expectText("see @src/a.ts now", 14);
  });

  it("yanks and puts a pill by its source", () => {
    load("see @src/a.ts now", 0);
    press("Escape");
    keys("w v i w");
    // The editor paints in its own text, where the pill is nine characters long.
    expect(vim.getStatus().selection).toMatchObject({ start: 4, end: 13, head: 4 });
    keys("y $ p");
    // The cursor rests on the pasted pill, which is one character to the engine.
    expectText("see @src/a.ts now@src/a.ts", 17);
    keys("u");
    // Undo puts the cursor back where it was before the change, as the file editor does.
    expectText("see @src/a.ts now", 16);
  });

  it("sees a pill the user typed in Insert mode, and removes it whole", () => {
    load("run ", 4);
    editor.type("@check ");
    expect(editor.text).toBe("run @check ");
    press("Escape");
    keys("b x");
    expect(editor.text).toBe("run  ");
    keys("u");
    expect(editor.text).toBe("run @check ");
  });

  it("keeps a private-use character the prompt already holds, such as a pasted glyph", () => {
    // U+E000 is the character the allocator would give the first pill; U+E0B0 is a Powerline glyph.
    load("see \uE0B0 @src/a.ts \uE000 now", 6);
    press("Escape");
    keys("0 x");
    expectText("ee \uE0B0 @src/a.ts \uE000 now", 0);
    // The pill is still one character, which `x` removes whole; the glyphs are untouched.
    keys("5 l x");
    expectText("ee \uE0B0  \uE000 now", 5);
  });

  it("moves a pill off a glyph typed after it, which took the pill's character", () => {
    load("see @src/a.ts", 14);
    editor.type(" \uE000");
    press("Escape");
    keys("0 x");
    expectText("ee @src/a.ts \uE000", 0);
    keys("3 l x");
    expectText("ee  \uE000", 3);
  });

  it("keeps Tab, Cmd+Enter and the platform's undo outside Insert mode", () => {
    load("hello");
    press("Escape");
    expect(press("Tab")).toBe(false);
    expect(press("Enter", { metaKey: true })).toBe(false);
    expect(press("z", { metaKey: true })).toBe(false);
    expect(press("z", { ctrlKey: true })).toBe(false);
    expect(prevented).toBe(0);
    expect(editor.text).toBe("hello");
  });

  it("swallows a key that waits for the rest of a command, so nothing is typed", () => {
    load("hello");
    press("Escape");
    expect(press("z")).toBe(true);
    expect(editor.text).toBe("hello");
    expect(vim.getStatus().pending).toBe("z");
    expect(press("z")).toBe(true);
    expect(vim.getStatus().pending).toBe("");
  });

  it("moves marks with the text above them", () => {
    load("ab\ncd");
    press("Escape");
    keys("j $ m a g g");
    keys("o");
    editor.type("x");
    press("Escape");
    expect(editor.text).toBe("ab\nx\ncd");
    keys("` a");
    expectText("ab\nx\ncd", 6);
  });

  it("starts over in Insert when the composer is cleared from outside", () => {
    load("abc");
    press("Escape");
    keys("v");
    expect(mode()).toBe("visual");
    editor.text = "";
    editor.click(0);
    vim.reset();
    expect(press("h")).toBe(false);
    expect(mode()).toBe("insert");
    press("Escape");
    keys("d");
    editor.text = "again";
    editor.click(5);
    vim.reset();
    expect(mode()).toBe("insert");
    expect(vim.getStatus().pending).toBe("");
  });

  it("keeps Normal mode when vim itself deleted the whole prompt", () => {
    load("abc");
    press("Escape");
    keys("d d");
    vim.reset();
    expect(mode()).toBe("normal");
  });

  it("still undoes by vim change after vim deleted the whole prompt and the composer reset", () => {
    load("one two");
    press("Escape");
    keys("0 c w");
    editor.type("1");
    editor.type("2");
    press("Escape");
    // Leaving Insert moves onto the character before the caret.
    expectText("12 two", 1);
    // Three editor steps for one vim change, then the deletion of the whole prompt: the composer
    // answers the empty prompt with a reset, which must not forget where the first change began.
    keys("d d");
    expectText("", 0);
    vim.reset();
    keys("u");
    expectText("12 two", 0);
    keys("u");
    expectText("one two", 0);
  });

  it("starts over in Insert after a send, whose clear the editor reports before the reset", () => {
    load("Refactor the parser");
    press("Escape");
    // The composer clears its text for the send, and reports the caret the clear left, before
    // the empty prompt reaches the host as a reset.
    editor.text = "";
    editor.click(0);
    vim.selectionChanged();
    vim.reset();
    expect(mode()).toBe("insert");
  });

  it("keeps Normal mode after a vim deletion that follows a change made outside the engine", () => {
    load("abc");
    press("Escape");
    editor.type(" pasted");
    vim.selectionChanged();
    keys("d d");
    vim.selectionChanged();
    vim.reset();
    expect(mode()).toBe("normal");
  });

  it("deletes an emoji as one character", () => {
    load("👍");
    press("Escape");
    keys("x");
    expect(editor.text).toBe("");
  });

  it("consumes keys the engine ignores outside Insert mode", () => {
    press("Escape");
    expect(press("F7")).toBe(false);
    expect(press("Shift")).toBe(false);
    expect(press("ù")).toBe(true);
    expect(prevented).toBe(1);
    expect(editor.text).toBe("");
  });
});
