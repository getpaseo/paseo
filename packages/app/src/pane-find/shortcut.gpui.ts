import { useEffect } from "react";
import { hasActiveOverlay, subscribeHardwareKeyboard } from "@/keyboard";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { isFindShortcut } from "./find-shortcut";
import type { PaneFindShortcutInput } from "./shortcut";

// Cmd/Ctrl+F opens find even when focus is outside the pane content. Native
// views leave the keystroke unclaimed, so it arrives here like any other.
export function usePaneFindShortcut({ active, onShortcut }: PaneFindShortcutInput): void {
  useEffect(() => {
    if (!active) return;
    return subscribeHardwareKeyboard((event) => {
      if (event.phase !== "down" || hasActiveOverlay()) return;
      if (isFindShortcut(event, { isMac: getShortcutOs() === "mac" })) onShortcut();
    });
  }, [active, onShortcut]);
}
