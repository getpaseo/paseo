import React, {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useRef,
  useReducer,
  useState,
} from "react";
import { Platform, TextInput } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { BottomSheetTextInput } from "@gorhom/bottom-sheet";
import PasteInput, {
  type PastedFile,
  type PasteTextInputInstance,
} from "@mattermost/react-native-paste-input";
import { useIsInsideBottomSheet } from "@/components/ui/bottom-sheet-scope";
import { reportNativeUserActivity } from "@/hooks/native-user-activity";
import type { EditingTextInputHandle, EditingTextInputProps } from "./types";

type NativeInput = (TextInput | PasteTextInputInstance) & {
  blur(): void;
  focus(): void;
  isFocused?(): boolean;
  clear?(): void;
  replaceText?(text: string, selection?: { start: number; end: number }): void;
  setNativeProps?(props: { text?: string; selection?: { start: number; end: number } }): void;
  setSelection?(start: number, end: number): void;
  getNativeRef?(): unknown;
};

export const EditingTextInput = forwardRef<EditingTextInputHandle, EditingTextInputProps>(
  function EditingTextInputNative(allProps, ref) {
    const isInsideBottomSheet = useIsInsideBottomSheet();
    const {
      initialValue = "",
      onChangeText,
      onBlur,
      onPasteImages,
      onPasteError,
      variant = isInsideBottomSheet ? "bottom-sheet" : "default",
      value: _,
      defaultValue: __,
      ...props
    } = allProps as EditingTextInputProps & { value?: unknown; defaultValue?: unknown };
    const inputRef = useRef<NativeInput | null>(null);
    const initialTextRef = useRef(initialValue);
    const textRef = useRef(initialTextRef.current);
    // Resetting the editor swaps the native input to reset intrinsic multiline
    // sizing. Text replacement (including an empty buffer) keeps the input mounted.
    // Until React commits that swap, `inputRef` still points at the doomed
    // instance: focusing it asks Android for the keyboard and then tears the
    // focused view down, which cancels the show. Fabric also runs view
    // commands before mount items, so a focus command sent alongside the swap
    // reaches a view that is not attached yet and the IME ignores it. Focus is
    // therefore carried by the replacement's `autoFocus`, which native applies
    // once the view is attached.
    const isAwaitingReplacementRef = useRef(false);
    const activeRevisionRef = useRef(0);
    const preserveFocusThroughRevisionRef = useRef(-1);
    const [replacement, setReplacement] = useState({ revision: 0, autoFocus: false });
    // Fabric re-measures the Android input when its `text` prop changes. A native edit only
    // refreshes a cached spannable, and batched IME deletes (Gboard hold-to-delete) leave the
    // measured height at the previous content, so an emptied draft keeps several lines. Render
    // again after every edit so `defaultValue` carries the current text and the input is
    // re-measured. Only this leaf renders; the composer stays isolated from typing.
    const [, bumpTextRevision] = useReducer((revision: number) => revision + 1, 0);

    const assignInputRef = useCallback((input: NativeInput | null) => {
      inputRef.current = input;
      if (input) isAwaitingReplacementRef.current = false;
    }, []);

    const setReplacementFocus = useCallback((autoFocus: boolean) => {
      setReplacement((current) => ({ ...current, autoFocus }));
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (isAwaitingReplacementRef.current) {
            preserveFocusThroughRevisionRef.current = activeRevisionRef.current;
            setReplacementFocus(true);
            return;
          }
          const input = inputRef.current;
          // Back and the keyboard's hide key close Android's keyboard but leave the input
          // focused, and React Native skips focus() on a focused input. Ask for the keyboard back.
          if (Platform.OS === "android" && input?.isFocused?.()) {
            KeyboardController.setFocusTo("current");
            return;
          }
          input?.focus();
        },
        blur: () => {
          if (isAwaitingReplacementRef.current) {
            preserveFocusThroughRevisionRef.current = -1;
            setReplacementFocus(false);
            return;
          }
          inputRef.current?.blur();
        },
        isFocused: () => inputRef.current?.isFocused?.() ?? false,
        getText: () => textRef.current,
        replaceText: (nextText, selection) => {
          textRef.current = nextText;
          if (inputRef.current?.replaceText) {
            inputRef.current.replaceText(nextText, selection);
            return;
          }
          if (nextText === "") {
            inputRef.current?.clear?.();
            return;
          }
          inputRef.current?.setNativeProps?.({
            text: nextText,
            ...(selection ? { selection } : {}),
          });
          if (selection) inputRef.current?.setSelection?.(selection.start, selection.end);
        },
        setSelection: (selection) => {
          if (inputRef.current?.setSelection) {
            inputRef.current.setSelection(selection.start, selection.end);
            return;
          }
          inputRef.current?.setNativeProps?.({ selection });
        },
        reset: () => {
          textRef.current = "";
          const autoFocus = inputRef.current?.isFocused?.() ?? false;
          if (inputRef.current?.replaceText) {
            inputRef.current.replaceText("");
          } else {
            inputRef.current?.clear?.();
          }
          const nextRevision = activeRevisionRef.current + 1;
          activeRevisionRef.current = nextRevision;
          preserveFocusThroughRevisionRef.current = autoFocus ? nextRevision : -1;
          isAwaitingReplacementRef.current = true;
          setReplacement({ revision: nextRevision, autoFocus });
        },
        getNativeRef: () => inputRef.current?.getNativeRef?.() ?? inputRef.current,
      }),
      [setReplacementFocus],
    );

    const handleChangeText = useCallback(
      (nextText: string) => {
        textRef.current = nextText;
        // Soft and hardware keyboards type without touching the app's root view.
        reportNativeUserActivity();
        onChangeText?.(nextText);
        bumpTextRevision();
      },
      [onChangeText],
    );
    const handlePaste = useCallback(
      (error: string | null | undefined, files: PastedFile[]) => {
        if (error) {
          onPasteError?.(error);
        } else if (files.length > 0) {
          onPasteImages?.(files);
        }
      },
      [onPasteError, onPasteImages],
    );

    const renderedRevision = replacement.revision;
    const handleBlur = useCallback<NonNullable<EditingTextInputProps["onBlur"]>>(
      (event) => {
        // Ignore a delayed unmount blur from the replaced input while the replacement is
        // restoring focus, so Fabric's async event delivery cannot drop composer focus.
        if (
          renderedRevision !== activeRevisionRef.current &&
          preserveFocusThroughRevisionRef.current === activeRevisionRef.current
        ) {
          return;
        }
        onBlur?.(event);
      },
      [onBlur, renderedRevision],
    );

    const autoFocus = replacement.revision === 0 ? props.autoFocus : replacement.autoFocus;

    if (onPasteImages || onPasteError) {
      return (
        <PasteInput
          {...props}
          autoFocus={autoFocus}
          key={replacement.revision}
          ref={assignInputRef as React.Ref<PasteTextInputInstance>}
          defaultValue={textRef.current}
          onBlur={onBlur ? handleBlur : undefined}
          onChangeText={handleChangeText}
          onPaste={handlePaste}
        />
      );
    }
    if (variant === "bottom-sheet") {
      return (
        <BottomSheetTextInput
          {...props}
          autoFocus={autoFocus}
          key={replacement.revision}
          ref={assignInputRef as unknown as React.Ref<never>}
          defaultValue={textRef.current}
          onBlur={onBlur ? handleBlur : undefined}
          onChangeText={handleChangeText}
        />
      );
    }
    return (
      <TextInput
        {...props}
        autoFocus={autoFocus}
        key={replacement.revision}
        ref={assignInputRef as React.Ref<TextInput>}
        defaultValue={textRef.current}
        onBlur={onBlur ? handleBlur : undefined}
        onChangeText={handleChangeText}
      />
    );
  },
);
