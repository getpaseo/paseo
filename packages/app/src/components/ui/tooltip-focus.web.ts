import { isRestoringOverlayFocus } from "@/keyboard";
import { focusCameFromKeyboard } from "./focus-origin";

// When a browser window blurs and later regains focus (e.g. Cmd+Tab or switching via the Dock),
// the browser re-fires focus on whichever element was already active, preserving its
// `:focus-visible` state (which Chromium also turns on after a key press such as Shift or Cmd).
// Track the element that held focus when the window left so returning to the window is treated
// like focus restoration rather than the user moving keyboard focus onto the trigger.
let blurredActiveElement: WeakRef<Element> | null = null;

if (typeof window !== "undefined" && typeof document !== "undefined") {
  const captureActiveOnWindowLeave = () => {
    blurredActiveElement =
      document.activeElement instanceof Element ? new WeakRef(document.activeElement) : null;
  };
  const clearBlurredActive = () => {
    blurredActiveElement = null;
  };
  window.addEventListener("blur", captureActiveOnWindowLeave);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) captureActiveOnWindowLeave();
  });
  window.addEventListener("focus", () => {
    queueMicrotask(clearBlurredActive);
  });
  window.addEventListener("keydown", clearBlurredActive, true);
  window.addEventListener("pointerdown", clearBlurredActive, true);
  window.addEventListener("mousedown", clearBlurredActive, true);
}

/**
 * Tooltips open on keyboard-driven focus (`:focus-visible`) and ignore pointer clicks,
 * overlay focus restoration, and window focus restoration after switching apps or tabs.
 */
export function shouldOpenTooltipOnFocus(event: unknown, _openOnPress: boolean): boolean {
  const target =
    typeof event === "object" && event !== null
      ? (event as { target?: unknown }).target
      : undefined;
  const restored = blurredActiveElement?.deref();
  if (restored !== undefined && target instanceof Element && target === restored) {
    queueMicrotask(() => {
      if (blurredActiveElement?.deref() === target) blurredActiveElement = null;
    });
    return false;
  }
  return !isRestoringOverlayFocus() && focusCameFromKeyboard(event);
}
