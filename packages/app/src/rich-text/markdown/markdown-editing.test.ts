import { describe, expect, it } from "vitest";
import { createLineCodec } from "./codec.test-support";
import { MarkdownEditing, type MarkdownEditingProps } from "./markdown-editing";
import type { MarkdownLineSeparator, MarkdownReadOnlyReason } from "./types";

interface Caller {
  editing: MarkdownEditing;
  changes: string[];
  reasons: (MarkdownReadOnlyReason | null)[];
  /** Renders the editor with `value`, as the caller does after each change. */
  render(value: string, lineSeparator?: MarkdownLineSeparator): void;
}

function openEditor(): Caller {
  const editing = new MarkdownEditing(createLineCodec());
  const changes: string[] = [];
  const reasons: (MarkdownReadOnlyReason | null)[] = [];
  const caller: Caller = {
    editing,
    changes,
    reasons,
    render(value, lineSeparator = "\n") {
      const props: MarkdownEditingProps = {
        value,
        lineSeparator,
        onChange: (text) => changes.push(text),
        onReadOnlyChange: (reason) => reasons.push(reason),
      };
      editing.update(props);
    },
  };
  return caller;
}

function shownRevision(editing: MarkdownEditing): number | null {
  const state = editing.getSnapshot();
  return state.kind === "editable" ? state.revision : null;
}

