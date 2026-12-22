import { act, createRef, type RefObject } from "react";
import { I18nextProvider } from "react-i18next";
import { createRoot, type Root } from "react-dom/client";
import { userEvent } from "vitest/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PromptEditor,
  type PromptEditorHandle,
  type PromptModalEditing,
  type PromptEditorProps,
  type PromptKeyEvent,
  type PromptToken,
  type PromptTokenizer,
} from "@/rich-text";
import { i18n } from "@/i18n/i18next";
import type { MessageInputRef } from "@/composer/input/input";
import { ComposerVimBadge } from "./badge";
import { createComposerVim } from "./host.web";
import type { ComposerVimController, ComposerVimEditor } from "./types";
import { useComposerVim, modalEditingFor } from "./use-composer-vim";

// The vim host over the real web editor: typing goes through the editor as a user's does, and
// the keys vim takes are handed to the host the way the composer hands them.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const APPEARANCE: PromptEditorProps["appearance"] = {
  fontFamily: "monospace",
  fontSize: 16,
  lineHeight: 20,
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
  blockCursorColor: "#ff9696",
};

let root: Root | null = null;
let editorRef: React.RefObject<PromptEditorHandle | null> = { current: null };
let handle: PromptEditorHandle | null = null;
let vim: ComposerVimController | null = null;
let initialText = "";
let fullscreen = false;
interface PillProps {
  tokenize: PromptTokenizer;
  renderToken: NonNullable<PromptEditorProps["renderToken"]>;
}
let pills: PillProps | undefined;
const roots: Root[] = [];

/** Pills as the composer's tokenizer reports them: an `@word` is a file pill. */
const pillTokenizer: PromptTokenizer = (value) =>
  [...value.matchAll(/@[^\s]+/g)].map((match) => ({
    kind: "file" as const,
    start: match.index ?? 0,
    end: (match.index ?? 0) + match[0].length,
    label: match[0].slice(1),
    title: match[0],
  }));

/** A chip with a fill of its own, as the composer's pills are. */
const PILL_STYLE = {
  backgroundColor: "#e4e4e7",
  borderRadius: 8,
  padding: "0 6px",
  pointerEvents: "none",
} as const;
function Pill({ token }: { token: Omit<PromptToken, "start" | "end"> }) {
  return <span style={PILL_STYLE}>{token.label}</span>;
}

/** What the composer derives from the vim status for the editor, as `Composer` does. */
function modalEditing(): PromptModalEditing | undefined {
  return modalEditingFor(vim?.getStatus() ?? null);
}

/** The vim layer the editor offers its keys to: the test's own, or the hook's where it makes one. */
let vimForKey: () => ComposerVimController | null = () => vim;

/** The composer offers each key to the vim layer before its own handling, as `Composer` does. */
function keyPress(event: PromptKeyEvent): void {
  if (vimForKey()?.handleKey(event)) return;
}

const noop = () => {};
/** The composer tells the vim layer about selections the user draws. */
function selectionChanged(): void {
  vim?.selectionChanged();
}

function renderEditor() {
  act(() => {
    root?.render(
      <PromptEditor
        ref={editorRef}
        initialText={initialText}
        resetKey="draft"
        placeholder="Message the agent"
        accessibilityLabel="Message the agent"
        editable
        autoFocus
        minHeight={24}
        maxHeight={96}
        fullscreen={fullscreen}
        appearance={APPEARANCE}
        trailingInset={0}
        reserveEnter
        onChangeText={noop}
        // The composer tells the vim layer about selections the user draws.
        onSelectionChange={selectionChanged}
        onFocus={noop}
        onBlur={noop}
        modalEditing={modalEditing()}
        onKeyPress={keyPress}
        {...(pills ?? { tokenize: undefined, renderToken: undefined })}
      />,
    );
  });
}

/** Mounts the editor and, over it, a vim layer the composer re-renders the editor for. */
function mount(initial: string, withPills = false): PromptEditorHandle {
  const mounted = mountEditor(initial, withPills);
  vim = createComposerVim(editorOver(() => handle));
  // With the vim layer there, the editor offers it its keys.
  act(() => renderEditor());
  // The composer re-renders the editor from the status whenever the status changes.
  vim?.subscribe(() => {
    act(() => renderEditor());
  });
  const badge = document.createElement("div");
  document.querySelector("[data-vim-editor]")?.appendChild(badge);
  const badgeRoot = createRoot(badge);
  roots.push(badgeRoot);
  act(() => {
    badgeRoot.render(
      <I18nextProvider i18n={i18n}>
        <ComposerVimBadge vim={vim} />
      </I18nextProvider>,
    );
  });
  return mounted;
}

