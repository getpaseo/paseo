/** Whether `element` shows: nothing it is in hides it, with opacity 0 included. */
export function isShown(element: Element): boolean {
  return element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
}
