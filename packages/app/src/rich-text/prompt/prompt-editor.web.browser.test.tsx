import { act } from "react";
import { runEditCommand } from "@/desktop/edit-command";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanUpMountedEditors,
  commitComposition,
  createGate,
  composeText,
  pressEnterWhileComposing,
  expectCaretAtEndInView,
  focusEditor,
  longDraft,
  insertTextAsBrowser,
  waitForFrames,
  type MountedEditor,
  mountEditor,
  mountEditorWhileLoading,
  onCleanup,
  pasteInto,
  REDO,
  shownText,
  UNDO,
} from "./prompt-editor.browser-support";

// What the web prompt editor adds to the shared contract: an undo history that follows what the
// user did, IME compositions that programmatic changes cannot break, and plain-text clipboard.

afterEach(cleanUpMountedEditors);

describe("PromptEditor automatic Markdown formatting", () => {
  it("turns typed Markdown delimiters into editable formatted text", async () => {
    const mounted = mountEditor({ renderMarkdown: true });
    await focusEditor(mounted);
    await userEvent.keyboard("**bold** and *italic* with `code`");
    expect(mounted.editor().querySelector("strong")?.textContent).toBe("bold");
    expect(mounted.editor().querySelector("em")?.textContent).toBe("italic");
    expect(mounted.editor().querySelector("code")?.textContent).toBe("code");
    expect(mounted.editor().textContent).toBe("bold and italic with code");
    expect(mounted.handle().getText()).toBe("**bold** and *italic* with `code`");
  });

  it("turns typed heading and list prefixes into blocks and continues a list", async () => {
    const mounted = mountEditor({ renderMarkdown: true });
    await focusEditor(mounted);
    await userEvent.keyboard("# Heading");
    expect(mounted.editor().querySelector("h1")?.textContent).toBe("Heading");
    mounted.handle().reset();
    await userEvent.keyboard("- first{Shift>}{Enter}{/Shift}second");
    expect(Array.from(mounted.editor().querySelectorAll("li"), (item) => item.textContent)).toEqual(
      ["first", "second"],
    );
    expect(mounted.handle().getText()).toBe("- first\n- second");
  });

  it("renders pasted Markdown links, quotes and code blocks without syntax text", async () => {
    const mounted = mountEditor({ renderMarkdown: true });
    await focusEditor(mounted);
    pasteInto(mounted.editor(), {
      text: "[docs](https://example.com)\n\n> quote\n\n```ts\nconst x = 1;\n```",
    });
    expect(mounted.editor().querySelector("a")?.textContent).toBe("docs");
    expect(mounted.editor().querySelector("a")?.getAttribute("href")).toBe("https://example.com");
    expect(mounted.editor().querySelector("blockquote")?.textContent).toBe("quote");
    expect(mounted.editor().querySelector("pre")?.textContent).toBe("const x = 1;");
    expect(mounted.handle().getText()).toBe(
      "[docs](https://example.com)\n\n> quote\n\n```ts\nconst x = 1;\n```",
    );
  });

  it("maps Markdown selections to rendered text and keeps Chinese composition intact", async () => {
    const mounted = mountEditor({
      initialText: "**hello**",
      renderMarkdown: true,
      reserveEnter: true,
    });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 2, end: 7 });
    expect(window.getSelection()?.toString()).toBe("hello");
    await composeText("你好");
    await pressEnterWhileComposing();
    await commitComposition("你好");
    await expectText(mounted, "**你好**");
    expect(mounted.editor().querySelector("strong")?.textContent).toBe("你好");
    expect(mounted.recorded.keys).toEqual([]);
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "**hello**");
  });

  it("keeps formatting through source replacement, draft switching and reset", () => {
    const mounted = mountEditor({ initialText: "**old**", renderMarkdown: true });
    mounted.handle().replaceText("*new*", { start: 1, end: 4 });
    expect(mounted.editor().querySelector("em")?.textContent).toBe("new");
    expect(mounted.handle().getSnapshot()).toEqual({
      text: "*new*",
      selection: { start: 1, end: 4 },
    });
    mounted.render({ documentKey: "next", initialText: "## Next" });
    expect(mounted.editor().querySelector("h2")?.textContent).toBe("Next");
    mounted.handle().reset();
    expect(mounted.handle().getText()).toBe("");
    expect(mounted.editor().textContent).toBe("");
    expect(mounted.recorded.changes).toEqual([]);
  });

  it("keeps literal Markdown punctuation literal after serialization and reload", () => {
    const source = "\\*literal\\* and \\_text\\_\n\n\\# heading\n\n\\[x\\](url)";
    const mounted = mountEditor({ initialText: source, renderMarkdown: true });
    expect(mounted.editor().querySelector("em, h1, a")).toBe(null);
    const text = mounted.handle().getText();
    mounted.render({ documentKey: "reload", initialText: text });
    expect(mounted.editor().querySelector("em, h1, a")).toBe(null);
    expect(mounted.editor().textContent).toBe("*literal* and _text_# heading[x](url)");
    expect(mounted.handle().getText()).toBe(text);
  });

  it("preserves nested code and separate paragraphs through Markdown reload", () => {
    const source =
      "> first\n>\n> second\n>\n> ```ts\n> const x = 1;\n> ```\n\n- first\n\n  second\n\n  ```\n  **literal**\n  ```";
    const mounted = mountEditor({ initialText: source, renderMarkdown: true });
    const before = mounted.editor().innerHTML;
    const text = mounted.handle().getText();
    mounted.render({ documentKey: "reload", initialText: text });
    expect(mounted.editor().innerHTML).toBe(before);
    expect(mounted.handle().getText()).toBe(text);
  });

  it("pastes literal text inside a rendered code block", async () => {
    const mounted = mountEditor({ initialText: "```\ncode\n```", renderMarkdown: true });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 4, end: 8 });
    pasteInto(mounted.editor(), { text: "**literal**\n- item" });
    expect(mounted.editor().querySelector("pre")?.textContent).toBe("**literal**\n- item");
    expect(mounted.handle().getText()).toBe("```\n**literal**\n- item\n```");
  });

  it("keeps the selected formatting when pasting ordinary text into it", async () => {
    const mounted = mountEditor({ initialText: "**old**", renderMarkdown: true });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 2, end: 5 });
    pasteInto(mounted.editor(), { text: "new" });
    expect(mounted.editor().querySelector("strong")?.textContent).toBe("new");
    expect(mounted.handle().getText()).toBe("**new**");
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "**old**");
  });

  it("maps generated block syntax to valid editable selections", () => {
    const mounted = mountEditor({ initialText: "one\n\ntwo", renderMarkdown: true });
    for (const position of [0, 3, 4, 5, 8]) {
      mounted.handle().setSelection({ start: position, end: position });
      const snapshot = mounted.handle().getSnapshot();
      expect(snapshot.text).toBe("one\n\ntwo");
      expect([0, 3, 5, 8]).toContain(snapshot.selection.start);
    }
  });

  it("copies selected rich text as Markdown and preserves a titled link", async () => {
    const source = '**bold** and [docs](https://example.com "Title")';
    const mounted = mountEditor({ initialText: source, renderMarkdown: true });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 2, end: 6 });
    const event = clipboardEvent(mounted.editor(), "copy");
    expect(event.clipboardData?.getData("text/plain")).toBe("**bold**");
    expect(mounted.handle().getText()).toBe(source);
  });

  it("retains unsupported image source and reference definitions when sending Markdown", () => {
    const source =
      "![diagram](https://example.com/image.png)\n\n[docs][guide]\n\n[guide]: https://example.com";
    const mounted = mountEditor({ initialText: source, renderMarkdown: true });
    const text = mounted.handle().getText();
    expect(text).toContain("![diagram](https://example.com/image.png)");
    expect(text).toContain("[guide]: https://example.com");
    expect(mounted.editor().textContent).toContain("[docs][guide]");
    mounted.render({ documentKey: "reload", initialText: text });
    expect(mounted.handle().getText()).toBe(text);
  });
});

