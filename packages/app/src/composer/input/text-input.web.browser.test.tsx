import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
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

function typeFromIme(textarea: HTMLTextAreaElement, text: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!valueSetter) {
    throw new Error("HTML textarea value setter is unavailable");
  }
  valueSetter.call(textarea, text);
  textarea.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
}

function ignoreTextChange(): void {}

function createTextRecorder(): TextRecorder {
  const changes: string[] = [];
  return {
    changes,
    onChangeText: (text) => changes.push(text),
  };
}

afterEach(() => {
  for (const mounted of mountedInputs.splice(0)) {
    act(() => mounted.root.unmount());
    mounted.container.remove();
  }
});

it("undoes and redoes a programmatic edit in the focused composer", () => {
  const recorder = createTextRecorder();
  const { inputRef, textarea } = mountInput(recorder.onChangeText);
  const input = inputRef.current!;
  const query = "Review @README";
  const mention = 'Review "README.md" ';
  act(() => {
    input.focus();
    document.execCommand("insertText", false, query);
  });
  expect(textarea.value).toBe(query);

  act(() =>
    input.replaceText(mention, { start: mention.length, end: mention.length }, { undoable: true }),
  );
  expect(textarea.value).toBe(mention);
  expect(textarea.selectionStart).toBe(mention.length);
  expect(recorder.changes).toEqual([query]);

  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe(query);
  expect(textarea.selectionStart).toBe(query.length);
  expect(textarea.selectionEnd).toBe(query.length);
  expect(recorder.changes).toEqual([query, query]);

  act(() => {
    document.execCommand("redo");
  });
  expect(textarea.value).toBe(mention);
  expect(recorder.changes).toEqual([query, query, mention]);

  act(() => {
    document.execCommand("undo");
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("");
});

it("puts the caret after each restored query when two completions are undone", () => {
  const { inputRef, textarea } = mountInput(createTextRecorder().onChangeText);
  const input = inputRef.current!;
  act(() => {
    input.focus();
    document.execCommand("insertText", false, "A @one");
  });
  act(() => input.replaceText('A "one.md"', undefined, { undoable: true }));
  act(() => {
    document.execCommand("insertText", false, " B @two");
  });
  act(() => input.replaceText('A "one.md" B "two.md"', undefined, { undoable: true }));

  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe('A "one.md" B @two');
  expect(textarea.selectionStart).toBe(textarea.value.length);

  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("A @one");
  expect(textarea.selectionStart).toBe(textarea.selectionEnd);
  expect(textarea.selectionEnd).toBe("A @one".length);
});

it("forgets picked suggestions once the editor resets", () => {
  const { inputRef, textarea } = mountInput(createTextRecorder().onChangeText);
  const input = inputRef.current!;
  act(() => {
    input.focus();
    document.execCommand("insertText", false, "Review @README");
  });
  act(() => input.replaceText('Review "README.md"', undefined, { undoable: true }));
  act(() => input.reset());
  act(() => {
    document.execCommand("insertText", false, "Review @README");
  });
  // Typing over the same range an old pick replaced, then undoing, re-selects that range.
  act(() => {
    textarea.setSelectionRange(7, 14);
    document.execCommand("insertText", false, "x");
  });
  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("Review @README");
  expect(textarea.selectionStart).toBe(7);
  expect(textarea.selectionEnd).toBe(14);
});

it("keeps the user's selection when Undo reverts ordinary typing", () => {
  const { inputRef, textarea } = mountInput(createTextRecorder().onChangeText);
  const input = inputRef.current!;
  act(() => {
    input.focus();
    document.execCommand("insertText", false, "Review @README");
  });
  act(() => input.replaceText('Review "README.md"', undefined, { undoable: true }));
  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("Review @README");
  act(() => {
    textarea.setSelectionRange(0, 6);
    document.execCommand("insertText", false, "x");
  });
  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("Review @README");
  expect(textarea.selectionStart).toBe(0);
  expect(textarea.selectionEnd).toBe(6);
});

it("keeps an edit that is not undoable out of the native undo history", () => {
  const recorder = createTextRecorder();
  const { inputRef, textarea } = mountInput(recorder.onChangeText);
  const input = inputRef.current!;
  act(() => {
    input.focus();
    document.execCommand("insertText", false, "typed");
  });

  act(() => input.replaceText("recalled message"));
  expect(textarea.value).toBe("recalled message");

  act(() => {
    document.execCommand("undo");
  });
  expect(textarea.value).toBe("recalled message");
});

describe("ComposerTextInput web IME composition", () => {
  it("resets the composer text while preserving focus", () => {
    const mounted = mountInput(ignoreTextChange);
    act(() => {
      mounted.inputRef.current?.focus();
      typeFromIme(mounted.textarea, "line one\nline two");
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
      typeFromIme(mounted.textarea, "locally typed");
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
});
