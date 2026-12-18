import type {
  WorkspacePortForwardEndpoint,
  WorkspacePortForwardScope,
} from "@getpaseo/protocol/workspace-port-forward";
import type { WorkspaceDescriptor } from "@/stores/session-store";

interface ConnectedWorkspace extends WorkspacePortForwardScope {
  connectionId: string;
}

export function createWorkspacePortForwardLifetime(
  prune: (scope: WorkspacePortForwardScope, endpoints: WorkspacePortForwardEndpoint[]) => void,
) {
  let observed: ConnectedWorkspace | null = null;

  function close(): void {
    if (!observed) return;
    const { serverId, workspaceId } = observed;
    observed = null;
    prune({ serverId, workspaceId }, []);
  }

  function update({
    scope,
    scripts,
  }: {
    scope: ConnectedWorkspace | null;
    scripts: WorkspaceDescriptor["scripts"] | undefined;
  }): void {
    if (!scope || !scripts) {
      close();
      return;
    }
    if (
      observed &&
      (observed.serverId !== scope.serverId ||
        observed.workspaceId !== scope.workspaceId ||
        observed.connectionId !== scope.connectionId)
    ) {
      close();
    }
    observed = scope;
    const { serverId, workspaceId } = scope;
    const endpoints = scripts.flatMap(({ type, terminalId, port, lifecycle }) =>
      type === "service" && lifecycle === "running" && terminalId && port
        ? [{ terminalId, port }]
        : [],
    );
    prune({ serverId, workspaceId }, endpoints);
  }

  return { close, update };
}
