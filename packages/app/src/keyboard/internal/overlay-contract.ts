import type { RefObject } from "react";
import type { KeyboardInputEvent } from "./overlays";
export type ResolvedOverlayRegistration = OverlayRegistration & { manageFocus: boolean };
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
  /**
   * Where focus lands when an overlay that manages focus opens. Defaults to `first-control`.
   * Pass `container` for an overlay that opens without the user asking: keys typed for the screen
   * beneath then reach the overlay itself, not a button in it, and Tab still enters it.
   */
  initialFocus?: "first-control" | "container";
  /** The action scope name the overlay covers the app with, such as `paseo/dialog`. */
  name?: string;
}
