import type { TerminalKeyEvent } from "@/components/terminal-emulator-contract";
import { hasFocusManagingOverlay, type HardwareTerminalKey } from "@/keyboard";
import { resolveMacTerminalEditingShortcut } from "@/utils/terminal-keys";

export type NativeTerminalKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";

export interface NativeTerminalKeyEvent {
  key: NativeTerminalKey;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

export type NativeTerminalKeyHandler = (event: NativeTerminalKeyEvent) => Promise<void> | void;

export function resolveNativeTerminalKey(key: string): NativeTerminalKey | null {
  switch (key) {
    case "ArrowUp":
    case "ArrowDown":
    case "ArrowLeft":
    case "ArrowRight":
      return key;
    default:
      return null;
  }
}

/**
 * Physical keyboards report the DOM `code`. UIKit leaves `key` as a sentinel
 * for Left/Right, so the code is the only reliable identifier there.
 */
export function resolveHardwareTerminalKey(input: {
  key?: string;
  code?: string;
}): NativeTerminalKey | null {
  return resolveNativeTerminalKey(input.code ?? "") ?? resolveNativeTerminalKey(input.key ?? "");
}

export function createNativeTerminalKeyEvent(
  key: NativeTerminalKey,
  modifiers: { ctrl?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {},
): NativeTerminalKeyEvent {
  return {
    key,
    ctrl: modifiers.ctrl ?? false,
    shift: modifiers.shift ?? false,
    alt: modifiers.alt ?? false,
    meta: modifiers.meta ?? false,
  };
}

export function createHardwareTerminalKeyHandler(target: {
  sendInput: (data: string) => void;
  sendKey: (event: TerminalKeyEvent) => void;
}): (event: HardwareTerminalKey) => void {
  return ({ key, ctrl, alt, meta }) => {
    if (hasFocusManagingOverlay()) return;
    const editingSequence = resolveMacTerminalEditingShortcut({
      key,
      ctrlKey: ctrl,
      shiftKey: false,
      altKey: alt,
      metaKey: meta,
    });
    if (editingSequence !== null) {
      target.sendInput(editingSequence);
      return;
    }
    target.sendKey({ key, ctrl, shift: false, alt, meta });
  };
}
