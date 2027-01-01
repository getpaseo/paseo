import { useEffect } from "react";
import {
  focusInputWithRetries,
  type FocusableInput,
  type FocusableInputRef,
} from "@/composer/focus";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { hasFocusManagingOverlayAbove, hasSoftwareKeyboard } from "@/keyboard";
import { useCurrentOverlayLayer } from "@/lib/overlay-root";

export type { FocusableInput, FocusableInputRef };

export function useAutoFocusEffect(
  textInputRef: FocusableInputRef,
  autoFocus: boolean,
  autoFocusKey: string | undefined,
): void {
  // A composer inside a modal may take focus there; an overlay over the composer keeps it.
  const layer = useCurrentOverlayLayer();
  useEffect(() => {
    if (hasSoftwareKeyboard || !autoFocus) return;
    return focusInputWithRetries(textInputRef, {
      deferInitialAttempt: true,
      shouldAbort: () => hasFocusManagingOverlayAbove(layer),
    });
  }, [autoFocus, autoFocusKey, layer, textInputRef]);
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
