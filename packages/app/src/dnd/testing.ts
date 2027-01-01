import { act } from "react";
import { WEB_MOUSE_THRESHOLD_PX, WEB_TOUCH_HOLD_MS } from "./internal/driver/controllers";

/** Movement beyond the web mouse activation threshold used by browser drag tests. */
export const DRAG_ACTIVATION_STEP_PX = WEB_MOUSE_THRESHOLD_PX + 6;

export interface BrowserPoint {
  x: number;
  y: number;
}

interface PointerDispatch {
  target: EventTarget;
  type: string;
  at: BrowserPoint;
  pointerId: number;
  pointerType: "mouse" | "touch";
}

function dispatchPointer({ target, type, at, pointerId, pointerType }: PointerDispatch): boolean {
  return target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType,
      button: 0,
      clientX: at.x,
      clientY: at.y,
    }),
  );
}

export function firePointer(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  pointerId: number,
): boolean {
  return dispatchPointer({ target, type, at: { x, y }, pointerId, pointerType: "mouse" });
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

export interface TouchHoldGesture {
  /** What a touch browser sends after about 500 ms of holding still. */
  longPress: () => void;
  moveBy: (dx: number, dy: number) => void;
  release: () => void;
}

/** Puts a finger on `el` and keeps it there until the hold makes a whole-item draggable ready. */
export async function holdTouch(el: Element, pointerId: number): Promise<TouchHoldGesture> {
  const origin = elementCenter(el);
  let at = origin;
  const touch = (target: EventTarget, type: string) =>
    act(() => void dispatchPointer({ target, type, at, pointerId, pointerType: "touch" }));
  touch(el, "pointerdown");
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, WEB_TOUCH_HOLD_MS + 20)));
  return {
    longPress: () =>
      act(() => {
        el.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: at.x,
            clientY: at.y,
          }),
        );
      }),
    moveBy: (dx, dy) => {
      at = { x: origin.x + dx, y: origin.y + dy };
      touch(window, "pointermove");
    },
    release: () => touch(window, "pointerup"),
  };
}
