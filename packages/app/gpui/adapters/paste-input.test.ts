// @vitest-environment jsdom
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { normalizeNativePastedImages } from "../../src/composer/native-pasted-image";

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

interface FakeTextInputHandle {
  focus: () => void;
  blur: () => void;
  clear: () => void;
  isFocused: () => boolean;
  setSelection: (start: number, end: number) => void;
  setNativeProps: (props: Record<string, unknown>) => void;
}

const captured = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
  handle: null as FakeTextInputHandle | null,
}));

vi.mock("react-native", async () => {
  const ReactModule = await import("react");
  function createFakeHandle(): FakeTextInputHandle {
    const handle: FakeTextInputHandle = {
      focus: vi.fn(),
      blur: vi.fn(),
      clear: vi.fn(),
      isFocused: vi.fn(() => true),
      setSelection: vi.fn(),
      setNativeProps: vi.fn(),
    };
    captured.handle = handle;
    return handle;
  }
  const TextInput = ReactModule.forwardRef<FakeTextInputHandle, Record<string, unknown>>(
    (props, ref) => {
      captured.props = props;
      ReactModule.useImperativeHandle(ref, createFakeHandle, []);
      return ReactModule.createElement("input", {
        "data-testid": props.testID,
        defaultValue: props.defaultValue,
      });
    },
  );
  return { TextInput };
});

import PasteInput from "./paste-input";

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let previousActEnvironment: boolean | undefined;

beforeEach(() => {
  previousActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  captured.props = null;
  captured.handle = null;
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
    const ref = createRef<FakeTextInputHandle>();

    act(() => {
      root?.render(React.createElement(PasteInput, { ref, defaultValue: "hello" }));
    });

    expect(ref.current).not.toBeNull();
    expect(ref.current).toBe(captured.handle);
    ref.current?.focus();
    ref.current?.blur();
    ref.current?.clear();
    expect(ref.current?.isFocused()).toBe(true);
    ref.current?.setSelection(1, 3);
    ref.current?.setNativeProps({ text: "world" });
    expect(captured.handle?.focus).toHaveBeenCalledOnce();
    expect(captured.handle?.blur).toHaveBeenCalledOnce();
    expect(captured.handle?.clear).toHaveBeenCalledOnce();
    expect(captured.handle?.isFocused).toHaveBeenCalledOnce();
    expect(captured.handle?.setSelection).toHaveBeenCalledWith(1, 3);
    expect(captured.handle?.setNativeProps).toHaveBeenCalledWith({ text: "world" });
  });

  test("adapts native topPaste events to onPaste(null, files) for normalizeNativePastedImages", () => {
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

    const nativeOnPaste = captured.props?.onPaste as ((event: TextInputEvent) => void) | undefined;
    expect(typeof nativeOnPaste).toBe("function");

    act(() => {
      nativeOnPaste?.({ nativeEvent: { files } });
    });

    expect(onPaste).toHaveBeenCalledWith(null, files);
    const [, receivedFiles] = onPaste.mock.calls[0]!;
    expect(normalizeNativePastedImages(receivedFiles)).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///tmp/clipboard-42-1.png" },
        mimeType: "image/png",
        fileName: "clipboard-42-1.png",
      },
    ]);
  });

  test("passes an empty array when nativeEvent.files is absent", () => {
    const onPaste = vi.fn();

    act(() => {
      root?.render(React.createElement(PasteInput, { onPaste }));
    });

    const nativeOnPaste = captured.props?.onPaste as ((event: TextInputEvent) => void) | undefined;
    act(() => {
      nativeOnPaste?.({ nativeEvent: {} });
    });

    expect(onPaste).toHaveBeenCalledWith(null, []);
  });

  test("does not attach a native onPaste handler when onPaste is omitted", () => {
    act(() => {
      root?.render(React.createElement(PasteInput, { defaultValue: "plain" }));
    });

    expect(captured.props?.onPaste).toBeUndefined();
  });
});
