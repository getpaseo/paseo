import { useCallback } from "react";
import { useOverlayKeyHandler, type KeyboardInputEvent } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import type { AutocompleteHandledKey } from "@/hooks/use-autocomplete";
import type { ComposerInputSnapshot, ComposerKeyPressEvent } from "./input/input";

interface UseComposerAutocompleteOverlayInput {
  active: boolean;
  keys: readonly AutocompleteHandledKey[];
  getInputSnapshot: () => ComposerInputSnapshot;
  onKeyPress: (event: ComposerKeyPressEvent) => boolean;
}

/**
 * Registers composer autocomplete keys at the floating overlay layer for native hardware
 * keyboards, declining modified chords so shortcuts (Shift+Tab, Shift+Enter, etc.) and
 * text-editing chords fall through untouched.
 */
export function useComposerAutocompleteOverlay({
  active,
  keys,
  getInputSnapshot,
  onKeyPress,
}: UseComposerAutocompleteOverlayInput): void {
  const layer = useOverlayLayer("floating");
  const isRegistered = active && keys.length > 0;
  const handleKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (!isRegistered) return false;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      return onKeyPress({
        key: event.key,
        hasModifier: false,
        preventDefault: () => event.preventDefault(),
        input: getInputSnapshot(),
      });
    },
    [getInputSnapshot, isRegistered, onKeyPress],
  );

  useOverlayKeyHandler({
    active: isRegistered,
    layer,
    keys,
    onKeyDown: handleKeyDown,
  });
}
