import { useEffect } from "react";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { hasFocusManagingOverlay, hasSoftwareKeyboard } from "@/keyboard";
import { focusWithRetries } from "@/utils/web-focus";

export interface FocusableInput {
  focus: () => void;
  isFocused: () => boolean;
}

export interface FocusableInputRef {
  readonly current: FocusableInput | null;
}

export function useAutoFocusEffect(
  textInputRef: FocusableInputRef,
  autoFocus: boolean,
  autoFocusKey: string | undefined,
): void {
  useEffect(() => {
    if (hasSoftwareKeyboard || !autoFocus) return;
    return focusWithRetries({
      focus: () => textInputRef.current?.focus(),
      isFocused: () => textInputRef.current?.isFocused() ?? false,
      deferInitialAttempt: true,
      shouldAbort: hasFocusManagingOverlay,
    });
  }, [autoFocus, autoFocusKey, textInputRef]);
}

export function MessageInputAutoFocus({
  enabled,
  autoFocusKey,
  textInputRef,
}: {
  enabled: boolean;
  autoFocusKey: string | undefined;
  textInputRef: FocusableInputRef;
}) {
  const { isPaneFocused } = useComposerKeyboardScope();
  useAutoFocusEffect(textInputRef, enabled && isPaneFocused, autoFocusKey);
  return null;
}
