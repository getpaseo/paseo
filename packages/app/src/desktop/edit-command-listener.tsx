import { useEffect } from "react";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { type EditCommand, runEditCommand } from "./edit-command";

interface EditCommandEvent {
  command: EditCommand;
}

/** Applies the desktop Edit menu's Undo and Redo to the editor that has focus. */
export function EditCommandListener() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listenToDesktopEvent<EditCommandEvent>("edit-command", ({ command }) => {
      runEditCommand(command);
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
        return;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  return null;
}
