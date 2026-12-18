import React, { act, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { cdp, userEvent } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import {
  PromptEditor,
  type PromptEditorHandle,
  type PromptEditorProps,
  type PromptKeyEvent,
  type PromptPaste,
  type PromptSelection,
} from "@/rich-text";

// The contract every PromptEditor implementation keeps. It drives the editor the way a user does,
// through real key presses, clipboard events and IME composition, and reads it back through the
// handle and the callbacks.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const MIN_HEIGHT = 24;
const MAX_HEIGHT = 96;
const LINE_HEIGHT = 20;

const APPEARANCE: PromptEditorProps["appearance"] = {
  fontFamily: "monospace",
  fontSize: 16,
  lineHeight: LINE_HEIGHT,
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
};

interface Recorded {
  changes: string[];
  selections: PromptSelection[];
  keys: PromptKeyEvent[];
  lines: number[];
  focusEvents: string[];
}

type EditorOptions = Partial<Omit<PromptEditorProps, "ref">>;

interface MountedEditor {
  handle: () => PromptEditorHandle;
  editor: () => HTMLElement;
  recorded: Recorded;
  render: (options: EditorOptions & { mountKey?: string }) => void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function mountEditor(initial: EditorOptions = {}, containerStyle?: Partial<CSSStyleDeclaration>) {
  const container = document.body.appendChild(document.createElement("div"));
  Object.assign(container.style, { width: "400px" }, containerStyle);
  const root: Root = createRoot(container);
  const handleRef = React.createRef<PromptEditorHandle>();
  const recorded: Recorded = {
    changes: [],
    selections: [],
    keys: [],
    lines: [],
    focusEvents: [],
  };
  let current: EditorOptions & { mountKey?: string } = initial;
  const recorders = {
    onChangeText: (text) => recorded.changes.push(text),
    onSelectionChange: (selection) => recorded.selections.push(selection),
    onKeyPress: (event) => recorded.keys.push(event),
    onFocus: () => recorded.focusEvents.push("focus"),
    onBlur: () => recorded.focusEvents.push("blur"),
    onRenderedLinesChange: (lines) => recorded.lines.push(lines),
  } satisfies EditorOptions;

  function render(options: EditorOptions & { mountKey?: string }) {
    current = { ...current, ...options };
    const { mountKey = "editor", ...props } = current;
    act(() =>
      root.render(
        <PromptEditor
          key={mountKey}
          ref={handleRef}
          initialText=""
          resetKey="initial"
          placeholder="Message agent..."
          accessibilityLabel="Message agent"
          editable
          autoFocus={false}
          minHeight={MIN_HEIGHT}
          maxHeight={MAX_HEIGHT}
          fullscreen={false}
          appearance={APPEARANCE}
          trailingInset={0}
          reserveEnter={false}
          {...recorders}
          {...props}
        />,
      ),
    );
  }

  render({});
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });

  const mounted: MountedEditor = {
    handle: () => {
      if (!handleRef.current) throw new Error("PromptEditor did not attach its handle");
      return handleRef.current;
    },
    editor: () => {
      const element = container.querySelector<HTMLElement>('[aria-label="Message agent"]');
      if (!element) throw new Error("PromptEditor did not render a labelled editor");
      return element;
    },
    recorded,
    render,
  };
  return mounted;
}

async function focusEditor(mounted: MountedEditor) {
  await userEvent.click(mounted.editor());
  await expect.poll(() => mounted.handle().isFocused()).toBe(true);
}

function pasteInto(element: HTMLElement, data: { text: string; html?: string; files?: File[] }) {
  const clipboard = new DataTransfer();
  clipboard.setData("text/plain", data.text);
  if (data.html) clipboard.setData("text/html", data.html);
  for (const file of data.files ?? []) clipboard.items.add(file);
  const event = new ClipboardEvent("paste", {
    clipboardData: clipboard,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    element.dispatchEvent(event);
  });
  return event;
}

function ignore() {}

/** The text the editor shows, including an IME composition the handle does not report yet. */
function shownText(element: HTMLElement): string {
  return element instanceof HTMLTextAreaElement ? element.value : (element.textContent ?? "");
}