function clipboardEvent(element: HTMLElement, type: "copy" | "cut") {
  const event = new ClipboardEvent(type, {
    clipboardData: new DataTransfer(),
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

async function composeAndCommit(text: string) {
  await composeText(text);
  await commitComposition(text);
}

/** A text field beside the editor that the user can move focus to. */
function addFieldBeside(): HTMLInputElement {
  const field = document.body.appendChild(document.createElement("input"));
  field.setAttribute("aria-label", "Search");
  onCleanup(() => field.remove());
  return field;
}

async function expectText(mounted: MountedEditor, text: string) {
  await expect.poll(() => mounted.handle().getText()).toBe(text);
}

describe("PromptEditor undo history", () => {
  it("undoes typing, deleting and pasting as separate steps", async () => {
    const mounted = mountEditor({ onPaste: (paste) => paste.text });
    await focusEditor(mounted);

    await userEvent.keyboard("hello world");
    await userEvent.keyboard("{Backspace}{Backspace}{Backspace}{Backspace}{Backspace}");
    pasteInto(mounted.editor(), { text: "there" });
    await expectText(mounted, "hello there");

    await userEvent.keyboard(UNDO);
    await expectText(mounted, "hello ");
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "hello world");
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "");
    await userEvent.keyboard(REDO);
    await expectText(mounted, "hello world");
    expect(mounted.recorded.changes.at(-1)).toBe("hello world");
  });

  it("undoes and redoes through the desktop Edit menu command", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await userEvent.keyboard("typed");
    mounted.handle().replaceText("typed more");

    const handled: boolean[] = [];
    act(() => {
      handled.push(runEditCommand("undo"));
    });
    await expectText(mounted, "typed");
    act(() => {
      handled.push(runEditCommand("redo"));
    });
    await expectText(mounted, "typed more");
    expect(handled).toEqual([true, true]);
  });

  it("leaves the Edit menu command to the browser outside a rich editor", () => {
    const field = document.body.appendChild(document.createElement("textarea"));
    onCleanup(() => field.remove());
    field.focus();

    expect(runEditCommand("undo")).toBe(false);
  });

  it("undoes an accepted completion back to what was typed", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await userEvent.keyboard("run /co");

    mounted.handle().replaceText("run /compact ");
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "run /co");
    expect(mounted.recorded.changes.at(-1)).toBe("run /co");
  });

  it("undoes a dictated transcript in one step", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await userEvent.keyboard("note: ");

    mounted.handle().replaceText("note: ship the parser fix");
    await userEvent.keyboard("!");
    await userEvent.keyboard(UNDO);
    await expectText(mounted, "note: ship the parser fix");
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "note: ");
  });

  it("undoes a recalled message back to the empty prompt", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);

    mounted.handle().replaceText("previous message");
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "");
  });

  it("forgets the history of a sent prompt", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await userEvent.keyboard("sent already");

    mounted.handle().reset();
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "");
    expect(mounted.recorded.changes).not.toContain("");
  });

  it("forgets the history of the text a new reset key replaces", async () => {
    const mounted = mountEditor({ resetKey: "first" });
    await focusEditor(mounted);
    await userEvent.keyboard("typed before");

    mounted.render({ resetKey: "second", initialText: "loaded draft" });
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "loaded draft");
  });
});