/** Mounts the editor alone, for a test that adds the vim layer its own way. */
function mountEditor(initial: string, withPills = false): PromptEditorHandle {
  initialText = initial;
  fullscreen = false;
  pills = withPills
    ? { tokenize: pillTokenizer, renderToken: (token) => <Pill token={token} /> }
    : undefined;
  const container = document.createElement("div");
  container.setAttribute("data-vim-editor", "");
  document.body.appendChild(container);
  editorRef = createRef<PromptEditorHandle>();
  root = createRoot(container);
  renderEditor();
  handle = editorRef.current;
  if (!handle) throw new Error("The editor did not mount");
  return handle;
}

/** The editor as the composer's vim layer sees it, through the handle the composer wraps. */
function editorOver(getHandle: () => PromptEditorHandle | null): ComposerVimEditor {
  return {
    getSnapshot: () => getHandle()?.getSnapshot() ?? { text: "", selection: { start: 0, end: 0 } },
    replaceText: (value, selection) =>
      getHandle()?.replaceText(value, selection, { undoable: true }),
    setSelection: (selection) => getHandle()?.setSelection(selection),
    undo: () => getHandle()?.undo(),
    redo: () => getHandle()?.redo(),
    historyDepth: () => getHandle()?.historyDepth() ?? { undo: 0, redo: 0 },
    // The composer's tokenizer, as MessageInput hands it to the editor.
    tokenize: (value) => pills?.tokenize?.(value) ?? [],
  };
}

/** The editor's handle as the composer's input ref, which is what `useComposerVim` reads. */
function inputRefOver(
  getHandle: () => PromptEditorHandle | null,
): RefObject<MessageInputRef | null> {
  return {
    current: {
      focus: () => getHandle()?.focus(),
      blur: () => getHandle()?.blur(),
      isFocused: () => getHandle()?.isFocused() ?? false,
      getText: () => getHandle()?.getText() ?? "",
      getInputSnapshot: () =>
        getHandle()?.getSnapshot() ?? { text: "", selection: { start: 0, end: 0 } },
      replaceText: (value, selection, options) =>
        getHandle()?.replaceText(value, selection, options),
      setSelection: (selection) => getHandle()?.setSelection(selection),
      undo: () => getHandle()?.undo(),
      redo: () => getHandle()?.redo(),
      historyDepth: () => getHandle()?.historyDepth() ?? { undo: 0, redo: 0 },
      runKeyboardAction: () => false,
    },
  };
}

/** A character as `userEvent.keyboard` takes it: a brace doubles, since one braces a named key. */
function typedCharacter(key: string): string {
  return ["{", "[", "}", "]"].includes(key) ? key + key : key;
}

/**
 * Types a key as a keyboard would, down the editor's own key handling: a named key goes in
 * braces, a character as itself.
 */
function press(key: string, modifiers: { ctrlKey?: boolean } = {}): Promise<void> {
  const typed = key.length > 1 ? `{${key}}` : typedCharacter(key);
  return userEvent.keyboard(modifiers.ctrlKey ? `{Control>}${typed}{/Control}` : typed);
}

/** Types the keys of a vim sequence, one key at a time. */
async function keys(sequence: string): Promise<void> {
  for (const key of sequence.split(" ")) await press(key);
}

async function focus(): Promise<void> {
  await userEvent.click(document.querySelector(".ProseMirror") ?? document.body);
  await expect.poll(() => handle?.isFocused()).toBe(true);
}

async function type(value: string): Promise<void> {
  await userEvent.keyboard(value);
}

function text(): string {
  return handle?.getText() ?? "";
}

function editorElement(): Element | null {
  return document.querySelector(".ProseMirror");
}

function badgeText(): string {
  return document.querySelector("[data-testid='composer-vim-mode']")?.textContent ?? "";
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  act(() => {
    for (const r of roots) r.unmount();
    roots.length = 0;
    root?.unmount();
    root = null;
  });
  vim?.dispose();
  vim = null;
  vimForKey = () => vim;
  handle = null;
  document.body.replaceChildren();
});