function heightOf(element: HTMLElement): number {
  return Math.round(element.getBoundingClientRect().height);
}

it("is a labelled multi-line text box", () => {
  const mounted = mountEditor();
  const editor = mounted.editor();
  expect(editor.getAttribute("aria-label")).toBe("Message agent");
  expect(mounted.handle().getText()).toBe("");
  expect(mounted.handle().getSnapshot()).toEqual({ text: "", selection: { start: 0, end: 0 } });
});

it("shows no browser focus ring", async () => {
  const mounted = mountEditor();
  await focusEditor(mounted);
  expect(getComputedStyle(mounted.editor()).outlineStyle).toBe("none");
});

it("round-trips typed text and selection through the callbacks and the handle", async () => {
  const mounted = mountEditor({ initialText: "Draft" });
  expect(mounted.handle().getText()).toBe("Draft");

  await focusEditor(mounted);
  mounted.handle().setSelection({ start: 5, end: 5 });
  await userEvent.keyboard(" one");
  await expect.poll(() => mounted.recorded.changes.at(-1)).toBe("Draft one");
  expect(mounted.handle().getSnapshot()).toEqual({
    text: "Draft one",
    selection: { start: 9, end: 9 },
  });

  await userEvent.keyboard("{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}");
  await expect.poll(() => mounted.recorded.selections.at(-1)).toEqual({ start: 6, end: 9 });
  expect(mounted.handle().getSnapshot().selection).toEqual({ start: 6, end: 9 });

  await userEvent.keyboard("two");
  await expect.poll(() => mounted.handle().getText()).toBe("Draft two");
  expect(mounted.recorded.changes.at(-1)).toBe("Draft two");
});

it("keeps emoji and surrogate pairs in UTF-16 offsets", async () => {
  const mounted = mountEditor({ initialText: "a😀b" });
  await focusEditor(mounted);
  mounted.handle().setSelection({ start: 1, end: 3 });
  expect(mounted.handle().getSnapshot()).toEqual({
    text: "a😀b",
    selection: { start: 1, end: 3 },
  });
  await userEvent.keyboard("{Backspace}");
  await expect.poll(() => mounted.handle().getText()).toBe("ab");
});

it("replaces text and selection from the handle without reporting it back", async () => {
  const mounted = mountEditor({ initialText: "before" });
  await focusEditor(mounted);
  const changesBefore = mounted.recorded.changes.length;

  mounted.handle().replaceText("after text", { start: 0, end: 5 });
  expect(mounted.handle().getSnapshot()).toEqual({
    text: "after text",
    selection: { start: 0, end: 5 },
  });

  mounted.handle().replaceText("end");
  expect(mounted.handle().getSnapshot()).toEqual({
    text: "end",
    selection: { start: 3, end: 3 },
  });
  expect(mounted.recorded.changes.length).toBe(changesBefore);
  expect(mounted.handle().isFocused()).toBe(true);

  // The caller's next edit starts from the replaced text.
  await userEvent.keyboard("!");
  await expect.poll(() => mounted.recorded.changes.at(-1)).toBe("end!");
});

it("records an undoable replacement in the editor's undo history", async () => {
  const mounted = mountEditor();
  await focusEditor(mounted);
  await userEvent.keyboard("Review @README");
  await expect.poll(() => mounted.handle().getText()).toBe("Review @README");

  const picked = 'Review "README.md" ';
  mounted
    .handle()
    .replaceText(picked, { start: picked.length, end: picked.length }, { undoable: true });
  expect(mounted.handle().getText()).toBe(picked);

  act(() => {
    document.execCommand("undo");
  });
  expect(mounted.handle().getText()).toBe("Review @README");
});

it("replaces text while focus is elsewhere without taking focus", () => {
  const mounted = mountEditor();
  const other = document.body.appendChild(document.createElement("button"));
  cleanups.push(() => other.remove());
  other.focus();

  mounted.handle().replaceText("from elsewhere");
  expect(mounted.handle().getText()).toBe("from elsewhere");
  expect(mounted.handle().isFocused()).toBe(false);
  expect(document.activeElement).toBe(other);
});

