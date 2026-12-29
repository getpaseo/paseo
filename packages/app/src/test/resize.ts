import { cdp } from "vitest/browser";

/** Waits for animation frames, which React needs to flush what a layout change scheduled. */
export async function nextFrames(count = 2): Promise<void> {
  for (let frame = 0; frame < count; frame++) await new Promise(requestAnimationFrame);
}

/**
 * Waits for the layout already pending inside `element` to reach its `onLayout` handlers. Run it
 * inside `act` so the updates those handlers make are flushed when it returns. `isExpected` skips
 * deliveries that came before the one to wait for.
 */
export async function layoutDelivery(
  element: Element,
  isExpected: (entry: ResizeObserverEntry) => boolean = () => true,
): Promise<void> {
  // Observers are notified in the order they were created, so react-native-web's runs before this
  // new one, and the timeout it measures in is queued ahead of ours.
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(([entry]) => {
      if (!isExpected(entry)) return;
      observer.disconnect();
      setTimeout(resolve, 0);
    });
    observer.observe(element);
  });
}

/**
 * Resizes `element` and waits until the browser has delivered that size to resize observers, so
 * the `onLayout` of everything inside it has run.
 */
export async function resizeTo(element: HTMLElement, width: number): Promise<void> {
  const delivered = layoutDelivery(
    element,
    (entry) => Math.round(entry.borderBoxSize[0].inlineSize) === width,
  );
  element.style.width = `${width}px`;
  await delivered;
  await nextFrames();
}

/**
 * A real mouse event at a point in the test page, which vitest runs inside a scaled iframe.
 * `buttons` is what is held during the event: pass 0 to move without dragging. `clickCount` is 2
 * for the second press of a double-click.
 */
export async function mouse(
  type: "mousePressed" | "mouseMoved" | "mouseReleased",
  x: number,
  y: number,
  buttons = type === "mouseReleased" ? 0 : 1,
  clickCount = 1,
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
    clickCount,
  });
}
