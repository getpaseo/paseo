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
import { useKeyedState } from "@/hooks/use-keyed-state";
import { applyOrDeferLayoutUpdate, useLayoutCommitDeferral } from "@/utils/layout-commit-deferral";
import type {
  PromptEditorHandle,
  PromptEditorProps,
  PromptLocalFile,
  PromptReplaceOptions,
  PromptSelection,
} from "./types";
import { useKeyPress, useResetKey } from "./plain-input";

// Plain implementation: the platform text input. It ignores `prompt` and cannot measure
// character offsets. Caret and selection keep the platform's colors.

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

interface EditorInstanceState {
  generation: number;
  documentKey: string;
  fullscreen: boolean;
  pristineEmpty: boolean;
  resetKey: string;
}

function resolveNextEditorInstanceState(
  current: EditorInstanceState,
  props: Pick<PromptEditorProps, "documentKey" | "initialText" | "fullscreen" | "resetKey">,
): EditorInstanceState {
  if (props.documentKey !== current.documentKey) {
    const canReuse =
      current.pristineEmpty && props.initialText === "" && props.fullscreen === current.fullscreen;
    if (canReuse) {
      return { ...current, documentKey: props.documentKey };
    }
    return {
      generation: current.generation + 1,
      documentKey: props.documentKey,
      fullscreen: props.fullscreen,
      pristineEmpty: props.initialText === "",
      resetKey: props.resetKey,
    };
  }
  if (props.resetKey !== current.resetKey || props.fullscreen !== current.fullscreen) {
    return {
      ...current,
      fullscreen: props.fullscreen,
      pristineEmpty: current.pristineEmpty && props.initialText === "",
      resetKey: props.resetKey,
    };
  }
  return current;
}

// A native input refuses new text while the user is typing into it, and keeps the height of the
// text it had. Another document therefore gets another input, except across untouched, unfocused
// empty drafts with unchanged fullscreen, where no multiline height or IME session exists.
export function PromptEditor(props: PromptEditorProps): ReactElement {
  const [editorState, setEditorState] = useState<EditorInstanceState>(() => ({
    generation: 0,
    documentKey: props.documentKey,
    fullscreen: props.fullscreen,
    pristineEmpty: props.initialText === "",
    resetKey: props.resetKey,
  }));
  const nextEditorState = resolveNextEditorInstanceState(editorState, props);
  if (nextEditorState !== editorState) {
    setEditorState(nextEditorState);
  }
  const markDirty = useCallback(() => {
    setEditorState((current) =>
      current.pristineEmpty ? { ...current, pristineEmpty: false } : current,
    );
  }, []);

  return (
    <DocumentEditor
      key={nextEditorState.generation}
      {...props}
      resetKey={nextEditorState.resetKey}
      onDirty={markDirty}
    />
  );
}

function DocumentEditor(props: PromptEditorProps & { onDirty: () => void }): ReactElement {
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
    onDirty,
    testID,
  } = props;
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const selectionRef = useRef(endOf(initialText));
  const layoutDeferral = useLayoutCommitDeferral();
  // Native text inputs report no line count, so an invisible copy of the text reports it.
  // Keyed by `resetKey` so draft reloads sync during render without a SyncLane layout setState.
  const [measuredText, setMeasuredText] = useKeyedState(resetKey, initialText);

  const syncInputText = useCallback(
    (text: string, selection?: PromptSelection, options?: PromptReplaceOptions) => {
      // Reloading the text already shown leaves the native caret, and so the snapshot, where it is.
      const reloadsShownText = selection === undefined && text === inputRef.current?.getText();
      if (!reloadsShownText) selectionRef.current = selection ?? endOf(text);
      // Without a requested selection the native input keeps its own caret, as it did before the seam.
      inputRef.current?.replaceText(text, selection, options);
    },
    [],
  );

  const reloadInputText = useCallback(
    (text: string): (() => void) | undefined => {
      const previousText = inputRef.current?.getText() ?? "";
      syncInputText(text);
      // Clearing non-empty text on the same native input discards Android's cached multiline
      // height. Deferring the swap during a split workspace transition keeps Commit 1 free of
      // SyncLane updates while still clearing text before paint above.
      if (text === "" && previousText !== "") {
        return applyOrDeferLayoutUpdate(layoutDeferral, () => {
          if (inputRef.current?.getText() !== "") return;
          inputRef.current?.reset();
        });
      }
      return undefined;
    },
    [layoutDeferral, syncInputText],
  );

  const replaceText = useCallback(
    (text: string, selection?: PromptSelection, options?: PromptReplaceOptions) => {
      if (text !== "") onDirty();
      setMeasuredText(text);
      syncInputText(text, selection, options);
    },
    [onDirty, setMeasuredText, syncInputText],
  );

  const getSnapshot = useCallback(
    () => ({ text: inputRef.current?.getText() ?? "", selection: selectionRef.current }),
    [],
  );

  useImperativeHandle(
    ref,
    (): PromptEditorHandle => ({
      focus: () => {
        onDirty();
        inputRef.current?.focus();
      },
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
        onDirty();
        selectionRef.current = endOf("");
        setMeasuredText("");
        inputRef.current?.reset();
      },
    }),
    [getSnapshot, onDirty, replaceText, setMeasuredText],
  );

  // Render already synced `pristineEmpty` and `measuredText` for `resetKey`, so layout only
  // updates the imperative native input (and resets multiline height if clearing non-empty text).
  useResetKey({ resetKey, initialText, replaceText: reloadInputText });

  const handleFocus = useCallback(() => {
    // Once focused, native may queue a keystroke before JS sees it; exclude this instance from
    // empty-to-empty reuse so switching away unmounts it and drops any late edit.
    onDirty();
    onFocus?.();
  }, [onDirty, onFocus]);

  const handleChangeText = useCallback(
    (text: string) => {
      onDirty();
      setMeasuredText(text);
      onChangeText(text);
    },
    [onChangeText, onDirty, setMeasuredText],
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
        onFocus={handleFocus}
        onBlur={onBlur}
      />
    </>
  );
}
