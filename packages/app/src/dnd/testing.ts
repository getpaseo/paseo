import { act } from "react";
import { WEB_MOUSE_THRESHOLD_PX } from "./internal/driver/controllers";

/** Movement beyond the web mouse activation threshold used by browser drag tests. */
export const DRAG_ACTIVATION_STEP_PX = WEB_MOUSE_THRESHOLD_PX + 6;

export interface BrowserPoint {
  x: number;
  y: number;
}

export function firePointer(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  pointerId: number,
): boolean {
  return target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: "mouse",
      button: 0,
      clientX: x,
      clientY: y,
    }),
  );
}

export function elementCenter(el: Element): BrowserPoint {
  const rect = el.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

export function startPointerDrag(el: Element, pointerId: number): BrowserPoint {
  const origin = elementCenter(el);
  act(() => {
    firePointer(el, "pointerdown", origin.x, origin.y, pointerId);
    firePointer(window, "pointermove", origin.x + DRAG_ACTIVATION_STEP_PX, origin.y, pointerId);
  });
  return origin;
}

export function dragElementTo(el: Element, to: BrowserPoint, pointerId: number): BrowserPoint {
  const origin = startPointerDrag(el, pointerId);
  act(() => {
    firePointer(window, "pointermove", to.x, to.y, pointerId);
    firePointer(window, "pointerup", to.x, to.y, pointerId);
  });
  return origin;
}
