/** Native has no pointer to lose to an overlay, so whatever reports to a view is within it. */
export function isDrawnWithin(_view: unknown, _target: unknown): boolean {
  return true;
}
