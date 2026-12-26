/**
 * A press focuses an accessible view on GPUI, as it does a `Text`. That takes focus
 * from a text input, so Copy and Select All reach the Markdown selection.
 */
export const hostViewProps: { accessible?: boolean } = { accessible: true };
