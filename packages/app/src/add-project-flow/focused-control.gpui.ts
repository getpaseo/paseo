/**
 * On GPUI, the sheet overlay owns unmodified `Enter` via `useOverlayRegistration`, so
 * `TextInput` `onSubmitEditing` must stay off to avoid submitting twice.
 */
export const submitEditingOwnsEnter = false;

/**
 * `paseo-43` suppresses native `Enter` click synthesis while an overlay declares `"Enter"`,
 * and does not yet expose the focused view's role/metadata to JS. Returning `false` keeps
 * `Enter` routed cleanly through the sheet overlay handler without double-activation.
 */
export function focusedControlOwnsEnter(): boolean {
  return false;
}
