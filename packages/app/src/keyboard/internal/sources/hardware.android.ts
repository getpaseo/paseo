import { requireNativeModule } from "expo-modules-core";
import type {
  ClaimedShortcut,
  HardwareKeyboardEvent,
  HardwareTerminalKey,
  ShortcutClaimPolicy,
} from "./hardware";
interface HardwareKeyboardModule {
  getHardwareKeyboardPresent(): boolean;
  addListener(event: "onHardwareKeyboardPresenceChanged", handler: () => void): { remove(): void };
  setOverlayKeys(keys: readonly string[]): void;
  addListener(
    event: "onHardwareKeyboardShortcut",
    handler: (event: HardwareKeyboardEvent) => void,
  ): { remove(): void };
}
const module = requireNativeModule<HardwareKeyboardModule>("PaseoHardwareKeyboard");
export const hardwareKeyboardClaimPolicy: ShortcutClaimPolicy = "typing-keys";
export function subscribeHardwareKeyboardClaimedShortcuts(
  _listener: (shortcuts: readonly ClaimedShortcut[]) => void,
): () => void {
  return () => {};
}
export function subscribeHardwareKeyboard(
  handler: (event: HardwareKeyboardEvent) => void,
): () => void {
  const subscription = module.addListener("onHardwareKeyboardShortcut", handler);
  return () => subscription.remove();
}
export function subscribeHardwareTerminalKeys(
  _handler: (event: HardwareTerminalKey) => void,
): () => void {
  return () => {};
}
export function setHardwareKeyboardOverlayKeys(keys: readonly string[]): void {
  module.setOverlayKeys(keys);
}
// A focused Android EditText types nothing for Tab, Shift+Tab or Alt+Shift+[,
// so there is no character to take from it.
export function setHardwareKeyboardClaimedShortcuts(_shortcuts: readonly ClaimedShortcut[]): void {}

export function getHardwareKeyboardPresent(): boolean {
  return module.getHardwareKeyboardPresent();
}
export function subscribeHardwareKeyboardPresence(changed: () => void): () => void {
  const subscription = module.addListener("onHardwareKeyboardPresenceChanged", changed);
  return () => subscription.remove();
}
