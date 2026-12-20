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
