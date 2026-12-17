import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import {
  Platform,
  Text,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
  type TextInputSelectionChangeEventData,
  type TextLayoutEvent,
  type TextStyle,
} from "react-native";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import type { NativePastedFile } from "@/composer/native-pasted-image";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import type { PromptEditorHandle, PromptEditorProps, PromptSelection } from "./types";

// Plain implementation: the platform text input. It ignores `tokenize` and `renderToken` and
// cannot measure character offsets. Caret and selection keep the platform's colors.

type NativeKeyPressEvent = NativeSyntheticEvent<
  TextInputKeyPressEventData & {
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  }
>;

const LINE_MEASUREMENT_STYLE: TextStyle = {
  position: "absolute",
  top: 0,
  left: 0,
  right: 0,
  opacity: 0,
  maxHeight: undefined,
  minHeight: undefined,
  height: undefined,
};

function endOf(text: string): PromptSelection {
  return { start: text.length, end: text.length };
}

export function PromptEditor(props: PromptEditorProps): ReactElement {
  const {
    ref,
    initialText,
    resetKey,
    placeholder,
    accessibilityLabel,
    editable,
    autoFocus,
    minHeight,
    maxHeight,
    fullscreen,
    appearance,
    trailingInset,
    reserveEnter,
    onChangeText,
    onSelectionChange,
    onKeyPress,
    onPaste,
    onPasteError,
    onFocus,
    onBlur,
    onRenderedLinesChange,
    testID,
  } = props;
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const selectionRef = useRef(endOf(initialText));
  // Native text inputs report no line count, so an invisible copy of the text reports it.
  const [measuredText, setMeasuredText] = useState(initialText);

  const replaceText = useCallback((text: string, selection?: PromptSelection) => {
    selectionRef.current = selection ?? endOf(text);
    setMeasuredText(text);
    inputRef.current?.replaceText(text, selection);
  }, []);

  useImperativeHandle(
    ref,
    (): PromptEditorHandle => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      isFocused: () => inputRef.current?.isFocused() ?? false,
      getText: () => inputRef.current?.getText() ?? "",
      getSnapshot: () => ({
        text: inputRef.current?.getText() ?? "",
        selection: selectionRef.current,
      }),
      replaceText,
      setSelection: (selection) => {
        selectionRef.current = selection;
        inputRef.current?.setSelection(selection);
      },
      reset: () => {
        selectionRef.current = endOf("");
        setMeasuredText("");
        inputRef.current?.reset();
      },
      getOffsetRect: () => null,
    }),
    [replaceText],
  );

  const initialTextRef = useRef(initialText);
  initialTextRef.current = initialText;
  const appliedResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (appliedResetKeyRef.current === resetKey) return;
    appliedResetKeyRef.current = resetKey;
    replaceText(initialTextRef.current);
  }, [replaceText, resetKey]);

  const handleChangeText = useCallback(
    (text: string) => {
      setMeasuredText(text);
      onChangeText(text);
    },
    [onChangeText],
  );

  const handleSelectionChange = useCallback(
    (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
      const start = event.nativeEvent.selection?.start ?? 0;
      const end = event.nativeEvent.selection?.end ?? start;
      selectionRef.current = { start, end };
      onSelectionChange({ start, end });
    },
    [onSelectionChange],
  );

  const handleKeyPress = useCallback(
    (event: NativeKeyPressEvent) => {
      const { nativeEvent } = event;
      if (!onKeyPress || isImeComposingKeyboardEvent(nativeEvent)) return;
      onKeyPress({
        key: nativeEvent.key,
        shiftKey: nativeEvent.shiftKey ?? false,
        altKey: nativeEvent.altKey ?? false,
        ctrlKey: nativeEvent.ctrlKey ?? false,
        metaKey: nativeEvent.metaKey ?? false,
        snapshot: {
          text: inputRef.current?.getText() ?? "",
          selection: selectionRef.current,
        },
        preventDefault: () => event.preventDefault(),
      });
    },
    [onKeyPress],
  );

  // The platform pastes text itself and reports only files.
  const handlePasteImages = useCallback(
    (files: readonly NativePastedFile[]) => {
      onPaste?.({
        text: "",
        html: null,
        files: files.map((file) => ({ kind: "uri" as const, ...file })),
      });
    },
    [onPaste],
  );

  const handleTextLayout = useCallback(
    (event: TextLayoutEvent) => onRenderedLinesChange?.(event.nativeEvent.lines.length),
    [onRenderedLinesChange],
  );

  // No lineHeight: React Native applies it as a span over the text, and an empty trailing line is
  // laid out from the font's own metrics on some devices, so the input jumps when the first
  // character lands on a new line. The font's natural line box is the same for every line.
  const textStyle = useMemo(
    () => [
      {
        // Preserve the caller's controls when an ancestor constrains an overlong prompt.
        flexShrink: 1,
        width: "100%" as const,
        color: appearance.textColor,
        fontFamily: appearance.fontFamily,
        fontSize: appearance.fontSize,
      },
      fullscreen
        ? { flex: 1, height: "100%" as const, textAlignVertical: "top" as const }
        : { minHeight, maxHeight },
      trailingInset > 0 ? { paddingRight: trailingInset } : null,
    ],
    [appearance, fullscreen, maxHeight, minHeight, trailingInset],
  );
  const usesIntrinsicHeight = Platform.OS === "android" && !fullscreen;
  const intrinsicHeight = useMemo(() => ({ minHeight, maxHeight }), [maxHeight, minHeight]);

  return (
    <>
      {fullscreen || !onRenderedLinesChange ? null : (
        <Text
          accessible={false}
          pointerEvents="none"
          style={[textStyle, LINE_MEASUREMENT_STYLE]}
          onTextLayout={handleTextLayout}
        >
          {`${measuredText}​`}
        </Text>
      )}
      <EditingTextInput
        ref={inputRef}
        initialValue={initialText}
        placeholder={placeholder}
        placeholderTextColor={appearance.placeholderColor}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        style={textStyle}
        {...(usesIntrinsicHeight && {
          androidIntrinsicHeight: intrinsicHeight,
          textAlignVertical: "top" as const,
        })}
        multiline
        submitBehavior={reserveEnter ? "submit" : undefined}
        scrollEnabled
        editable={editable}
        autoFocus={autoFocus}
        onChangeText={handleChangeText}
        onSelectionChange={handleSelectionChange}
        onKeyPress={onKeyPress ? handleKeyPress : undefined}
        onPasteImages={onPaste ? handlePasteImages : undefined}
        onPasteError={onPasteError}
        onFocus={onFocus}
        onBlur={onBlur}
      />
    </>
  );
}
