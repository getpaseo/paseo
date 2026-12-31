/**
 * `paseo-43` suppresses native `Enter` click synthesis while an overlay declares `"Enter"`,
 * and does not yet expose the focused view's role/metadata to JS. Returning `false` keeps
 * `Enter` routed cleanly through the model browser overlay handler without double-activation.
 */
export function focusedModelBrowserControlOwnsEnter(): boolean {
  return false;
}
