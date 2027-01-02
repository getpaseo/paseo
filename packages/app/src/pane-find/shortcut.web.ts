import { useEffect } from "react";
import { hasActiveOverlay } from "@/keyboard";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { isFindShortcut } from "./find-shortcut";
import type { PaneFindShortcutInput } from "./shortcut";

// Cmd/Ctrl+F opens find even when focus is outside the pane content.
export function usePaneFindShortcut({ active, onShortcut }: PaneFindShortcutInput): void {
  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || hasActiveOverlay() || isImeComposingKeyboardEvent(event))
        return;
      if (isFindShortcut(event, { isMac: getShortcutOs() === "mac" }) && onShortcut()) {
        event.preventDefault();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, onShortcut]);
}
