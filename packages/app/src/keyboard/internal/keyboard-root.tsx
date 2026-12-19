import type { ReactNode } from "react";

/**
 * The view that receives the window's key presses where no window-level key
 * listener exists (GPUI). Browsers, Electron, iOS and Android deliver keys to
 * their keyboard sources directly, so here it renders its children unchanged.
 */
export function KeyboardRoot({ children }: { children: ReactNode }): ReactNode {
  return children;
}
