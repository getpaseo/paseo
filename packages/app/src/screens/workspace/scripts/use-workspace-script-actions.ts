import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  buildServiceTunnelExposureId,
  buildServiceTunnelSlug,
  type TunnelProviderInfo,
} from "@getpaseo/protocol/tunnels";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQuery } from "@/data/query";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { selectWorkspace } from "@/stores/session-store-hooks/selectors";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-api-context";
import {
  resolveWorkspaceScriptLink,
  type WorkspaceScriptLinkTarget,
} from "@/utils/workspace-script-links";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

export type TunnelProvidersLoadStatus = "idle" | "loading" | "ready" | "error";

export interface WorkspaceScriptActions {
  serverId?: string;
  start: (scriptName: string) => void;
  stop: (scriptName: string) => void;
  /** Stops the script, then starts it again once the daemon reports it stopped. */
  restart: (scriptName: string) => void;
  copyUrl: (target: WorkspaceScriptLinkTarget) => void;
  resolveLocalLink: (script: WorkspaceScript) => WorkspaceScriptLinkTarget | null;
  isStartPending: boolean;
  isStopPending: boolean;
  supportsTunnels: boolean;
  tunnelProviders: readonly TunnelProviderInfo[];
  tunnelProvidersStatus: TunnelProvidersLoadStatus;
  tunnelProvidersError: string | null;
  loadTunnelProviders: () => void;
  openTunnel: (script: WorkspaceScript, providerId: string) => void;
  closeTunnel: (script: WorkspaceScript) => void;
  isOpeningTunnel: (scriptName: string) => boolean;
  isClosingTunnel: (scriptName: string) => boolean;
  getTunnelError: (scriptName: string) => string | null;
  getTunnelProviderLabel: (providerId: string) => string;
}

export interface UseWorkspaceScriptActionsInput {
  client: Pick<
    DaemonClient,
    | "startWorkspaceScript"
    | "killTerminal"
    | "listTunnelProviders"
    | "openTunnelExposure"
    | "closeTunnelExposure"
  > | null;
  serverId: string;
  workspaceId: string;
  projectName?: string | null;
  branchName?: string | null;
  scripts: WorkspaceDescriptor["scripts"];
  onScriptTerminalStarted?: (terminalId: string) => void;
}

const TUNNEL_PROVIDERS_STALE_MS = 15_000;

/**
 * Run, stop, restart, local URL, and on-demand tunnel handling for a workspace's scripts,
 * shared by every surface that lists them.
 *
 * A restart outlives the press that asked for it — the second half waits for the daemon to
 * report the script stopped — so mount this once with the workspace screen and pass its actions to
 * each menu surface. Header placement and menu lifetime must not own pending restarts.
 */
