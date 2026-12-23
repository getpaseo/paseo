import React, {
  useCallback,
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
  type TextInputSelectionChangeEventData,
  type TextLayoutEvent,
  type TextStyle,
} from "react-native";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import type {
  PromptEditorHandle,
  PromptEditorProps,
  PromptLocalFile,
  PromptReplaceOptions,
  PromptSelection,
} from "./types";
import { useKeyPress, useResetKey } from "./plain-input";

// Plain implementation: the platform text input. It ignores `tokenize` and `renderToken` and
// cannot measure character offsets. Caret and selection keep the platform's colors.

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

// A native input refuses new text while the user is typing into it, and keeps the height of the
// text it had. Another document therefore gets another input.
export function PromptEditor(props: PromptEditorProps): ReactElement {
  return <DocumentEditor key={props.documentKey} {...props} />;
}

function DocumentEditor(props: PromptEditorProps): ReactElement {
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

  const replaceText = useCallback(
    (text: string, selection?: PromptSelection, options?: PromptReplaceOptions) => {
      // Reloading the text already shown leaves the native caret, and so the snapshot, where it is.
      const reloadsShownText = selection === undefined && text === inputRef.current?.getText();
      if (!reloadsShownText) selectionRef.current = selection ?? endOf(text);
      setMeasuredText(text);
      // Without a requested selection the native input keeps its own caret, as it did before the seam.
      inputRef.current?.replaceText(text, selection, options);
    },
    [],
  );

  const getSnapshot = useCallback(
    () => ({ text: inputRef.current?.getText() ?? "", selection: selectionRef.current }),
    [],
  );

  useImperativeHandle(
    ref,
    (): PromptEditorHandle => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      isFocused: () => inputRef.current?.isFocused() ?? false,
      getText: () => inputRef.current?.getText() ?? "",
      getSnapshot,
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
    }),
    [getSnapshot, replaceText],
  );

  useResetKey({ resetKey, initialText, replaceText });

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

  // Key presses cannot be cancelled here, so `submitBehavior` reserves Enter instead.
  const handleKeyPress = useKeyPress({ getSnapshot, onKeyPress });

  // The platform pastes text itself and reports only files.
  const handlePasteImages = useCallback(
    (files: readonly PromptLocalFile[]) => {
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
          // A retained node with the same layout emits no new event for the next draft.
          key={resetKey}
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
