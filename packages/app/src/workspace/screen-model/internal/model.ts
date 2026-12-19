import type { WorkspaceRef } from "@/workspace/ref";
import { createWorkspaceCommands, type WorkspaceCommands } from "./commands";
import type { WorkspaceHostPort, WorkspaceScreenLive } from "./host";
import type { TerminalCreateView } from "./terminal-create-queue";

export interface WorkspaceScreenModel {
  readonly workspace: WorkspaceRef;
  readonly commands: WorkspaceCommands;
  /** Terminal creation as the mounted screen sees it. Requests go through `commands.create`. */
  readonly terminals: TerminalCreateView;
  /**
   * Publishes what the mounted screen's hooks know. Commands read it when they run. Returns the
   * unbind function, which only unbinds the same `live` object.
   */
  bindScreen(live: WorkspaceScreenLive): () => void;
  dispose(): void;
}

export function createWorkspaceScreenModel(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
): WorkspaceScreenModel {
  const { commands, terminals, bindScreen, dispose } = createWorkspaceCommands(workspace, host);
  return {
    workspace,
    commands,
    terminals: {
      getSnapshot: terminals.getSnapshot,
      subscribe: terminals.subscribe,
      observe: terminals.observe,
    },
    bindScreen,
    dispose,
  };
}
