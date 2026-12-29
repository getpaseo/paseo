import { useMemo } from "react";
import type { ViewProps } from "react-native";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";

export interface GpuiKeyDownEvent {
  nativeEvent: { key: string; isComposing?: boolean; keyCode?: number };
  preventDefault?(): void;
  stopPropagation?(): void;
}

type GpuiKeyDownHandler = (event: GpuiKeyDownEvent) => void;

export function createGpuiEscapeKeyProps(onClose: () => void): ViewProps {
  return {
    onKeyDown: (event) => {
      if (event.nativeEvent.key === "Escape" && !isImeComposingKeyboardEvent(event.nativeEvent)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        onClose();
      }
    },
  } satisfies { onKeyDown: GpuiKeyDownHandler } as ViewProps;
}

export function useEscapeKeyProps(onClose: () => void): ViewProps {
  return useMemo(() => createGpuiEscapeKeyProps(onClose), [onClose]);
}
