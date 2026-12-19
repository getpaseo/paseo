import { useActionHandler } from "@/actions";
import { hasFocusedTextInput } from "@/keyboard";

export interface KeyboardToggleAction {
  id: string;
  canOpen: () => boolean;
}

/** Lets a trigger share its toggle with a keyboard action. */
export function useKeyboardToggle({
  action,
  disabled,
  open,
  searchFocused,
  onToggle,
}: {
  action: KeyboardToggleAction | undefined;
  disabled: boolean;
  open: boolean;
  searchFocused: boolean;
  onToggle: () => void;
}) {
  useActionHandler(action ? action.id : [], onToggle, {
    enabled: () =>
      action !== undefined &&
      !disabled &&
      (action.canOpen() || (open && (searchFocused || !hasFocusedTextInput()))),
  });
}

/**
 * Mount inside an open popover or dialog: the keyboard action that opened it closes it. The open
 * overlay covers its trigger, so the trigger's `useKeyboardToggle` handler cannot.
 */
export function KeyboardToggleClose({
  actionId,
  onClose,
}: {
  actionId: string | undefined;
  onClose: () => void;
}): null {
  useActionHandler(actionId ?? [], onClose);
  return null;
}
