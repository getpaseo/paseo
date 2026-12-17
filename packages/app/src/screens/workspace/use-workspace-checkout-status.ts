import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { checkoutStatusQueryKey } from "@/git/query-keys";
import { fetchCheckoutStatus } from "@/git/checkout-status-cache";
import { canCreateWorkspaceTerminal } from "@/screens/workspace/terminals/state";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

interface UseWorkspaceCheckoutStatusInput {
  client: ReturnType<typeof useHostRuntimeClient>;
  isConnected: boolean;
  isRouteFocused: boolean;
  normalizedServerId: string;
  normalizedWorkspaceId: string;
  workspaceDirectory: string | null;
}

export function useWorkspaceCheckoutStatus(input: UseWorkspaceCheckoutStatusInput) {
  const { t } = useTranslation();
  const isCheckoutQueryEnabled = useMemo(
    () =>
      canCreateWorkspaceTerminal({
        isRouteFocused: input.isRouteFocused,
        client: input.client,
        isConnected: input.isConnected,
        workspaceDirectory: input.workspaceDirectory,
      }),
    [input.client, input.isConnected, input.isRouteFocused, input.workspaceDirectory],
  );
  const queryTarget =
    input.workspaceDirectory ?? `missing-workspace-directory:${input.normalizedWorkspaceId}`;
  const activeQueryIdentity = `${input.normalizedServerId}\0${queryTarget}`;
  const checkoutQuery = useQuery({
    queryKey: checkoutStatusQueryKey(input.normalizedServerId, queryTarget),
    enabled: isCheckoutQueryEnabled,
    queryFn: async () => {
      if (!input.client || !input.workspaceDirectory) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return await fetchCheckoutStatus({
        client: input.client,
        serverId: input.normalizedServerId,
        cwd: input.workspaceDirectory,
      });
    },
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  // Retained deck screens stay mounted while hidden longer than the daemon's demand lease.
  // Refetch whenever a focused checkout query becomes enabled again so an idle draft workspace
  // re-promotes and catches up external Git edits without remounting.
  const lastFocusedIdentityRef = useRef<string | null>(
    isCheckoutQueryEnabled ? activeQueryIdentity : null,
  );
  const { refetch } = checkoutQuery;
  useEffect(() => {
    if (!isCheckoutQueryEnabled) {
      lastFocusedIdentityRef.current = null;
      return;
    }
    if (lastFocusedIdentityRef.current !== activeQueryIdentity) {
      lastFocusedIdentityRef.current = activeQueryIdentity;
      void refetch();
    }
  }, [activeQueryIdentity, isCheckoutQueryEnabled, refetch]);

  const isCheckoutStatusLoading = useMemo(
    () => isCheckoutQueryEnabled && checkoutQuery.data === undefined && !checkoutQuery.isError,
    [checkoutQuery.data, checkoutQuery.isError, isCheckoutQueryEnabled],
  );

  return { checkoutQuery, isCheckoutStatusLoading };
}
