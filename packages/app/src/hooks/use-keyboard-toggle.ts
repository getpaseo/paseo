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
