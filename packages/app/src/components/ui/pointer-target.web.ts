/**
 * Whether the pointer's target is inside the view on the page. A menu portaled out of a view is
 * still its child to React, which then never reports the pointer leaving the view for the menu.
 */
export function isDrawnWithin(view: unknown, target: unknown): boolean {
  return view instanceof Node && target instanceof Node && view.contains(target);
}
