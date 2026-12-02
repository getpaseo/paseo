import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import { TextInput } from "react-native";
import type { EditingTextInputHandle, EditingTextInputProps } from "./types";

type WebTextInputElement = HTMLInputElement | HTMLTextAreaElement;

function replaceWithUndo(input: WebTextInputElement, previous: string, next: string): boolean {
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
  return input.value === next;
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
    const onChangeTextRef = useRef(onChangeText);
    onChangeTextRef.current = onChangeText;

    useEffect(() => {
      const input = inputRef.current as unknown as WebTextInputElement | null;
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

      input.addEventListener("compositionstart", startComposition);
      input.addEventListener("compositionend", endComposition);
      return () => {
        input.removeEventListener("compositionstart", startComposition);
        input.removeEventListener("compositionend", endComposition);
      };
    }, []);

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
          const input = inputRef.current as unknown as WebTextInputElement | null;
          const nextText = input?.value ?? textRef.current;
          textRef.current = nextText;
          return nextText;
        },
        replaceText: (nextText, selection, options) => {
          // The caller publishes this edit. Suppress the synchronous input event from the command.
          textRef.current = nextText;
          const input = inputRef.current as unknown as WebTextInputElement | null;
          if (input && typeof input.value === "string" && input.value !== nextText) {
            if (
              !options?.undoable ||
              isComposingRef.current ||
              document.activeElement !== input ||
              !replaceWithUndo(input, input.value, nextText)
            ) {
              input.value = nextText;
            }
          }
          if (selection && typeof input?.setSelectionRange === "function") {
            input.setSelectionRange(selection.start, selection.end);
          }
        },
        setSelection: (selection) => {
          const input = inputRef.current as unknown as WebTextInputElement | null;
          input?.setSelectionRange?.(selection.start, selection.end);
        },
        reset: () => {
          textRef.current = "";
          const input = inputRef.current as unknown as WebTextInputElement | null;
          if (input && "value" in input) input.value = "";
        },
        getNativeRef: () => inputRef.current,
      }),
      [],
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
