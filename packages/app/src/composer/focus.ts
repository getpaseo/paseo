import { hasSoftwareKeyboard } from "@/keyboard";
import { focusWithRetries, type FocusWithRetriesOptions } from "@/utils/web-focus";

export interface FocusableInput {
  focus: () => void;
  isFocused: () => boolean;
}

export interface FocusableInputRef {
  readonly current: FocusableInput | null;
}

export function focusInputWithRetries(
  inputRef: FocusableInputRef,
  options: Omit<FocusWithRetriesOptions, "focus" | "isFocused"> = {},
): () => void {
  return focusWithRetries({
    ...options,
    focus: () => inputRef.current?.focus(),
    isFocused: () => inputRef.current?.isFocused() ?? false,
  });
}

export function focusMessageInputWithPlatformStrategy(messageInputRef: FocusableInputRef): void {
  if (hasSoftwareKeyboard) {
    messageInputRef.current?.focus();
    return;
  }
  focusInputWithRetries(messageInputRef);
}

export function takeMessageInputFocus({
  place,
  isFocused,
}: {
  place: () => void;
  isFocused: () => boolean;
}): Promise<void> {
  if (hasSoftwareKeyboard) {
    place();
    // A soft-keyboard input refuses focus without saying so, such as while dictation holds it.
    if (!isFocused()) {
      return Promise.reject(new Error("The composer input could not take focus."));
    }
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    focusWithRetries({
      focus: place,
      isFocused,
      onSuccess: resolve,
      onTimeout: () => reject(new Error("The composer input could not take focus.")),
    });
  });
}

export function focusComposerInput(messageInputRef: FocusableInputRef): void {
  if (hasSoftwareKeyboard) return;
  focusInputWithRetries(messageInputRef);
}