describe("PromptEditor IME composition on the web", () => {
  it("replaces the selected text with the composed text", async () => {
    const mounted = mountEditor({ initialText: "hello world" });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 6, end: 11 });

    await composeAndCommit("世界");

    await expectText(mounted, "hello 世界");
    expect(mounted.handle().getSnapshot().selection).toEqual({ start: 8, end: 8 });
    expect(mounted.recorded.changes).toEqual(["hello 世界"]);
  });

  it("offers Enter to the caller only after the composition commits", async () => {
    const mounted = mountEditor({ reserveEnter: true });
    await focusEditor(mounted);

    await composeText("に");
    await pressEnterWhileComposing();
    await commitComposition("に");
    await expectText(mounted, "に");
    expect(mounted.recorded.keys.map((key) => key.key)).toEqual([]);

    await userEvent.keyboard("{Enter}");

    expect(mounted.recorded.keys.map((key) => key.key)).toEqual(["Enter"]);
    expect(mounted.recorded.keys[0]?.snapshot.text).toBe("に");
    expect(mounted.handle().getText()).toBe("に");
  });

  it("holds a programmatic change until the composition commits", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await composeText("か");
    await expect.poll(() => shownText(mounted.editor())).toBe("か");

    mounted.handle().replaceText("replaced");
    expect(shownText(mounted.editor())).toBe("か");
    await commitComposition("か");

    await expectText(mounted, "replaced");
    // The caller already holds the replacement, so the composed text it replaced is never reported.
    expect(mounted.recorded.changes).toEqual([]);
  });

  it("reports the composed text when only a selection waited for the commit", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await composeText("か");
    await expect.poll(() => shownText(mounted.editor())).toBe("か");

    mounted.handle().setSelection({ start: 0, end: 0 });
    await commitComposition("か");

    await expect.poll(() => mounted.recorded.changes).toEqual(["か"]);
    expect(mounted.handle().getSnapshot().selection).toEqual({ start: 0, end: 0 });
  });

  it("leaves focus where the user moves it during a composition", async () => {
    const field = addFieldBeside();
    const mounted = mountEditor();
    await focusEditor(mounted);
    await composeText("か");
    await expect.poll(() => shownText(mounted.editor())).toBe("か");

    mounted.handle().focus();
    await userEvent.click(field);
    await expectText(mounted, "か");
    await waitForFrames(2);

    expect(document.activeElement).toBe(field);
    expect(mounted.handle().isFocused()).toBe(false);
  });
});

