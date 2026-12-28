import { useEffect } from "react";
import { hasActiveOverlay, subscribeHardwareKeyboard } from "@/keyboard";
import { findShortcutPlatform, isFindShortcut } from "@/pane-find";
import type { TerminalFindShortcutInput } from "./terminal-find-shortcut";

// Cmd/Ctrl+F opens find even when focus is outside the emulator. The terminal
// view leaves the keystroke unclaimed, so it arrives here like any other.
export function useTerminalFindShortcut({ active, onShortcut }: TerminalFindShortcutInput): void {
  useEffect(() => {
    if (!active) return;
    return subscribeHardwareKeyboard((event) => {
      if (event.phase !== "down" || hasActiveOverlay()) return;
      if (isFindShortcut(event, findShortcutPlatform())) onShortcut();
    });
  }, [active, onShortcut]);
}
