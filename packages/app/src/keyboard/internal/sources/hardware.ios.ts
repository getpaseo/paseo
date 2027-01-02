import { requireNativeModule } from "expo-modules-core";
import type {
  ClaimedShortcut,
  HardwareKeyboardEvent,
  HardwareTerminalKey,
  ShortcutClaimPolicy,
} from "./hardware";
import {
  claimIosTerminalKeys,
  createIosHardwareClaimBridge,
  type IosTerminalKeySource,
} from "./ios-claims";
interface HardwareKeyboardModule {
  getHardwareKeyboardPresent(): boolean;
  addListener(event: "onHardwareKeyboardPresenceChanged", handler: () => void): { remove(): void };
  setOverlayKeys(keys: readonly string[]): void;
  setClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void;
  addListener(
    event: "onHardwareKeyboardShortcut",
    handler: (event: HardwareKeyboardEvent) => void,
  ): { remove(): void };
}
const module = requireNativeModule<HardwareKeyboardModule & IosTerminalKeySource>(
  "PaseoHardwareKeyboard",
);
const claimBridge = createIosHardwareClaimBridge(module);
export const hardwareKeyboardClaimPolicy: ShortcutClaimPolicy = "typing-and-terminal-keys";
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
  handler: (event: HardwareTerminalKey) => void,
): () => void {
  return claimIosTerminalKeys(module, handler);
}
export function setHardwareKeyboardOverlayKeys(keys: readonly string[]): void {
  claimBridge.setOverlayKeys(keys);
}
export function setHardwareKeyboardClaimedShortcuts(shortcuts: readonly ClaimedShortcut[]): void {
  claimBridge.setClaimedShortcuts(shortcuts);
}

export function getHardwareKeyboardPresent(): boolean {
  return module.getHardwareKeyboardPresent();
}
export function subscribeHardwareKeyboardPresence(changed: () => void): () => void {
  const subscription = module.addListener("onHardwareKeyboardPresenceChanged", changed);
  return () => subscription.remove();
}
