import React, {
  forwardRef,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useReducer,
  useState,
} from "react";
import {
  codegenNativeCommands,
  Platform,
  type StyleProp,
  StyleSheet,
  TextInput,
  type TextInputProps,
  type TextStyle,
  useWindowDimensions,
} from "react-native";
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

interface NativeTextCommands {
  /** Null `text` keeps the text; negative offsets keep the caret. */
  setTextAndSelection(
    view: unknown,
    eventCount: number,
    text: string | null,
    start: number,
    end: number,
  ): void;
}

const nativeTextCommands = codegenNativeCommands<NativeTextCommands>({
  supportedCommands: ["setTextAndSelection"],
});

/**
 * The styles React Native draws into the text itself (`BaseTextProps.cpp`). If a change to one is
 * missed, iOS puts old text back. If a layout style were here, typing that grows the input would
 * send the text back.
 */
const TEXT_STYLES = [
  "backgroundColor",
  "color",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "letterSpacing",
  "lineHeight",
  "opacity",
  "textAlign",
  "textDecorationColor",
  "textDecorationLine",
  "textDecorationStyle",
  "textShadowColor",
  "textShadowOffset",
  "textShadowRadius",
  "textTransform",
  "writingDirection",
] as const satisfies readonly (keyof TextStyle)[];

function describeTextStyle(style: StyleProp<TextStyle>): string {
  const flat: TextStyle = StyleSheet.flatten(style) ?? {};
  return JSON.stringify(TEXT_STYLES.map((name) => flat[name]));
}

/**
 * The text React holds for the native input, sent as its `text` prop.
 *
 * Most platforms get the current text on every render. Android needs that: Fabric re-measures the
 * input when the prop changes, while a native edit only refreshes a cached spannable, and batched
 * IME deletes (Gboard hold-to-delete) leave the height of the previous content behind.
 *
 * On iOS a changed prop makes the native view reassign its whole string. While an IME is composing
 * that cancels the composition and moves the caret (react-native#58807), so typed text stays out of
 * the prop. It catches up only when:
 * - The text is drawn differently: React Native draws this prop again when the text style or the
 *   system font size changes.
 * - It is empty: until the prop has held text, React Native measures the input as its placeholder,
 *   so the input would never grow. That write matches the text on screen, which native leaves alone.
 */
function useNativeText(
  textRef: React.RefObject<string>,
  style: StyleProp<TextStyle>,
  inputRevision: number,
): string {
  const { fontScale } = useWindowDimensions();
  const drawnAs = `${inputRevision}:${fontScale}:${describeTextStyle(style)}`;
  const [sent, setSent] = useState(() => ({ drawnAs, text: textRef.current }));
  if (Platform.OS !== "ios") return textRef.current;
  const isFirstText = sent.text === "" && textRef.current !== "";
  if (sent.drawnAs === drawnAs && !isFirstText) return sent.text;
  const next = { drawnAs, text: textRef.current };
  setSent(next);
  return next.text;
}

interface TextSelection {
  start: number;
  end: number;
}

/**
 * `setNativeProps` patches the `text` prop. It does nothing when the prop already holds this text,
 * whatever the user typed over it, and the patch comes back with a later style change. The command
 * compares against the text on screen and leaves the prop alone.
 */
function writeIosText(
  input: NativeInput,
  eventCount: number,
  text: string,
  selection?: TextSelection,
): void {
  const view = input.getNativeRef?.() ?? input;
  const { start, end } = selection ?? { start: -1, end: -1 };
  nativeTextCommands.setTextAndSelection(view, eventCount, text, start, end);
}

function writeNativeText(input: NativeInput, text: string, selection?: TextSelection): void {
  if (input.replaceText) {
    input.replaceText(text, selection);
    return;
  }
  if (text === "") {
    input.clear?.();
    return;
  }
  input.setNativeProps?.({ text, ...(selection ? { selection } : {}) });
  if (selection) input.setSelection?.(selection.start, selection.end);
}

