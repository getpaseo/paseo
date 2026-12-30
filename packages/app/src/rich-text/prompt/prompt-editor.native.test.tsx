// @vitest-environment jsdom
import React, { act, createRef, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TextInputProps } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptEditorHandle } from "./types";

/** Edits the native side has reported and JavaScript has yet to handle. */
const queuedEdits = vi.hoisted(
  () => [] as { report: ((text: string) => void) | undefined; text: string }[],
);

// The unit project resolves web files first. These are the native editor and its native input.
const { PromptEditor } =
  await vi.importActual<typeof import("./prompt-editor")>("./prompt-editor.tsx");

vi.mock("@/components/ui/text-input", () => import("@/components/ui/text-input/text-input.native"));

vi.mock("@gorhom/bottom-sheet", () => ({ BottomSheetTextInput: () => null }));

// A native text view reports an edit to the listener it had then, even if it is gone on delivery.
vi.mock("@mattermost/react-native-paste-input", async () => {
  const { forwardRef, useCallback } = await import("react");
  type NativeInputProps = Pick<TextInputProps, "defaultValue" | "onChangeText" | "onFocus">;
  return {
    default: forwardRef<HTMLInputElement, NativeInputProps>(function NativeInput(props, ref) {
      const { onChangeText, onFocus } = props;
      const report = useCallback(
        (event: FormEvent<HTMLInputElement>) => {
          const text = event.currentTarget.value;
          queuedEdits.push({ report: onChangeText, text });
        },
        [onChangeText],
      );
      const handleFocus = useCallback(() => {
        onFocus?.({} as Parameters<NonNullable<TextInputProps["onFocus"]>>[0]);
      }, [onFocus]);
      return (
        <input ref={ref} defaultValue={props.defaultValue} onInput={report} onFocus={handleFocus} />
      );
    }),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const APPEARANCE = {
  textColor: "#000",
  placeholderColor: "#888",
  fontFamily: "sans-serif",
  fontSize: 14,
  lineHeight: 20,
  caretColor: "#000",
  selectionColor: "#ccc",
};

let container: HTMLDivElement;
let root: Root;
let changes: string[];
const handle = createRef<PromptEditorHandle>();

beforeEach(() => {
  queuedEdits.length = 0;
  changes = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function noop() {}
function keepPaste() {
  return null;
}
function recordChange(text: string) {
  changes.push(text);
}

function show(documentKey: string, resetKey: string, initialText: string, fullscreen = false) {
  act(() => {
    root.render(
      <PromptEditor
        ref={handle}
        documentKey={documentKey}
        resetKey={resetKey}
        initialText={initialText}
        placeholder="Message"
        accessibilityLabel="Message"
        editable
        autoFocus={false}
        minHeight={20}
        maxHeight={200}
        fullscreen={fullscreen}
        appearance={APPEARANCE}
        trailingInset={0}
        reserveEnter={false}
        onChangeText={recordChange}
        onSelectionChange={noop}
        onPaste={keepPaste}
        onFocus={noop}
        onBlur={noop}
      />,
    );
  });
}

function input(): HTMLInputElement {
  return container.querySelector("input")!;
}

function type(text: string) {
  act(() => {
    input().value = text;
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function deliverQueuedEdits() {
  act(() => {
    for (const edit of queuedEdits.splice(0)) edit.report?.(edit.text);
  });
}

describe("native prompt editor", () => {
  it("shows another document in a fresh input, deaf to the last one", () => {
    show("a:0", "a:0", "from a");
    const first = input();
    type("typed into a, reported late");

    show("b:0", "b:0", "from b");
    deliverQueuedEdits();

    expect(input()).not.toBe(first);
    expect(input().value).toBe("from b");
    expect(handle.current?.getText()).toBe("from b");
    expect(changes).toEqual([]);
  });

  it("keeps the input, and with it the keyboard, while one document reloads", () => {
    show("a:0", "a:0", "");
    const first = input();

    show("a:0", "a:1", "stored draft");

    expect(input()).toBe(first);
    expect(handle.current?.getText()).toBe("stored draft");
  });

  it("resets the native input only when reloading a non-empty document to empty", () => {
    // Hydrating an already-empty draft keeps the native input mounted.
    show("a:0", "a:0", "");
    const emptyInput = input();
    show("a:0", "a:1", "");
    expect(input()).toBe(emptyInput);

    // Reloading non-empty text to empty swaps the native input to drop cached multiline height.
    show("b:0", "b:0", "line 1\nline 2");
    const multilineInput = input();
    show("b:0", "b:1", "");
    expect(input()).not.toBe(multilineInput);
    expect(input().value).toBe("");
    expect(handle.current?.getText()).toBe("");
  });

  it("reuses the input across pristine empty-to-empty switches with unchanged fullscreen", () => {
    show("a:0", "a:0", "");
    const first = input();

    show("b:0", "b:0", "");
    expect(input()).toBe(first);
    expect(handle.current?.getText()).toBe("");

    // Switching back to a non-empty draft still mounts a fresh input.
    show("c:0", "c:0", "from c");
    expect(input()).not.toBe(first);
    expect(input().value).toBe("from c");
  });

  it("remounts on empty-to-empty switch after typing, hydrating, or toggling fullscreen", () => {
    // 1. Pristine empty a -> empty b (reused), type in b, switch back to original documentKey a (must remount).
    show("a:0", "a:0", "");
    const reused = input();
    show("b:0", "b:0", "");
    expect(input()).toBe(reused);

    type("typed in b");
    deliverQueuedEdits();
    type("");
    deliverQueuedEdits();

    show("a:0", "a:0", "");
    const freshAfterEdit = input();
    expect(freshAfterEdit).not.toBe(reused);
    expect(handle.current?.getText()).toBe("");

    // 2. Switching empty -> empty with fullscreen change remounts.
    show("b:0", "b:0", "", true);
    expect(input()).not.toBe(freshAfterEdit);
  });

  it("remounts and drops a delayed first keystroke after focusing an empty draft and switching to another empty draft", () => {
    show("a:0", "a:0", "");
    const first = input();
    act(() => {
      first.focus();
    });
    // Native queues the first keystroke while JS switches to empty draft b before delivery.
    type("late first keystroke in a");

    show("b:0", "b:0", "");
    deliverQueuedEdits();

    expect(input()).not.toBe(first);
    expect(input().value).toBe("");
    expect(handle.current?.getText()).toBe("");
    expect(changes).toEqual([]);
  });
});
