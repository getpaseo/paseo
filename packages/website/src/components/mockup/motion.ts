/**
 * Motion presets, hoisted to module scope because a fresh object literal in a
 * JSX prop re-renders the subtree on every parent render (and the lint rule that
 * enforces it).
 *
 * The mockup only ever fades, slides a few pixels and resizes. No springs — a hero that bounces
 * reads as a toy.
 */
export const FADE_IN = { opacity: 1 };
export const FADE_OUT = { opacity: 0 };

/** How a timeline item arrives: it fades in while it rises into place. */
export const ITEM_BELOW = { opacity: 0, y: 10 };
export const ITEM_IN_PLACE = { opacity: 1, y: 0 };

const EASE_OUT: [number, number, number, number] = [0.22, 0.61, 0.36, 1];

export const MOCKUP_TRANSITION = { duration: 0.34, ease: EASE_OUT };
/** A phone has further to travel than anything inside the window. */
export const PHONE_TRANSITION = { duration: 0.8, ease: EASE_OUT };
export const INSTANT_TRANSITION = { duration: 0 };