describe("PromptEditor on a screen that freezes in the background", () => {
  it("opens focused with the caret at the end of its draft", async () => {
    const mounted = mountEditor({ initialText: "hello", autoFocus: true });
    await expect.poll(() => mounted.handle().isFocused()).toBe(true);

    await userEvent.keyboard("!");

    await expectText(mounted, "hello!");
  });

  it("keeps the caret where it was when the screen shows again", async () => {
    const mounted = mountEditor({ initialText: "hello world" });
    mounted.handle().setSelection({ start: 2, end: 5 });
    const background = createGate();

    await mounted.freezeUntil(background.settled);
    await act(async () => background.settle());

    expect(mounted.handle().getSnapshot().selection).toEqual({ start: 2, end: 5 });
  });

  it("applies text, a caret and focus asked for while frozen once the screen shows", async () => {
    const mounted = mountEditor({ initialText: "hello" });
    // A caller that holds on to the handle, such as a composer session restoring its caret.
    const handle = mounted.handle();
    const background = createGate();
    await mounted.freezeUntil(background.settled);

    handle.replaceText("hello world", { start: 5, end: 5 });
    handle.setSelection({ start: 6, end: 11 });
    handle.focus();
    await act(async () => background.settle());

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "hello world",
      selection: { start: 6, end: 11 },
    });
    expect(mounted.handle().isFocused()).toBe(true);
    expect(mounted.recorded.changes).toEqual([]);
  });

  it("builds on text asked for while frozen when the caller reads it back", async () => {
    const mounted = mountEditor({ initialText: "hello" });
    const handle = mounted.handle();
    const background = createGate();
    await mounted.freezeUntil(background.settled);

    handle.replaceText("hello world");
    handle.replaceText(`${handle.getText()}!`);
    await act(async () => background.settle());

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "hello world!",
      selection: { start: 12, end: 12 },
    });
  });

  it("scrolls a long draft to its caret when asked to take focus", async () => {
    const draft = longDraft();
    const mounted = mountEditor({ initialText: draft });
    const handle = mounted.handle();
    handle.setSelection({ start: draft.length, end: draft.length });

    handle.focus();

    await expectCaretAtEndInView(mounted, draft);
  });

  it("shows the caret of a long draft loaded into the focused editor", async () => {
    const draft = longDraft();
    const mounted = mountEditor({ initialText: "short", resetKey: "first" });
    await focusEditor(mounted);

    mounted.render({ initialText: draft, resetKey: "second" });

    await expectCaretAtEndInView(mounted, draft);
  });

  it("shows the caret of a long draft it takes focus in when the screen shows", async () => {
    const draft = longDraft();
    const mounted = mountEditor({ initialText: draft });
    const handle = mounted.handle();
    handle.setSelection({ start: 0, end: 0 });
    const background = createGate();
    await mounted.freezeUntil(background.settled);

    handle.focus();
    handle.setSelection({ start: draft.length, end: draft.length });
    await act(async () => background.settle());

    await expectCaretAtEndInView(mounted, draft);
  });

  it("stays unfocused when blurred after asking for focus while frozen", async () => {
    const mounted = mountEditor({ initialText: "hello" });
    const handle = mounted.handle();
    const background = createGate();
    await mounted.freezeUntil(background.settled);

    handle.focus();
    handle.blur();
    await act(async () => background.settle());

    expect(mounted.handle().isFocused()).toBe(false);
  });
});

