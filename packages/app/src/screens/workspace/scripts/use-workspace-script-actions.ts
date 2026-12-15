import { useCallback, useEffect, useMemo } from "react";
import * as Clipboard from "expo-clipboard";
import { useScopeActive, useScopedState } from "@/hooks/use-scoped-state";
import { useScopedMutation } from "@/hooks/use-scoped-mutation";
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
    | "openWorkspaceScriptTunnel"
    | "closeWorkspaceScriptTunnel"
  > | null;
  serverId: string;
  workspaceId: string;
  cwd: string | null;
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
  cwd,
  scripts,
  onScriptTerminalStarted,
}: UseWorkspaceScriptActionsInput): WorkspaceScriptActions {
  const { t } = useTranslation();
  const toast = useToast();
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  // COMPAT(workspaceScriptTunnels): added in v0.19.0, remove gate after 2027-06-01.
  const supportsTunnels = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.workspaceScriptTunnels === true,
  );
  const owner = useMemo(
    () => ({ serverId, workspaceId, cwd, pendingRestart: new Set<string>() }),
    [serverId, workspaceId, cwd],
  );
  const isCurrentWorkspace = useScopeActive(owner);
  const [tunnelProvidersRequested, setTunnelProvidersRequested] = useScopedState(owner, false);
  const [openingTunnels, setOpeningTunnels] = useScopedState<ReadonlySet<string>>(
    owner,
    () => new Set(),
  );
  const [closingTunnels, setClosingTunnels] = useScopedState<ReadonlySet<string>>(
    owner,
    () => new Set(),
  );
  const [tunnelErrors, setTunnelErrors] = useScopedState<Record<string, string>>(owner, {});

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

  const { refetch, isFetching, isStale, isError } = tunnelProvidersQuery;
  const loadTunnelProviders = useCallback(() => {
    if (!supportsTunnels || !client) return;
    if (!tunnelProvidersRequested) {
      setTunnelProvidersRequested(true);
    } else if (!isFetching && (isStale || isError)) {
      void refetch();
    }
  }, [
    client,
    refetch,
    supportsTunnels,
    tunnelProvidersRequested,
    setTunnelProvidersRequested,
    isFetching,
    isStale,
    isError,
  ]);

  const startScriptMutation = useScopedMutation(owner, {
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
      if (!isCurrentWorkspace()) return;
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

  const stopScriptMutation = useScopedMutation(owner, {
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
      owner.pendingRestart.delete(scriptName);
      if (!isCurrentWorkspace()) return;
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

  const openTunnelMutation = useScopedMutation(owner, {
    mutationFn: async ({ script, providerId }: { script: WorkspaceScript; providerId: string }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.openWorkspaceScriptTunnel({
        workspaceId,
        scriptName: script.scriptName,
        providerId,
      });
      if (result.error) {
        throw new Error(result.error);
      }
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
      if (!isCurrentWorkspace()) return;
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

  const closeTunnelMutation = useScopedMutation(owner, {
    mutationFn: async (script: WorkspaceScript) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.closeWorkspaceScriptTunnel({
        workspaceId,
        scriptName: script.scriptName,
      });
      if (result.error) {
        throw new Error(result.error);
      }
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
      if (!isCurrentWorkspace()) return;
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
    const pending = owner.pendingRestart;
    if (pending.size === 0) return;
    for (const script of scripts) {
      if (!pending.has(script.scriptName) || script.lifecycle === "running") continue;
      pending.delete(script.scriptName);
      startScript(script.scriptName);
    }
  }, [scripts, startScript, owner]);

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
  }, [scripts, setTunnelErrors]);

  const restart = useCallback(
    (scriptName: string) => {
      owner.pendingRestart.add(scriptName);
      stopScript(scriptName);
    },
    [stopScript, owner],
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
