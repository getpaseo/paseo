import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { observeHostQuery } from "@/data/host-query";
import { observeQueryCacheKey } from "@/data/query";
import { type CheckoutPrStatusPayload } from "@/git/pr-status";
import { checkoutPrStatusQueryKey } from "@/git/query-keys";
import { checkoutPrStatusQueryInput } from "@/git/use-pr-status-query";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { autoOpenWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
import { shouldDiscoverPullRequest } from "./activity";
import { getPullRequestIdentity } from "./state";

const NO_SUBSCRIBE = () => () => {};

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
 * Only observes the host query while `enabled` is true so closed Explorers create zero idle
 * observers/cache entries, while passively reflecting cached or in-flight PR status updates.
 */
export function useHasPullRequest(input: {
  serverId: string;
  cwd: string | null;
  enabled: boolean;
}): boolean {
  const queryClient = useQueryClient();
  const runtime = useHostRuntimeStore();
  const cwd = input.cwd ?? "";
  const active = input.enabled && Boolean(cwd);
  const serverId = input.serverId;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (active) {
        return observeHostQuery(
          checkoutPrStatusQueryInput({ serverId, cwd, enabled: true }),
          runtime,
          queryClient,
          onStoreChange,
        );
      }
      return observeQueryCacheKey(
        checkoutPrStatusQueryKey(serverId, cwd),
        queryClient,
        onStoreChange,
      );
    },
    [active, cwd, queryClient, runtime, serverId],
  );

  const getSnapshot = useCallback(() => {
    if (!cwd) return false;
    const cached = queryClient.getQueryData<CheckoutPrStatusPayload>(
      checkoutPrStatusQueryKey(serverId, cwd),
    );
    return getPullRequestIdentity(cached?.status ?? null) !== null;
  }, [cwd, queryClient, serverId]);

  return useSyncExternalStore(cwd ? subscribe : NO_SUBSCRIBE, getSnapshot, getSnapshot);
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
