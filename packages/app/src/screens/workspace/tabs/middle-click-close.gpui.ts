import { useMemo, useRef } from "react";
import type { View } from "react-native";
import type { MiddleClickCloseHandle } from "./middle-click-close";

export type { MiddleClickCloseHandle };

const MIDDLE_MOUSE_BUTTON = 1;

interface PointerEventLike {
  nativeEvent?: {
    button?: unknown;
    pageX?: unknown;
    pageY?: unknown;
  };
  stopPropagation?: () => void;
}

interface MeasurableRectNode {
  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void;
}

function isMeasurableRectNode(value: unknown): value is MeasurableRectNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<MeasurableRectNode>).measureInWindow === "function"
  );
}

function isMiddleButton(event: unknown): boolean {
  if (typeof event !== "object" || event === null) return false;
  const nativeEvent = (event as PointerEventLike).nativeEvent;
  return nativeEvent?.button === MIDDLE_MOUSE_BUTTON;
}

function isReleaseInsideNode(node: unknown, event: PointerEventLike): boolean {
  if (!isMeasurableRectNode(node)) return true;
  const pageX = event.nativeEvent?.pageX;
  const pageY = event.nativeEvent?.pageY;
  if (typeof pageX !== "number" || typeof pageY !== "number") return true;

  let inside = true;
  node.measureInWindow((x, y, width, height) => {
    if (width <= 0 && height <= 0) return;
    inside = pageX >= x && pageX <= x + width && pageY >= y && pageY <= y + height;
  });
  return inside;
}

export function createMiddleClickCloseHandlers(input: {
  getNode: () => unknown;
  onClose: () => void;
}) {
  let middlePressed = false;

  return {
    onPointerDown(event: unknown) {
      if (isMiddleButton(event)) {
        middlePressed = true;
      }
    },
    onPointerCancel() {
      middlePressed = false;
    },
    onPointerUp(event: unknown) {
      if (!middlePressed || !isMiddleButton(event)) return;
      middlePressed = false;
      const pointerEvent = event as PointerEventLike;
      if (!isReleaseInsideNode(input.getNode(), pointerEvent)) return;
      pointerEvent.stopPropagation?.();
      input.onClose();
    },
  };
}

export function useMiddleClickClose(onClose: () => void): MiddleClickCloseHandle {
  const ref = useRef<View>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handlers = useMemo(
    () =>
      createMiddleClickCloseHandlers({
        getNode: () => ref.current,
        onClose: () => onCloseRef.current(),
      }),
    [],
  );

  return { ref, handlers };
}
