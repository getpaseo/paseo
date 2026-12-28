import { useCallback, useLayoutEffect, useRef } from "react";
import type { NativeSyntheticEvent, TextInputKeyPressEventData } from "react-native";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import type { PromptEditorProps, PromptSnapshot } from "./types";

// Contract rules for the native prompt editor, a plain platform text input.

export type PlainKeyPressEvent = NativeSyntheticEvent<
  TextInputKeyPressEventData & {
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
  }
>;

interface ResetKeyOptions {
  resetKey: string;
  initialText: string;
  replaceText: (text: string) => (() => void) | undefined;
}

/** Reloads `initialText` through `replaceText` each time `resetKey` changes after mount. */
export function useResetKey({ resetKey, initialText, replaceText }: ResetKeyOptions): void {
  const initialTextRef = useRef(initialText);
  initialTextRef.current = initialText;
  const appliedResetKeyRef = useRef(resetKey);
  // Before paint, so an input that moved to another draft never shows the last one's text.
  useLayoutEffect(() => {
    if (appliedResetKeyRef.current === resetKey) return;
    appliedResetKeyRef.current = resetKey;
    return replaceText(initialTextRef.current);
  }, [replaceText, resetKey]);
}

interface KeyPressOptions {
  getSnapshot: () => PromptSnapshot;
  onKeyPress: PromptEditorProps["onKeyPress"];
}

/**
 * Offers each key to the caller with the text before it lands. A key that belongs to an IME
 * composition is never offered.
 */
export function useKeyPress({
  getSnapshot,
  onKeyPress,
}: KeyPressOptions): (event: PlainKeyPressEvent) => void {
  return useCallback(
    (event: PlainKeyPressEvent) => {
      const { nativeEvent } = event;
      if (isImeComposingKeyboardEvent(nativeEvent)) return;
      onKeyPress?.({
        key: nativeEvent.key,
        shiftKey: nativeEvent.shiftKey ?? false,
        altKey: nativeEvent.altKey ?? false,
        ctrlKey: nativeEvent.ctrlKey ?? false,
        metaKey: nativeEvent.metaKey ?? false,
        snapshot: getSnapshot(),
        preventDefault: () => event.preventDefault(),
      });
    },
    [getSnapshot, onKeyPress],
  );
}
