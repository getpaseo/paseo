// @vitest-environment jsdom
import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TextStyle } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BottomSheetScope } from "@/components/ui/bottom-sheet-scope";
import { EditingTextInput } from "./text-input.native";
import type { EditingTextInputHandle } from "./types";

const bottomSheetTextInputRender = vi.hoisted(() => vi.fn());
const pasteInputRender = vi.hoisted(() => vi.fn());
const platform = vi.hoisted(() => ({ OS: "ios", fontScale: 1 }));

vi.mock("react-native", async () => {
  const actual = await vi.importActual<typeof import("react-native")>("react-native");
  return {
    ...actual,
    Platform: {
      ...actual.Platform,
      get OS() {
        return platform.OS;
      },
    },
    useWindowDimensions: () => ({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: platform.fontScale,
    }),
  };
});

vi.mock("@gorhom/bottom-sheet", async () => {
  const ReactModule = await import("react");
  return {
    BottomSheetTextInput: ReactModule.forwardRef<HTMLInputElement, Record<string, unknown>>(
      (props, ref) => {
        bottomSheetTextInputRender(props);
        return ReactModule.createElement("input", {
          ...props,
          ref,
          "data-bottom-sheet-input": true,
        });
      },
    ),
  };
});

vi.mock("@mattermost/react-native-paste-input", async () => {
  const ReactModule = await import("react");
  return {
    default: ReactModule.forwardRef<HTMLInputElement, Record<string, unknown>>((props, ref) => {
      pasteInputRender(props);
      return ReactModule.createElement("input", { ...props, ref });
    }),
  };
});

/** Carries out `setTextAndSelection` on a DOM input, as iOS does on its text view. */
function dispatchCommand(
  this: HTMLInputElement | HTMLTextAreaElement,
  name: string,
  args: unknown[],
) {
  if (name !== "setTextAndSelection") throw new Error(`Unexpected native command ${name}`);
  const [, text, start, end] = args as [number, string | null, number, number];
  if (text !== null) this.value = text;
  if (start >= 0 && end >= 0) this.setSelectionRange(start, end);
}

const inputPrototypes = [HTMLInputElement.prototype, HTMLTextAreaElement.prototype];

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  for (const prototype of inputPrototypes) Object.assign(prototype, { dispatchCommand });
  bottomSheetTextInputRender.mockClear();
  pasteInputRender.mockClear();
  platform.OS = "ios";
  platform.fontScale = 1;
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
  for (const prototype of inputPrototypes) Reflect.deleteProperty(prototype, "dispatchCommand");
});

function noop() {}

function createHandleRecorder() {
  const handleRef = createRef<EditingTextInputHandle>();
  const received: (EditingTextInputHandle | null)[] = [];
  function assignHandle(handle: EditingTextInputHandle | null) {
    received.push(handle);
    handleRef.current = handle;
  }
  return { handleRef, received, assignHandle };
}

const attachNoContentDrag = () => () => {};

