import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import type {
  NativeSyntheticEvent,
  StyleProp,
  TextInputSelectionChangeEventData,
  TextStyle,
} from "react-native";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { useMeasuredHeight } from "./measured-height.web";
import { useKeyPress, useResetKey } from "./plain-input";
import type {
  PromptEditorHandle,
  PromptEditorProps,
  PromptPaste,
  PromptReplaceOptions,
  PromptSelection,
  PromptSnapshot,
} from "./types";

// Plain implementation: a react-native-web textarea. The caret takes the text color and selection
// keeps the platform's color.

// Global CSS reserves the scrollbar gutter for this attribute so text does not reflow when the
// textarea starts scrolling.
const PROMPT_EDITOR_DATASET = { promptEditor: "" } as const;

// The prompt shows no browser focus ring. React Native's style types have no "none" outline style,
// but react-native-web passes it to CSS, so this one property is cast.
const NO_FOCUS_RING = { outlineStyle: "none" } as unknown as TextStyle;

function textareaOf(handle: EditingTextInputHandle | null): HTMLTextAreaElement | null {
  const element = handle?.getNativeRef();
  return element instanceof HTMLTextAreaElement ? element : null;
}

function readPaste(clipboard: DataTransfer | null): PromptPaste {
  return {
    text: clipboard?.getData("text/plain") ?? "",
    html: clipboard?.getData("text/html") || null,
    files: Array.from(clipboard?.files ?? [], (file) => ({ kind: "blob" as const, file })),
  };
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
    onFocus,
    onBlur,
    onRenderedLinesChange,
    testID,
  } = props;
  const inputRef = useRef<EditingTextInputHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [textarea, setTextarea] = useState<HTMLTextAreaElement | null>(null);
  // The text the textarea shows outside an IME composition. Height follows it.
  const textRef = useRef(initialText);
  const getText = useCallback(() => textRef.current, []);
  const height = useMeasuredHeight({
    getText,
    textareaRef,
    minHeight,
    maxHeight,
    onRenderedLinesChange,
    presentationKey: fullscreen,
  });
  const { measure } = height;

  const assignInput = useCallback((handle: EditingTextInputHandle | null) => {
    inputRef.current = handle;
    const element = textareaOf(handle);
    textareaRef.current = element;
    setTextarea(element);
  }, []);

  const getSnapshot = useCallback((): PromptSnapshot => {
    const element = textareaRef.current;
    if (!element) {
      const text = textRef.current;
      return { text, selection: { start: text.length, end: text.length } };
    }
    return {
      text: element.value,
      selection: { start: element.selectionStart, end: element.selectionEnd },
    };
  }, []);

  const replaceText = useCallback(
    (text: string, selection?: PromptSelection, options?: PromptReplaceOptions) => {
      measure(text);
      textRef.current = text;
      inputRef.current?.replaceText(text, selection, options);
    },
    [measure],
  );

  useImperativeHandle(
    ref,
    (): PromptEditorHandle => ({
      focus: () => inputRef.current?.focus(),
      blur: () => inputRef.current?.blur(),
      isFocused: () => inputRef.current?.isFocused() ?? false,
      getText: () => inputRef.current?.getText() ?? textRef.current,
      getSnapshot,
      replaceText,
      setSelection: (selection) => inputRef.current?.setSelection(selection),
      reset: () => {
        measure("");
        textRef.current = "";
        inputRef.current?.reset();
      },
    }),
    [getSnapshot, measure, replaceText],
  );

  useResetKey({ resetKey, initialText, replaceText });

  const handleChangeText = useCallback(
    (text: string) => {
      measure(text);
      textRef.current = text;
      onChangeText(text);
    },
    [measure, onChangeText],
  );

  const handleSelectionChange = useCallback(
    (event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
      const start = event.nativeEvent.selection?.start ?? 0;
      const end = event.nativeEvent.selection?.end ?? start;
      onSelectionChange({ start, end });
    },
    [onSelectionChange],
  );

  const handleKeyPress = useKeyPress({ getSnapshot, onKeyPress, reserveEnter });

  const onPasteRef = useRef(onPaste);
  onPasteRef.current = onPaste;
  useEffect(() => {
    if (!textarea) return;
    const handlePaste = (event: ClipboardEvent) => {
      const paste = readPaste(event.clipboardData);
      const handlePasteText = onPasteRef.current;
      const inserted = handlePasteText ? handlePasteText(paste) : paste.text;
      if (inserted === paste.text) return;
      if (inserted === null) {
        event.preventDefault();
        return;
      }
      // Assigning the value would drop the textarea's undo history. The editing command keeps it
      // and emits the input event typing does, so the change reaches `onChangeText`. When the
      // browser refuses the command, the default paste still lands the clipboard text.
      textarea.focus();
      if (textarea.ownerDocument.execCommand("insertText", false, inserted)) {
        event.preventDefault();
      }
    };
    textarea.addEventListener("paste", handlePaste);
    return () => textarea.removeEventListener("paste", handlePaste);
  }, [textarea]);

  const style = useMemo(
    (): StyleProp<TextStyle> => [
      {
        // Preserve the caller's controls when an ancestor constrains an overlong prompt.
        flexShrink: 1,
        width: "100%",
        color: appearance.textColor,
        fontFamily: appearance.fontFamily,
        fontSize: appearance.fontSize,
        lineHeight: appearance.lineHeight,
        outlineWidth: 0,
        outlineColor: "transparent",
      },
      NO_FOCUS_RING,
      fullscreen ? { flex: 1, height: "100%" } : height.style,
      trailingInset > 0 ? { paddingRight: trailingInset } : null,
    ],
    [appearance, fullscreen, height.style, trailingInset],
  );

  return (
    <EditingTextInput
      ref={assignInput}
      dataSet={PROMPT_EDITOR_DATASET}
      initialValue={initialText}
      placeholder={placeholder}
      placeholderTextColor={appearance.placeholderColor}
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      style={style}
      multiline
      scrollEnabled={height.scrollEnabled}
      editable={editable}
      autoFocus={autoFocus}
      onChangeText={handleChangeText}
      onSelectionChange={handleSelectionChange}
      onKeyPress={handleKeyPress}
      onFocus={onFocus}
      onBlur={onBlur}
    />
  );
}
