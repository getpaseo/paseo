import { useCallback, useMemo, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import { useTranslation } from "react-i18next";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQuery } from "@/data/query";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-api-context";
import {
  resolveWorkspaceScriptLink,
  type WorkspaceScriptLinkTarget,
} from "@/utils/workspace-script-links";
import type {
  ScriptOperations,
  ScriptOperationsState,
  ScriptTarget,
} from "@/workspace/screen-model";
import { resolveTunnelProvidersLoad, supportsWorkspaceScriptTunnels } from "./tunnel-support";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

export type TunnelProvidersLoadStatus = "idle" | "loading" | "ready" | "error";

export interface WorkspaceScriptActions {
  serverId?: string;
  start: (scriptName: string) => void;
  stop: (script: ScriptTarget) => void;
  /** Stops the script, then starts it again once the daemon reports it stopped. */
  restart: (script: ScriptTarget) => void;
  copyUrl: (target: WorkspaceScriptLinkTarget) => void;
  resolveLocalLink: (script: WorkspaceScript) => WorkspaceScriptLinkTarget | null;
  isStartPending: boolean;
  isStopPending: boolean;
  supportsTunnels: boolean;
  tunnelProviders: readonly TunnelProviderInfo[];
  tunnelProvidersStatus: TunnelProvidersLoadStatus;
  tunnelProvidersError: string | null;
  loadTunnelProviders: () => void;
  openTunnel: (script: ScriptTarget, providerId: string) => void;
  closeTunnel: (script: ScriptTarget) => void;
  isOpeningTunnel: (scriptName: string) => boolean;
  isClosingTunnel: (scriptName: string) => boolean;
  getTunnelError: (scriptName: string) => string | null;
  getTunnelProviderLabel: (providerId: string) => string;
}

export interface UseWorkspaceScriptActionsInput {
  /** The workspace's script operations, from its screen model. They own every pending restart. */
  operations: ScriptOperations;
  /** The current snapshot of `operations`, read by the screen that owns the subscription. */
  operationsState: ScriptOperationsState;
  client: Pick<DaemonClient, "listTunnelProviders"> | null;
  serverId: string;
}

const TUNNEL_PROVIDERS_STALE_MS = 15_000;

/**
 * What the script menus bind to: the workspace's script operations, plus the local link and
 * tunnel provider list, which only the mounted menus read.
 */
