import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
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
  createInitialTerminalFocusRefetchGate,
  isWorkspaceTerminalsHydrated,
  reconcilePendingScriptTerminals,
  resolveTerminalFocusRefetchTransition,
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
  const [pendingCreateInput, setPendingCreateInput] = useState<PendingTerminalCreateInput | null>(
    null,
  );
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

  // Refetch cached terminal lists whenever a workspace mounts or regains focus (or switches query
  // keys) with an existing cached `query.isSuccess` snapshot before allowing tab reconciliation to
  // prune unknown terminal IDs (prevents dropping deep-linked terminals created while unfocused or
  // evicted, getpaseo/paseo#9378).
  const queryKeySignature = `${normalizedServerId}\u0000${workspaceDirectory ?? ""}\u0000${normalizedWorkspaceId}`;
  const [focusGate, setFocusGate] = useState(() =>
    createInitialTerminalFocusRefetchGate({
      canCreateNow,
      queryKeySignature,
      queryIsSuccess: query.isSuccess,
    }),
  );
  const nextFocusGate = resolveTerminalFocusRefetchTransition({
    gate: focusGate,
    canCreateNow,
    queryKeySignature,
    queryIsSuccess: query.isSuccess,
  });
  if (nextFocusGate !== focusGate) {
    setFocusGate(nextFocusGate);
  }

  const pendingFocusToken = nextFocusGate.pendingToken;
  useEffect(() => {
    if (!canCreateNow || pendingFocusToken === null) {
      return;
    }
    let cancelled = false;
    void queryClient.refetchQueries({ queryKey, exact: true }).finally(() => {
      if (!cancelled) {
        setFocusGate((current) =>
          current.pendingToken === pendingFocusToken ? { ...current, pendingToken: null } : current,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canCreateNow, pendingFocusToken, queryClient, queryKey]);

  const terminalsHydrated = isWorkspaceTerminalsHydrated({
    queryIsSuccess: query.isSuccess,
    pendingFocusRefetchToken: pendingFocusToken,
  });
  const [pendingScriptTerminalIds, setPendingScriptTerminalIds] = useState<Map<string, number>>(
    () => new Map(),
  );

  useEffect(() => {
    setPendingScriptTerminalIds(new Map());
  }, [normalizedServerId, normalizedWorkspaceId]);

  const dataUpdatedAt = query.dataUpdatedAt;
  useEffect(() => {
    setPendingScriptTerminalIds(reconcilePendingScriptTerminals(liveTerminalIds, dataUpdatedAt));
  }, [liveTerminalIds, dataUpdatedAt]);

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

  const createMutation = useMutation({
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

    if (canCreateNow && !isCreatePending) {
      const pendingInput = pendingCreateInput;
      setPendingCreateInput(null);
      mutateCreate(pendingInput);
      return;
    }

    if (hasHydratedWorkspaces && isMissingWorkspaceDirectory) {
      setPendingCreateInput(null);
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

      setPendingCreateInput(createInput);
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
    [onScriptTerminalSelected, query.dataUpdatedAt, queryClient, queryKey],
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
    terminalsHydrated,
  };
}
