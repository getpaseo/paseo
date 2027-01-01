import type {
  ClaimedShortcut,
  HardwareKeyboardEvent,
  HardwareTerminalKey,
  ShortcutClaimPolicy,
} from "./hardware";

/**
 * The `nativeEvent` of a GPUI `onKeyDown`/`onKeyUp`: web key names, the
 * physical `code`, and `metaKey` for Command on macOS (Windows key elsewhere).
 */
export interface GpuiKeyEvent {
  key: string;
  code: string;
  repeat: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

// GPUI sends a key to the focused view and it bubbles through React to the
// app's `KeyboardRoot`, which forwards every press here. An interactive native
// component is the exception: a press it claims never reaches React, so it needs
// the app's shortcuts up front to leave them unclaimed. Overlay keys are not
// handed over.
const handlers = new Set<(event: HardwareKeyboardEvent) => void>();

export function forwardGpuiKeyEvent(event: GpuiKeyEvent, phase: "down" | "up"): void {
  const input: HardwareKeyboardEvent = {
    key: event.key,
    code: event.code,
    repeat: event.repeat,
    altKey: event.altKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    shiftKey: event.shiftKey,
    isComposing: false,
    phase,
  };
  for (const handler of handlers) handler(input);
}

export function subscribeHardwareKeyboard(
  handler: (event: HardwareKeyboardEvent) => void,
): () => void {
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}
/**
 * Whether native `Tab` / `Shift+Tab` focus traversal should be suppressed on a
 * GPUI window so JavaScript key handlers receive those keys without moving focus.
 */
export interface TabNavigationSuppression {
  tab: boolean;
  shiftTab: boolean;
}

/**
 * Whether native accessibility click synthesis on unmodified `Enter` / `Space`
 * should be suppressed on a GPUI window while the active overlay owns those keys.
 */
export interface KeyActivationSuppression {
  enter: boolean;
  space: boolean;
}

/**
 * Computes which plain Tab directions JavaScript currently owns from the active
 * overlay's declared keys and the app's claimed shortcuts. Modified shortcuts
 * (such as `Ctrl+Tab` or `Cmd+Tab`) never suppress unmodified Tab traversal.
 */
export function resolveTabNavigationSuppression(
  overlayKeys: readonly string[],
  claimedShortcuts: readonly ClaimedShortcut[],
): TabNavigationSuppression {
  let tab = overlayKeys.includes("Tab");
  let shiftTab = overlayKeys.includes("Shift+Tab");
  for (const shortcut of claimedShortcuts) {
    if (shortcut.code !== "Tab" || shortcut.ctrl || shortcut.meta || shortcut.alt) {
      continue;
    }
    if (shortcut.shift) {
      shiftTab = true;
    } else {
      tab = true;
    }
    if (tab && shiftTab) break;
  }
  return { tab, shiftTab };
}

/**
 * Computes which unmodified click-activation keys the active overlay owns so
 * native accessibility click synthesis does not double-activate focused controls.
 */
export function resolveKeyActivationSuppression(
  overlayKeys: readonly string[],
): KeyActivationSuppression {
  return {
    enter: overlayKeys.includes("Enter"),
    space: overlayKeys.includes("Space") || overlayKeys.includes(" "),
  };
}

let overlayKeys: readonly string[] = [];
let claimedShortcuts: readonly ClaimedShortcut[] = [];
let tabSuppression: TabNavigationSuppression = { tab: false, shiftTab: false };
let keyActivationSuppression: KeyActivationSuppression = { enter: false, space: false };
const claimListeners = new Set<(shortcuts: readonly ClaimedShortcut[]) => void>();
const tabSuppressionListeners = new Set<(next: TabNavigationSuppression) => void>();
const keyActivationSuppressionListeners = new Set<(next: KeyActivationSuppression) => void>();

function notifyTabSuppressionIfChanged(): void {
  const next = resolveTabNavigationSuppression(overlayKeys, claimedShortcuts);
  if (next.tab === tabSuppression.tab && next.shiftTab === tabSuppression.shiftTab) {
    return;
  }
  tabSuppression = next;
  for (const listener of tabSuppressionListeners) listener(next);
}

function notifyKeyActivationSuppressionIfChanged(): void {
  const next = resolveKeyActivationSuppression(overlayKeys);
  if (
    next.enter === keyActivationSuppression.enter &&
    next.space === keyActivationSuppression.space
  ) {
    return;
  }
  keyActivationSuppression = next;
  for (const listener of keyActivationSuppressionListeners) listener(next);
}

export function subscribeHardwareTerminalKeys(
  _handler: (event: HardwareTerminalKey) => void,
): () => void {
  return () => {};
}
export function setHardwareKeyboardOverlayKeys(keys: readonly string[]): void {
  overlayKeys = keys;
  notifyTabSuppressionIfChanged();
  notifyKeyActivationSuppressionIfChanged();
}

export const hardwareKeyboardClaimPolicy: ShortcutClaimPolicy = "every-shortcut";

export function setHardwareKeyboardClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void {
  claimedShortcuts = shortcuts;
  for (const listener of claimListeners) listener(shortcuts);
  notifyTabSuppressionIfChanged();
}

/** Calls `listener` with the current shortcuts, then on every change. */
export function subscribeHardwareKeyboardClaimedShortcuts(
  listener: (shortcuts: readonly ClaimedShortcut[]) => void,
): () => void {
  claimListeners.add(listener);
  listener(claimedShortcuts);
  return () => {
    claimListeners.delete(listener);
  };
}

/** Calls `listener` with the current Tab suppression state, then whenever it changes. */
export function subscribeHardwareKeyboardTabSuppression(
  listener: (next: TabNavigationSuppression) => void,
): () => void {
  tabSuppressionListeners.add(listener);
  listener(tabSuppression);
  return () => {
    tabSuppressionListeners.delete(listener);
  };
}

/** Calls `listener` with the current Enter/Space activation suppression state, then on change. */
export function subscribeHardwareKeyboardKeyActivationSuppression(
  listener: (next: KeyActivationSuppression) => void,
): () => void {
  keyActivationSuppressionListeners.add(listener);
  listener(keyActivationSuppression);
  return () => {
    keyActivationSuppressionListeners.delete(listener);
  };
}

/** A desktop window always has a keyboard. */
export function getHardwareKeyboardPresent(): boolean {
  return true;
}
export function subscribeHardwareKeyboardPresence(_changed: () => void): () => void {
  return () => {};
}
