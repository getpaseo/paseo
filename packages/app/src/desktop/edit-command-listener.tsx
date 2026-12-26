import { useEffect } from "react";
import { getIsElectronRuntime } from "@/constants/layout";
import { getDesktopHost } from "@/desktop/host";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { type EditCommand, runEditCommand } from "./edit-command";

interface EditCommandEvent {
  command: EditCommand;
  requestId: string;
}

/** Applies the desktop Edit menu's Undo and Redo to the editor that has focus. */
export function EditCommandListener() {
  useEffect(() => {
    if (!getIsElectronRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    listenToDesktopEvent<EditCommandEvent>("edit-command", ({ command, requestId }) => {
      const handled = runEditCommand(command);
      void getDesktopHost()?.menu?.reportEditCommand?.(requestId, handled);
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
        return;
      })
      .catch((error: unknown) => {
        console.warn("[EditCommandListener] Could not subscribe to the Edit menu", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  return null;
}
