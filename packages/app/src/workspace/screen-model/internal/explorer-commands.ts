import type { WorkspaceCommandContext } from "./host";

export type WorkspaceExplorerView = "files" | "changes";

/** `isCompact` is the caller's layout fact; the model does not know the form factor. */
export interface WorkspaceExplorerCommands {
  toggle(input: { isCompact: boolean }): void;
  openView(view: WorkspaceExplorerView, input: { isCompact: boolean }): void;
}

export function createWorkspaceExplorerCommands({
  workspaceKey,
  host,
}: WorkspaceCommandContext): WorkspaceExplorerCommands {
  return {
    toggle({ isCompact }) {
      host.explorer.toggle({ isCompact, workspaceKey });
    },
    openView(view, { isCompact }) {
      host.explorer.openView({ isCompact, workspaceKey, view });
    },
  };
}