export function useWorkspaceScriptActions({
  client,
  serverId,
  workspaceId,
  projectName,
  branchName,
  scripts,
  onScriptTerminalStarted,
}: UseWorkspaceScriptActionsInput): WorkspaceScriptActions {
  const { t } = useTranslation();
  const toast = useToast();
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  // COMPAT(tunnelProviders): added in v0.18.0, remove gate after 2027-06-01.
  const supportsTunnels = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.tunnelProviders === true,
  );
  const storeProjectName = useSessionStore((state) => {
    const workspace = selectWorkspace(state, serverId, workspaceId);
    return workspace?.projectDisplayName ?? workspace?.name ?? null;
  });
  const storeBranchName = useSessionStore(
    (state) => selectWorkspace(state, serverId, workspaceId)?.gitRuntime?.currentBranch ?? null,
  );
  const resolvedProjectName = projectName ?? storeProjectName;
  const resolvedBranchName = branchName ?? storeBranchName;
  const pendingRestartRef = useRef<Set<string>>(new Set());
  const [tunnelProvidersRequested, setTunnelProvidersRequested] = useState(false);
  const [openingTunnels, setOpeningTunnels] = useState<ReadonlySet<string>>(() => new Set());
  const [closingTunnels, setClosingTunnels] = useState<ReadonlySet<string>>(() => new Set());
  const [tunnelErrors, setTunnelErrors] = useState<Record<string, string>>({});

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

  const tunnelProvidersRequestedRef = useRef(false);
  const tunnelProvidersFetchingRef = useRef(false);
  tunnelProvidersFetchingRef.current = tunnelProvidersQuery.isFetching;
  const tunnelProvidersNeedsRefreshRef = useRef(false);
  tunnelProvidersNeedsRefreshRef.current =
    tunnelProvidersQuery.isStale || tunnelProvidersQuery.isError;

  const refetchTunnelProviders = tunnelProvidersQuery.refetch;
  const loadTunnelProviders = useCallback(() => {
    if (!supportsTunnels || !client) return;
    if (!tunnelProvidersRequestedRef.current) {
      tunnelProvidersRequestedRef.current = true;
      setTunnelProvidersRequested(true);
      return;
    }
    if (!tunnelProvidersFetchingRef.current && tunnelProvidersNeedsRefreshRef.current) {
      void refetchTunnelProviders();
    }
  }, [client, refetchTunnelProviders, supportsTunnels]);

  const startScriptMutation = useMutation({
    mutationFn: async (scriptName: string) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.startWorkspaceScript(workspaceId, scriptName);
      if (result.error) {
        throw new Error(result.error);
      }
      return result;
    },
    onError: (error, scriptName) => {
      toast.show(
        error instanceof Error
          ? error.message
          : t("workspace.scripts.states.startFailed", { scriptName }),
        {
          variant: "error",
        },
      );
    },
    onSuccess: (result) => {
      if (result.terminalId) {
        onScriptTerminalStarted?.(result.terminalId);
      }
    },
  });
  const startScript = startScriptMutation.mutate;

  const stopScriptMutation = useMutation({
    mutationFn: async (scriptName: string) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const terminalId = scripts.find((s) => s.scriptName === scriptName)?.terminalId;
      if (!terminalId) {
        throw new Error(t("workspace.scripts.states.stopFailed", { scriptName }));
      }
      const result = await client.killTerminal(terminalId);
      if (!result.success) {
        throw new Error(t("workspace.scripts.states.stopFailed", { scriptName }));
      }
    },
    onError: (error, scriptName) => {
      pendingRestartRef.current.delete(scriptName);
      toast.show(
        error instanceof Error
          ? error.message
          : t("workspace.scripts.states.stopFailed", { scriptName }),
        {
          variant: "error",
        },
      );
    },
  });
  const stopScript = stopScriptMutation.mutate;

  const openTunnelMutation = useMutation({
    mutationFn: async ({ script, providerId }: { script: WorkspaceScript; providerId: string }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      if (script.port === null) {
        throw new Error(
          t("workspace.scripts.tunnel.openFailed", { scriptName: script.scriptName }),
        );
      }
      return await client.openTunnelExposure({
        id: buildServiceTunnelExposureId(workspaceId, script.scriptName),
        providerId,
        host: "127.0.0.1",
        port: script.port,
        label: script.scriptName,
        slug: buildServiceTunnelSlug({
          scriptName: script.scriptName,
          branchName: resolvedBranchName,
          projectName: resolvedProjectName ?? workspaceId,
        }),
      });
    },
    onMutate: ({ script }) => {
      setOpeningTunnels((prev) => new Set(prev).add(script.scriptName));
      setTunnelErrors((prev) => {
        if (!(script.scriptName in prev)) return prev;
        const next = { ...prev };
        delete next[script.scriptName];
        return next;
      });
    },
    onError: (error, { script }) => {
      const message =
        error instanceof Error
          ? error.message
          : t("workspace.scripts.tunnel.openFailed", { scriptName: script.scriptName });
      setTunnelErrors((prev) => ({ ...prev, [script.scriptName]: message }));
      toast.show(message, { variant: "error" });
    },
    onSettled: (_data, _error, { script }) => {
      setOpeningTunnels((prev) => {
        if (!prev.has(script.scriptName)) return prev;
        const next = new Set(prev);
        next.delete(script.scriptName);
        return next;
      });
    },
  });
  const mutateOpenTunnel = openTunnelMutation.mutate;

  const closeTunnelMutation = useMutation({
    mutationFn: async (script: WorkspaceScript) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const exposureId =
        script.tunnel?.exposureId ?? buildServiceTunnelExposureId(workspaceId, script.scriptName);
      return await client.closeTunnelExposure(exposureId);
    },
    onMutate: (script) => {
      setClosingTunnels((prev) => new Set(prev).add(script.scriptName));
      setTunnelErrors((prev) => {
        if (!(script.scriptName in prev)) return prev;
        const next = { ...prev };
        delete next[script.scriptName];
        return next;
      });
    },
    onError: (error, script) => {
      const message =
        error instanceof Error
          ? error.message
          : t("workspace.scripts.tunnel.stopFailed", { scriptName: script.scriptName });
      setTunnelErrors((prev) => ({ ...prev, [script.scriptName]: message }));
      toast.show(message, { variant: "error" });
    },
    onSettled: (_data, _error, script) => {
      setClosingTunnels((prev) => {
        if (!prev.has(script.scriptName)) return prev;
        const next = new Set(prev);
        next.delete(script.scriptName);
        return next;
      });
    },
  });
  const mutateCloseTunnel = closeTunnelMutation.mutate;

  // Restart = kill the script terminal, then start again once the daemon
  // reports the script as stopped (it tears the runtime entry down on exit).
  useEffect(() => {
    const pending = pendingRestartRef.current;
    if (pending.size === 0) return;
    for (const script of scripts) {
      if (!pending.has(script.scriptName) || script.lifecycle === "running") continue;
      pending.delete(script.scriptName);
      startScript(script.scriptName);
    }
  }, [scripts, startScript]);

  // Clear inline tunnel errors once a script stops or its tunnel recovers.
  useEffect(() => {
    setTunnelErrors((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const scriptName of keys) {
        const script = scripts.find((entry) => entry.scriptName === scriptName);
        if (!script || script.lifecycle !== "running" || script.tunnel?.state === "ready") {
          delete next[scriptName];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [scripts]);

  const restart = useCallback(
    (scriptName: string) => {
      pendingRestartRef.current.add(scriptName);
      stopScript(scriptName);
    },
    [stopScript],
  );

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

  const openTunnel = useCallback(
    (script: WorkspaceScript, providerId: string) => {
      mutateOpenTunnel({ script, providerId });
    },
    [mutateOpenTunnel],
  );

  const closeTunnel = useCallback(
    (script: WorkspaceScript) => {
      mutateCloseTunnel(script);
    },
    [mutateCloseTunnel],
  );

  const isOpeningTunnel = useCallback(
    (scriptName: string) => openingTunnels.has(scriptName),
    [openingTunnels],
  );

  const isClosingTunnel = useCallback(
    (scriptName: string) => closingTunnels.has(scriptName),
    [closingTunnels],
  );

  const getTunnelError = useCallback(
    (scriptName: string) => tunnelErrors[scriptName] ?? null,
    [tunnelErrors],
  );

  const tunnelProviders = tunnelProvidersQuery.data ?? EMPTY_PROVIDERS;
  const tunnelProvidersStatus = resolveTunnelProvidersStatus({
    requested: tunnelProvidersRequested,
    isPending: tunnelProvidersQuery.isPending,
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
      start: startScript,
      stop: stopScript,
      restart,
      copyUrl,
      resolveLocalLink,
      isStartPending: startScriptMutation.isPending,
      isStopPending: stopScriptMutation.isPending,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      openTunnel,
      closeTunnel,
      isOpeningTunnel,
      isClosingTunnel,
      getTunnelError,
      getTunnelProviderLabel,
    }),
    [
      serverId,
      startScript,
      stopScript,
      restart,
      copyUrl,
      resolveLocalLink,
      startScriptMutation.isPending,
      stopScriptMutation.isPending,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      openTunnel,
      closeTunnel,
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
