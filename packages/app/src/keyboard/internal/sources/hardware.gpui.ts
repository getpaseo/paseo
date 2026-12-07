import type { ClaimedShortcut, HardwareKeyboardEvent } from "./hardware";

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
// app's `KeyboardRoot`, which forwards every press here. Nothing native sits in
// between, so there are no overlay keys or claimed shortcuts to hand over.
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
// @react-native-gpui/core@paseo-4 moves Tab focus natively in node_view.rs without a claim API;
// suppressing Tab focus changes for claimed shortcuts requires a runtime update.
export function setHardwareKeyboardClaimedShortcuts(_shortcuts: readonly ClaimedShortcut[]): void {}

/** A desktop window always has a keyboard. */
export function getHardwareKeyboardPresent(): boolean {
  return true;
}
export function subscribeHardwareKeyboardPresence(_changed: () => void): () => void {
  return () => {};
}
