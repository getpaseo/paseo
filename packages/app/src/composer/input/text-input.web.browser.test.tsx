import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { NativeSyntheticEvent, TextInputKeyPressEventData } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { EditingTextInput as ComposerTextInput } from "@/components/ui/text-input/text-input.web";
import type { EditingTextInputHandle as ComposerTextInputHandle } from "@/components/ui/text-input";

interface MountedInput {
  root: Root;
  container: HTMLDivElement;
  textarea: HTMLTextAreaElement;
  inputRef: React.MutableRefObject<ComposerTextInputHandle | null>;
}

interface TextRecorder {
  changes: string[];
  onChangeText: (text: string) => void;
}

const mountedInputs: MountedInput[] = [];

function mountInput(
  onChangeText: (text: string) => void,
  inputRef: React.MutableRefObject<ComposerTextInputHandle | null> = React.createRef(),
): MountedInput {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      <ComposerTextInput
        ref={inputRef}
        initialValue=""
        multiline={true}
        onChangeText={onChangeText}
        testID="composer-input"
      />,
    );
  });

  const textarea = container.querySelector("textarea");
  if (!textarea) {
    throw new Error("Composer text input did not render a textarea");
  }

  const mounted = { root, container, textarea, inputRef };
  mountedInputs.push(mounted);
  return mounted;
}

function dispatchComposition(
  textarea: HTMLTextAreaElement,
  type: "compositionstart" | "compositionend",
) {
  textarea.dispatchEvent(new CompositionEvent(type, { bubbles: true }));
}

function setTextareaValue(textarea: HTMLTextAreaElement, text: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!valueSetter) {
    throw new Error("HTML textarea value setter is unavailable");
  }
  valueSetter.call(textarea, text);
}

/** Text typed outside composition: browsers report `isComposing: false`. */
function typeText(textarea: HTMLTextAreaElement, text: string): void {
  setTextareaValue(textarea, text);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
}

/** A candidate update inside composition: browsers report `isComposing: true`. */
function typeFromIme(textarea: HTMLTextAreaElement, text: string): void {
  setTextareaValue(textarea, text);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, isComposing: true }));
}

function pressKey(textarea: HTMLTextAreaElement, init: KeyboardEventInit): void {
  textarea.dispatchEvent(
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
  );
}

function ignoreTextChange(): void {}

function createTextRecorder(): TextRecorder {
  const changes: string[] = [];
  return {
    changes,
    onChangeText: (text) => changes.push(text),
  };
}

function createKeyRecorder() {
  const keys: string[] = [];
  return {
    keys,
    onKeyPress: (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
      keys.push(event.nativeEvent.key);
    },
  };
}

afterEach(() => {
  for (const mounted of mountedInputs.splice(0)) {
    act(() => mounted.root.unmount());
    mounted.container.remove();
  }
});

