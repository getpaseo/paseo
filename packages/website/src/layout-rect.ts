/** An element's box in the window, in px. */
export interface LayoutRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/**
 * Where an element sits in the window from layout alone. A transform that is still running, such as
 * a slide-in, does not count, so this is where the element settles.
 */
export function layoutRect(element: HTMLElement): LayoutRect {
  let top = -window.scrollY;
  let left = -window.scrollX;
  for (let node: Element | null = element; node instanceof HTMLElement; node = node.offsetParent) {
    top += node.offsetTop;
    left += node.offsetLeft;
  }
  return { top, left, right: left + element.offsetWidth, bottom: top + element.offsetHeight };
}
