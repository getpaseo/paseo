import type { RefObject } from "react";

export interface AnchorMoveListenerOptions {
  enabled: boolean;
  triggerRef: RefObject<unknown>;
  onDismiss: () => void;
  /** When provided, web keeps a keyboard-focused tooltip anchored via this callback instead of dismissing. GPUI dismisses on anchor movement. */
  onFocusedScroll?: () => void;
  /** When true, scrolling any unrelated container also dismisses (e.g. touch press tooltips). */
  dismissOnAnyScroll?: boolean;
  /** When true, resizing the window dismisses the surface on both web and GPUI. */
  dismissOnResize?: boolean;
}

export function containsKeyboardFocus(_element: unknown): boolean {
  return false;
}

export function useAnchorMoveDismiss(_options: AnchorMoveListenerOptions): void {}