it("resets to empty and keeps focus", async () => {
  const mounted = mountEditor();
  await focusEditor(mounted);
  await userEvent.keyboard("throwaway");
  await expect.poll(() => mounted.recorded.changes.at(-1)).toBe("throwaway");
  const changesBefore = mounted.recorded.changes.length;

  mounted.handle().reset();
  expect(mounted.handle().getSnapshot()).toEqual({ text: "", selection: { start: 0, end: 0 } });
  expect(mounted.handle().isFocused()).toBe(true);
  expect(mounted.recorded.changes.length).toBe(changesBefore);

  await userEvent.keyboard("next");
  await expect.poll(() => mounted.recorded.changes.at(-1)).toBe("next");
});

it("reloads initial text only when the reset key changes", () => {
  const mounted = mountEditor({ initialText: "first", resetKey: "a" });

  mounted.render({ initialText: "ignored while the key holds" });
  expect(mounted.handle().getText()).toBe("first");

  mounted.render({ initialText: "loaded", resetKey: "b" });
  expect(mounted.handle().getSnapshot()).toEqual({
    text: "loaded",
    selection: { start: 6, end: 6 },
  });
  expect(mounted.recorded.changes).toEqual([]);
});

describe("PromptEditor keys", () => {
  it("offers every key with the text before it lands", async () => {
    const mounted = mountEditor({ initialText: "ab" });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 1, end: 1 });

    await userEvent.keyboard("x");
    await expect.poll(() => mounted.handle().getText()).toBe("axb");
    const key = mounted.recorded.keys.at(-1);
    expect(key?.key).toBe("x");
    expect(key?.snapshot).toEqual({ text: "ab", selection: { start: 1, end: 1 } });
    expect([key?.shiftKey, key?.altKey, key?.ctrlKey, key?.metaKey]).toEqual([
      false,
      false,
      false,
      false,
    ]);

    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await expect.poll(() => mounted.handle().getText()).toBe("ax\nb");
    expect(mounted.recorded.keys.at(-1)).toMatchObject({ key: "Enter", shiftKey: true });
  });

  it("lets the caller stop a key", async () => {
    const mounted = mountEditor({
      initialText: "keep",
      onKeyPress: (event) => {
        if (event.key === "Enter" || event.key === "z") event.preventDefault();
      },
    });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 4, end: 4 });

    await userEvent.keyboard("{Enter}z!");
    await expect.poll(() => mounted.handle().getText()).toBe("keep!");
  });

  it("inserts a line on plain Enter unless the caller reserves it", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    await userEvent.keyboard("a{Enter}b");
    await expect.poll(() => mounted.handle().getText()).toBe("a\nb");

    mounted.render({ reserveEnter: true });
    await userEvent.keyboard("{Enter}c{Shift>}{Enter}{/Shift}d");
    await expect.poll(() => mounted.handle().getText()).toBe("a\nbc\nd");
    expect(mounted.recorded.keys.filter((key) => key.key === "Enter")).toHaveLength(3);
  });
});

