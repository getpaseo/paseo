import type { View } from "react-native";
import { describe, expect, it, vi } from "vitest";
import { createMiddleClickCloseHandlers } from "./middle-click-close.gpui";

function createFakeTabNode(rect: { x: number; y: number; width: number; height: number }): View {
  return {
    measureInWindow(cb: (x: number, y: number, width: number, height: number) => void) {
      cb(rect.x, rect.y, rect.width, rect.height);
    },
  } as unknown as View;
}

describe("middle-click-close (GPUI)", () => {
  it("closes once and stops propagation on a middle-button press and release inside the tab", () => {
    const onClose = vi.fn();
    const stopPropagation = vi.fn();
    const handlers = createMiddleClickCloseHandlers({
      getNode: () => createFakeTabNode({ x: 100, y: 10, width: 140, height: 32 }),
      onClose,
    });

    handlers.onPointerDown({ nativeEvent: { button: 1, pageX: 120, pageY: 20 } });
    handlers.onPointerUp({ nativeEvent: { button: 1, pageX: 130, pageY: 24 }, stopPropagation });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
  });

  it("ignores left and right button clicks", () => {
    const onClose = vi.fn();
    const handlers = createMiddleClickCloseHandlers({
      getNode: () => createFakeTabNode({ x: 100, y: 10, width: 140, height: 32 }),
      onClose,
    });

    handlers.onPointerDown({ nativeEvent: { button: 0, pageX: 120, pageY: 20 } });
    handlers.onPointerUp({ nativeEvent: { button: 0, pageX: 120, pageY: 20 } });
    handlers.onPointerDown({ nativeEvent: { button: 2, pageX: 120, pageY: 20 } });
    handlers.onPointerUp({ nativeEvent: { button: 2, pageX: 120, pageY: 20 } });

    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close when middle press is released outside the tab or cancelled", () => {
    const onClose = vi.fn();
    const handlers = createMiddleClickCloseHandlers({
      getNode: () => createFakeTabNode({ x: 100, y: 10, width: 140, height: 32 }),
      onClose,
    });

    handlers.onPointerDown({ nativeEvent: { button: 1, pageX: 120, pageY: 20 } });
    handlers.onPointerUp({ nativeEvent: { button: 1, pageX: 300, pageY: 20 } });
    expect(onClose).not.toHaveBeenCalled();

    handlers.onPointerDown({ nativeEvent: { button: 1, pageX: 120, pageY: 20 } });
    handlers.onPointerCancel();
    handlers.onPointerUp({ nativeEvent: { button: 1, pageX: 120, pageY: 20 } });
    expect(onClose).not.toHaveBeenCalled();
  });
});
