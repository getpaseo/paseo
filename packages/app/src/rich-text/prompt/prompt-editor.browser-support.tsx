import React, { act, Suspense, use } from "react";
import { createRoot, type Root } from "react-dom/client";
import { cdp, userEvent } from "vitest/browser";
import { expect } from "vitest";
import {
  PromptEditor,
  type PromptEditorHandle,
  type PromptEditorProps,
  type PromptKeyEvent,
  type PromptSelection,
  type PromptTokenizer,
} from "@/rich-text";
import type { PromptTokenProps, PromptTokenRenderer } from "./types";

const LABEL_ONLY: PromptTokenRenderer = (token) => <span>{token.label}</span>;

// Mounts a PromptEditor for browser tests and drives it the way a user does.

function setActEnvironment(isActEnvironment: boolean): void {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: isActEnvironment });
}

setActEnvironment(true);

export const MIN_HEIGHT = 24;
export const MAX_HEIGHT = 96;
/** Undo and redo as a user presses them. */
const COMMAND_KEY = navigator.platform.includes("Mac") ? "Meta" : "Control";
export const UNDO = `{${COMMAND_KEY}>}z{/${COMMAND_KEY}}`;
export const REDO = `{${COMMAND_KEY}>}{Shift>}z{/Shift}{/${COMMAND_KEY}}`;
export const SELECT_ALL = `{${COMMAND_KEY}>}a{/${COMMAND_KEY}}`;

export const LINE_HEIGHT = 20;

export const APPEARANCE: PromptEditorProps["appearance"] = {
  fontFamily: "monospace",
  fontSize: 16,
  lineHeight: LINE_HEIGHT,
  textColor: "#111111",
  placeholderColor: "#888888",
  caretColor: "#111111",
  selectionColor: "#bbddff",
};

export interface Recorded {
  changes: string[];
  selections: PromptSelection[];
  keys: PromptKeyEvent[];
  lines: number[];
  focusEvents: string[];
}

/** Any prop, with the tokenizer and its renderer free to change one at a time between renders. */
export type EditorOptions = Partial<Omit<PromptEditorProps, "ref" | "tokenize" | "renderToken">> & {
  tokenize?: PromptTokenizer;
  renderToken?: PromptTokenRenderer;
};

export interface MountedEditor {
  handle: () => PromptEditorHandle;
  editor: () => HTMLElement;
  recorded: Recorded;
  render: (options: EditorOptions & { mountKey?: string }) => void;
  /** Hides or shows the editor the way a retained, inactive tab does: with `display: none`. */
  setHidden: (hidden: boolean) => void;
  /**
   * Freezes the screen around the editor until `shown` settles, the way a retained chat tab
   * freezes while it is in the background: React hides the editor and runs its layout effects
   * again when the screen shows.
   */
  freezeUntil: (shown: Promise<void>) => Promise<void>;
}

/** A promise the test settles when it chooses, such as content finishing loading. */
export interface Gate {
  settled: Promise<void>;
  settle: () => void;
}

export function createGate(): Gate {
  let settle = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { settled, settle };
}

/** Suspends its Suspense boundary until `loading` settles. */
function SuspendWhile({ loading }: { loading: Promise<void> | null }): null {
  if (loading) use(loading);
  return null;
}

/** What the screen shows while its content loads. */
const LOADING = <div data-loading="" />;

const cleanups: Array<() => void> = [];

/** Runs `cleanup` after the current test. */
export function onCleanup(cleanup: () => void): void {
  cleanups.push(cleanup);
}