describe("MarkdownEditing", () => {
  it("shows an eligible value in LF and reports it editable once the view agrees", () => {
    const caller = openEditor();
    caller.render("# Notes\r\n\r\nText\r\n");
    expect(caller.editing.getSnapshot()).toEqual({
      kind: "editable",
      source: "# Notes\n\nText\n",
      revision: 1,
    });
    expect(caller.reasons).toEqual([]);

    caller.editing.load(["# Notes", "Text"]);
    expect(caller.reasons).toEqual([null]);
    expect(caller.changes).toEqual([]);
  });

  it("falls back when the view holds different blocks than the check", () => {
    const caller = openEditor();
    caller.render("A\n\nB\n");
    caller.editing.load(["A", "B changed"]);
    expect(caller.editing.getSnapshot()).toEqual({ kind: "read-only", reason: "unstable" });
    expect(caller.reasons).toEqual(["unstable"]);

    caller.editing.edit(["A", "B!"]);
    expect(caller.changes).toEqual([]);
  });

  it("reports why a value stays read-only, once per reason", () => {
    const caller = openEditor();
    caller.render("<div>Logo</div>\n");
    caller.render("<div>Other</div>\n");
    expect(caller.editing.getSnapshot()).toEqual({ kind: "read-only", reason: "html" });
    expect(caller.reasons).toEqual(["html"]);
  });

  it("writes an edit through the source of the blocks the user did not touch", () => {
    const caller = openEditor();
    caller.render("* one\n* two\n\n_Keep_ this.\n");
    caller.editing.load(["- one\n- two", "*Keep* this."]);

    caller.editing.edit(["- one\n- three", "*Keep* this."]);
    expect(caller.changes).toEqual(["* one\n* three\n\n_Keep_ this.\n"]);
  });

  it("writes with the caller's line separator", () => {
    const caller = openEditor();
    caller.render("A\r\n\r\nB\r\n", "\r\n");
    caller.editing.load(["A", "B"]);
    caller.editing.edit(["A", "C"]);
    expect(caller.changes).toEqual(["A\r\n\r\nC\r\n"]);
  });

  it("keeps the file's mixed line endings outside the edit", () => {
    const caller = openEditor();
    caller.render("First\r\n\r\nSecond\n", "\r\n");
    caller.editing.load(["First", "Second"]);
    caller.editing.edit(["First", "Changed"]);
    expect(caller.changes).toEqual(["First\r\n\r\nChanged\n"]);
  });

  it("writes the opened bytes again when undo comes back to the opened blocks", () => {
    const caller = openEditor();
    caller.render("_word_\n");
    caller.editing.load(["*word*"]);
    caller.editing.edit([]);
    caller.editing.restore(["*word*"]);
    expect(caller.changes).toEqual(["", "_word_\n"]);
  });

  it("writes an edit's bytes again when undo comes back to it after a save", () => {
    const caller = openEditor();
    caller.render("A\n");
    caller.editing.load(["A"]);
    caller.editing.edit(["AB"]);
    caller.render("AB\n");
    caller.editing.edit([]);
    caller.editing.restore(["AB"]);
    expect(caller.changes).toEqual(["AB\n", "", "AB\n"]);
  });

  it("writes a block's spelling again when undo restores it after other edits", () => {
    const caller = openEditor();
    caller.render("_word_\n\nA\n");
    caller.editing.load(["*word*", "A"]);
    caller.editing.edit(["*word*", "AB"]);
    caller.editing.edit(["AB"]);
    caller.editing.restore(["*word*", "AB"]);
    expect(caller.changes).toEqual(["_word_\n\nAB\n", "AB\n", "_word_\n\nAB\n"]);
  });

  it("keeps earlier texts for undo through edits that write the same text", () => {
    const caller = openEditor();
    caller.render("_word_\n\nA\n");
    caller.editing.load(["*word*", "A"]);
    caller.editing.edit(["*word*", "AB"]);
    caller.editing.edit(["AB"]);
    for (let count = 0; count < 100; count += 1) {
      caller.editing.edit(["AB"]);
    }
    caller.editing.restore(["*word*", "AB"]);
    expect(caller.changes).toEqual(["_word_\n\nAB\n", "AB\n", "_word_\n\nAB\n"]);
  });

  it("writes an ordinary edit against the text the caller holds, not an earlier one", () => {
    const caller = openEditor();
    caller.render("X\n\n\nB\n");
    caller.editing.load(["X", "B"]);
    caller.editing.edit([]);
    caller.editing.edit(["Y", "B"]);
    caller.editing.edit(["X", "B"]);
    expect(caller.changes).toEqual(["", "Y\n\nB", "X\n\nB"]);
  });

  it("keeps a text undo came back to, as long as the newest edit", () => {
    const caller = openEditor();
    caller.render("A\n");
    caller.editing.load(["A"]);
    caller.editing.edit(["AB"]);
    for (let length = 1; length < 100; length += 1) {
      caller.editing.edit([`AB${"x".repeat(length)}`]);
    }
    caller.editing.restore(["AB"]);
    caller.editing.edit([]);
    caller.editing.restore(["AB"]);
    expect(caller.changes.at(-1)).toBe("AB\n");
  });

  it("does not show its own edit again when the caller echoes it", () => {
    const caller = openEditor();
    caller.render("A\n");
    caller.editing.load(["A"]);
    caller.editing.edit(["AB"]);
    caller.render("AB\n");
    expect(shownRevision(caller.editing)).toBe(1);

    caller.editing.edit(["ABC"]);
    expect(caller.changes).toEqual(["AB\n", "ABC\n"]);
  });

  it("shows an outside value again, even one it showed before", () => {
    const caller = openEditor();
    caller.render("A\n");
    caller.editing.load(["A"]);
    caller.editing.edit(["AB"]);
    caller.render("AB\n");

    caller.render("A\n");
    expect(caller.editing.getSnapshot()).toEqual({ kind: "editable", source: "A\n", revision: 2 });
    caller.editing.edit(["A changed"]);
    expect(caller.changes).toEqual(["AB\n"]);

    caller.editing.load(["A"]);
    caller.editing.edit(["A changed"]);
    expect(caller.changes).toEqual(["AB\n", "A changed\n"]);
  });

  it("does not call onChange for an edit that writes the same text", () => {
    const caller = openEditor();
    caller.render("A\n");
    caller.editing.load(["A"]);
    caller.editing.edit(["A"]);
    expect(caller.changes).toEqual([]);
  });

  it("becomes editable again when an eligible value replaces a read-only one", () => {
    const caller = openEditor();
    caller.render("$$\nx\n$$\n");
    caller.render("x\n");
    caller.editing.load(["x"]);
    expect(caller.reasons).toEqual(["embeds", null]);
  });
});