describe("PromptEditor clipboard on the web", () => {
  it("copies the selection as plain text with its line breaks", async () => {
    const mounted = mountEditor({ initialText: "first\nsecond" });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 3, end: 9 });

    const event = clipboardEvent(mounted.editor(), "copy");

    expect(event.defaultPrevented).toBe(true);
    expect(event.clipboardData?.getData("text/plain")).toBe("st\nsec");
    expect(mounted.handle().getText()).toBe("first\nsecond");
  });

  it("cuts the selection as plain text and reports the change", async () => {
    const mounted = mountEditor({ initialText: "first\nsecond" });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 3, end: 9 });

    const event = clipboardEvent(mounted.editor(), "cut");

    expect(event.clipboardData?.getData("text/plain")).toBe("st\nsec");
    await expectText(mounted, "firond");
    expect(mounted.recorded.changes).toEqual(["firond"]);
  });
});

describe("PromptEditor cut history on the web", () => {
  it("undoes a cut without undoing the deleting before it", async () => {
    const mounted = mountEditor({ initialText: "one two" });
    await focusEditor(mounted);
    await userEvent.keyboard("{Backspace}");
    mounted.handle().setSelection({ start: 0, end: 6 });

    clipboardEvent(mounted.editor(), "cut");
    await expectText(mounted, "");
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "one tw");
  });
});

/** Drops `text` onto the editor's top left corner, as a drag from another window would. */
function dropOnto(editor: HTMLElement, { text, html }: { text: string; html?: string }) {
  const { left, top } = editor.getBoundingClientRect();
  const dataTransfer = new DataTransfer();
  dataTransfer.setData("text/plain", text);
  if (html) dataTransfer.setData("text/html", html);
  act(() => {
    editor.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        clientX: left + 2,
        clientY: top + 2,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

describe("PromptEditor text dropped on the web", () => {
  it("keeps every blank line of dropped text", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);

    dropOnto(mounted.editor(), { text: "first\n\n\nsecond" });

    await expectText(mounted, "first\n\n\nsecond");
  });

  it("takes focus when text is dropped into it", async () => {
    const mounted = mountEditor();
    addFieldBeside().focus();

    dropOnto(mounted.editor(), { text: "dropped" });

    await expectText(mounted, "dropped");
    expect(mounted.handle().isFocused()).toBe(true);
  });

  it("inserts the plain text of a drop that also carries HTML", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);

    dropOnto(mounted.editor(), {
      text: "plain words",
      html: "<p>formatted <b>words</b></p><p>second</p>",
    });

    await expectText(mounted, "plain words");
  });
});

