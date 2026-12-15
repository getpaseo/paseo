import { useScopeActive, useScopedState } from "@/hooks/use-scoped-state";
import { useScopedMutation } from "@/hooks/use-scoped-mutation";
import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { TerminalProfile } from "@getpaseo/protocol/messages";
import { resolveTerminalProfileLaunch } from "@getpaseo/protocol/terminal-profiles";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useTranslation } from "react-i18next";
import { useReplicaQuery } from "@/data/query";
import { workspaceTerminalsPushRoute } from "@/data/push-router";
import { getActiveTerminalDefaultColors } from "@/utils/terminal-default-colors";
import {
  buildTerminalsQueryKey,
  canCreateWorkspaceTerminal,
  collectKnownTerminalIds,
  collectScriptTerminalIds,
  collectStandaloneTerminalIds,
  reconcilePendingScriptTerminals,
  type ListTerminalsPayload,
  upsertCreatedTerminalPayload,
} from "@/screens/workspace/terminals/state";

export type TerminalTabDestination =
  | { kind: "open"; paneId?: string }
  | { kind: "replace"; tabId: string };

interface PendingTerminalCreateInput {
  destination: TerminalTabDestination;
  profile?: TerminalProfile;
}

interface UseWorkspaceTerminalsInput {
  client: DaemonClient | null;
  isConnected: boolean;
  isRouteFocused: boolean;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  workspaceDirectory: string | null;
  workspaceScripts: WorkspaceDescriptor["scripts"];
  hasHydratedWorkspaces: boolean;
  isMissingWorkspaceDirectory: boolean;
  onTerminalCreated: (input: { terminalId: string; destination: TerminalTabDestination }) => void;
  onScriptTerminalSelected: (terminalId: string) => void;
  onWorkspacePathUnavailable: () => void;
  onTerminalCreateQueued: () => void;
  onTerminalCreateFailed: (reason: string) => void;
}