describe("ComposerTextInput web IME composition", () => {
  it("resets the composer text while preserving focus", () => {
    const mounted = mountInput(ignoreTextChange);
    act(() => {
      mounted.inputRef.current?.focus();
      typeText(mounted.textarea, "line one\nline two");
    });

    act(() => mounted.inputRef.current?.reset());

    expect(mounted.textarea.value).toBe("");
    expect(mounted.inputRef.current?.getText()).toBe("");
    expect(document.activeElement).toBe(mounted.textarea);
  });

  it("keeps its editing handle and selection across a rerender during composition", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);
    const handle = mounted.inputRef.current;
    act(() => {
      handle?.focus();
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "你好");
      mounted.textarea.setSelectionRange(1, 2);
      mounted.root.render(
        <ComposerTextInput
          ref={mounted.inputRef}
          initialValue="stale publication"
          multiline
          onChangeText={recorder.onChangeText}
          placeholder="updated presentation"
        />,
      );
    });
    expect(mounted.inputRef.current).toBe(handle);
    expect(handle?.getNativeRef()).toBe(mounted.textarea);
    expect([mounted.textarea.selectionStart, mounted.textarea.selectionEnd]).toEqual([1, 2]);
    expect(document.activeElement).toBe(mounted.textarea);
    expect(recorder.changes).toEqual([]);
    act(() => dispatchComposition(mounted.textarea, "compositionend"));
    expect(recorder.changes).toEqual(["你好"]);
    expect(handle?.getText()).toBe("你好");
  });

  it("keeps locally typed text when its parent rerenders with a stale value", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      typeText(mounted.textarea, "locally typed");
      mounted.root.render(
        <ComposerTextInput
          initialValue=""
          multiline={true}
          onChangeText={recorder.onChangeText}
          placeholder="rerender with stale publication"
          testID="composer-input"
        />,
      );
    });

    expect(mounted.textarea.value).toBe("locally typed");
    expect(recorder.changes).toEqual(["locally typed"]);
  });

  it("keeps the DOM-owned candidate during composition and reports the committed text", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      mounted.textarea.value = "你好";
      mounted.root.render(
        <ComposerTextInput
          initialValue=""
          multiline={true}
          onChangeText={recorder.onChangeText}
          placeholder="rerender while composing"
          testID="composer-input"
        />,
      );
    });

    expect(mounted.textarea.value).toBe("你好");

    act(() => {
      dispatchComposition(mounted.textarea, "compositionend");
    });

    expect(recorder.changes).toEqual(["你好"]);
  });

  it("keeps the latest candidate across consecutive compositions", () => {
    const mounted = mountInput(ignoreTextChange);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      mounted.textarea.value = "你";
      dispatchComposition(mounted.textarea, "compositionend");
      dispatchComposition(mounted.textarea, "compositionstart");
      mounted.textarea.value = "你好";
      mounted.root.render(
        <ComposerTextInput
          initialValue="你"
          multiline={true}
          onChangeText={ignoreTextChange}
          placeholder="second composition"
          testID="composer-input"
        />,
      );
    });

    expect(mounted.textarea.value).toBe("你好");
  });

  it("defers Korean IME input events until composition commits", () => {
    const changes: string[] = [];
    const mounted = mountInput((text) => changes.push(text));

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "ㅎ");
      typeFromIme(mounted.textarea, "하");
      typeFromIme(mounted.textarea, "한");
    });

    expect(changes).toEqual([]);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionend");
    });

    expect(changes).toEqual(["한"]);
  });

  it("reads the live DOM value for send-path text extraction during composition", () => {
    const inputRef = React.createRef<ComposerTextInputHandle>();
    const mounted = mountInput(ignoreTextChange, inputRef);
    let queuedText = "";

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "old한");
      queuedText = mounted.inputRef.current?.getText() ?? "";
    });

    expect(queuedText).toBe("old한");
    expect(mounted.textarea.value).toBe("old한");

    act(() => {
      mounted.inputRef.current?.replaceText("");
    });

    expect(mounted.textarea.value).toBe("");
  });
  it("reports key presses to its owner only outside IME composition", () => {
    const { keys, onKeyPress } = createKeyRecorder();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(<ComposerTextInput initialValue="" onKeyPress={onKeyPress} testID="key-input" />);
    });
    const input = container.querySelector("input");
    if (!input) throw new Error("Text input did not render an input");

    act(() => {
      input.focus();
      pressKey(input as unknown as HTMLTextAreaElement, { key: "Escape", isComposing: true });
      // WebKit confirms and cancels IME candidates with isComposing false and keyCode 229.
      pressKey(input as unknown as HTMLTextAreaElement, { key: "Enter", keyCode: 229 });
      pressKey(input as unknown as HTMLTextAreaElement, { key: "Escape", keyCode: 229 });
      pressKey(input as unknown as HTMLTextAreaElement, { key: "Process" });
      pressKey(input as unknown as HTMLTextAreaElement, { key: "Escape" });
    });

    expect(keys).toEqual(["Escape"]);
    act(() => root.unmount());
    container.remove();
  });

  it("publishes again after a programmatic replacement ends an unfinished composition", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "ㅎ");
      mounted.inputRef.current?.replaceText("");
      typeText(mounted.textarea, "next");
    });

    expect(recorder.changes).toEqual(["next"]);
  });

  it("publishes again after reset ends an unfinished composition", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "か");
      mounted.inputRef.current?.reset();
      typeText(mounted.textarea, "next");
    });

    expect(recorder.changes).toEqual(["next"]);
  });

  it("publishes the candidate when blur ends a composition that never reported its end", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      mounted.inputRef.current?.focus();
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "한");
      mounted.inputRef.current?.blur();
    });

    expect(recorder.changes).toEqual(["한"]);

    act(() => typeText(mounted.textarea, "한글"));

    expect(recorder.changes).toEqual(["한", "한글"]);
  });

  it("recovers when the browser reports a non-composing input without a composition end", () => {
    const recorder = createTextRecorder();
    const mounted = mountInput(recorder.onChangeText);

    act(() => {
      dispatchComposition(mounted.textarea, "compositionstart");
      typeFromIme(mounted.textarea, "に");
      typeText(mounted.textarea, "日本");
    });

    expect(recorder.changes).toEqual(["日本"]);
  });
});
