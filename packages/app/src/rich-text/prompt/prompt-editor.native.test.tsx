// @vitest-environment jsdom
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptEditorHandle } from "./types";

/** The props of each native input that reached the screen, oldest first. */
const mountedInputs = vi.hoisted(() => [] as { onChangeText(text: string): void }[]);

// The unit project resolves web files first. These are the native editor and its native input.
const { PromptEditor } =
  await vi.importActual<typeof import("./prompt-editor")>("./prompt-editor.tsx");

vi.mock("@/components/ui/text-input", () => import("@/components/ui/text-input/text-input.native"));

vi.mock("@gorhom/bottom-sheet", () => ({ BottomSheetTextInput: () => null }));

vi.mock("@mattermost/react-native-paste-input", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef<HTMLInputElement, Record<string, unknown>>((props, ref) => {
      const [atMount] = ReactModule.useState(props);
      ReactModule.useLayoutEffect(() => {
        mountedInputs.push(atMount as unknown as (typeof mountedInputs)[number]);
      }, [atMount]);
      return ReactModule.createElement("input", { ref, defaultValue: props.defaultValue });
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
  mountedInputs.length = 0;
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

function show(documentKey: string, resetKey: string, initialText: string) {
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
        fullscreen={false}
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

describe("native prompt editor", () => {
  it("shows another document in a fresh input, deaf to the last one", () => {
    show("a:0", "a:0", "from a");
    const first = input();

    show("b:0", "b:0", "from b");
    act(() => mountedInputs[0].onChangeText("typed into a, reported late"));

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
});
