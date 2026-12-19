import { useCallback, useEffect, useRef } from "react";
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
  replaceText: (text: string) => void;
}

/** Reloads `initialText` through `replaceText` each time `resetKey` changes after mount. */
export function useResetKey({ resetKey, initialText, replaceText }: ResetKeyOptions): void {
  const initialTextRef = useRef(initialText);
  initialTextRef.current = initialText;
  const appliedResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (appliedResetKeyRef.current === resetKey) return;
    appliedResetKeyRef.current = resetKey;
    replaceText(initialTextRef.current);
  }, [replaceText, resetKey]);
}

interface KeyPressOptions {
  getSnapshot: () => PromptSnapshot;
  onKeyPress: PromptEditorProps["onKeyPress"];
  reserveEnter: boolean;
}

/**
 * Offers each key to the caller with the text before it lands. A key that belongs to an IME
 * composition is never offered. With `reserveEnter`, plain Enter inserts nothing unless the
 * caller handled it.
 */
export function useKeyPress({
  getSnapshot,
  onKeyPress,
  reserveEnter,
}: KeyPressOptions): (event: PlainKeyPressEvent) => void {
  return useCallback(
    (event: PlainKeyPressEvent) => {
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
      const isPlainEnter = nativeEvent.key === "Enter" && !nativeEvent.shiftKey;
      if (!prevented && reserveEnter && isPlainEnter) event.preventDefault();
    },
    [getSnapshot, onKeyPress, reserveEnter],
  );
}
