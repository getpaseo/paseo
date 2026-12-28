import type {
  WorkspacePortForwardEndpoint,
  WorkspacePortForwardRequest,
  WorkspacePortForwardResponse,
  WorkspacePortForwardScope,
} from "@getpaseo/protocol/workspace-port-forward";
import type { WorkspaceDescriptor } from "@/stores/session-store";

export type WorkspacePortForwardAction = Exclude<WorkspacePortForwardRequest["action"], "prune">;
export type WorkspacePortForwardTarget = WorkspacePortForwardScope & WorkspacePortForwardEndpoint;
export type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

export interface WorkspacePortForwardLifetimeInput extends WorkspacePortForwardScope {
  workspace: Pick<WorkspaceDescriptor, "scripts"> | null | undefined;
  focused: boolean;
}

export function resolveWorkspacePortForwardTarget(
  _script: WorkspaceScript,
  _scope: Partial<WorkspacePortForwardScope>,
): WorkspacePortForwardTarget | null {
  return null;
}

export async function invokeWorkspacePortForward(
  _action: WorkspacePortForwardAction,
  _target: WorkspacePortForwardTarget,
): Promise<WorkspacePortForwardResponse> {
  throw new Error("Local workspace forwarding requires the desktop app");
}

export function useWorkspacePortForwardLifetime(_input: WorkspacePortForwardLifetimeInput): void {}
