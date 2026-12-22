import { cdp } from "vitest/browser";

/** Waits for animation frames, which React needs to flush what a layout change scheduled. */
export async function nextFrames(count = 2): Promise<void> {
  for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
}

/**
 * Resizes `element` and waits until the browser has delivered that size to resize observers, so
 * the `onLayout` of everything inside it has run.
 */
export async function resizeTo(element: HTMLElement, width: number): Promise<void> {
  const delivered = new Promise<void>((resolve) => {
    const observer = new ResizeObserver(([entry]) => {
      if (Math.round(entry.borderBoxSize[0].inlineSize) !== width) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(element);
  });
  element.style.width = `${width}px`;
  await delivered;
  // react-native-web measures in a timeout after its observer fires.
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextFrames();
}

/**
 * Waits for the layout already pending inside `element` to reach its `onLayout` handlers. Run it
 * inside `act` so the updates those handlers make are flushed when it returns.
 */
export async function layoutDelivery(element: Element): Promise<void> {
  // Observers are notified in the order they were created, so react-native-web's runs before this
  // new one, and the timeout it measures in is queued ahead of ours.
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      setTimeout(resolve, 0);
    });
    observer.observe(element);
  });
}

/**
 * A real mouse event at a point in the test page, which vitest runs inside a scaled iframe.
 * `buttons` is what is held during the event: pass 0 to move without dragging.
 */
export async function mouse(
  type: "mousePressed" | "mouseMoved" | "mouseReleased",
  x: number,
  y: number,
  buttons = type === "mouseReleased" ? 0 : 1,
): Promise<void> {
  const frame = window.frameElement?.getBoundingClientRect();
  const scaleX = frame ? frame.width / window.innerWidth : 1;
  const scaleY = frame ? frame.height / window.innerHeight : 1;
  await cdp().send("Input.dispatchMouseEvent", {
    type,
    x: Math.round((frame?.left ?? 0) + x * scaleX),
    y: Math.round((frame?.top ?? 0) + y * scaleY),
    button: "left",
    buttons,
    clickCount: 1,
  });
}
