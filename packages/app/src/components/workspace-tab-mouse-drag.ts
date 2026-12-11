export const WORKSPACE_TAB_DRAG_DISTANCE = 8;

const INITIAL_MOUSE_SAMPLE_MS = 16;
const LARGE_MOUSE_JUMP_PX = 128;

/**
 * Electron on macOS can report an isolated, large move immediately after a stationary tab press.
 * Require a second moving sample before passing a jump like that to the document-level drag sensor.
 */
export function guardWorkspaceTabMouseDrag(ownerWindow: Window, down: PointerEvent): () => void {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const { signal } = controller;
  let awaitingConfirmation = false;

  ownerWindow.addEventListener(
    "pointermove",
    (move) => {
      if (move.pointerId !== down.pointerId) return;

      const distance = Math.hypot(move.clientX - down.clientX, move.clientY - down.clientY);
      if (distance <= WORKSPACE_TAB_DRAG_DISTANCE) {
        awaitingConfirmation = false;
        return;
      }

      if (
        (!awaitingConfirmation &&
          distance >= LARGE_MOUSE_JUMP_PX &&
          move.timeStamp - down.timeStamp <= INITIAL_MOUSE_SAMPLE_MS) ||
        (awaitingConfirmation && move.movementX === 0 && move.movementY === 0)
      ) {
        awaitingConfirmation = true;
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
