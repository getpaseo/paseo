// @vitest-environment jsdom
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createPasteInput } from "./paste-input-ops";

interface TextInputEvent {
  nativeEvent: {
    files?: Array<{
      uri: string;
      type: string;
      fileName: string;
      fileSize: number;
      width: number;
      height: number;
    }>;
  };
}

interface FakeTextInputProps {
  defaultValue?: string;
  onPaste?: (event: TextInputEvent) => void;
}

function createFakeTextInput() {
  let rendered = false;
  let latestOnPaste: ((event: TextInputEvent) => void) | undefined;
  let innerHandle: object | null = null;

  const TextInput = React.forwardRef<object, FakeTextInputProps>((props, ref) => {
    rendered = true;
    latestOnPaste = props.onPaste;
    React.useImperativeHandle(ref, () => {
      innerHandle = {};
      return innerHandle;
    }, []);
    return React.createElement("input", { defaultValue: props.defaultValue });
  });

  function requireRendered() {
    if (!rendered) {
      throw new Error("Expected TextInput to have rendered");
    }
  }

  return {
    TextInput,
    getInnerHandle: () => innerHandle,
    hasPasteHandler: () => {
      requireRendered();
      return latestOnPaste !== undefined;
    },
    triggerPaste: (event: TextInputEvent) => {
      requireRendered();
      if (!latestOnPaste) {
        throw new Error("Expected TextInput to have an onPaste handler");
      }
      latestOnPaste(event);
    },
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  previousActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root && container) {
    act(() => {
      root?.unmount();
    });
    container.remove();
  }
  root = null;
  container = null;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    previousActEnvironment;
});

describe("GPUI paste-input adapter", () => {
  test("forwards the underlying TextInput ref unchanged", () => {
    const fake = createFakeTextInput();
    const PasteInput = createPasteInput(React, fake.TextInput);
    const ref = createRef<object>();

    act(() => {
      root?.render(React.createElement(PasteInput, { ref, defaultValue: "hello" }));
    });

    expect(ref.current).not.toBeNull();
    expect(ref.current).toBe(fake.getInnerHandle());
  });

  test("adapts native topPaste events to onPaste(null, files)", () => {
    const fake = createFakeTextInput();
    const PasteInput = createPasteInput(React, fake.TextInput);
    const onPaste = vi.fn();
    const files = [
      {
        uri: "file:///tmp/clipboard-42-1.png",
        type: "image/png",
        fileName: "clipboard-42-1.png",
        fileSize: 1234,
        width: 320,
        height: 200,
      },
    ];

    act(() => {
      root?.render(React.createElement(PasteInput, { onPaste }));
    });

    act(() => {
      fake.triggerPaste({ nativeEvent: { files } });
    });

    expect(onPaste).toHaveBeenCalledWith(null, files);
  });

  test("passes an empty array when nativeEvent.files is absent", () => {
    const fake = createFakeTextInput();
    const PasteInput = createPasteInput(React, fake.TextInput);
    const onPaste = vi.fn();

    act(() => {
      root?.render(React.createElement(PasteInput, { onPaste }));
    });

    act(() => {
      fake.triggerPaste({ nativeEvent: {} });
    });

    expect(onPaste).toHaveBeenCalledWith(null, []);
  });

  test("does not attach a native onPaste handler when onPaste is omitted", () => {
    const fake = createFakeTextInput();
    const PasteInput = createPasteInput(React, fake.TextInput);

    act(() => {
      root?.render(React.createElement(PasteInput, { defaultValue: "plain" }));
    });

    expect(container?.querySelector("input")).not.toBeNull();
    expect(fake.hasPasteHandler()).toBe(false);
  });
});
