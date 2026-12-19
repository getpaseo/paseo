import { FOCUSED_PANE_PLACEMENT } from "@/stores/workspace-layout-store";
import {
  createWorkspaceFileTabTarget,
  normalizeWorkspaceFileLocation,
  type WorkspaceFileLocation,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import type { WorkspaceCommandContext } from "./host";

export interface WorkspaceFileCommands {
  /** Opens a file in the focused pane and reveals it. */
  open(location: WorkspaceFileLocation, parentTabId?: string | null): void;
  /** Opens a file in the main area or beside it, according to the user's preference. */
  openPreferred(input: { location: WorkspaceFileLocation; parentTabId?: string | null }): void;
  /** Opens a file the user asked for from inside a pane's tab. */
  openFromPane(input: {
    request: WorkspaceFileOpenRequest;
    paneId?: string | null;
    parentTabId: string;
    focusPaneBeforeOpen?: boolean;
  }): void;
}

export function createWorkspaceFileCommands(
  context: WorkspaceCommandContext,
): WorkspaceFileCommands {
  const { workspaceKey, host, commands, live } = context;

  const files: WorkspaceFileCommands = {
    open(location, parentTabId) {
      const normalizedLocation = normalizeWorkspaceFileLocation(location);
      if (!normalizedLocation) {
        return;
      }
      const tabId = commands.tabs.open(createWorkspaceFileTabTarget(normalizedLocation), {
        placement: FOCUSED_PANE_PLACEMENT,
        ...(parentTabId ? { parentTabId } : {}),
      });
      if (tabId) {
        commands.tabs.reveal(tabId);
      }
    },
    openPreferred(input) {
      const location = normalizeWorkspaceFileLocation(input.location);
      const screen = live();
      if (!location || !screen) {
        return;
      }
      host.openTarget.preferred({
        workspaceKey,
        target: createWorkspaceFileTabTarget(location),
        source: "chatFiles",
        preferences: screen.openInSidePane,
        parentTabId: input.parentTabId,
      });
    },
    openFromPane({ request, paneId, parentTabId, focusPaneBeforeOpen }) {
      if (focusPaneBeforeOpen && paneId) {
        commands.panes.focus(paneId);
      }
      if (request.disposition === "side") {
        const location = normalizeWorkspaceFileLocation(request.location);
        if (!location) {
          return;
        }
        host.openTarget.beside({
          workspaceKey,
          target: createWorkspaceFileTabTarget(location),
          parentTabId,
        });
        return;
      }
      if (request.disposition === "preferred") {
        files.openPreferred({ location: request.location, parentTabId });
        return;
      }
      files.open(request.location, parentTabId);
    },
  };
  return files;
}
