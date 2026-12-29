import { useMemo, type KeyboardEvent } from "react";
import type { ViewProps } from "react-native";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";

export function useEscapeKeyProps(onClose: () => void): ViewProps {
  return useMemo(
    () =>
      ({
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === "Escape" && !isImeComposingKeyboardEvent(event.nativeEvent)) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        },
      }) as ViewProps,
    [onClose],
  );
}
