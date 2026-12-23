import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import { TextInput } from "react-native";
import type { EditingTextInputHandle, EditingTextInputProps } from "./types";

type WebTextInputElement = HTMLInputElement | HTMLTextAreaElement;

interface UndoableEdit {
  /** The value Undo restores. */
  previousValue: string;
  /** The range Undo re-selects: the text the edit replaced. Its end is where the caret belongs. */
  replacedStart: number;
  caret: number;
}

function replaceWithUndo(
  input: WebTextInputElement,
  previous: string,
  next: string,
): UndoableEdit | null {
  let start = 0;
  let previousEnd = previous.length;
  let nextEnd = next.length;
  while (start < previousEnd && start < nextEnd && previous[start] === next[start]) {
    start++;
  }
  while (
    previousEnd > start &&
    nextEnd > start &&
    previous[previousEnd - 1] === next[nextEnd - 1]
  ) {
    previousEnd--;
    nextEnd--;
  }

  // A DOM value assignment clears undo history. Use the same native edit as a paste.
  input.setSelectionRange(start, previousEnd);
  input.ownerDocument.execCommand(
    start === nextEnd ? "delete" : "insertText",
    false,
    next.slice(start, nextEnd),
  );
  return input.value === next
    ? { previousValue: previous, replacedStart: start, caret: previousEnd }
    : null;
}

export const EditingTextInput = forwardRef<EditingTextInputHandle, EditingTextInputProps>(
  function EditingTextInputWeb(allProps, ref) {
    const {
      initialValue = "",
      onChangeText,
      onPasteImages: _,
      onPasteError: __,
      variant: ___,
      value: ____,
      defaultValue: _____,
      ...props
    } = allProps as EditingTextInputProps & { value?: unknown; defaultValue?: unknown };
    const inputRef = useRef<TextInput | null>(null);
    const initialTextRef = useRef(initialValue);
    const textRef = useRef(initialTextRef.current);
    const isComposingRef = useRef(false);
    // Chromium keeps every undoable edit in its history, so keep a caret for each.
    const undoableEditsRef = useRef<UndoableEdit[]>([]);
    const onChangeTextRef = useRef(onChangeText);
    onChangeTextRef.current = onChangeText;

    // The element behind the React Native ref; react-native-web hands back the DOM node.
    const domInput = useCallback(
      () => inputRef.current as unknown as WebTextInputElement | null,
      [],
    );

    useEffect(() => {
      const input = domInput();
      if (!input) return;

      const startComposition = () => {
        isComposingRef.current = true;
      };
      const endComposition = () => {
        isComposingRef.current = false;
        const nextText = input.value ?? "";
        if (nextText === textRef.current) return;
        textRef.current = nextText;
        onChangeTextRef.current?.(nextText);
      };

      // Undo selects the text the edit replaced. Put the caret at its end so typing continues it.
      const restoreCaretAfterUndo = (event: Event) => {
        if (!(event instanceof InputEvent) || event.inputType !== "historyUndo") return;
        // Undoing one of our edits re-selects exactly the text it replaced; any other Undo differs.
        const edit = undoableEditsRef.current.findLast(
          (e) =>
            e.previousValue === input.value &&
            e.replacedStart === input.selectionStart &&
            e.caret === input.selectionEnd,
        );
        if (edit) input.setSelectionRange(edit.caret, edit.caret);
      };

      input.addEventListener("compositionstart", startComposition);
      input.addEventListener("compositionend", endComposition);
      input.addEventListener("input", restoreCaretAfterUndo);
      return () => {
        input.removeEventListener("compositionstart", startComposition);
        input.removeEventListener("compositionend", endComposition);
        input.removeEventListener("input", restoreCaretAfterUndo);
      };
    }, [domInput]);

    const handleChangeText = useCallback((nextText: string) => {
      if (isComposingRef.current || nextText === textRef.current) return;
      textRef.current = nextText;
      onChangeTextRef.current?.(nextText);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => inputRef.current?.focus(),
        blur: () => inputRef.current?.blur(),
        isFocused: () => document.activeElement === inputRef.current,
        getText: () => {
          const nextText = domInput()?.value ?? textRef.current;
          textRef.current = nextText;
          return nextText;
        },
        replaceText: (nextText, selection, options) => {
          // The caller publishes this edit. Suppress the synchronous input event from the command.
          textRef.current = nextText;
          const input = domInput();
          if (input && input.value !== nextText) {
            const canEditNatively =
              options?.undoable === true &&
              !isComposingRef.current &&
              document.activeElement === input;
            const edit = canEditNatively ? replaceWithUndo(input, input.value, nextText) : null;
            if (edit) {
              undoableEditsRef.current.push(edit);
            } else {
              // A DOM value assignment clears the undo history.
              input.value = nextText;
              undoableEditsRef.current = [];
            }
          }
          if (selection) input?.setSelectionRange(selection.start, selection.end);
        },
        setSelection: (selection) => {
          domInput()?.setSelectionRange(selection.start, selection.end);
        },
        reset: (nextText = "") => {
          textRef.current = nextText;
          const input = domInput();
          if (input) input.value = nextText;
          undoableEditsRef.current = [];
        },
        getNativeRef: () => inputRef.current,
      }),
      [domInput],
    );

    return (
      <TextInput
        {...props}
        ref={inputRef}
        defaultValue={initialTextRef.current}
        onChangeText={handleChangeText}
      />
    );
  },
);
