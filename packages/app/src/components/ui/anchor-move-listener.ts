import type { RefObject } from "react";

export interface AnchorMoveListenerOptions {
  enabled: boolean;
  triggerRef: RefObject<unknown>;
  onDismiss: () => void;
  /** Called instead of `onDismiss` when the trigger scrolls while keyboard-focused. */
  onFocusedScroll?: () => void;
  /** When true, scrolling any unrelated container also dismisses (e.g. touch press tooltips). */
  dismissOnAnyScroll?: boolean;
  /** When true, resizing the window dismisses the surface. */
  dismissOnResize?: boolean;
}

export function useAnchorMoveDismiss(_options: AnchorMoveListenerOptions): void {}