export function useWorkspaceTerminals(input: UseWorkspaceTerminalsInput) {
  const {
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
    workspaceScripts,
    hasHydratedWorkspaces,
    isMissingWorkspaceDirectory,
    onTerminalCreated,
    onScriptTerminalSelected,
    onWorkspacePathUnavailable,
    onTerminalCreateQueued,
    onTerminalCreateFailed,
  } = input;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // A directory still loading can resolve for this workspace. A known path
  // changing under an already queued request invalidates that request.
  const owner = useMemo(
    () => ({ normalizedServerId, normalizedWorkspaceId }),
    [normalizedServerId, normalizedWorkspaceId],
  );
  const [queued, setQueued] = useScopedState<{
    input: PendingTerminalCreateInput;
    cwd: string | null;
  } | null>(owner, null);
  const pendingCreateInput = queued?.input ?? null;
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
  const [pendingScriptTerminalIds, setPendingScriptTerminalIds] = useScopedState<
    Map<string, number>
  >(queryKey, () => new Map());

  const dataUpdatedAt = query.dataUpdatedAt;
  useEffect(() => {
    setPendingScriptTerminalIds(reconcilePendingScriptTerminals(liveTerminalIds, dataUpdatedAt));
  }, [liveTerminalIds, dataUpdatedAt, setPendingScriptTerminalIds]);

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

  const isCurrentWorkspace = useScopeActive(queryKey);
  const createMutation = useScopedMutation(queryKey, {
    mutationFn: async (_input: PendingTerminalCreateInput) => {
      if (!client || !workspaceDirectory) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const profile = _input.profile ? resolveTerminalProfileLaunch(_input.profile, "") : undefined;
      const defaultColors = getActiveTerminalDefaultColors();
      const payload = profile
        ? await client.createTerminal(workspaceDirectory, profile.name, undefined, {
            command: profile.command,
            args: profile.args,
            workspaceId: normalizedWorkspaceId || undefined,
            defaultColors,
          })
        : await client.createTerminal(workspaceDirectory, undefined, undefined, {
            workspaceId: normalizedWorkspaceId || undefined,
            defaultColors,
          });
      // The daemon reports a failed spawn (e.g. a profile command that isn't
      // installed) via payload.error with a null terminal. Surface it instead
      // of silently treating the create as a no-op success.
      if (!payload.terminal && payload.error) {
        throw new Error(payload.error);
      }
      return payload;
    },
    onSuccess: (payload, createInput) => {
      const createdTerminal = payload.terminal;
      if (createdTerminal) {
        queryClient.setQueryData<ListTerminalsPayload>(queryKey, (current) =>
          upsertCreatedTerminalPayload({
            current,
            terminal: createdTerminal,
            workspaceDirectory,
          }),
        );
      }

      void queryClient.invalidateQueries({ queryKey });
      if (createdTerminal) {
        onTerminalCreated({
          terminalId: createdTerminal.id,
          destination: createInput.destination,
        });
      }
    },
    onError: (error: unknown) => {
      if (!isCurrentWorkspace()) return;
      onTerminalCreateFailed(error instanceof Error ? error.message : String(error));
    },
  });
  // useMutation returns a new object on every render; depend on its stable
  // mutate and its pending flag so createTerminal keeps its identity.
  const { mutate: mutateCreate, isPending: isCreatePending } = createMutation;
  useEffect(() => {
    if (!pendingCreateInput) {
      return;
    }

    if (queued?.cwd && queued.cwd !== workspaceDirectory) {
      setQueued(null);
      return;
    }
    if (canCreateNow && !isCreatePending) {
      const pendingInput = pendingCreateInput;
      setQueued(null);
      mutateCreate(pendingInput);
      return;
    }

    if (hasHydratedWorkspaces && isMissingWorkspaceDirectory) {
      setQueued(null);
      onWorkspacePathUnavailable();
    }
  }, [
    canCreateNow,
    hasHydratedWorkspaces,
    isCreatePending,
    isMissingWorkspaceDirectory,
    mutateCreate,
    onWorkspacePathUnavailable,
    pendingCreateInput,
    queued,
    setQueued,
    workspaceDirectory,
  ]);

  const createTerminal = useCallback(
    (createInput: PendingTerminalCreateInput) => {
      if (isCreatePending || pendingCreateInput) {
        return;
      }

      if (canCreateNow) {
        mutateCreate(createInput);
        return;
      }

      if (hasHydratedWorkspaces && isMissingWorkspaceDirectory) {
        onWorkspacePathUnavailable();
        return;
      }

      setQueued({ input: createInput, cwd: workspaceDirectory });
      onTerminalCreateQueued();
    },
    [
      canCreateNow,
      hasHydratedWorkspaces,
      isCreatePending,
      isMissingWorkspaceDirectory,
      mutateCreate,
      onTerminalCreateQueued,
      onWorkspacePathUnavailable,
      pendingCreateInput,
      setQueued,
      workspaceDirectory,
    ],
  );

  const handleScriptTerminalStarted = useCallback(
    (terminalId: string) => {
      setPendingScriptTerminalIds((pendingTerminalIds) => {
        if (pendingTerminalIds.get(terminalId) === query.dataUpdatedAt) {
          return pendingTerminalIds;
        }
        const nextTerminalIds = new Map(pendingTerminalIds);
        nextTerminalIds.set(terminalId, query.dataUpdatedAt);
        return nextTerminalIds;
      });
      onScriptTerminalSelected(terminalId);
      void queryClient.invalidateQueries({ queryKey });
    },
    [
      onScriptTerminalSelected,
      query.dataUpdatedAt,
      queryClient,
      queryKey,
      setPendingScriptTerminalIds,
    ],
  );

  const handleViewScriptTerminal = useCallback(
    (terminalId: string) => {
      onScriptTerminalSelected(terminalId);
    },
    [onScriptTerminalSelected],
  );

  return {
    canCreateNow,
    createMutation,
    createTerminal,
    handleScriptTerminalStarted,
    handleViewScriptTerminal,
    knownTerminalIds,
    liveTerminalIds,
    pendingCreateInput,
    query,
    queryKey,
    standaloneTerminalIds,
    terminals,
  };
}
