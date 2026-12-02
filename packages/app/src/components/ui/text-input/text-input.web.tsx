import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import {
  TextInput,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import type { EditingTextInputHandle, EditingTextInputProps } from "./types";

type WebTextInputEvent = "compositionstart" | "compositionend" | "input" | "blur";

interface WebTextInputElement extends TextInput {
  value?: string;
  setSelectionRange?: (start: number, end: number) => void;
  addEventListener(type: WebTextInputEvent, listener: EventListener): void;
  removeEventListener(type: WebTextInputEvent, listener: EventListener): void;
}

export const EditingTextInput = forwardRef<EditingTextInputHandle, EditingTextInputProps>(
  function EditingTextInputWeb(allProps, ref) {
    const {
      initialValue = "",
      onChangeText,
      onKeyPress,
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
    const onKeyPressRef = useRef(onKeyPress);
    onKeyPressRef.current = onKeyPress;

    // Publication waits for the IME to commit, so a candidate is never replayed into the
    // field. Every way a composition can end clears the flag: compositionend, blur, a
    // programmatic replacement, and an input the browser reports as not composing. A browser
    // or IME that drops compositionend would otherwise silence every later edit.
    useEffect(() => {
      const input = inputRef.current as WebTextInputElement | null;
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
      // Runs before React's root listener, so the onChangeText that follows publishes.
      const handleInput = (event: Event) => {
        if (!(event as InputEvent).isComposing) isComposingRef.current = false;
      };

      input.addEventListener("compositionstart", startComposition);
      input.addEventListener("compositionend", endComposition);
      input.addEventListener("blur", endComposition);
      input.addEventListener("input", handleInput);
      return () => {
        input.removeEventListener("compositionstart", startComposition);
        input.removeEventListener("compositionend", endComposition);
        input.removeEventListener("blur", endComposition);
        input.removeEventListener("input", handleInput);
      };
    }, []);

    const handleChangeText = useCallback((nextText: string) => {
      if (isComposingRef.current || nextText === textRef.current) return;
      textRef.current = nextText;
      onChangeTextRef.current?.(nextText);
    }, []);

    // Keys that confirm, cancel, or navigate an IME candidate belong to the field. Owners only
    // see keys the user meant for them, so an Escape that cancels a candidate never cancels
    // the edit.
    const handleKeyPress = useCallback(
      (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
        if (isImeComposingKeyboardEvent(event.nativeEvent)) return;
        onKeyPressRef.current?.(event);
      },
      [],
    );

    useImperativeHandle(
      ref,
      () => ({
        focus: () => inputRef.current?.focus(),
        blur: () => inputRef.current?.blur(),
        isFocused: () => document.activeElement === inputRef.current,
        getText: () => {
          const input = inputRef.current as WebTextInputElement | null;
          const nextText = input?.value ?? textRef.current;
          textRef.current = nextText;
          return nextText;
        },
        replaceText: (nextText, selection) => {
          isComposingRef.current = false;
          textRef.current = nextText;
          const input = inputRef.current as WebTextInputElement | null;
          if (input && "value" in input) input.value = nextText;
          if (selection && typeof input?.setSelectionRange === "function") {
            input.setSelectionRange(selection.start, selection.end);
          }
        },
        setSelection: (selection) => {
          const input = inputRef.current as WebTextInputElement | null;
          input?.setSelectionRange?.(selection.start, selection.end);
        },
        reset: () => {
          isComposingRef.current = false;
          textRef.current = "";
          const input = inputRef.current as WebTextInputElement | null;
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
        onKeyPress={onKeyPress ? handleKeyPress : undefined}
      />
    );
  },
);
