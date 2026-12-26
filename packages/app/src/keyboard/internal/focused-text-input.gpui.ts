// oxlint-disable-next-line no-restricted-imports -- Keyboard boundary reads focus state; it does not render an input.
import { TextInput } from "react-native";
import { hasRegisteredFocusedTextInput } from "./native-focused-input";

export { registerFocusedTextInput } from "./native-focused-input";

export interface MeasuredTextInput {
  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void;
}

export interface FocusedTextInputSources {
  hasRegisteredFocusedTextInput(): boolean;
  currentlyFocusedInput(): MeasuredTextInput | null | undefined;
}

/**
 * Checks whether a registered native editor or a visible `TextInput` holds focus.
 *
 * Retained hidden tabs (`display: "none"`) keep their input focused with zero size,
 * and unmounted inputs never invoke `measureInWindow`. GPUI's `NativeDOM.measureInWindow`
 * runs synchronously via `SyncCallback` for mounted nodes, so only positive dimensions
 * confirm that the focused input is still on screen.
 */
export function createHasFocusedTextInput(sources: FocusedTextInputSources): () => boolean {
  return function hasFocusedTextInput(): boolean {
    if (sources.hasRegisteredFocusedTextInput()) return true;
    const input = sources.currentlyFocusedInput();
    if (!input) return false;
    let visible = false;
    input.measureInWindow((_x, _y, width, height) => {
      visible = width > 0 && height > 0;
    });
    return visible;
  };
}

export const hasFocusedTextInput = createHasFocusedTextInput({
  hasRegisteredFocusedTextInput,
  currentlyFocusedInput: () => TextInput.State?.currentlyFocusedInput?.(),
});