describe("EditingTextInputNative", () => {
  it("uses the bottom-sheet input only inside a bottom sheet", () => {
    act(() => {
      root?.render(
        <>
          <EditingTextInput testID="outside" />
          <BottomSheetScope attachContentDrag={attachNoContentDrag}>
            <EditingTextInput testID="inside" />
          </BottomSheetScope>
        </>,
      );
    });

    expect(
      container?.querySelector('[data-testid="outside"]')?.getAttribute("data-bottom-sheet-input"),
    ).toBeNull();
    expect(bottomSheetTextInputRender).toHaveBeenCalledOnce();
    expect(bottomSheetTextInputRender.mock.calls[0]?.[0]).toMatchObject({ testID: "inside" });
  });

  it("keeps its editing handle and selection when native editing rerenders the leaf", () => {
    const { handleRef, received, assignHandle } = createHandleRecorder();
    act(() =>
      root?.render(<EditingTextInput ref={assignHandle} initialValue="initial" multiline />),
    );
    const input = container?.querySelector("textarea");
    if (!input) throw new Error("Expected native editing surface");
    const handle = handleRef.current;
    act(() => {
      handle?.focus();
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (!setValue) throw new Error("Expected input value setter");
      setValue.call(input, "native edit");
      input.setSelectionRange(2, 5);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, data: "native edit" }));
    });
    expect(handleRef.current).toBe(handle);
    expect(received).toEqual([handle]);
    expect(handle?.getText()).toBe("native edit");
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
    expect(document.activeElement).toBe(input);
    act(() => root?.unmount());
    root = null;
    expect(received).toEqual([handle, null]);
  });

  it("empties the input when replaceText receives an empty string", () => {
    const handleRef = createRef<EditingTextInputHandle>();

    act(() => {
      root?.render(<EditingTextInput ref={handleRef} initialValue="initial" onChangeText={noop} />);
    });

    expect(handleRef.current?.getText()).toBe("initial");

    act(() => {
      handleRef.current?.replaceText("");
    });

    expect(handleRef.current?.getText()).toBe("");
    expect(container?.querySelector("input")?.value).toBe("");
  });

  it("replaces the native input when resetting the editor", () => {
    const handleRef = createRef<EditingTextInputHandle>();

    act(() => {
      root?.render(
        <EditingTextInput
          ref={handleRef}
          initialValue="line one\nline two\nline three"
          onChangeText={noop}
        />,
      );
    });
    const grownInput = container?.querySelector("input");
    const handle = handleRef.current;

    act(() => {
      handleRef.current?.reset();
    });

    expect(container?.querySelector("input")).not.toBe(grownInput);
    expect(handleRef.current).toBe(handle);
  });

  it("restores focus after replacing a reset native input", () => {
    const handleRef = createRef<EditingTextInputHandle>();

    act(() => {
      root?.render(<EditingTextInput ref={handleRef} initialValue="message" />);
    });
    const originalInput = container?.querySelector("input");
    if (!originalInput) throw new Error("Expected native input");
    Object.assign(originalInput, { isFocused: () => true });
    originalInput.focus();

    act(() => {
      handleRef.current?.reset();
    });

    expect(document.activeElement).toBe(container?.querySelector("input"));
  });

  it("focuses the replacement input when focus is requested before an editor reset remounts", () => {
    const handleRef = createRef<EditingTextInputHandle>();

    act(() => {
      root?.render(<EditingTextInput ref={handleRef} initialValue="stale" />);
    });
    const originalInput = container?.querySelector("input");
    if (!originalInput) throw new Error("Expected native input");
    const originalFocus = vi.spyOn(originalInput, "focus");

    act(() => {
      handleRef.current?.reset();
      handleRef.current?.focus();
    });

    const replacementInput = container?.querySelector("input");
    expect(replacementInput).not.toBe(originalInput);
    expect(originalFocus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(replacementInput);
  });

  it("drops a pending focus restore when blur is requested before an editor reset remounts", () => {
    const handleRef = createRef<EditingTextInputHandle>();

    act(() => {
      root?.render(<EditingTextInput ref={handleRef} initialValue="stale" />);
    });
    const originalInput = container?.querySelector("input");
    if (!originalInput) throw new Error("Expected native input");
    Object.assign(originalInput, { isFocused: () => true });
    originalInput.focus();

    act(() => {
      handleRef.current?.reset();
      handleRef.current?.blur();
    });

    expect(document.activeElement).not.toBe(container?.querySelector("input"));
  });

  it.each(["default", "bottom-sheet"] as const)(
    "shows replaced text and its selection in the %s input",
    (variant) => {
      const handleRef = createRef<EditingTextInputHandle>();
      act(() => {
        root?.render(<EditingTextInput ref={handleRef} variant={variant} initialValue="hello" />);
      });
      const input = container?.querySelector("input");
      expect(input?.value).toBe("hello");

      act(() => {
        handleRef.current?.replaceText("brave world", { start: 6, end: 11 });
      });

      expect(handleRef.current?.getText()).toBe("brave world");
      expect(input?.value).toBe("brave world");
      expect([input?.selectionStart, input?.selectionEnd]).toEqual([6, 11]);
    },
  );

  function typeIntoPasteInput(text: string) {
    const latestProps = pasteInputRender.mock.calls.at(-1)?.[0] as
      | { onChangeText?: (text: string) => void }
      | undefined;
    act(() => {
      latestProps?.onChangeText?.(text);
    });
  }

  it("does not send typed text back to the iOS input while the user types", () => {
    const handleRef = createRef<EditingTextInputHandle>();
    const onChangeText = vi.fn();
    act(() => {
      root?.render(
        <EditingTextInput
          ref={handleRef}
          initialValue="あいう"
          onChangeText={onChangeText}
          onPasteImages={noop}
        />,
      );
    });

    typeIntoPasteInput("あかいう");

    expect(onChangeText).toHaveBeenCalledWith("あかいう");
    expect(handleRef.current?.getText()).toBe("あかいう");
    // A new `text` prop makes iOS reassign the native string, cancelling IME composition.
    expect(pasteInputRender.mock.calls.at(-1)?.[0]).toMatchObject({ defaultValue: "あいう" });
  });

  it("gives iOS the typed text only when the text is drawn differently", () => {
    const renderInput = (style: TextStyle) =>
      act(() =>
        root?.render(<EditingTextInput initialValue="start" onPasteImages={noop} style={style} />),
      );
    const nativeText = () => pasteInputRender.mock.calls.at(-1)?.[0].defaultValue;

    renderInput({ fontSize: 16, maxHeight: 100, paddingRight: 0 });
    typeIntoPasteInput("typed");
    // The composer changes these while the user types, as the input grows.
    renderInput({ fontSize: 16, maxHeight: 200, paddingRight: 24 });
    expect(nativeText()).toBe("start");

    renderInput({ fontSize: 18, maxHeight: 200, paddingRight: 24 });
    expect(nativeText()).toBe("typed");

    typeIntoPasteInput("typed more");
    platform.fontScale = 1.5;
    renderInput({ fontSize: 18, maxHeight: 200, paddingRight: 24 });
    expect(nativeText()).toBe("typed more");
  });

  it("re-renders the Android input with the typed text so Fabric re-measures it", () => {
    platform.OS = "android";
    act(() => {
      root?.render(
        <EditingTextInput initialValue="hello" onChangeText={noop} onPasteImages={noop} />,
      );
    });

    typeIntoPasteInput("hell");

    expect(pasteInputRender.mock.calls.at(-1)?.[0]).toMatchObject({ defaultValue: "hell" });
  });
});
