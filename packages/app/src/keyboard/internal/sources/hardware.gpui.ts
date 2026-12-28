import type { ClaimedShortcut, HardwareKeyboardEvent, ShortcutClaimPolicy } from "./hardware";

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
export function setHardwareKeyboardOverlayKeys(_keys: readonly string[]): void {}

export const hardwareKeyboardClaimPolicy: ShortcutClaimPolicy = "every-shortcut";

let claimedShortcuts: readonly ClaimedShortcut[] = [];
const claimListeners = new Set<(shortcuts: readonly ClaimedShortcut[]) => void>();

// The runtime moves Tab focus itself, claimed or not.
export function setHardwareKeyboardClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void {
  claimedShortcuts = shortcuts;
  for (const listener of claimListeners) listener(shortcuts);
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

/** A desktop window always has a keyboard. */
export function getHardwareKeyboardPresent(): boolean {
  return true;
}
export function subscribeHardwareKeyboardPresence(_changed: () => void): () => void {
  return () => {};
}
