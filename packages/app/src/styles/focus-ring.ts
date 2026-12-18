// Markers for the app-wide web focus ring (packages/app/public/index.html), which draws
// inside the control's own box by default so overflow: hidden ancestors cannot clip it.
// On native these render nothing. Use shared module-scope references so they do not trip
// the react-perf "new object as prop" rule.

// Controls whose content reaches the edge of their box (such as tight text links without
// padding), where an inner ring would cover their glyphs.
export const OUTER_FOCUS_RING_DATASET = { focusRing: "outer" } as const;

// Controls filled with the accent or destructive color, or surfaces with that fill hosting
// controls. The inner ring gets a surface band inside it so it stays visible against the fill.
export const FILLED_FOCUS_RING_DATASET = { focusRing: "filled" } as const;

// Non-focusable inner fill disc inside a focusable button (such as the composer's send, stop,
// and recording buttons). CSS inset box-shadow on the parent paints behind children, so the
// contrast band targets the filled child disc directly.
export const FILLED_FOCUS_RING_TARGET_DATASET = { focusRingTarget: "filled" } as const;
