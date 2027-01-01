import { useRef, type RefObject } from "react";
import type { View } from "react-native";

export interface MiddleClickCloseHandle {
  ref: RefObject<View | null>;
  handlers:
    | {
        onPointerDown: (event: unknown) => void;
        onPointerUp: (event: unknown) => void;
        onPointerCancel: () => void;
      }
    | undefined;
}

export function useMiddleClickClose(_onClose: () => void): MiddleClickCloseHandle {
  const ref = useRef<View>(null);
  return { ref, handlers: undefined };
}