describe("PromptEditor paste", () => {
  it("reports pasted text, markup and files", async () => {
    const pastes: PromptPaste[] = [];
    const mounted = mountEditor({
      onPaste: (paste) => {
        pastes.push(paste);
        return null;
      },
    });
    await focusEditor(mounted);
    const image = new File(["png"], "shot.png", { type: "image/png" });

    pasteInto(mounted.editor(), { text: "plain", html: "<b>plain</b>", files: [image] });

    expect(pastes).toHaveLength(1);
    const [paste] = pastes;
    expect(paste.text).toBe("plain");
    expect(paste.html).toContain("<b>plain</b>");
    expect(paste.files).toHaveLength(1);
    expect(paste.files[0]).toEqual({ kind: "blob", file: expect.any(File) });
    expect(paste.files[0]).toHaveProperty("file.name", "shot.png");
  });

  it("inserts the text the caller returns as one edit", async () => {
    const mounted = mountEditor({
      initialText: "see ",
      onPaste: (paste) => (paste.html ? "[issue](https://example.com/1)" : paste.text),
    });
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: 4, end: 4 });

    const event = pasteInto(mounted.editor(), {
      text: "issue",
      html: '<a href="https://example.com/1">issue</a>',
    });

    expect(event.defaultPrevented).toBe(true);
    expect(mounted.handle().getSnapshot()).toEqual({
      text: "see [issue](https://example.com/1)",
      selection: { start: 34, end: 34 },
    });
    expect(mounted.recorded.changes).toEqual(["see [issue](https://example.com/1)"]);
  });

  it("inserts nothing when the caller consumes the paste", async () => {
    const mounted = mountEditor({ initialText: "unchanged", onPaste: () => null });
    await focusEditor(mounted);

    const event = pasteInto(mounted.editor(), { text: "dropped" });

    expect(event.defaultPrevented).toBe(true);
    expect(mounted.handle().getText()).toBe("unchanged");
    expect(mounted.recorded.changes).toEqual([]);
  });

  it("leaves an unchanged paste to the platform", async () => {
    const mounted = mountEditor({ onPaste: (paste) => paste.text });
    await focusEditor(mounted);

    const event = pasteInto(mounted.editor(), { text: "native" });

    expect(event.defaultPrevented).toBe(false);
  });
});

describe("PromptEditor size", () => {
  it("grows with its lines between the height bounds and reports rendered lines", async () => {
    const mounted = mountEditor();
    await expect.poll(() => heightOf(mounted.editor())).toBe(MIN_HEIGHT);

    mounted.handle().replaceText("1\n2\n3");
    await expect.poll(() => heightOf(mounted.editor())).toBe(3 * LINE_HEIGHT);
    expect(mounted.recorded.lines.at(-1)).toBe(3);

    mounted.handle().replaceText(Array.from({ length: 12 }, (_, line) => line).join("\n"));
    await expect.poll(() => heightOf(mounted.editor())).toBe(MAX_HEIGHT);
    expect(mounted.recorded.lines.at(-1)).toBeGreaterThanOrEqual(MAX_HEIGHT / LINE_HEIGHT);

    mounted.handle().reset();
    await expect.poll(() => heightOf(mounted.editor())).toBe(MIN_HEIGHT);
    expect(mounted.recorded.lines.at(-1)).toBe(1);
  });

  it("counts wrapped lines and lines the user types", async () => {
    const mounted = mountEditor();
    mounted.handle().replaceText("word ".repeat(80));
    await expect.poll(() => mounted.recorded.lines.at(-1)).toBeGreaterThan(1);

    mounted.handle().reset();
    await focusEditor(mounted);
    await userEvent.keyboard("a{Shift>}{Enter}{/Shift}b");
    await expect.poll(() => mounted.recorded.lines.at(-1)).toBe(2);
    await expect.poll(() => heightOf(mounted.editor())).toBe(2 * LINE_HEIGHT);
  });

  it("holds a very long draft at the maximum height and shrinks back", async () => {
    const mounted = mountEditor();
    const draft = "Review the resulting change.\n".repeat(9_000);

    mounted.handle().replaceText(draft);
    await expect.poll(() => heightOf(mounted.editor())).toBe(MAX_HEIGHT);
    await focusEditor(mounted);
    mounted.handle().setSelection({ start: draft.length, end: draft.length });
    await userEvent.keyboard("x");
    await expect.poll(() => mounted.recorded.changes.at(-1)).toBe(draft + "x");
    expect(heightOf(mounted.editor())).toBe(MAX_HEIGHT);
    expect(mounted.recorded.lines.at(-1)).toBeGreaterThanOrEqual(MAX_HEIGHT / LINE_HEIGHT);

    mounted.handle().replaceText("Short draft");
    await expect.poll(() => heightOf(mounted.editor())).toBe(MIN_HEIGHT);
    expect(mounted.recorded.lines.at(-1)).toBe(1);
  });

  it("fills its container in fullscreen", async () => {
    const mounted = mountEditor(
      { fullscreen: true },
      { height: "300px", display: "flex", flexDirection: "column" },
    );
    mounted.handle().replaceText("short");
    await expect.poll(() => heightOf(mounted.editor())).toBe(300);
  });
});

