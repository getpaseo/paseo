import { useEffect } from "react";
import { hasActiveOverlay, subscribeHardwareKeyboard } from "@/keyboard";
import { findShortcutPlatform, isFindShortcut } from "@/pane-find";
import type { FileFindShortcutInput } from "./shortcut";

// Cmd/Ctrl+F opens find even when focus is outside the editor. The native
// editor leaves the keystroke unclaimed, so it arrives here like any other.
export function useFileFindShortcut({ active, onShortcut }: FileFindShortcutInput): void {
  useEffect(() => {
    if (!active) return;
    return subscribeHardwareKeyboard((event) => {
      if (event.phase !== "down" || hasActiveOverlay()) return;
      if (isFindShortcut(event, findShortcutPlatform())) onShortcut();
    });
  }, [active, onShortcut]);
}