/** Unmounts every editor the test mounted. Call it from `afterEach`. */
export function cleanUpMountedEditors(): void {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

export function mountEditor(
  initial: EditorOptions = {},
  containerStyle?: Partial<CSSStyleDeclaration>,
): MountedEditor {
  const screen = createEditorScreen(initial, containerStyle);
  screen.render({});
  return screen.mounted;
}

/**
 * Mounts the editor beside content that has not loaded yet, as a screen that opens while its data
 * is on the way: React renders the editor, suspends, and finishes the screen once `loaded` settles.
 * `act()` would start that render over once the content loads, so this mount runs on React's own
 * scheduler, which finishes the render it began, as the app does. It resolves once the screen
 * shows its loading state and the engine has had time to discard what it built for the unfinished
 * render.
 */
export async function mountEditorWhileLoading(
  loaded: Promise<void>,
  initial: EditorOptions = {},
): Promise<MountedEditor> {
  setActEnvironment(false);
  onCleanup(() => setActEnvironment(true));
  const screen = createEditorScreen(initial);
  screen.renderWhileLoading(loaded);
  await expect.poll(screen.showsLoading).toBe(true);
  await outlastEngineTeardown();
  return screen.mounted;
}

/**
 * The engine discards an editor that never mounted 1 ms after building it. The test is that the
 * editor which stays survives that discard, so it has to wait for it to happen.
 */
function outlastEngineTeardown(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

function createEditorScreen(initial: EditorOptions, containerStyle?: Partial<CSSStyleDeclaration>) {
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
  let loading: Promise<void> | null = null;
  const recorders = {
    onChangeText: (text) => recorded.changes.push(text),
    onSelectionChange: (selection) => recorded.selections.push(selection),
    onKeyPress: (event) => recorded.keys.push(event),
    onFocus: () => recorded.focusEvents.push("focus"),
    onBlur: () => recorded.focusEvents.push("blur"),
    onRenderedLinesChange: (lines) => recorded.lines.push(lines),
  } satisfies EditorOptions;

  function screen() {
    const { mountKey = "editor", tokenize, renderToken, ...props } = current;
    const tokens: PromptTokenProps = tokenize
      ? { tokenize, renderToken: renderToken ?? LABEL_ONLY }
      : { renderToken };
    return (
      <Suspense fallback={LOADING}>
        <PromptEditor
          key={mountKey}
          ref={handleRef}
          initialText=""
          resetKey="initial"
          documentKey="initial"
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
          {...tokens}
          {...props}
        />
        <SuspendWhile loading={loading} />
      </Suspense>
    );
  }

  function render(options: EditorOptions & { mountKey?: string }) {
    current = { ...current, ...options };
    act(() => root.render(screen()));
  }

  function renderWhileLoading(loaded: Promise<void>) {
    loading = loaded;
    root.render(screen());
  }

  onCleanup(() => {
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
    setHidden: (hidden) => {
      container.style.display = hidden ? "none" : "";
    },
    freezeUntil: async (shown) => {
      loading = shown;
      await act(async () => root.render(screen()));
    },
  };
  return {
    mounted,
    render,
    renderWhileLoading,
    showsLoading: () => container.querySelector("[data-loading]") !== null,
  };
}

/** Shows `text` as the IME's uncommitted composition, with the caret at its end. */
export async function composeText(text: string): Promise<void> {
  await cdp().send("Input.imeSetComposition", {
    text,
    selectionStart: text.length,
    selectionEnd: text.length,
  });
}

/** Commits the composition as `text`, as an IME does when the user accepts it. */
export async function commitComposition(text: string): Promise<void> {
  await cdp().send("Input.insertText", { text });
}

/** Abandons the composition without committing, as an IME does when the user cancels it. */
export async function cancelComposition(): Promise<void> {
  await cdp().send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
}

/** Presses Enter while composing: the browser reports it as an IME key (`Process`, key code 229). */
export async function pressEnterWhileComposing(): Promise<void> {
  await cdp().send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Process",
    code: "Enter",
    windowsVirtualKeyCode: 229,
    nativeVirtualKeyCode: 229,
  });
}

/** Releases the Enter key that confirmed a composition. */
export async function releaseEnter(): Promise<void> {
  await cdp().send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
}

/** Text the browser inserts itself, and the range it names for the edit. */
export interface BrowserInsert {
  text: string;
  over?: "everything";
}

/**
 * Dispatches the `beforeinput` a browser sends when it inserts `text` itself, as a text service or
 * autofill does. With `over: "everything"` the browser names the whole editor as the range to edit.
 */
export function insertTextAsBrowser(editor: HTMLElement, { text, over }: BrowserInsert): void {
  const targetRanges = [];
  if (over === "everything") {
    targetRanges.push(
      new StaticRange({
        startContainer: editor,
        startOffset: 0,
        endContainer: editor,
        endOffset: editor.childNodes.length,
      }),
    );
  }
  const event = new InputEvent("beforeinput", {
    inputType: "insertText",
    data: text,
    targetRanges,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    editor.dispatchEvent(event);
  });
}

/** Resolves after the browser has painted `count` more frames. */
export async function waitForFrames(count: number): Promise<void> {
  for (let frame = 0; frame < count; frame += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

export async function focusEditor(mounted: MountedEditor) {
  await userEvent.click(mounted.editor());
  await expect.poll(() => mounted.handle().isFocused()).toBe(true);
}

/** What a paste carries: plain text, and optionally HTML and files. */
export interface PasteInput {
  text: string;
  html?: string;
  files?: File[];
}

export function pasteInto(element: HTMLElement, data: PasteInput) {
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

export function ignore() {}

/** The text the editor shows, including an IME composition the handle does not report yet. */
export function shownText(element: HTMLElement): string {
  if (element instanceof HTMLTextAreaElement) return element.value;
  return element.textContent ?? "";
}

/** A draft taller than the editor, so its end is out of view until the editor scrolls to it. */
export function longDraft(): string {
  return Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n");
}

/** The caret sits at the end of `text`, on a last line the editor has scrolled into view. */
export async function expectCaretAtEndInView(mounted: MountedEditor, text: string) {
  await expect
    .poll(() => {
      const lastLine = mounted.editor().lastElementChild?.getBoundingClientRect();
      const editor = mounted.editor().getBoundingClientRect();
      const inView = (lastLine?.top ?? 0) >= editor.top && (lastLine?.bottom ?? 0) <= editor.bottom;
      const { selection } = mounted.handle().getSnapshot();
      return inView && selection.start === text.length && selection.end === text.length;
    })
    .toBe(true);
}

export function heightOf(element: HTMLElement): number {
  return Math.round(element.getBoundingClientRect().height);
}
