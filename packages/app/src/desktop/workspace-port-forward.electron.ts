import { useEffect, useState } from "react";
import {
  workspacePortForwardResponseSchema,
  type WorkspacePortForwardEndpoint,
  type WorkspacePortForwardResponse,
  type WorkspacePortForwardScope,
} from "@getpaseo/protocol/workspace-port-forward";
import { installBrowserProxyRendererBridge, readHostBrowserRouting } from "@/desktop/browser/proxy";
import { getDesktopHost } from "@/desktop/host";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import type {
  WorkspacePortForwardAction,
  WorkspacePortForwardLifetimeInput,
  WorkspacePortForwardTarget,
  WorkspaceScript,
} from "./workspace-port-forward";
import { createWorkspacePortForwardLifetime } from "./workspace-port-forward-lifetime";

export function resolveWorkspacePortForwardTarget(
  script: WorkspaceScript,
  { serverId, workspaceId }: Partial<WorkspacePortForwardScope>,
): WorkspacePortForwardTarget | null {
  if (
    !serverId ||
    !workspaceId ||
    script.type !== "service" ||
    script.lifecycle !== "running" ||
    !script.port ||
    !script.terminalId
  ) {
    return null;
  }
  const routing = readHostBrowserRouting(serverId);
  if (routing.kind !== "remote" || routing.support !== "supported") return null;
  return { serverId, workspaceId, port: script.port, terminalId: script.terminalId };
}

export async function invokeWorkspacePortForward(
  action: WorkspacePortForwardAction,
  target: WorkspacePortForwardTarget,
): Promise<WorkspacePortForwardResponse> {
  const forward = getDesktopHost()?.browser?.workspacePortForward;
  if (!forward) throw new Error("Local workspace forwarding requires the desktop app");
  if (action === "start") {
    const routing = readHostBrowserRouting(target.serverId);
    if (routing.kind !== "remote" || routing.support !== "supported") {
      throw new Error("The remote host does not support workspace forwarding");
    }
    installBrowserProxyRendererBridge();
    return workspacePortForwardResponseSchema.parse(
      await forward({ ...target, action, target: routing.target }),
    );
  }
  return workspacePortForwardResponseSchema.parse(await forward({ ...target, action }));
}

function prune(scope: WorkspacePortForwardScope, endpoints: WorkspacePortForwardEndpoint[]): void {
  void getDesktopHost()
    ?.browser?.workspacePortForward?.({ ...scope, action: "prune", endpoints })
    .catch((error: unknown) => {
      console.warn("Could not clean up workspace port forwards", error);
    });
}

export function useWorkspacePortForwardLifetime({
  serverId,
  workspaceId,
  workspace,
  focused,
}: WorkspacePortForwardLifetimeInput): void {
  const host = useHostRuntimeSnapshot(serverId);
  const connectionId = host?.connectionStatus === "online" ? host.activeConnectionId : null;
  const scripts = workspace?.scripts;
  const [lifetime] = useState(() => createWorkspacePortForwardLifetime(prune));
  useEffect(() => {
    const scope =
      focused && serverId && workspaceId && connectionId
        ? { serverId, workspaceId, connectionId }
        : null;
    lifetime.update({ scope, scripts });
  }, [connectionId, focused, lifetime, scripts, serverId, workspaceId]);
  useEffect(() => lifetime.close, [lifetime]);
}
