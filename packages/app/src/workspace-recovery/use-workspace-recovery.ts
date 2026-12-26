import { useCallback, useMemo } from "react";
import { useMutation } from "@tanstack/react-query";
import { useOptionalToast } from "@/contexts/toast-api-context";
import { useFetchQuery } from "@/data/query";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import type { WorkspaceRef } from "@/workspace/ref";
import { resolveWorkspaceRecoveryModel, type WorkspaceRecoveryController } from "./model";
import { showWorkspaceRestoreWarning } from "./restore-workspace";

export type { WorkspaceRecoveryController, WorkspaceRecoveryModel } from "./model";

const MIN_RECOVERY_LOADING_MS = 350;

function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForRecoveryLoadingPresentation(): Promise<void> {
  // The first callback runs before paint. Waiting for the following frame gives
  // React a paint opportunity before a fast daemon response adds the workspace.
  await waitForAnimationFrame();
  await waitForAnimationFrame();
}

function waitForMinimumRecoveryLoadingTime(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, MIN_RECOVERY_LOADING_MS));
}

export function useWorkspaceRecovery(input: {
  workspace: WorkspaceRef;
  enabled: boolean;
}): WorkspaceRecoveryController {
  const { serverId, workspaceId } = input.workspace;
  const client = useHostRuntimeClient(serverId);
  const toast = useOptionalToast();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const serverInfo = useSessionStore((store) => store.sessions[serverId]?.serverInfo ?? null);
  const supportsRecovery = serverInfo?.features?.workspaceRecovery === true;

  const inspection = useFetchQuery({
    queryKey: ["workspaceRecovery", serverId, workspaceId],
    dataShape: "value",
    staleTimeMs: 5_000,
    enabled: Boolean(input.enabled && client && isConnected && supportsRecovery),
    queryFn: async () => {
      if (!client) {
        throw new Error("The host client is unavailable.");
      }
      return client.inspectWorkspaceRecovery(workspaceId);
    },
    retry: false,
  });

  const unarchiveMutation = useMutation({
    mutationFn: async (target: WorkspaceRef) => {
      if (!client || !isConnected) {
        throw new Error("The host disconnected before the workspace could be unarchived.");
      }
      await waitForRecoveryLoadingPresentation();
      await waitForMinimumRecoveryLoadingTime();
      return client.restoreWorkspace(target.workspaceId);
    },
    onSuccess: (result) => showWorkspaceRestoreWarning(toast, result),
  });
  // The mutation outlives a change of workspace, so only the one it unarchives reads its status.
  const isOwnUnarchive = unarchiveMutation.variables === input.workspace;
  const isUnarchiving = isOwnUnarchive && unarchiveMutation.isPending;
  const unarchiveError =
    isOwnUnarchive && unarchiveMutation.isError ? toErrorMessage(unarchiveMutation.error) : null;

  const state = useMemo(
    () =>
      resolveWorkspaceRecoveryModel({
        enabled: input.enabled,
        connected: isConnected,
        hasClient: client !== null,
        hasServerInfo: serverInfo !== null,
        supportsRecovery,
        inspection: {
          pending: inspection.isPending,
          error: inspection.isError ? toErrorMessage(inspection.error) : null,
          data: inspection.data,
        },
        unarchive: { pending: isUnarchiving, error: unarchiveError },
      }),
    [
      client,
      input.enabled,
      inspection.data,
      inspection.error,
      inspection.isError,
      inspection.isPending,
      isConnected,
      isUnarchiving,
      unarchiveError,
      serverInfo,
      supportsRecovery,
    ],
  );

  const unarchive = useCallback(() => {
    unarchiveMutation.mutate(input.workspace);
  }, [input.workspace, unarchiveMutation]);
  const retryInspection = useCallback(() => {
    void inspection.refetch();
  }, [inspection]);

  return { state, unarchive, retryInspection };
}
