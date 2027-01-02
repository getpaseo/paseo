import { useRetainedPanelActive } from "@/components/retained-panel";
import { useOverlayKeyHandler, type KeyboardInputEvent } from "@/keyboard";
import { useOverlayLayer } from "@/lib/overlay-root";
import type { AutocompleteHandledKey } from "@/hooks/use-autocomplete";
import { useComposerKeyboardScope } from "./keyboard-scope";
import type { ComposerInputSnapshot, ComposerKeyPressEvent } from "./input/input";

interface UseComposerAutocompleteOverlayInput {
  enabled: boolean;
  isShown: boolean;
  isInputFocused: boolean;
  isEditorCovered: boolean;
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
  enabled,
  isShown,
  isInputFocused,
  isEditorCovered,
  keys,
  getInputSnapshot,
  onKeyPress,
}: UseComposerAutocompleteOverlayInput): void {
  const layer = useOverlayLayer("floating");
  const isPanelActive = useRetainedPanelActive();
  const { isActiveComposer } = useComposerKeyboardScope();
  const isInputRevealed = isPanelActive && isActiveComposer;
  const isInputAvailable = isInputRevealed && isInputFocused && !isEditorCovered;
  const isRegistered = enabled && isShown && isInputAvailable && keys.length > 0;

  useOverlayKeyHandler({
    active: isRegistered,
    layer,
    keys,
    onKeyDown: (event: KeyboardInputEvent) => {
      if (!isRegistered) return false;
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false;
      return onKeyPress({
        key: event.key,
        hasModifier: false,
        preventDefault: () => event.preventDefault(),
        input: getInputSnapshot(),
      });
    },
  });
}
