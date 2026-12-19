export const WORKSPACE_TAB_DRAG_DISTANCE = 8;

/**
 * Electron on macOS can report an isolated, large move after a stationary tab press.
 * Its timing can vary, so confirm continued movement before passing a jump to the drag sensor.
 */
export function guardWorkspaceTabMouseDrag(ownerWindow: Window, down: PointerEvent): () => void {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const { signal } = controller;
  let firstMove: PointerEvent | undefined;

  ownerWindow.addEventListener(
    "pointermove",
    (move) => {
      if (move.pointerId !== down.pointerId) return;

      const distance = Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY);
      if (distance <= WORKSPACE_TAB_DRAG_DISTANCE) {
        firstMove = undefined;
        return;
      }

      if (!firstMove) firstMove = move;
      if (move.clientX === firstMove.clientX && move.clientY === firstMove.clientY) {
        move.stopPropagation();
        return;
      }

      stop();
    },
    { capture: true, signal },
  );

  const stopForPointer = (event: PointerEvent) => {
    if (event.pointerId === down.pointerId) stop();
  };
  ownerWindow.addEventListener("pointerup", stopForPointer, { capture: true, signal });
  ownerWindow.addEventListener("pointercancel", stopForPointer, { capture: true, signal });
  ownerWindow.addEventListener("blur", stop, { signal });
  ownerWindow.addEventListener("resize", stop, { signal });
  return stop;
}