describe("PromptEditor when locked on the web", () => {
  it("stays a stop on the keyboard's Tab path", async () => {
    const mounted = mountEditor({ initialText: "locked", editable: false });

    await userEvent.tab();

    expect(document.activeElement).toBe(mounted.editor());
  });

  it("keeps its text when text is pasted or inserted", async () => {
    const mounted = mountEditor({
      initialText: "locked",
      editable: false,
      onPaste: (paste) => paste.text,
    });
    const editor = mounted.editor();

    pasteInto(editor, { text: "pasted" });
    insertTextAsBrowser(editor, { text: "first\nsecond" });

    expect(mounted.handle().getText()).toBe("locked");
    expect(mounted.recorded.changes).toEqual([]);
  });
});

describe("PromptEditor text edges on the web", () => {
  it("reads every kind of line ending as a line break", async () => {
    const mounted = mountEditor({ initialText: "a\r\nb\rc" });
    expect(mounted.handle().getText()).toBe("a\nb\nc");

    mounted.handle().replaceText("x\r\nyz", { start: 4, end: 4 });

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "x\nyz",
      selection: { start: 3, end: 3 },
    });
  });

  it("keeps a trailing line break as an empty last line", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);

    await userEvent.keyboard("line{Shift>}{Enter}{/Shift}");

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "line\n",
      selection: { start: 5, end: 5 },
    });
    await expect.poll(() => mounted.recorded.lines.at(-1)).toBe(2);
  });

  it("keeps its line count while hidden and measures again when shown", async () => {
    const mounted = mountEditor({ initialText: "one\ntwo\nthree" });
    await expect.poll(() => mounted.recorded.lines.at(-1)).toBe(3);

    mounted.setHidden(true);
    act(() => mounted.handle().replaceText("one\ntwo\nthree\nfour"));
    await waitForFrames(2);
    expect(mounted.recorded.lines.at(-1)).toBe(3);

    mounted.setHidden(false);
    await expect.poll(() => mounted.recorded.lines.at(-1)).toBe(4);
    expect(mounted.recorded.lines).not.toContain(1);
  });

  it("works in a screen that opens while its content is still loading", async () => {
    const loading = createGate();

    const mounted = await mountEditorWhileLoading(loading.settled, { initialText: "draft" });
    loading.settle();
    await expect.poll(() => shownText(mounted.editor())).toBe("draft");
    await focusEditor(mounted);
    await userEvent.keyboard("!");

    await expectText(mounted, "draft!");
  });

  it("puts the caret after multi-line text the browser inserts", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);

    await userEvent.fill(mounted.editor(), "alpha\nbeta");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}x");

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "alpha\nbeta\nx",
      selection: { start: 12, end: 12 },
    });
  });

  it("inserts multi-line text over the range the browser targets", async () => {
    const mounted = mountEditor({ initialText: "old\ndraft" });
    await focusEditor(mounted);
    const editor = mounted.editor();
    // The browser names the range it is about to edit before the editor has read the page's
    // selection, as when a test driver or text service selects everything and inserts at once.
    insertTextAsBrowser(editor, { text: "alpha\nbeta", over: "everything" });

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "alpha\nbeta",
      selection: { start: 10, end: 10 },
    });
  });

  it("pastes ten thousand lines as one undo step", async () => {
    const mounted = mountEditor({ onPaste: (paste) => paste.text });
    await focusEditor(mounted);
    const lines = Array.from({ length: 10_000 }, (_, index) => `line ${index}`).join("\n");

    pasteInto(mounted.editor(), { text: lines });
    expect(mounted.handle().getSnapshot()).toEqual({
      text: lines,
      selection: { start: lines.length, end: lines.length },
    });
    await userEvent.keyboard(UNDO);

    await expectText(mounted, "");
  });

  it("keeps an emoji whole at the edges of a replaced selection", async () => {
    const mounted = mountEditor({ initialText: "a😀b😀c" });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 3, end: 4 });

    await userEvent.keyboard("x");

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "a😀x😀c",
      selection: { start: 4, end: 4 },
    });
  });

  it("edits right-to-left text with offsets in text order", async () => {
    const mounted = mountEditor({ initialText: "שלום" });
    await focusEditor(mounted);

    await userEvent.keyboard(" עולם");

    expect(mounted.handle().getSnapshot()).toEqual({
      text: "שלום עולם",
      selection: { start: 9, end: 9 },
    });
  });
});
