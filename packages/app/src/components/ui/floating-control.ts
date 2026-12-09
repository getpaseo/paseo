import { BORDER_WIDTH, SPACING, type Theme } from "@/styles/theme";

/**
 * The height of every control that floats over scrolling content: a floating button, the phone
 * sidebar's Search and More capsule, and the command center's field and close button on a phone.
 */
export const FLOATING_CONTROL_SIZE = 48;

/** The hairline that outlines floating chrome against the rows passing under it. */
export const FLOATING_CHROME_BORDER_WIDTH = BORDER_WIDTH[1];

/**
 * The box inside the hairline. A capsule's buttons and a floating field's leading glyph slot fill
 * it, so every glyph centre sits half a control in from the chrome's edge.
 */
export const FLOATING_CONTROL_CONTENT_SIZE =
  FLOATING_CONTROL_SIZE - 2 * FLOATING_CHROME_BORDER_WIDTH;

/** Two icon buttons in one chrome, such as the phone sidebar's Search and More. */
export const FLOATING_CAPSULE_WIDTH = FLOATING_CONTROL_SIZE * 2 + SPACING[2];

/** The side rail floating controls sit on. */
export const FLOATING_RAIL = SPACING[4];

/** The space under floating controls, above the safe area or the keyboard, and between them. */
export const FLOATING_GAP = SPACING[3];

export const FLOATING_ACTION_BUTTON_CLEARANCE = FLOATING_CONTROL_SIZE + FLOATING_GAP;

/** The fill, hairline, and corners of every floating control. For use inside a stylesheet. */
export function floatingChrome(theme: Theme) {
  return {
    backgroundColor: theme.colors.surface3,
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: theme.colors.surface4,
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
