import { hasSoftwareKeyboard } from "@/keyboard";
import { focusWithRetries } from "@/utils/web-focus";

export interface ComposerFocusableInput {
  focus: () => void;
  isFocused: () => boolean;
}

export function focusMessageInputWithPlatformStrategy(messageInputRef: {
  readonly current: ComposerFocusableInput | null;
}): void {
  if (hasSoftwareKeyboard) {
    messageInputRef.current?.focus();
    return;
  }
  focusWithRetries({
    focus: () => messageInputRef.current?.focus(),
    isFocused: () => messageInputRef.current?.isFocused() ?? false,
  });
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

export function focusComposerInput(
  messageInputRef: { readonly current: ComposerFocusableInput | null },
  hasFinePointer: boolean,
): void {
  if (hasSoftwareKeyboard || !hasFinePointer) return;
  focusWithRetries({
    focus: () => messageInputRef.current?.focus(),
    isFocused: () => messageInputRef.current?.isFocused() ?? false,
  });
}
