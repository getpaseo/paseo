/**
 * How what is shown in a sheet pane leaves it. A second entry point beside the pane itself: this
 * one imports no panel, so anything a panel renders can use it without an import cycle.
 */

import { createContext, useCallback, useContext } from "react";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

interface SheetPaneExit {
  close: () => void;
  opener: WorkspaceTabTarget | null;
}

/** Provided by `SheetPane`. */
export const SheetPaneExitContext = createContext<SheetPaneExit | null>(null);

/**
 * Leaves the sheet the calling pane is shown in, if any, on the way to `destination`. Answers
 * whether closing the sheet already lands there, so the caller navigates only when it does not.
 */
export function useLeaveSheet(): (destination: WorkspaceTabTarget) => boolean {
  const exit = useContext(SheetPaneExitContext);
  return useCallback(
    (destination) => {
      if (!exit) return false;
      exit.close();
      return exit.opener !== null && workspaceTabTargetsEqual(exit.opener, destination);
    },
    [exit],
  );
}

/** Closes the sheet the caller is shown in, if any, so that a screen opened next is not under it. */
export function useCloseSheet(): () => void {
  const exit = useContext(SheetPaneExitContext);
  return useCallback(() => exit?.close(), [exit]);
}
