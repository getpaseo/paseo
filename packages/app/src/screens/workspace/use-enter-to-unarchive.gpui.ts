import { useOverlayRegistration, type KeyboardInputEvent } from "@/keyboard";
import { hasFocusedTextInput } from "@/keyboard/internal/focused-text-input";

export const showsEnterToUnarchiveHint = true;

export interface EnterToUnarchiveHandlerOptions {
  hasFocusedTextInput(): boolean;
  onUnarchive(): void;
}

/**
 * Unmodified `Enter` handler for the archived workspace screen on GPUI.
 *
 * Ignores repeats, modified chords, and focused text inputs; sits at overlay layer 0 so any
 * dialog, menu, or command center receives `Enter` first.
 */
export function createEnterToUnarchiveHandler(
  options: EnterToUnarchiveHandlerOptions,
): (event: KeyboardInputEvent) => boolean {
  return (event) => {
    if (event.key !== "Enter" || event.repeat) return false;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
    if (options.hasFocusedTextInput()) return false;
    event.preventDefault();
    options.onUnarchive();
    return true;
  };
}

export function useEnterToUnarchive(input: { active: boolean; onUnarchive: () => void }): void {
  useOverlayRegistration({
    active: input.active,
    layer: 0,
    keys: ["Enter"],
    manageFocus: false,
    onKeyDown: createEnterToUnarchiveHandler({
      hasFocusedTextInput,
      onUnarchive: input.onUnarchive,
    }),
  });
}
