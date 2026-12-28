import type { KeyboardShortcutInput } from "../key-event";
export interface HardwareKeyboardEvent extends KeyboardShortcutInput {
  isComposing: boolean;
  phase: "down" | "up";
}
/** A shortcut the app takes from the focused control, by DOM `code`. */
export interface ClaimedShortcut {
  code: string;
  shift: boolean;
  alt: boolean;
  ctrl?: true;
  meta?: true;
}
/**
 * Which shortcuts the focused control would swallow without a claim: only keys a
 * text control types or acts on, or every shortcut because it sees each press first.
 */
export type ShortcutClaimPolicy = "typing-keys" | "every-shortcut";
export const hardwareKeyboardClaimPolicy: ShortcutClaimPolicy = "typing-keys";
export function subscribeHardwareKeyboard(
  _handler: (event: HardwareKeyboardEvent) => void,
): () => void {
  return () => {};
}
export function setHardwareKeyboardOverlayKeys(_keys: readonly string[]): void {}
export function setHardwareKeyboardClaimedShortcuts(_shortcuts: readonly ClaimedShortcut[]): void {}
/** For a view that reads keys natively and has to leave the app's shortcuts to it. */
export function subscribeHardwareKeyboardClaimedShortcuts(
  _listener: (shortcuts: readonly ClaimedShortcut[]) => void,
): () => void {
  return () => {};
}

export function getHardwareKeyboardPresent(): boolean {
  return false;
}
export function subscribeHardwareKeyboardPresence(_changed: () => void): () => void {
  return () => {};
}