export const EditingTextInput = forwardRef<EditingTextInputHandle, EditingTextInputProps>(
  function EditingTextInputNative(allProps, ref) {
    const isInsideBottomSheet = useIsInsideBottomSheet();
    const {
      initialValue = "",
      onChange,
      onChangeText,
      onSelectionChange,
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
    const [replacement, setReplacement] = useState({ revision: 0, autoFocus: false });
    const nativeText = useNativeText(textRef, props.style, replacement.revision);
    // Renders this leaf alone, so the composer stays isolated from typing. `useNativeText` decides
    // whether native gets the text.
    const [, renderText] = useReducer((revision: number) => revision + 1, 0);
    // Native counts its edits and refuses a command that has not seen the latest one.
    const nativeEditsRef = useRef<{ input: NativeInput | null; count: number }>({
      input: null,
      count: 0,
    });

    // A caller can replace this whole editor while the native input still has events queued.
    const isMountedRef = useRef(true);
    useLayoutEffect(() => {
      isMountedRef.current = true;
      return () => {
        isMountedRef.current = false;
      };
    }, []);

    const assignInputRef = useCallback((input: NativeInput | null) => {
      inputRef.current = input;
      if (!input) return;
      isAwaitingReplacementRef.current = false;
      // React Native detaches and attaches the same input after each edit.
      if (nativeEditsRef.current.input !== input) nativeEditsRef.current = { input, count: 0 };
    }, []);

    const writeText = useCallback((nextText: string, selection?: TextSelection) => {
      textRef.current = nextText;
      const input = inputRef.current;
      if (!input) return;
      if (Platform.OS === "ios") {
        writeIosText(input, nativeEditsRef.current.count, nextText, selection);
        renderText();
        return;
      }
      writeNativeText(input, nextText, selection);
    }, []);

    const setReplacementFocus = useCallback((autoFocus: boolean) => {
      setReplacement((current) => ({ ...current, autoFocus }));
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (isAwaitingReplacementRef.current) {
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
            setReplacementFocus(false);
            return;
          }
          inputRef.current?.blur();
        },
        isFocused: () => inputRef.current?.isFocused?.() ?? false,
        getText: () => textRef.current,
        replaceText: (nextText, selection) => writeText(nextText, selection),
        setSelection: (selection) => {
          if (inputRef.current?.setSelection) {
            inputRef.current.setSelection(selection.start, selection.end);
            return;
          }
          inputRef.current?.setNativeProps?.({ selection });
        },
        reset: () => {
          const autoFocus = inputRef.current?.isFocused?.() ?? false;
          writeText("");
          isAwaitingReplacementRef.current = true;
          setReplacement((current) => ({ revision: current.revision + 1, autoFocus }));
        },
        getNativeRef: () => inputRef.current?.getNativeRef?.() ?? inputRef.current,
      }),
      [setReplacementFocus, writeText],
    );

    // Native reports the count here just before it reports the text.
    const handleChange = useCallback(
      (event: Parameters<NonNullable<TextInputProps["onChange"]>>[0]) => {
        nativeEditsRef.current.count = event.nativeEvent.eventCount;
        onChange?.(event);
      },
      [onChange],
    );
    const handleChangeText = useCallback(
      (nextText: string) => {
        if (!isMountedRef.current) return;
        textRef.current = nextText;
        // Soft and hardware keyboards type without touching the app's root view.
        reportNativeUserActivity();
        onChangeText?.(nextText);
        renderText();
      },
      [onChangeText],
    );
    const handleSelectionChange = useCallback(
      (event: Parameters<NonNullable<typeof onSelectionChange>>[0]) => {
        if (isMountedRef.current) onSelectionChange?.(event);
      },
      [onSelectionChange],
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

    const autoFocus = replacement.revision === 0 ? props.autoFocus : replacement.autoFocus;

    if (onPasteImages || onPasteError) {
      return (
        <PasteInput
          {...props}
          autoFocus={autoFocus}
          key={replacement.revision}
          ref={assignInputRef as React.Ref<PasteTextInputInstance>}
          defaultValue={nativeText}
          onChange={handleChange}
          onChangeText={handleChangeText}
          onSelectionChange={handleSelectionChange}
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
          defaultValue={nativeText}
          onChange={handleChange}
          onChangeText={handleChangeText}
          onSelectionChange={handleSelectionChange}
        />
      );
    }
    return (
      <TextInput
        {...props}
        autoFocus={autoFocus}
        key={replacement.revision}
        ref={assignInputRef as React.Ref<TextInput>}
        defaultValue={nativeText}
        onChange={handleChange}
        onChangeText={handleChangeText}
        onSelectionChange={handleSelectionChange}
      />
    );
  },
);
