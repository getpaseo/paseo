import { useMemo } from "react";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useTranslation } from "react-i18next";
import { useReplicaQuery } from "@/data/query";
import { workspaceTerminalsPushRoute } from "@/data/push-router";
import {
  buildTerminalsQueryKey,
  canCreateWorkspaceTerminal,
  collectKnownTerminalIds,
  collectScriptTerminalIds,
  collectStandaloneTerminalIds,
} from "@/screens/workspace/terminals/state";

interface UseWorkspaceTerminalsInput {
  client: DaemonClient | null;
  isConnected: boolean;
  isRouteFocused: boolean;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  workspaceDirectory: string | null;
  workspaceScripts: WorkspaceDescriptor["scripts"];
  /** Terminals that script starts created and the terminal list has not listed yet. */
  pendingScriptTerminalIds: ReadonlySet<string>;
  /** The list is read once this resolves. Left out, it is read at once. */
  beforeRead?: () => Promise<void>;
}

/** What a workspace knows about its terminals. */
export interface WorkspaceTerminals {
  canCreateNow: boolean;
  /** The host has answered, with the list or with a failure. */
  hasSettled: boolean;
  /** The list arrived. */
  isListed: boolean;
  /** When the list last arrived, in milliseconds since the epoch. Zero until it does. */
  listedAt: number;
  liveTerminalIds: string[];
  /** Listed terminals, and those a script start created that are not listed yet. */
  knownTerminalIds: string[];
  /** Listed terminals that no script runs in. */
  standaloneTerminalIds: string[];
}

export function useWorkspaceTerminals(input: UseWorkspaceTerminalsInput): WorkspaceTerminals {
  const {
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
    workspaceScripts,
    pendingScriptTerminalIds,
    beforeRead,
  } = input;
  const { t } = useTranslation();
  const canCreateNow = useMemo(
    () => canCreateWorkspaceTerminal({ isRouteFocused, client, isConnected, workspaceDirectory }),
    [isRouteFocused, client, isConnected, workspaceDirectory],
  );
  const queryKey = useMemo(
    () =>
      buildTerminalsQueryKey(normalizedServerId, workspaceDirectory, normalizedWorkspaceId || null),
    [normalizedServerId, normalizedWorkspaceId, workspaceDirectory],
  );
  const paneWorkspaceId = normalizedWorkspaceId || undefined;

  const query = useReplicaQuery({
    queryKey,
    enabled: canCreateNow,
    pushEvent: "terminals_changed",
    meta: workspaceTerminalsPushRoute({
      enabled: canCreateNow,
      serverId: normalizedServerId,
      cwd: workspaceDirectory ?? "",
      ...(paneWorkspaceId ? { workspaceId: paneWorkspaceId } : {}),
    }),
    queryFn: async () => {
      await beforeRead?.();
      if (!client || !workspaceDirectory) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      if (paneWorkspaceId) {
        return await client.listTerminals(workspaceDirectory, undefined, {
          workspaceId: paneWorkspaceId,
        });
      }
      return await client.listTerminals(workspaceDirectory, undefined, {});
    },
  });
  const terminals = useMemo(() => query.data?.terminals ?? [], [query.data]);
  const liveTerminalIds = useMemo(() => terminals.map((terminal) => terminal.id), [terminals]);

  const knownTerminalIds = useMemo(
    () => collectKnownTerminalIds({ liveTerminalIds, pendingScriptTerminalIds }),
    [liveTerminalIds, pendingScriptTerminalIds],
  );
  const scriptTerminalIds = useMemo(
    () => collectScriptTerminalIds({ pendingScriptTerminalIds, scripts: workspaceScripts }),
    [pendingScriptTerminalIds, workspaceScripts],
  );
  const standaloneTerminalIds = useMemo(
    () => collectStandaloneTerminalIds({ terminals, scriptTerminalIds }),
    [scriptTerminalIds, terminals],
  );

  return {
    canCreateNow,
    hasSettled: query.isSuccess || query.isError,
    isListed: query.isSuccess,
    listedAt: query.dataUpdatedAt,
    knownTerminalIds,
    liveTerminalIds,
    standaloneTerminalIds,
  };
}
