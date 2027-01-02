import { isRestoringOverlayFocus } from "@/keyboard";
import { focusCameFromKeyboard } from "./focus-origin";

// When a browser window or tab blurs and later regains focus (e.g. Cmd+Tab or switching via
// the Dock), Chromium fires `window` `focus`, runs a microtask checkpoint, and then re-fires
// `focus`/`focusin` on whichever element was already active (preserving `:focus-visible`,
// which Chromium also enables after a key press such as Shift or Cmd).
// Keep the saved element through that restored focus event and clear it on the next user
// interaction, focus move, or microtask after the restored focus is suppressed.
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
  document.addEventListener(
    "focusin",
    (event) => {
      const restored = blurredActiveElement?.deref();
      if (restored !== undefined && event.target !== restored) {
        blurredActiveElement = null;
      }
    },
    true,
  );
  window.addEventListener("keydown", clearBlurredActive, true);
  window.addEventListener("pointerdown", clearBlurredActive, true);
  window.addEventListener("mousedown", clearBlurredActive, true);
  window.addEventListener("touchstart", clearBlurredActive, true);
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
