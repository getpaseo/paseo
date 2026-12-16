import type { WorkspaceRef } from "@/workspace/ref";
import {
  createWorkspaceCommands,
  type WorkspaceCommands,
  type WorkspaceHostPort,
} from "./commands";

export interface WorkspaceScreenModel {
  readonly workspace: WorkspaceRef;
  readonly commands: WorkspaceCommands;
  dispose(): void;
}

export function createWorkspaceScreenModel(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
): WorkspaceScreenModel {
  const { commands, dispose } = createWorkspaceCommands(workspace, host);
  return {
    workspace,
    commands,
    dispose,
  };
}
