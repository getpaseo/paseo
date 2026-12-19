import { describe, expect, it } from "vitest";
import { guardWorkspaceTabMouseDrag } from "./workspace-tab-mouse-drag";

function pointer(
  type: string,
  { x = 1655.45, y = 17.26, time = 0, movementX = 0, movementY = 0, pointerId = 1 } = {},
): PointerEvent {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "timeStamp", { value: time });
  return Object.assign(event, {
    clientX: x,
    clientY: y,
    pointerId,
    movementX,
    movementY,
  }) as PointerEvent;
}

function target() {
  const ownerWindow = new EventTarget();
  guardWorkspaceTabMouseDrag(ownerWindow as unknown as Window, pointer("pointerdown"));
  return (event: PointerEvent) => {
    ownerWindow.dispatchEvent(event);
    return event.cancelBubble;
  };
}

describe("macOS workspace tab mouse drag guard", () => {
  it.each([
    { movementX: -659, movementY: 42, time: 5 },
    { movementX: -42, movementY: 0, time: 35 },
    { movementX: -269, movementY: 17, time: 21 },
  ])("ignores a stationary-click jump at $time ms and keeps the release", (jump) => {
    const dispatch = target();
    expect(
      dispatch(
        pointer("pointermove", {
          ...jump,
          x: 1655.45 + jump.movementX,
          y: 17.26 + jump.movementY,
        }),
      ),
    ).toBe(true);
    expect(dispatch(pointer("pointerup", { time: 120 }))).toBe(false);
    expect(dispatch(pointer("pointermove", { x: 1400, time: 123 }))).toBe(false);
  });

  it("starts an ordinary drag after two distinct positions outside the threshold", () => {
    const dispatch = target();
    expect(dispatch(pointer("pointermove", { x: 1660, time: 2 }))).toBe(false);
    expect(dispatch(pointer("pointermove", { x: 1666, time: 4, movementX: 6 }))).toBe(true);
    expect(dispatch(pointer("pointermove", { x: 1668, time: 8 }))).toBe(false);
  });

  it("lets a rapid drag start once the movement continues", () => {
    const dispatch = target();
    expect(
      dispatch(
        pointer("pointermove", {
          x: 1455.45,
          time: 5,
          movementX: -200,
        }),
      ),
    ).toBe(true);
    expect(dispatch(pointer("pointermove", { x: 1455.45, time: 6 }))).toBe(true);
    expect(
      dispatch(
        pointer("pointermove", {
          x: 1440.45,
          time: 9,
          movementX: -15,
        }),
      ),
    ).toBe(false);
  });

  it("resets after a jump returns to the starting coordinates", () => {
    const dispatch = target();
    expect(dispatch(pointer("pointermove", { x: 996.45, time: 5, movementX: -659 }))).toBe(true);
    expect(dispatch(pointer("pointermove", { x: 1655.45, time: 8, movementX: 659 }))).toBe(false);
    expect(dispatch(pointer("pointermove", { x: 1667.45, time: 20, movementX: 12 }))).toBe(true);
    expect(dispatch(pointer("pointermove", { x: 1669.45, time: 22, movementX: 2 }))).toBe(false);
  });
});
