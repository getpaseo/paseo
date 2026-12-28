import { useEffect } from "react";
import {
  focusInputWithRetries,
  type FocusableInput,
  type FocusableInputRef,
} from "@/composer/focus";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { hasFocusManagingOverlay, hasSoftwareKeyboard } from "@/keyboard";

export type { FocusableInput, FocusableInputRef };

export function useAutoFocusEffect(
  textInputRef: FocusableInputRef,
  autoFocus: boolean,
  autoFocusKey: string | undefined,
): void {
  useEffect(() => {
    if (hasSoftwareKeyboard || !autoFocus) return;
    return focusInputWithRetries(textInputRef, {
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
