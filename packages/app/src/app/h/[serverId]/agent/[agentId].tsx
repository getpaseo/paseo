import { useCallback, useEffect, useMemo, useRef } from "react";
import { useLocalSearchParams, useRouter, type Href } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import { HostRouteBootstrapBoundary } from "@/components/host-route-bootstrap-boundary";
import { useFetchQuery } from "@/data/query";
import { resolveAgentRoute, type AgentRouteLookup } from "@/navigation/agent-route-resolution";
import { AgentRouteResolutionView } from "@/navigation/agent-route-resolution-view";
import { useActiveRefusalHost } from "@/hosts/host-refusal-sheet-state";
import { useHasHydratedWorkspaces, useWorkspaceExists } from "@/stores/session-store-hooks";
import { useDirectoryDemand } from "@/hooks/use-directory-demand";
import { useWorkspaceLayoutStoreHydrated } from "@/stores/workspace-layout-store";
import { useSessionStore } from "@/stores/session-store";
import { getHostRuntimeStore, useHostRuntimeSnapshot, useHosts } from "@/runtime/host-runtime";
import { buildHostRootRoute, buildSettingsHostRoute } from "@/utils/host-routes";
import { toErrorMessage } from "@/utils/error-messages";
import { navigateToAgent } from "@/utils/navigate-to-agent";

export default function HostAgentReadyRoute() {
  return (
    <HostRouteBootstrapBoundary>
      <HostAgentReadyRouteContent />
    </HostRouteBootstrapBoundary>
  );
}