describe("vim over the web editor", () => {
  it("Insert mode draws no selection layer and no block cursor", async () => {
    mount("ab");
    await focus();
    expect(vim?.getStatus().mode).toBe("insert");
    // The layer exists only while a Visual selection does.
    expect(document.querySelector(".paseo-prompt-visual-layer")).toBeNull();
    await type("c");
    expect(text()).toBe("abc");
    expect(document.querySelector(".paseo-prompt-visual-layer")).toBeNull();
    expect(document.querySelector(".paseo-prompt-block-cursor")).toBeNull();
  });

  it("keeps the editor's own selection on the Visual range, so copy and drag work", async () => {
    mount("ab\ncd");
    await focus();
    await press("Escape");
    await keys("g g v e");
    expect(handle?.getSnapshot().selection).toEqual({ start: 0, end: 2 });
    // The native selection is hidden, not removed, and the layer exists while Visual does.
    expect(getComputedStyle(editorElement() ?? document.body, "::selection").backgroundColor).toBe(
      "rgba(0, 0, 0, 0)",
    );
    expect(document.querySelector(".paseo-prompt-visual-layer")).not.toBeNull();
    await press("Escape");
    expect(handle?.getSnapshot().selection).toEqual({ start: 1, end: 1 });
    expect(document.querySelector(".paseo-prompt-visual-layer")).toBeNull();
  });

  it("undoes a change with the text typed after it in one step, across typing runs", async () => {
    mount("one two three");
    await focus();
    await press("Escape");
    await keys("0 c i w");
    expect(vim?.getStatus().mode).toBe("insert");
    await type("X");
    // A pause, a correction and more typing: the editor holds several history steps here. The
    // editor groups typing by the clock, so the pause is a jump ahead, not a wait.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 600);
    await type("Y");
    await userEvent.keyboard("{Backspace}");
    await type("Z");
    await press("Escape");
    expect(text()).toBe("XZ two three");
    await keys("u");
    expect(text()).toBe("one two three");
    await press("r", { ctrlKey: true });
    expect(text()).toBe("XZ two three");
    await keys("u");
    expect(text()).toBe("one two three");
  });

  it("draws the cursor as a block outside Insert and Replace mode", async () => {
    mount("ab");
    await focus();
    expect(editorElement()?.classList.contains("paseo-prompt-block-cursor-on")).toBe(false);
    await press("Escape");
    expect(editorElement()?.classList.contains("paseo-prompt-block-cursor-on")).toBe(true);
    // The block is the character after the caret, here the `b` the cursor rests on.
    expect(document.querySelector(".paseo-prompt-block-cursor")?.textContent).toBe("b");
    await keys("i");
    expect(editorElement()?.classList.contains("paseo-prompt-block-cursor-on")).toBe(false);
    expect(document.querySelector(".paseo-prompt-block-cursor")).toBeNull();
    // Replace mode types into the editor, which overwrites for it: the caret stays.
    await press("Escape");
    await keys("R");
    expect(vim?.getStatus().mode).toBe("replace");
    expect(editorElement()?.classList.contains("paseo-prompt-block-cursor-on")).toBe(false);
    expect(document.querySelector(".paseo-prompt-block-cursor")).toBeNull();
  });

  it("draws an empty block on an empty line", async () => {
    mount("");
    await focus();
    await press("Escape");
    expect(document.querySelector(".paseo-prompt-block-cursor-empty")).not.toBeNull();
  });

  it("paints a Visual selection the way Vim does, with the cursor block on its head", async () => {
    mount("ab\n\ncd");
    await focus();
    await press("Escape");
    await keys("g g v e");
    renderEditor();
    expect(editorElement()?.classList.contains("paseo-prompt-visual-on")).toBe(true);
    const bands = () => [
      ...document.querySelectorAll(".paseo-prompt-visual-layer .paseo-prompt-visual"),
    ];
    // One band over the selected text only: nothing reaches the right edge.
    expect(bands()).toHaveLength(1);
    const editorBox = editorElement()?.getBoundingClientRect();
    expect(editorBox).toBeDefined();
    // The first paragraph's text extent, which the band must match exactly.
    const firstLine = document.querySelector(".ProseMirror p");
    const extent = document.createRange();
    if (firstLine) extent.selectNodeContents(firstLine);
    const textExtent = extent.getBoundingClientRect();
    expect(Math.abs(bands()[0].getBoundingClientRect().right - textExtent.right)).toBeLessThan(2);
    expect(document.querySelector(".paseo-prompt-block-cursor")?.textContent).toBe("b");
    // Down into the second line: the first line's break is selected, which adds no phantom cell.
    await keys("j");
    expect(bands()).toHaveLength(2);
    expect(Math.abs(bands()[0].getBoundingClientRect().right - textExtent.right)).toBeLessThan(2);
    // The cursor rests on the empty line, not after the text of the line before it.
    const cursor = document.querySelector(".paseo-prompt-block-cursor")?.getBoundingClientRect();
    expect(Math.abs((cursor?.left ?? -1) - textExtent.left)).toBeLessThan(2);
    expect(Math.abs((cursor?.width ?? 0) - 10)).toBeLessThan(2);
    await press("Escape");
    await keys("k V");
    // Linewise: the text of the line, not a whole row.
    const row = document.querySelector(".paseo-prompt-visual-layer .paseo-prompt-visual");
    expect(row).not.toBeNull();
    const rowRect = row?.getBoundingClientRect();
    expect(rowRect).toBeDefined();
    expect(Math.abs((rowRect?.right ?? 0) - textExtent.right)).toBeLessThan(2);
    expect(rowRect?.right ?? 0).toBeLessThan((editorBox?.right ?? 0) - 20);
    // Onto an empty line, the selection is the one cell the cursor rests on.
    await keys("j");
    const empty = bands()[1].getBoundingClientRect();
    const cell = parseFloat(getComputedStyle(editorElement() ?? document.body).fontSize) * 0.6;
    expect(Math.abs(empty.left - textExtent.left)).toBeLessThan(2);
    expect(Math.abs(empty.width - cell)).toBeLessThan(2);
    await press("Escape");
    expect(editorElement()?.classList.contains("paseo-prompt-visual-on")).toBe(false);
    expect(document.querySelector(".paseo-prompt-visual")).toBeNull();
  });

  it("keeps the Visual selection and its cursor through a fullscreen toggle, which resizes the editor", async () => {
    mount("ab\ncd");
    await focus();
    await press("Escape");
    await keys("g g v e");
    renderEditor();
    const bands = () => document.querySelectorAll(".paseo-prompt-visual");
    expect(bands()).toHaveLength(1);
    act(() => {
      fullscreen = true;
    });
    renderEditor();
    expect(bands()).toHaveLength(1);
    expect(document.querySelector(".paseo-prompt-block-cursor")?.textContent).toBe("b");
    act(() => {
      fullscreen = false;
    });
    renderEditor();
    expect(bands()).toHaveLength(1);
    await press("Escape");
    expect(bands()).toHaveLength(0);
  });

  it("makes a selection drawn with the mouse a Visual selection, which an operator edits", async () => {
    mount("ab\ncd");
    await focus();
    await press("Escape");
    const line = document.querySelector(".ProseMirror p")?.firstChild;
    const selection = window.getSelection();
    if (!line || !selection) throw new Error("No text to select");
    selection.setBaseAndExtent(line, 0, line, 2);
    await expect.poll(() => vim?.getStatus().mode).toBe("visual");
    expect(editorElement()?.classList.contains("paseo-prompt-visual-on")).toBe(true);
    await keys("d");
    expect(text()).toBe("\ncd");
  });

  it("lets the editor delete a selection made in Insert mode with Backspace", async () => {
    mount("ab\ncd");
    await focus();
    const line = document.querySelector(".ProseMirror p")?.firstChild;
    const selection = window.getSelection();
    if (!line || !selection) throw new Error("No text to select");
    selection.setBaseAndExtent(line, 0, line, 2);
    await userEvent.keyboard("{Backspace}");
    expect(text()).toBe("\ncd");
    expect(vim?.getStatus().mode).toBe("insert");
  });

  it("treats a pill as one character: a motion stops on it and x removes it whole", async () => {
    mount("ab @f.md cd", true);
    await focus();
    expect(document.querySelector("[data-token-source]")).not.toBeNull();
    await press("Escape");
    await keys("0 w");
    // The cursor rests on the pill: its chip takes the block, not the character after it.
    const chip = document.querySelector(".paseo-prompt-block-cursor[data-token-source]");
    expect(chip?.getAttribute("data-token-source")).toBe("@f.md");
    expect(chip?.classList.contains("paseo-prompt-block-cursor-pill")).toBe(true);
    await keys("x");
    expect(text()).toBe("ab  cd");
    expect(document.querySelector("[data-token-source]")).toBeNull();
  });

  it("shades a selected pill as part of the Visual selection, and pastes it by its source", async () => {
    mount("ab @f.md cd", true);
    await focus();
    await press("Escape");
    await keys("0 w v i w");
    expect(document.querySelector(".paseo-prompt-visual-pill[data-token-source]")).not.toBeNull();
    expect(vim?.getStatus().selection).toMatchObject({ start: 3, end: 8, head: 3 });
    await keys("y $ p");
    expect(text()).toBe("ab @f.md cd@f.md");
  });

  it("pastes from the clipboard once the read resolves", async () => {
    mount("ab");
    await focus();
    await press("Escape");
    // The engine reads the browser's clipboard itself, in `"+p`; this is the one stub.
    vi.spyOn(navigator.clipboard, "readText").mockResolvedValue("clip");
    await keys('" + p');
    await expect.poll(() => text()).toBe("abclip");
    // The next key must not read the editor's older text back as an edit.
    await keys("x");
    expect(text()).toBe("abcli");
  });

  it("drops a paste that resolves after the prompt was sent, instead of writing stale text back", async () => {
    mount("ab");
    await focus();
    await press("Escape");
    // The clipboard read is held back until the composer was cleared for the next prompt.
    let resolveRead: (value: string) => void = () => {};
    vi.spyOn(navigator.clipboard, "readText").mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    );
    await keys('" + p');
    expect(text()).toBe("ab");
    // The engine has read the clipboard; the read is what is held back.
    expect(navigator.clipboard.readText).toHaveBeenCalledTimes(1);
    act(() => {
      handle?.reset();
    });
    resolveRead("clip");
    // The paste lands in the host's buffer, whose flush is a microtask away.
    await act(async () => {
      await Promise.resolve();
    });
    expect(text()).toBe("");
    // The composer tells the vim layer about the send, as it does once the prompt is empty.
    act(() => {
      vim?.reset();
    });
    expect(vim?.getStatus().mode).toBe("insert");
    await type("next");
    expect(text()).toBe("next");
  });

  it("repeats the last change with the text typed since the cursor moved, as the file editor does", async () => {
    mount("ab");
    await focus();
    await press("Escape");
    await keys("A");
    await type("1");
    await userEvent.keyboard("{ArrowLeft}");
    await type("2");
    await press("Escape");
    expect(text()).toBe("ab21");
    // The file editor's vim mode gives `ab212` here: `.` repeats `A` with the text typed since
    // the cursor moved. (Vim itself replays the keys and gives `ab221`; this engine cannot.)
    await keys(".");
    expect(text()).toBe("ab212");
  });

  it("shows Insert mode again once the composer was cleared for the next prompt", async () => {
    mount("sent");
    await focus();
    await press("Escape");
    expect(badgeText()).toBe("NORMAL");
    // A send clears the composer through the editor and tells the vim layer, as the composer does.
    act(() => {
      handle?.reset();
      vim?.reset();
    });
    expect(badgeText()).toBe("INSERT");
    await type("next");
    expect(text()).toBe("next");
  });

  it("keeps its engine and mode when the pill tokenizer changes", async () => {
    // The composer's tokenizer is a new function whenever the command list loads or a plugin
    // adds commands. The hook must not rebuild the host for that: the mode, pending keys, marks
    // and undo grouping live in it.
    mountEditor("ab @f.md cd", true);
    await focus();
    let tokenizer: PromptTokenizer | undefined = pillTokenizer;
    const inputRef = inputRefOver(() => handle);
    const held: { controller: ComposerVimController | null } = { controller: null };
    function Host() {
      held.controller = useComposerVim(inputRef, true, tokenizer);
      return null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const hostRoot = createRoot(host);
    roots.push(hostRoot);
    act(() => hostRoot.render(<Host />));
    const before = held.controller;
    expect(before?.getStatus().mode).toBe("insert");
    // The editor now offers its keys to the hook's layer, as the composer does.
    vimForKey = () => held.controller;
    act(() => renderEditor());
    await press("Escape");
    expect(before?.getStatus().mode).toBe("normal");

    // A new tokenizer, as a loaded command list gives.
    tokenizer = (value) => pillTokenizer(value);
    act(() => hostRoot.render(<Host />));

    expect(held.controller).toBe(before);
    expect(held.controller?.getStatus().mode).toBe("normal");
  });
});
