import { useHostFeatureAvailabilityMap } from "@/runtime/host-features";
import { useCallback, useEffect, useMemo } from "react";
import {
  useHydratedWorkspaceServerIds,
  useSettledCachedDirectoryServerIds,
  useWorkspaceDirectoryServerIds,
  useWorkspaceStructure,
} from "@/stores/session-store-hooks";
import { getHostRuntimeStore, useHostRegistryLoaded, useHosts } from "@/runtime/host-runtime";
import { resolveProjectSort } from "@/components/sidebar/sidebar-sort";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  createSidebarWorkspacePlacementSelector,
  computeSidebarOrderUpdates,
  deriveSidebarLoadingState,
  type SidebarProjectEntry,
  type SidebarWorkspacePlacement,
} from "./sidebar-workspaces-view-model";

export {
  appendMissingOrderKeys,
  applyStoredOrdering,
  buildSidebarProjectsFromHostProjects,
  buildSidebarProjectsFromStructure,
  createSidebarWorkspaceEntry,
  buildSidebarWorkspacePlacementModel,
  computeSidebarOrderUpdates,
  deriveProjectStatusBucket,
  deriveSidebarLoadingState,
  shouldShowSidebarHostLabels,
  type SidebarLoadingState,
  type SidebarOrderUpdates,
  type SidebarPlacementStructure,
  type SidebarStatusWorkspacePlacement,
  type SidebarWorkspacePlacement,
  type SidebarWorkspacePlacementModel,
  type SidebarProjectEntry,
  type SidebarStateBucket,
  type SidebarWorkspaceEntry,
} from "./sidebar-workspaces-view-model";

const EMPTY_ORDER: string[] = [];
const EMPTY_SERVER_IDS: string[] = [];
const EMPTY_PROJECTS: SidebarProjectEntry[] = [];
const EMPTY_WORKSPACES: SidebarWorkspacePlacement[] = [];
const EMPTY_PROJECT_NAMES = new Map<string, string>();

export function formatRegisteredHostIdsKey(hosts: readonly { serverId: string }[]): string {
  if (hosts.length === 0) return "";
  return hosts.map((host) => host.serverId).join("\0");
}

export interface SidebarWorkspacesListResult {
  workspaceSortSupported: boolean;
  workspacePlacements: SidebarWorkspacePlacement[];
  projects: SidebarProjectEntry[];
  /** Workspaces that belong to no project, across every host, in the active sort. */
  unownedWorkspaces: SidebarWorkspacePlacement[];
  projectNamesByViewKey: Map<string, string>;
  isLoading: boolean;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  registeredHostIdsKey: string;
  allCachedDirectoriesSettled: boolean;
  refreshAll: () => void;
}

