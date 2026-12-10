import type { HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { normalizeWorkspaceOpaqueId } from "@/utils/workspace-identity";

export type AgentRouteLookup =
  | { kind: "idle" }
  | { kind: "fetching" }
  | { kind: "found"; workspaceId: string | null | undefined }
  | { kind: "failed"; error: string };

export type AgentRouteResolution =
  | { kind: "invalid" }
  | { kind: "resolved"; workspaceId: string }
  | {
      kind: "waitingForHost";
      connectionStatus: Exclude<HostRuntimeConnectionStatus, "online">;
    }
  | { kind: "fetchingAgent" }
  | { kind: "notFound" }
  | { kind: "lookupError"; error: string };

export function resolveAgentRoute(input: {
  serverId: string;
  agentId: string;
  cachedWorkspaceId: string | null | undefined;
  cachedWorkspaceExists?: boolean;
  connectionStatus: HostRuntimeConnectionStatus;
  lookup: AgentRouteLookup;
  hasHydratedWorkspaces: boolean;
  hasHydratedLayout: boolean;
}): AgentRouteResolution {
  if (!input.serverId || !input.agentId) {
    return { kind: "invalid" };
  }

  const cachedWorkspaceId = normalizeWorkspaceOpaqueId(input.cachedWorkspaceId);
  if (
    cachedWorkspaceId &&
    input.hasHydratedLayout &&
    (input.hasHydratedWorkspaces || input.cachedWorkspaceExists)
  ) {
    return { kind: "resolved", workspaceId: cachedWorkspaceId };
  }

  const hydrationPending = !input.hasHydratedWorkspaces || !input.hasHydratedLayout;
  if (hydrationPending && input.connectionStatus === "online") return { kind: "fetchingAgent" };

  if (input.connectionStatus !== "online") {
    return { kind: "waitingForHost", connectionStatus: input.connectionStatus };
  }

  if (input.lookup.kind === "found") {
    const fetchedWorkspaceId = normalizeWorkspaceOpaqueId(input.lookup.workspaceId);
    return fetchedWorkspaceId
      ? { kind: "resolved", workspaceId: fetchedWorkspaceId }
      : { kind: "notFound" };
  }

  if (input.lookup.kind === "failed") {
    return { kind: "lookupError", error: input.lookup.error };
  }

  return { kind: "fetchingAgent" };
}
