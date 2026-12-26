import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHostQuery } from "@/data/host-query";
import { fetchCheckoutStatus } from "@/git/checkout-status-cache";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import {
  buildWorkspaceCheckoutStatusQuerySpec,
  createWorkspaceCheckoutStatusFocusTracker,
  isWorkspaceCheckoutStatusLoading,
} from "@/screens/workspace/workspace-checkout-status-query";

interface UseWorkspaceCheckoutStatusInput {
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  isRouteFocused: boolean;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  workspaceDirectory: string | null;
  /** A refresh of a status the app already holds is read once this resolves. */
  beforeRefresh?: () => Promise<void>;
}

export function useWorkspaceCheckoutStatus(input: UseWorkspaceCheckoutStatusInput) {
  const { t } = useTranslation();
  const disconnectedMessage = t("workspace.terminal.hostDisconnected");
  const querySpec = useMemo(
    () =>
      buildWorkspaceCheckoutStatusQuerySpec({
        client: input.client,
        isConnected: input.isConnected,
        isRouteFocused: input.isRouteFocused,
        normalizedServerId: input.normalizedServerId,
        normalizedWorkspaceId: input.normalizedWorkspaceId,
        workspaceDirectory: input.workspaceDirectory,
        disconnectedMessage,
      }),
    [
      disconnectedMessage,
      input.client,
      input.isConnected,
      input.isRouteFocused,
      input.normalizedServerId,
      input.normalizedWorkspaceId,
      input.workspaceDirectory,
    ],
  );
  const checkoutQuery = useHostQuery({
    serverId: input.normalizedServerId,
    queryKey: querySpec.queryKey,
    enabled: querySpec.enabled,
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    refetchOnMount: querySpec.refetchOnMount,
    // The header's title waits on the first status, so only a refresh can wait.
    read: async (hostClient, { client, queryKey }) => {
      if (client.getQueryData(queryKey) !== undefined) await input.beforeRefresh?.();
      if (!input.workspaceDirectory) {
        throw new Error(disconnectedMessage);
      }
      return await fetchCheckoutStatus({
        client: hostClient,
        serverId: input.normalizedServerId,
        cwd: input.workspaceDirectory,
      });
    },
  });
  const [focusTracker] = useState(() =>
    createWorkspaceCheckoutStatusFocusTracker(querySpec.activeQueryIdentity),
  );
  const { refetch } = checkoutQuery;
  useEffect(() => {
    if (focusTracker.shouldRefetchOnFocusTransition(querySpec.activeQueryIdentity)) {
      void refetch({ cancelRefetch: false });
    }
  }, [focusTracker, querySpec.activeQueryIdentity, refetch]);

  const isCheckoutStatusLoading = useMemo(
    () =>
      isWorkspaceCheckoutStatusLoading({
        enabled: querySpec.enabled,
        data: checkoutQuery.data,
        isError: checkoutQuery.isError,
      }),
    [checkoutQuery.data, checkoutQuery.isError, querySpec.enabled],
  );

  return { checkoutQuery, isCheckoutStatusLoading };
}
