import type { RefObject } from "react";
import type { KeyboardInputEvent } from "./overlays";
export interface OverlayRegistration {
  active: boolean;
  layer: number;
  /**
   * Keys the overlay handles. Native forwards only these. On web, declaring "Tab" hands Tab to
   * `onKeyDown` instead of the focus trap.
   */
  keys: readonly string[];
  onKeyDown(event: KeyboardInputEvent): boolean;
  /**
   * Where focus goes when the overlay closes: an element, or any handle with `focus()`. Defaults
   * to whatever had focus when the overlay opened.
   */
  restoreFocusRef?: RefObject<unknown>;
  /**
   * Defaults to true: the overlay takes focus, traps it and covers the app's action scopes. Pass
   * false for a registration that only claims keys while the user stays on the screen beneath,
   * such as a hover card or select mode.
   */
  manageFocus?: boolean;
  /** The action scope name the overlay covers the app with, such as `paseo/dialog`. */
  name?: string;
}
