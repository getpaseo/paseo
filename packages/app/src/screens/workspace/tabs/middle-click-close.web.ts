import { useEffect, useRef } from "react";
import type { View } from "react-native";
import type { MiddleClickCloseHandle } from "./middle-click-close";

export type { MiddleClickCloseHandle };

export function useMiddleClickClose(onClose: () => void): MiddleClickCloseHandle {
  const ref = useRef<View>(null);

  useEffect(() => {
    const node = ref.current as unknown as HTMLElement | null;
    if (!node) return;

    function handleMouseUp(event: MouseEvent) {
      // Chromium can paste the Linux primary selection after auxclick moves focus.
      if (event.button === 1) {
        event.preventDefault();
      }
    }

    function handleAuxClick(event: MouseEvent) {
      if (event.button === 1) {
        event.preventDefault();
        onClose();
      }
    }

    node.addEventListener("mouseup", handleMouseUp);
    node.addEventListener("auxclick", handleAuxClick);
    return () => {
      node.removeEventListener("mouseup", handleMouseUp);
      node.removeEventListener("auxclick", handleAuxClick);
    };
  }, [onClose]);

  return { ref, handlers: undefined };
}
