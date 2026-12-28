import { BORDER_WIDTH, SPACING, type Theme } from "@/styles/theme";

/**
 * The height of every control that floats over scrolling content: a floating button, the phone
 * sidebar's capsule, and the command center's field and close button on a phone.
 */
export const FLOATING_CONTROL_SIZE = 48;

/** The hairline that outlines floating chrome against the rows passing under it. */
export const FLOATING_CHROME_BORDER_WIDTH = BORDER_WIDTH[1];

/**
 * The box inside the hairline. A floating field's leading glyph slot fills it, so its glyph centre
 * sits half a control in from the chrome's edge. A capsule centres `40×40` circular buttons inside
 * this `46px` box with a uniform `3px` concentric inset.
 */
export const FLOATING_CONTROL_CONTENT_SIZE =
  FLOATING_CONTROL_SIZE - 2 * FLOATING_CHROME_BORDER_WIDTH;

/**
 * The distance between neighbouring glyph centres in a capsule, such as the phone sidebar's Search,
 * Settings and More. Each button is one pitch wide, so the buttons meet with no gap between them.
 */
export const FLOATING_CAPSULE_PITCH = 40;

/**
 * The padding at each end of a capsule. It puts the end glyphs half a control in from the chrome's
 * edge, centred in the round ends, like a floating button's glyph.
 */
export const FLOATING_CAPSULE_END_INSET =
  (FLOATING_CONTROL_CONTENT_SIZE - FLOATING_CAPSULE_PITCH) / 2;

/**
 * Expands a horizontal capsule button's vertical touch hit area to the capsule's full `46px`
 * interior without distorting its `40×40` circular highlight.
 */
export const FLOATING_CAPSULE_BUTTON_HIT_SLOP = {
  top: FLOATING_CAPSULE_END_INSET,
  bottom: FLOATING_CAPSULE_END_INSET,
} as const;

/**
 * Expands a vertical capsule button's horizontal touch hit area to the capsule's full `46px`
 * interior without distorting its `40×40` circular highlight.
 */
export const FLOATING_CAPSULE_VERTICAL_BUTTON_HIT_SLOP = {
  left: FLOATING_CAPSULE_END_INSET,
  right: FLOATING_CAPSULE_END_INSET,
} as const;

/** The side rail floating controls sit on. */
export const FLOATING_RAIL = SPACING[4];

/** The space under floating controls, above the safe area or the keyboard, and between them. */
export const FLOATING_GAP = SPACING[3];

export const FLOATING_ACTION_BUTTON_CLEARANCE = FLOATING_CONTROL_SIZE + FLOATING_GAP;

/** The fill, hairline, and corners of every floating control. For use inside a stylesheet. */
export function floatingChrome(theme: Theme) {
  return {
    backgroundColor: theme.colors.surface2,
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: theme.colors.borderAccent,
    borderRadius: theme.borderRadius.full,
  };
}

/** Reserve the stacked actions and the safe-area inset once for their scrolling surface. */
export function floatingActionsClearance(
  actionClearances: readonly number[],
  bottomInset: number,
): number {
  const clearance = actionClearances.reduce((total, action) => total + action, 0);
  return clearance > 0 ? clearance + bottomInset : 0;
}