export function useWorkspaceScriptActions({
  operations,
  operationsState: state,
  client,
  serverId,
}: UseWorkspaceScriptActionsInput): WorkspaceScriptActions {
  const { t } = useTranslation();
  const toast = useToast();
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  const supportsTunnels = useSessionStore((store) =>
    supportsWorkspaceScriptTunnels(store.sessions[serverId]),
  );
  // The header that owns this can be rebound to a workspace on another host, so the request
  // records which host it was for.
  const [requestedServerId, setRequestedServerId] = useState<string | null>(null);
  const tunnelProvidersRequested = requestedServerId === serverId;

  const tunnelProvidersQuery = useFetchQuery({
    queryKey: ["tunnel-providers", serverId],
    dataShape: "list",
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const response = await client.listTunnelProviders();
      return response.providers;
    },
    enabled: supportsTunnels && client !== null && tunnelProvidersRequested,
    staleTimeMs: TUNNEL_PROVIDERS_STALE_MS,
  });

  const tunnelProvidersRequestedRef = useRef<string | null>(null);
  const tunnelProvidersFetchingRef = useRef(false);
  tunnelProvidersFetchingRef.current = tunnelProvidersQuery.isFetching;
  const tunnelProvidersNeedsRefreshRef = useRef(false);
  tunnelProvidersNeedsRefreshRef.current =
    tunnelProvidersQuery.isStale || tunnelProvidersQuery.isError;

  const refetchTunnelProviders = tunnelProvidersQuery.refetch;
  const loadTunnelProviders = useCallback(() => {
    const load = resolveTunnelProvidersLoad({
      supportsTunnels,
      hasClient: client !== null,
      requested: tunnelProvidersRequestedRef.current === serverId,
      isFetching: tunnelProvidersFetchingRef.current,
      needsRefresh: tunnelProvidersNeedsRefreshRef.current,
    });
    if (load === "request") {
      tunnelProvidersRequestedRef.current = serverId;
      setRequestedServerId(serverId);
    } else if (load === "refetch") {
      void refetchTunnelProviders();
    }
  }, [client, refetchTunnelProviders, serverId, supportsTunnels]);

  const copyUrl = useCallback(
    (target: WorkspaceScriptLinkTarget) => {
      void Clipboard.setStringAsync(target.url);
      toast.copied(target.label);
    },
    [toast],
  );

  const resolveLocalLink = useCallback(
    (script: WorkspaceScript): WorkspaceScriptLinkTarget | null =>
      resolveWorkspaceScriptLink({ script, activeConnection }),
    [activeConnection],
  );

  const isOpeningTunnel = useCallback(
    (scriptName: string) => state.openingTunnels.has(scriptName),
    [state.openingTunnels],
  );

  const isClosingTunnel = useCallback(
    (scriptName: string) => state.closingTunnels.has(scriptName),
    [state.closingTunnels],
  );

  const getTunnelError = useCallback(
    (scriptName: string) => state.tunnelErrors[scriptName] ?? null,
    [state.tunnelErrors],
  );

  // A list query shows the previous key's data while the next loads: here, another host's.
  const { isPlaceholderData } = tunnelProvidersQuery;
  const tunnelProviders =
    (isPlaceholderData ? undefined : tunnelProvidersQuery.data) ?? EMPTY_PROVIDERS;
  const tunnelProvidersStatus = resolveTunnelProvidersStatus({
    requested: tunnelProvidersRequested,
    isPending: tunnelProvidersQuery.isPending || isPlaceholderData,
    isError: tunnelProvidersQuery.isError,
  });
  const tunnelProvidersError = resolveTunnelProvidersError({
    isError: tunnelProvidersQuery.isError,
    error: tunnelProvidersQuery.error,
    fallback: t("workspace.scripts.tunnel.providersLoadFailed"),
  });

  const getTunnelProviderLabel = useCallback(
    (providerId: string) =>
      tunnelProviders.find((provider) => provider.id === providerId)?.label ?? providerId,
    [tunnelProviders],
  );

  return useMemo(
    () => ({
      serverId,
      start: operations.start,
      stop: operations.stop,
      restart: operations.restart,
      copyUrl,
      resolveLocalLink,
      isStartPending: state.isStarting,
      isStopPending: state.isStopping,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      openTunnel: operations.openTunnel,
      closeTunnel: operations.closeTunnel,
      isOpeningTunnel,
      isClosingTunnel,
      getTunnelError,
      getTunnelProviderLabel,
    }),
    [
      serverId,
      operations,
      copyUrl,
      resolveLocalLink,
      state.isStarting,
      state.isStopping,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      isOpeningTunnel,
      isClosingTunnel,
      getTunnelError,
      getTunnelProviderLabel,
    ],
  );
}

function resolveTunnelProvidersStatus({
  requested,
  isPending,
  isError,
}: {
  requested: boolean;
  isPending: boolean;
  isError: boolean;
}): TunnelProvidersLoadStatus {
  if (!requested) return "idle";
  if (isPending) return "loading";
  if (isError) return "error";
  return "ready";
}

function resolveTunnelProvidersError({
  isError,
  error,
  fallback,
}: {
  isError: boolean;
  error: unknown;
  fallback: string;
}): string | null {
  if (!isError) return null;
  return error instanceof Error ? error.message : fallback;
}

const EMPTY_PROVIDERS: readonly TunnelProviderInfo[] = [];