it("takes back focus and selection after a remount", async () => {
  let retained: { selection: PromptSelection; focused: boolean } | null = null;

  // The caller keeps the caret and focus across the remount, as the composer does when the
  // layout moves the editor to another tree.
  function Host({ text }: { text: string }) {
    const ref = useRef<PromptEditorHandle>(null);
    useLayoutEffect(() => {
      const editor = ref.current;
      if (!editor) throw new Error("PromptEditor did not attach its handle before layout");
      if (retained) {
        editor.setSelection(retained.selection);
        if (retained.focused) editor.focus();
      }
      return () => {
        retained = { selection: editor.getSnapshot().selection, focused: editor.isFocused() };
      };
    }, []);
    return (
      <PromptEditor
        ref={ref}
        initialText={text}
        resetKey="host"
        placeholder="Message agent..."
        accessibilityLabel="Message agent"
        editable
        autoFocus={false}
        minHeight={MIN_HEIGHT}
        maxHeight={MAX_HEIGHT}
        fullscreen={false}
        appearance={APPEARANCE}
        trailingInset={0}
        reserveEnter={false}
        onChangeText={ignore}
        onSelectionChange={ignore}
        onFocus={ignore}
        onBlur={ignore}
      />
    );
  }

  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  const editorElement = () => container.querySelector<HTMLElement>('[aria-label="Message agent"]')!;

  act(() => root.render(<Host key={1} text="keep my place" />));
  const first = editorElement();
  await userEvent.click(first);
  await expect.poll(() => document.activeElement).toBe(first);
  await userEvent.keyboard(
    "{Control>}{Home}{/Control}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}" +
      "{Shift>}{ArrowRight}{ArrowRight}{/Shift}",
  );

  act(() => root.render(<Host key={2} text="keep my place" />));
  const second = editorElement();

  expect(second).not.toBe(first);
  expect(retained).toEqual({ selection: { start: 5, end: 7 }, focused: true });
  await expect.poll(() => document.activeElement).toBe(second);
  await userEvent.keyboard("MY");
  await expect.poll(() => shownText(second)).toBe("keep MY place");
});

describe("PromptEditor IME composition", () => {
  it("holds callbacks until the composition commits", async () => {
    const mounted = mountEditor();
    await focusEditor(mounted);
    const session = cdp();

    await session.send("Input.imeSetComposition", {
      text: "にほ",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await expect.poll(() => shownText(mounted.editor())).toBe("にほ");
    expect(mounted.recorded.changes).toEqual([]);

    await session.send("Input.imeSetComposition", {
      text: "日本",
      selectionStart: 2,
      selectionEnd: 2,
    });
    expect(mounted.recorded.changes).toEqual([]);

    await session.send("Input.insertText", { text: "日本" });
    await expect.poll(() => mounted.recorded.changes).toEqual(["日本"]);
    expect(mounted.handle().getSnapshot()).toEqual({
      text: "日本",
      selection: { start: 2, end: 2 },
    });
  });

  it("never offers a composing key to the caller", async () => {
    const mounted = mountEditor({ reserveEnter: true });
    await focusEditor(mounted);
    const session = cdp();

    await session.send("Input.imeSetComposition", {
      text: "か",
      selectionStart: 1,
      selectionEnd: 1,
    });
    const keysBefore = mounted.recorded.keys.length;
    await session.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Process",
      code: "Enter",
      windowsVirtualKeyCode: 229,
      nativeVirtualKeyCode: 229,
    });
    await session.send("Input.insertText", { text: "か" });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
    });

    await expect.poll(() => mounted.recorded.changes).toEqual(["か"]);
    expect(mounted.recorded.keys.slice(keysBefore)).toEqual([]);
    expect(mounted.handle().getText()).toBe("か");
  });
});
