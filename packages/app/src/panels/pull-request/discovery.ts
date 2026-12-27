import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { observeQuery } from "@/data/query";
import { type CheckoutPrStatusPayload, normalizeCheckoutPrStatusPayload } from "@/git/pr-status";
import { checkoutPrStatusQueryKey } from "@/git/query-keys";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { i18n } from "@/i18n/i18next";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { autoOpenWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
import { shouldDiscoverPullRequest } from "./activity";
import { getPullRequestIdentity } from "./state";

const NO_SUBSCRIBE = () => () => {};
const GET_FALSE = () => false;

/** Workspace discovery remains independent from whether an ordinary PR tab exists. */
export function useWorkspacePullRequestDiscovery(input: {
  workspaceKey: string;
  serverId: string;
  cwd: string | null;
  workspaceActive: boolean;
  isGit: boolean;
  layoutMode: "compact" | "single-pane" | "split-panes";
  explorerOpen: boolean;
}): boolean {
  const settledExplorerActive = useIsMobilePanelActive("file-explorer");
  const enabled = shouldDiscoverPullRequest({
    workspaceActive: input.workspaceActive,
    isGit: input.isGit,
    splitLayout: input.layoutMode === "split-panes",
    explorerActive: input.layoutMode === "compact" ? settledExplorerActive : input.explorerOpen,
  });
  const hasPullRequest = useHasPullRequest({ serverId: input.serverId, cwd: input.cwd, enabled });
  usePullRequestAutoAdd({ workspaceKey: input.workspaceKey, hasPullRequest, enabled });
  return hasPullRequest;
}

/**
 * Whether this workspace's branch has a pull request.
 * Only observes the checkout PR status query while `enabled` is true so closed compact Explorers
 * do zero query/cache work on workspace switches.
 */
export function useHasPullRequest(input: {
  serverId: string;
  cwd: string | null;
  enabled: boolean;
}): boolean {
  const queryClient = useQueryClient();
  const runtime = useHostRuntimeStore();
  const active = input.enabled && Boolean(input.cwd);
  const cwd = active ? (input.cwd ?? "") : "";
  const serverId = input.serverId;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      let stopQuery: (() => void) | null = null;
      let wasOnline = false;
      const syncOnline = () => {
        const online = runtime.getSnapshot(serverId)?.connectionStatus === "online";
        if (online === wasOnline) {
          return;
        }
        wasOnline = online;
        stopQuery?.();
        stopQuery = null;
        if (online) {
          stopQuery = observeQuery(
            {
              queryKey: checkoutPrStatusQueryKey(serverId, cwd),
              meta: { host: serverId },
              queryFn: async () => {
                const client = runtime.getClient(serverId);
                const status = runtime.getSnapshot(serverId)?.connectionStatus;
                if (!client || status !== "online") {
                  throw new Error(i18n.t("workspace.terminal.hostDisconnected"));
                }
                return normalizeCheckoutPrStatusPayload(await client.checkoutPrStatus(cwd));
              },
              dataShape: "value",
              staleTimeMs: "untilInvalidated",
              refetchOnMount: true,
            },
            queryClient,
            onStoreChange,
          );
        }
        onStoreChange();
      };
      syncOnline();
      const unsubHost = runtime.subscribe(serverId, syncOnline);
      return () => {
        unsubHost();
        stopQuery?.();
      };
    },
    [cwd, queryClient, runtime, serverId],
  );

  const getSnapshot = useCallback(() => {
    const cached = queryClient.getQueryData<CheckoutPrStatusPayload>(
      checkoutPrStatusQueryKey(serverId, cwd),
    );
    return getPullRequestIdentity(cached?.status ?? null) !== null;
  }, [cwd, queryClient, serverId]);

  return useSyncExternalStore(
    active ? subscribe : NO_SUBSCRIBE,
    active ? getSnapshot : GET_FALSE,
    active ? getSnapshot : GET_FALSE,
  );
}

/** Connects desktop PR detection to the persisted layout after hydration. */
export function usePullRequestAutoAdd(input: {
  workspaceKey: string;
  hasPullRequest: boolean;
  enabled: boolean;
}): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!input.enabled || !input.hasPullRequest) {
      return;
    }
    const openPullRequest = () => {
      const splitLayout = useWorkspaceLayoutStore.getState().layoutMode === "split-panes";
      const preferredDestination =
        queryClient.getQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY)?.pullRequestOpenLocation ??
        DEFAULT_APP_SETTINGS.pullRequestOpenLocation;
      const destination = splitLayout ? preferredDestination : "explorer";
      autoOpenWorkspacePullRequest({ workspaceKey: input.workspaceKey, destination });
    };
    if (useWorkspaceLayoutStore.persist.hasHydrated()) {
      openPullRequest();
      return;
    }
    return useWorkspaceLayoutStore.persist.onFinishHydration(openPullRequest);
  }, [input.enabled, input.hasPullRequest, input.workspaceKey, queryClient]);
}
