import { useEffect } from "react";
import { hasActiveOverlay } from "@/keyboard";
import { findShortcutPlatform, isFindShortcut } from "@/pane-find";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import type { FileFindShortcutInput } from "./shortcut";

// Cmd/Ctrl+F opens find even when focus is outside the editor.
export function useFileFindShortcut({ active, onShortcut }: FileFindShortcutInput): void {
  useEffect(() => {
    if (!active) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || hasActiveOverlay() || isImeComposingKeyboardEvent(event))
        return;
      if (isFindShortcut(event, findShortcutPlatform()) && onShortcut()) {
        event.preventDefault();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, onShortcut]);
}
