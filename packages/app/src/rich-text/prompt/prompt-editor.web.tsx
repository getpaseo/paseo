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
  TextInputKeyPressEventData,
  TextInputSelectionChangeEventData,
} from "react-native";
import { EditingTextInput, type EditingTextInputHandle } from "@/components/ui/text-input";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { useMeasuredHeight } from "./measured-height.web";
import type { PromptEditorHandle, PromptEditorProps, PromptPaste, PromptSnapshot } from "./types";

// Plain implementation: a react-native-web textarea. It ignores `tokenize` and `renderToken`
// and cannot measure character offsets.

type WebKeyPressEvent = NativeSyntheticEvent<
  TextInputKeyPressEventData & {
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  }
>;

// Global CSS reserves the scrollbar gutter for this attribute so text does not reflow when the
// textarea starts scrolling.
const PROMPT_EDITOR_DATASET = { promptEditor: "" } as const;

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
    (text: string, selection?: { start: number; end: number }) => {
      measure(text);
      textRef.current = text;
      inputRef.current?.replaceText(text, selection);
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
      getOffsetRect: () => null,
    }),
    [getSnapshot, measure, replaceText],
  );

  const initialTextRef = useRef(initialText);
  initialTextRef.current = initialText;
  const appliedResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (appliedResetKeyRef.current === resetKey) return;
    appliedResetKeyRef.current = resetKey;
    // A textarea drops its undo history whenever script assigns its value.
    replaceText(initialTextRef.current);
  }, [replaceText, resetKey]);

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

  const handleKeyPress = useCallback(
    (event: WebKeyPressEvent) => {
      const { nativeEvent } = event;
      if (isImeComposingKeyboardEvent(nativeEvent)) return;
      let prevented = false;
      onKeyPress?.({
        key: nativeEvent.key,
        shiftKey: nativeEvent.shiftKey ?? false,
        altKey: nativeEvent.altKey ?? false,
        ctrlKey: nativeEvent.ctrlKey ?? false,
        metaKey: nativeEvent.metaKey ?? false,
        snapshot: getSnapshot(),
        preventDefault: () => {
          prevented = true;
          event.preventDefault();
        },
      });
      if (!prevented && reserveEnter && nativeEvent.key === "Enter" && !nativeEvent.shiftKey) {
        event.preventDefault();
      }
    },
    [getSnapshot, onKeyPress, reserveEnter],
  );

  const onPasteRef = useRef(onPaste);
  onPasteRef.current = onPaste;
  useEffect(() => {
    if (!textarea) return;
    const handlePaste = (event: ClipboardEvent) => {
      const paste = readPaste(event.clipboardData);
      const handlePasteText = onPasteRef.current;
      const inserted = handlePasteText ? handlePasteText(paste) : paste.text;
      if (inserted === paste.text) return;
      event.preventDefault();
      if (inserted === null) return;
      // Assigning the value would drop the textarea's undo history. The editing command keeps it
      // and emits the input event typing does, so the change reaches `onChangeText`.
      textarea.focus();
      textarea.ownerDocument.execCommand("insertText", false, inserted);
    };
    textarea.addEventListener("paste", handlePaste);
    return () => textarea.removeEventListener("paste", handlePaste);
  }, [textarea]);

  const style = useMemo(
    () => [
      {
        // Preserve the caller's controls when an ancestor constrains an overlong prompt.
        flexShrink: 1,
        width: "100%",
        color: appearance.textColor,
        caretColor: appearance.caretColor,
        fontFamily: appearance.fontFamily,
        fontSize: appearance.fontSize,
        lineHeight: appearance.lineHeight,
        outlineStyle: "none",
        outlineWidth: 0,
        outlineColor: "transparent",
      },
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
      style={style as React.ComponentProps<typeof EditingTextInput>["style"]}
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
