const STYLE_ID = "paseo-web-focus-styles";
const KEYBOARD_NAV_ATTR = "data-keyboard-nav";

const FOCUS_STYLES = `
*:focus {
  outline: none;
}

:where(html[${KEYBOARD_NAV_ATTR}="true"]) :where(
  a[href],
  button:not(:disabled),
  input:not(:disabled),
  select:not(:disabled),
  textarea:not(:disabled),
  summary,
  [role="button"]:not([aria-disabled="true"]),
  [role="link"]:not([aria-disabled="true"]),
  [role="tab"]:not([aria-disabled="true"]),
  [role="checkbox"]:not([aria-disabled="true"]),
  [role="radio"]:not([aria-disabled="true"]),
  [role="combobox"]:not([aria-disabled="true"]),
  [role="slider"]:not([aria-disabled="true"]),
  [role="menuitem"]:not([aria-disabled="true"]),
  [tabindex]:not([tabindex="-1"]):not([role="switch"]):not([aria-disabled="true"])
):focus {
  outline: 2px solid var(--colors-ring, #20744a);
  outline-offset: 2px;
}

:where(html[${KEYBOARD_NAV_ATTR}="true"]) [role="switch"]:not([aria-disabled="true"]):focus > [data-switch-track="true"] {
  outline: 2px solid var(--colors-ring, #20744a);
  outline-offset: 2px;
}
`;

interface PendingTabCheck {
  event: KeyboardEvent;
  activeBefore: Element | null;
  previousState: boolean;
  wrapped: boolean;
  timerId: ReturnType<typeof setTimeout>;
}

let installCount = 0;
let keyboardNavActive = false;
let pendingTabCheck: PendingTabCheck | null = null;
let installedStyle: HTMLStyleElement | null = null;

function syncAttribute(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (keyboardNavActive) {
    root.setAttribute(KEYBOARD_NAV_ATTR, "true");
  } else {
    root.removeAttribute(KEYBOARD_NAV_ATTR);
  }
}

function setKeyboardNavActive(next: boolean): void {
  if (keyboardNavActive === next) return;
  keyboardNavActive = next;
  syncAttribute();
}

function clearPendingTabCheck(): void {
  if (!pendingTabCheck) return;
  clearTimeout(pendingTabCheck.timerId);
  pendingTabCheck = null;
}

function finalizePendingTabCheck(): void {
  const pending = pendingTabCheck;
  if (!pending) return;
  clearPendingTabCheck();
  if (
    !pending.wrapped &&
    pending.event.defaultPrevented &&
    typeof document !== "undefined" &&
    document.activeElement === pending.activeBefore
  ) {
    setKeyboardNavActive(pending.previousState);
  }
}

export interface FocusModalityKeyEvent {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
}

export function isTabNavigationKey(event: FocusModalityKeyEvent): boolean {
  return (
    event.key === "Tab" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing
  );
}

function isShortcutOrDismissKey(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return event.key !== "Control" && event.key !== "Meta" && event.key !== "Alt";
  }
  return event.key === "Escape";
}

function handleKeyDownCapture(event: KeyboardEvent): void {
  if (isTabNavigationKey(event)) {
    clearPendingTabCheck();
    const activeBefore = typeof document !== "undefined" ? document.activeElement : null;
    const previousState = keyboardNavActive;
    setKeyboardNavActive(true);
    const timerId = setTimeout(finalizePendingTabCheck, 0);
    pendingTabCheck = { event, activeBefore, previousState, wrapped: false, timerId };
    return;
  }

  if (isShortcutOrDismissKey(event)) {
    suppressWebFocusRing();
  }
}

function handleKeyDownBubble(event: KeyboardEvent): void {
  if (pendingTabCheck?.event === event) {
    finalizePendingTabCheck();
  }
}

function handlePointerDown(): void {
  suppressWebFocusRing();
}

export function isWebFocusModalityInstalled(): boolean {
  return installCount > 0;
}

export function isWebKeyboardFocusNavActive(): boolean {
  return keyboardNavActive;
}

export function suppressWebFocusRing(): void {
  clearPendingTabCheck();
  setKeyboardNavActive(false);
}

export function markWebKeyboardFocusNav(): void {
  if (pendingTabCheck) {
    pendingTabCheck.wrapped = true;
  }
  setKeyboardNavActive(true);
}

/**
 * Installs desktop-web keyboard focus-ring modality: only explicit Tab / Shift+Tab navigation
 * activates focus rings on interactive elements, while pointer input, shortcuts, and programmatic
 * overlay focus/restore leave surfaces free of stray outlines.
 */
export function installWebFocusModality(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  installCount += 1;
  if (installCount === 1) {
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = FOCUS_STYLES;
      // Prepend so component classes (such as outlineWidth: 0 on FormTextInput or
      // outlineOffset: -2 on IconButtonChrome) keep equal-specificity source-order priority.
      document.head.prepend(style);
      installedStyle = style;
    }
    window.addEventListener("keydown", handleKeyDownCapture, true);
    window.addEventListener("keydown", handleKeyDownBubble, false);
    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("mousedown", handlePointerDown, true);
    syncAttribute();
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    installCount = Math.max(0, installCount - 1);
    if (installCount === 0) {
      window.removeEventListener("keydown", handleKeyDownCapture, true);
      window.removeEventListener("keydown", handleKeyDownBubble, false);
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("mousedown", handlePointerDown, true);
      installedStyle?.remove();
      installedStyle = null;
      suppressWebFocusRing();
    }
  };
}