function HostAgentReadyRouteContent() {
  const router = useRouter();
  const isRouteFocused = useIsFocused();
  const params = useLocalSearchParams<{
    serverId?: string;
    agentId?: string;
  }>();
  const handledNavigationRef = useRef<string | null>(null);
  const serverId = readStringParam(params.serverId);
  const agentId = readStringParam(params.agentId);
  const hosts = useHosts();
  const runtimeSnapshot = useHostRuntimeSnapshot(serverId);
  const client = runtimeSnapshot?.client ?? null;
  const connectionStatus = runtimeSnapshot?.connectionStatus ?? "connecting";
  const hostName = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  const agentWorkspaceId = useSessionStore((state) => {
    if (!serverId || !agentId) {
      return null;
    }
    return state.sessions[serverId]?.agents?.get(agentId)?.workspaceId ?? null;
  });
  const cachedWorkspaceExists = useWorkspaceExists(serverId, agentWorkspaceId);
  useEffect(() => {
    if (!serverId || !agentId || (agentWorkspaceId && cachedWorkspaceExists)) return;
    void getHostRuntimeStore()
      .prepareAgentRoute(serverId, agentId)
      .catch(() => undefined);
  }, [agentId, agentWorkspaceId, cachedWorkspaceExists, serverId]);
  useEffect(() => {
    if (!serverId || !agentId) return;
    void getHostRuntimeStore()
      .prepareAgentTimeline(serverId, agentId)
      .catch(() => undefined);
  }, [agentId, serverId]);
  const shouldLookupAgent = canLookupAgentRoute({
    serverId,
    agentId,
    hasClient: client !== null,
    connectionStatus,
    agentWorkspaceId,
  });
  const lookupQuery = useFetchQuery({
    queryKey: ["agentRouteResolution", serverId, agentId, runtimeSnapshot?.clientGeneration ?? 0],
    queryFn: async () => {
      if (!client) {
        throw new Error("Target host client is unavailable");
      }
      const result = await client.fetchAgent({ agentId });
      return result?.agent?.workspaceId ?? null;
    },
    enabled: shouldLookupAgent,
    retry: false,
    dataShape: "value",
    staleTimeMs: 0,
  });
  const lookup = useMemo<AgentRouteLookup>(() => {
    if (!shouldLookupAgent) {
      return { kind: "idle" };
    }
    if (lookupQuery.isFetching) {
      return { kind: "fetching" };
    }
    if (lookupQuery.isError) {
      return { kind: "failed", error: toErrorMessage(lookupQuery.error) };
    }
    if (lookupQuery.isSuccess) {
      return { kind: "found", workspaceId: lookupQuery.data };
    }
    return { kind: "fetching" };
  }, [
    lookupQuery.data,
    lookupQuery.error,
    lookupQuery.isError,
    lookupQuery.isFetching,
    lookupQuery.isSuccess,
    shouldLookupAgent,
  ]);
  const hasHydratedWorkspaces = useHasHydratedWorkspaces(serverId);
  const hasHydratedLayout = useWorkspaceLayoutStoreHydrated();
  useDirectoryDemand(serverId);
  const resolution = resolveAgentRoute({
    hasHydratedWorkspaces,
    hasHydratedLayout,
    serverId,
    agentId,
    cachedWorkspaceId: agentWorkspaceId,
    cachedWorkspaceExists,
    connectionStatus,
    lookup,
  });
  useActiveRefusalHost(serverId, isRouteFocused && isVisibleAgentRouteResolution(resolution));

  useEffect(() => {
    const navigationKey = resolveAgentRouteNavigationKey(resolution);
    if (!navigationKey || handledNavigationRef.current === navigationKey) {
      return;
    }
    handledNavigationRef.current = navigationKey;

    if (resolution.kind === "resolved") {
      navigateToAgent({ serverId, agentId, workspaceId: resolution.workspaceId, pin: true });
      return;
    }
    router.replace(resolution.kind === "invalid" ? ("/" as Href) : buildHostRootRoute(serverId));
  }, [agentId, resolution, router, serverId]);

  const handleRetry = useCallback(() => {
    if (resolution.kind === "lookupError") {
      void lookupQuery.refetch();
      return;
    }
    if (serverId) {
      void getHostRuntimeStore().runProbeCycleNow(serverId, { clearRefusals: true });
    }
  }, [lookupQuery, resolution.kind, serverId]);
  const handleManageHost = useCallback(() => {
    if (serverId) {
      router.push(buildSettingsHostRoute(serverId));
    }
  }, [router, serverId]);
  const handleBack = useCallback(() => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    router.replace(serverId ? buildHostRootRoute(serverId) : ("/" as Href));
  }, [router, serverId]);

  if (isVisibleAgentRouteResolution(resolution)) {
    // Agent URLs intentionally omit workspaceId. Keep this route mounted while the target host
    // reconnects, then resolve the workspace from the authoritative agent record.
    return (
      <AgentRouteResolutionView
        serverId={serverId}
        resolution={resolution}
        hostName={hostName}
        lastHostError={runtimeSnapshot?.lastError ?? null}
        helloRejection={runtimeSnapshot?.helloRejection ?? null}
        onRetry={handleRetry}
        onManageHost={handleManageHost}
        onBack={handleBack}
      />
    );
  }

  return null;
}

function readStringParam(value: string | undefined): string {
  return typeof value === "string" ? value : "";
}

function canLookupAgentRoute(input: {
  serverId: string;
  agentId: string;
  hasClient: boolean;
  connectionStatus: string;
  agentWorkspaceId: string | null;
}): boolean {
  return Boolean(
    input.serverId &&
    input.agentId &&
    input.hasClient &&
    input.connectionStatus === "online" &&
    !input.agentWorkspaceId,
  );
}

function resolveAgentRouteNavigationKey(
  resolution: ReturnType<typeof resolveAgentRoute>,
): string | null {
  if (resolution.kind === "invalid") return "invalid";
  if (resolution.kind === "resolved") return `workspace:${resolution.workspaceId}`;
  if (resolution.kind === "notFound") return "not-found";
  return null;
}

function isVisibleAgentRouteResolution(
  resolution: ReturnType<typeof resolveAgentRoute>,
): resolution is Extract<
  ReturnType<typeof resolveAgentRoute>,
  { kind: "waitingForHost" | "fetchingAgent" | "lookupError" }
> {
  return (
    resolution.kind === "waitingForHost" ||
    resolution.kind === "fetchingAgent" ||
    resolution.kind === "lookupError"
  );
}