export function useSidebarWorkspacesList(options?: {
  hostFilters?: readonly string[];
  enabled?: boolean;
  demandEnabled?: boolean;
}): SidebarWorkspacesListResult {
  const runtime = getHostRuntimeStore();
  const allHosts = useHosts();
  const hostRegistryLoaded = useHostRegistryLoaded();
  const allServerIds = useMemo(() => allHosts.map((h) => h.serverId), [allHosts]);

  const storeHostFilters = useSidebarViewStore((state) => state.hostFilters);
  const hostFilters = options?.hostFilters ?? storeHostFilters;
  const reconcileHostFilters = useSidebarViewStore((state) => state.reconcileHostFilters);
  const isActive = options?.enabled !== false;
  const isDemandActive = options?.demandEnabled ?? isActive;

  const serverIds = useMemo(() => {
    if (hostFilters.length === 0) {
      return allServerIds;
    }
    const selected = new Set(hostFilters);
    const matched = allServerIds.filter((id) => selected.has(id));
    // Registry has settled but none of the pinned hosts still exist — fall back to every
    // host rather than leaving the sidebar empty.
    if (hostRegistryLoaded && matched.length === 0) {
      return allServerIds;
    }
    return matched;
  }, [allServerIds, hostFilters, hostRegistryLoaded]);
  useEffect(() => {
    if (!isDemandActive) return;
    const releases = serverIds.map((serverId) => runtime.acquireDirectoryDemand(serverId));
    return () => releases.forEach((release) => release());
  }, [isDemandActive, runtime, serverIds]);

  useEffect(() => {
    if (!hostRegistryLoaded) {
      return;
    }
    reconcileHostFilters(allServerIds);
  }, [allServerIds, hostRegistryLoaded, reconcileHostFilters]);

  const persistedProjectOrder = useSidebarOrderStore((state) => state.projectOrder ?? EMPTY_ORDER);

  const directoryServerIds = useWorkspaceDirectoryServerIds(serverIds);
  const settledCacheServerIds = useSettledCachedDirectoryServerIds(serverIds);

  const projectFilters = useSidebarViewStore((state) => state.projectFilters);
  const upgradeProjectFilters = useSidebarViewStore((state) => state.upgradeProjectFilters);
  const legacyFilterServerIds =
    isActive && hostRegistryLoaded && projectFilters.some((filter) => typeof filter === "string")
      ? allServerIds
      : EMPTY_SERVER_IDS;
  const hydratedLegacyFilterServerIds = useHydratedWorkspaceServerIds(legacyFilterServerIds);
  // A restored cache can lack a complete project list. Keep legacy keys until every registered
  // host has synced its directory and all placements of a shared key can be resolved.
  const upgradeServerIds =
    hydratedLegacyFilterServerIds.length === legacyFilterServerIds.length
      ? legacyFilterServerIds
      : EMPTY_SERVER_IDS;
  const { projects: upgradeProjects } = useWorkspaceStructure(upgradeServerIds);
  useEffect(() => {
    if (upgradeProjects.length > 0) upgradeProjectFilters(upgradeProjects);
  }, [projectFilters, upgradeProjects, upgradeProjectFilters]);

  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const sortSupport = useHostFeatureAvailabilityMap(directoryServerIds, "workspaceSortTimes");
  // Cached workspaces are visible before their host sends server info.
  const workspaceSortSupported = ![...sortSupport.values()].includes(false);
  const projectSort = resolveProjectSort(workspaceSort);
  const sort =
    groupMode === "project" && (projectSort === "manual" || workspaceSortSupported)
      ? projectSort
      : undefined;
  const { projects: hostProjects, unownedWorkspaceKeys } = useWorkspaceStructure(
    directoryServerIds,
    sort,
  );

  const selectPlacements = useMemo(createSidebarWorkspacePlacementSelector, []);
  const sidebarModel = useMemo(
    () =>
      selectPlacements({
        projects: hostProjects,
        unownedWorkspaceKeys,
        serverIds: directoryServerIds,
      }),
    [directoryServerIds, hostProjects, selectPlacements, unownedWorkspaceKeys],
  );

  const projects = sidebarModel.projects.length > 0 ? sidebarModel.projects : EMPTY_PROJECTS;
  const unownedWorkspaces =
    sidebarModel.unownedWorkspaces.length > 0 ? sidebarModel.unownedWorkspaces : EMPTY_WORKSPACES;
  const workspacePlacements =
    sidebarModel.workspaces.length > 0 ? sidebarModel.workspaces : EMPTY_WORKSPACES;
  const projectNamesByViewKey =
    sidebarModel.projectNamesByViewKey.size > 0
      ? sidebarModel.projectNamesByViewKey
      : EMPTY_PROJECT_NAMES;

  useEffect(() => {
    const orderStore = useSidebarOrderStore.getState();
    const updates = computeSidebarOrderUpdates({
      projects,
      persistedProjectOrder,
      getWorkspaceOrder: sort === "manual" ? orderStore.getWorkspaceOrder : undefined,
    });

    if (updates.projectOrder) {
      orderStore.setProjectOrder(updates.projectOrder);
    }
    for (const update of updates.workspaceOrders) {
      orderStore.setWorkspaceOrder(update.projectViewKey, update.order);
    }
  }, [persistedProjectOrder, projects, sort]);

  const refreshAll = useCallback(() => {
    if (!isActive) return;
    for (const serverId of serverIds) {
      void runtime.refreshDirectories(serverId).catch((error) => {
        console.error("[WorkspaceFetch][sidebar-refresh] failed", {
          serverId,
          error,
        });
      });
    }
  }, [isActive, runtime, serverIds]);

  const registeredHostIdsKey = formatRegisteredHostIdsKey(allHosts);
  const allCachedDirectoriesSettled =
    (hostRegistryLoaded || serverIds.length > 0) &&
    settledCacheServerIds.length === serverIds.length;

  const { isLoading, isInitialLoad, isRevalidating } = deriveSidebarLoadingState({
    isActive,
    hostRegistryLoaded,
    serverIds,
    hydratedServerIds: directoryServerIds,
    hasProjects: projects.length > 0 || unownedWorkspaces.length > 0,
  });

  // The sidebar model spreads this into the value every sidebar surface reads, so it changes only
  // when one of its fields does.
  return useMemo(
    () => ({
      workspaceSortSupported,
      workspacePlacements,
      projects,
      unownedWorkspaces,
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      registeredHostIdsKey,
      allCachedDirectoriesSettled,
      refreshAll,
    }),
    [
      workspaceSortSupported,
      workspacePlacements,
      projects,
      unownedWorkspaces,
      projectNamesByViewKey,
      isLoading,
      isInitialLoad,
      isRevalidating,
      registeredHostIdsKey,
      allCachedDirectoriesSettled,
      refreshAll,
    ],
  );
}
