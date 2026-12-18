import { useTranslation } from "react-i18next";
import React, {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import { useAggregatedAgents } from "@/hooks/use-aggregated-agents";
import { useHosts } from "@/runtime/host-runtime";
import {
  useSidebarWorkspacesList,
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
  type SidebarWorkspacesListResult,
} from "@/hooks/use-sidebar-workspaces-list";
import { useSidebarWorkspaceEntries } from "@/hooks/use-sidebar-workspace-entries";
import { usePinnedSidebarKeys, type PinnedSidebarGroups } from "@/hooks/use-sidebar-pins";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  resolveRevealSidebarPlan,
  useSidebarRevealStore,
  type RevealSidebarPlan,
} from "@/stores/sidebar-reveal-store";
import { useSessionStore } from "@/stores/session-store";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import {
  hasActiveSidebarLabelFilter,
  useSidebarViewStore,
  type SidebarGroupMode,
  type SidebarLabelFilter,
} from "@/stores/sidebar-view-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import type { SidebarShortcutModel } from "@/utils/sidebar-shortcuts";
import {
  buildSidebarShortcutModel,
  buildSidebarStructuralProjection,
  buildSidebarWorkspaceGroups,
} from "./sidebar-projection";
import type { SidebarProjectIconTarget } from "@/utils/sidebar-project-row-model";
import {
  filterWorkspacesByQuery,
  hasActiveSidebarSearchQuery,
  orderFilteredProjectsByRank,
} from "./sidebar-agent-filter";
import { filterWorkspacesByLabels, type SidebarWorkspaceGroup } from "./sidebar-labels";
import { filterWorkspacesByProjects, resolveActiveProjectFilters } from "./sidebar-project-filter";
import {
  hasAuthoritativeWorkspaceLabelCatalog,
  useWorkspaceLabelProjection,
} from "@/workspace-labels";

const EMPTY_WORKSPACE_ENTRIES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();
const EMPTY_MATCHED_AGENTS: ReadonlyMap<string, CommandCenterWorkspaceAgent> = new Map();
const EMPTY_WORKSPACE_RANKS: ReadonlyMap<string, number> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

export interface SidebarEntriesStore {
  getSnapshot: () => ReadonlyMap<string, SidebarWorkspaceEntry>;
  getEntry: (workspaceKey: string) => SidebarWorkspaceEntry | undefined;
  subscribeKeys: (keys: readonly string[], listener: () => void) => () => void;
  subscribeAll: (listener: () => void) => () => void;
}

class SidebarEntriesStoreController implements SidebarEntriesStore {
  private snapshot: ReadonlyMap<string, SidebarWorkspaceEntry>;
  private readonly allListeners = new Set<() => void>();
  private readonly keyListeners = new Map<string, Set<() => void>>();

  constructor(initialSnapshot: ReadonlyMap<string, SidebarWorkspaceEntry>) {
    this.snapshot = initialSnapshot;
  }

  getSnapshot = () => this.snapshot;

  getEntry = (workspaceKey: string) => this.snapshot.get(workspaceKey);

  subscribeAll = (listener: () => void) => {
    this.allListeners.add(listener);
    return () => {
      this.allListeners.delete(listener);
    };
  };

  subscribeKeys = (keys: readonly string[], listener: () => void) => {
    for (const key of keys) {
      let listeners = this.keyListeners.get(key);
      if (!listeners) {
        listeners = new Set();
        this.keyListeners.set(key, listeners);
      }
      listeners.add(listener);
    }
    return () => {
      for (const key of keys) {
        const listeners = this.keyListeners.get(key);
        if (!listeners) continue;
        listeners.delete(listener);
        if (listeners.size === 0) {
          this.keyListeners.delete(key);
        }
      }
    };
  };

  publish(nextSnapshot: ReadonlyMap<string, SidebarWorkspaceEntry>): void {
    const prevSnapshot = this.snapshot;
    if (prevSnapshot === nextSnapshot) return;
    this.snapshot = nextSnapshot;

    for (const listener of this.allListeners) {
      listener();
    }

    if (this.keyListeners.size === 0) return;
    const notified = new Set<() => void>();
    for (const [key, listeners] of this.keyListeners) {
      if (prevSnapshot.get(key) === nextSnapshot.get(key)) continue;
      for (const listener of listeners) {
        if (!notified.has(listener)) {
          notified.add(listener);
          listener();
        }
      }
    }
  }
}

function areStringSetsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const key of left) {
    if (!right.has(key)) return false;
  }
  return true;
}

export interface SidebarDisplayModel {
  /**
   * Every project the sidebar could show, before any filter narrows it.
   *
   * `projects` is the FILTERED list. A surface that offers a filter picker must read this one, or
   * narrowing the filter deletes the rows that would undo it.
   */
  allProjects: SidebarProjectEntry[];
  /** The project filter as it is actually being applied — see `resolveActiveProjectFilters`. */
  resolvedProjectFilters: readonly string[];
  workspaceSortSupported: boolean;
}

export interface SidebarListModel extends SidebarWorkspacesListResult {
  entriesStore: SidebarEntriesStore;
  workspaceEntriesByKey: ReadonlyMap<string, SidebarWorkspaceEntry>;
  allProjects: SidebarProjectEntry[];
  resolvedProjectFilters: readonly string[];
  hasProjectsBeforeFilter: boolean;
  hasActiveSearchQuery: boolean;
  matchedAgentByWorkspaceKey: ReadonlyMap<string, CommandCenterWorkspaceAgent>;
  groupMode: SidebarGroupMode;
  workspaceGroups: SidebarWorkspaceGroup[];
  projectIconTargets: SidebarProjectIconTarget[];
  pinnedGroups: PinnedSidebarGroups;
  collapsedProjectKeys: ReadonlySet<string>;
  toggleProjectCollapsed: (projectViewKey: string) => void;
  shortcutModel: SidebarShortcutModel;
}

interface SidebarModel {
  shortcutModel: SidebarShortcutModel;
}

function getRevealWorkspace(serverId: string, workspaceId: string) {
  const workspaces = useSessionStore.getState().sessions[serverId]?.workspaces;
  const mapKey = resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId });
  return mapKey ? workspaces?.get(mapKey) : undefined;
}

function labelsExcludeRevealTarget(
  workspace: SidebarWorkspaceEntry | null,
  labelFilter: SidebarLabelFilter,
): boolean {
  // Wait for the directory to hydrate before changing its filters.
  return (
    workspace !== null &&
    hasActiveSidebarLabelFilter(labelFilter) &&
    filterWorkspacesByLabels({ workspaces: [workspace], ...labelFilter }).length === 0
  );
}

function searchExcludesRevealTarget(
  workspace: SidebarWorkspaceEntry | null,
  input: Omit<Parameters<typeof filterWorkspacesByQuery>[0], "workspaces">,
): boolean {
  return (
    workspace !== null &&
    hasActiveSidebarSearchQuery(input.query) &&
    filterWorkspacesByQuery({ ...input, workspaces: [workspace] }).workspaces.length === 0
  );
}

function applyRevealSidebarPlan(plan: RevealSidebarPlan): void {
  const viewState = useSidebarViewStore.getState();
  const collapsedState = useSidebarCollapsedSectionsStore.getState();
  if (plan.includeHostServerId) {
    viewState.toggleHostFilter(plan.includeHostServerId);
  }
  if (plan.includeProjectViewKey) {
    viewState.toggleProjectFilter(plan.includeProjectViewKey);
  }
  if (plan.enableShowBackground) {
    viewState.toggleBackground();
  }
  if (plan.clearLabelFilter) {
    viewState.clearLabelFilter();
  }
  if (plan.expandPinnedSection) {
    collapsedState.setPinnedCollapsed(false);
  }
  if (plan.expandProjectViewKey) {
    collapsedState.setProjectCollapsed(plan.expandProjectViewKey, false);
  }
  if (plan.expandWorkspaceGroupKey) {
    collapsedState.setWorkspaceGroupCollapsed(plan.expandWorkspaceGroupKey, false);
  }
}

const SidebarModelContext = createContext<SidebarModel | null>(null);
const SidebarDisplayModelContext = createContext<SidebarDisplayModel | null>(null);
const SidebarListModelContext = createContext<SidebarListModel | null>(null);

export function SidebarModelProvider({
  active,
  keyboardNavigationActive = false,
  children,
}: {
  active?: boolean;
  keyboardNavigationActive?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const modelActive = active !== false || keyboardNavigationActive;
  const list = useSidebarWorkspacesList({ enabled: modelActive });
  const showBackground = useSidebarViewStore((state) => state.showBackground);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const labelFilter = useSidebarViewStore((state) => state.labelFilter);
  const projectFilters = useSidebarViewStore((state) => state.projectFilters);
  const searchQuery = useSidebarViewStore((state) => state.searchQuery);
  const reconcileLabelFilter = useSidebarViewStore((state) => state.reconcileLabelFilter);
  const hasActiveSearchQuery = hasActiveSidebarSearchQuery(searchQuery);
  const { agents: aggregatedAgents } = useAggregatedAgents({
    demand: modelActive && hasActiveSearchQuery,
  });
  const hosts = useHosts();
  const hostLabelsByServerId = useMemo(
    () =>
      hasActiveSearchQuery && hosts.length > 1
        ? new Map(hosts.map((host) => [host.serverId, host.label] as const))
        : undefined,
    [hasActiveSearchQuery, hosts],
  );
  const { hosts: labelHosts } = useWorkspaceLabelProjection();
  const collapsedProjectKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedProjectKeys,
  );
  const collapsedWorkspaceGroupKeys = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaceGroupKeys,
  );
  const pinnedCollapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedPinned);
  const workspacesCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.collapsedWorkspaces,
  );
  const pinnedWorkspaceOrder = useSidebarOrderStore((state) => state.pinnedWorkspaceOrder);
  const toggleProjectCollapsed = useSidebarCollapsedSectionsStore(
    (state) => state.toggleProjectCollapsed,
  );
  const availableLabelNames = useMemo(
    () => labelHosts.flatMap((host) => host.labels.map((label) => label.name)),
    [labelHosts],
  );
  const hasAuthoritativeLabelCatalog = hasAuthoritativeWorkspaceLabelCatalog(labelHosts);
  useEffect(() => {
    if (!hasAuthoritativeLabelCatalog) return;
    reconcileLabelFilter(availableLabelNames);
  }, [availableLabelNames, hasAuthoritativeLabelCatalog, reconcileLabelFilter]);
  const hasActiveLabelFilter = hasActiveSidebarLabelFilter(labelFilter);
  const resolvedProjectFilters = useMemo(
    () =>
      resolveActiveProjectFilters(
        projectFilters,
        new Set(list.projects.map((project) => project.viewKey)),
      ),
    [projectFilters, list.projects],
  );
  const hasActiveProjectFilter = resolvedProjectFilters.length > 0;
  // The project filter is deliberately absent from this gate. It reads `projectViewKey`, which
  // lives on the project and the placement, so it can narrow the project list without hydrating
  // anything; the label filter reads `labels`, which only exists on an entry. Hydration opens a
  // live session-store subscription over every workspace on every visible host, so widening this
  // for a filter that does not need it costs a retained-but-inactive sidebar real work.
  // Hardware keyboard navigation needs the same filtered targets while the sidebar is hidden.
  const needsWorkspaceEntries =
    groupMode !== "project" || hasActiveLabelFilter || hasActiveSearchQuery;
  const workspaceEntriesByKey = useSidebarWorkspaceEntries(
    list.workspacePlacements,
    modelActive || needsWorkspaceEntries,
  );
  const { filteredWorkspaceEntriesByKey, matchedAgentByWorkspaceKey, rankByWorkspaceKey } =
    useMemo(() => {
      const byProject = filterWorkspacesByProjects({
        workspaces: [...workspaceEntriesByKey.values()],
        projectFilters: resolvedProjectFilters,
      });
      const byLabels = filterWorkspacesByLabels({
        workspaces: byProject.filter((workspace) => showBackground || !workspace.background),
        ...labelFilter,
      });
      if (!hasActiveSearchQuery) {
        return {
          filteredWorkspaceEntriesByKey: new Map(
            byLabels.map((workspace) => [workspace.workspaceKey, workspace]),
          ),
          matchedAgentByWorkspaceKey: EMPTY_MATCHED_AGENTS,
          rankByWorkspaceKey: EMPTY_WORKSPACE_RANKS,
        };
      }
      const queryResult = filterWorkspacesByQuery({
        workspaces: byLabels,
        agents: aggregatedAgents,
        hostLabelsByServerId,
        query: searchQuery,
      });
      return {
        filteredWorkspaceEntriesByKey: new Map(
          queryResult.workspaces.map((workspace) => [workspace.workspaceKey, workspace]),
        ),
        matchedAgentByWorkspaceKey: queryResult.matchedAgentByWorkspaceKey,
        rankByWorkspaceKey: queryResult.rankByWorkspaceKey,
      };
    }, [
      aggregatedAgents,
      hasActiveSearchQuery,
      hostLabelsByServerId,
      labelFilter,
      resolvedProjectFilters,
      searchQuery,
      showBackground,
      workspaceEntriesByKey,
    ]);
  const visibleWorkspaceKeysRef = useRef<Set<string>>(new Set());
  const visibleWorkspaceKeys = useMemo(() => {
    const next = new Set(filteredWorkspaceEntriesByKey.keys());
    if (areStringSetsEqual(visibleWorkspaceKeysRef.current, next)) {
      return visibleWorkspaceKeysRef.current;
    }
    visibleWorkspaceKeysRef.current = next;
    return next;
  }, [filteredWorkspaceEntriesByKey]);
  // The filters prune differently on purpose. The project filter is a membership test on the
  // project itself, so a project you filtered TO survives even with no workspaces — it still owns
  // a header row you can create your first workspace under. The label and search filters ask about
  // workspaces (and their agents), so a project they empty has nothing left to show.
  const filteredProjects = useMemo(() => {
    let projects = list.projects;
    if (hasActiveProjectFilter) {
      const included = new Set(resolvedProjectFilters);
      projects = projects.filter((project) => included.has(project.viewKey));
    }
    if (hasActiveLabelFilter || hasActiveSearchQuery || !showBackground) {
      projects = projects.flatMap((project) => {
        const workspaces = project.workspaces.filter((workspace) =>
          visibleWorkspaceKeys.has(workspace.workspaceKey),
        );
        return workspaces.length > 0 ||
          (!hasActiveLabelFilter && !hasActiveSearchQuery && project.workspaces.length === 0)
          ? [workspaces.length === project.workspaces.length ? project : { ...project, workspaces }]
          : [];
      });
    }
    if (hasActiveSearchQuery) {
      projects = orderFilteredProjectsByRank(projects, rankByWorkspaceKey);
    }
    return projects;
  }, [
    showBackground,
    hasActiveLabelFilter,
    hasActiveProjectFilter,
    hasActiveSearchQuery,
    rankByWorkspaceKey,
    resolvedProjectFilters,
    list.projects,
    visibleWorkspaceKeys,
  ]);
  const pinnedKeys = usePinnedSidebarKeys(filteredProjects, { enabled: modelActive });
  const structuralProjection = useMemo(
    () =>
      buildSidebarStructuralProjection({
        projects: filteredProjects,
        pinnedKeys,
        pinnedWorkspaceOrder,
        rankByWorkspaceKey,
      }),
    [filteredProjects, pinnedKeys, pinnedWorkspaceOrder, rankByWorkspaceKey],
  );
  // Project mode renders rows from structural placements and reads entries per block/row, so
  // status updates must not rebuild workspaceGroups or shortcutModel in project mode.
  const dynamicEntriesByKey =
    groupMode === "project" ? EMPTY_WORKSPACE_ENTRIES : filteredWorkspaceEntriesByKey;
  const workspaceGroups = useMemo(
    () =>
      buildSidebarWorkspaceGroups({
        groupMode,
        pinnedKeys,
        workspaceEntriesByKey: dynamicEntriesByKey,
        projectNamesByViewKey: list.projectNamesByViewKey,
        workspaceSort,
        workspaceSortSupported: list.workspaceSortSupported,
        rankByWorkspaceKey,
        t,
      }),
    [
      dynamicEntriesByKey,
      groupMode,
      list.projectNamesByViewKey,
      list.workspaceSortSupported,
      pinnedKeys,
      rankByWorkspaceKey,
      t,
      workspaceSort,
    ],
  );
  const shortcutModel = useMemo(
    () =>
      buildSidebarShortcutModel({
        groupMode,
        pinnedGroups: structuralProjection.pinnedGroups,
        workspaceGroups,
        pinnedCollapsed: pinnedCollapsed && !hasActiveSearchQuery,
        workspacesCollapsed: workspacesCollapsed && !hasActiveSearchQuery,
        collapsedProjectKeys: hasActiveSearchQuery ? EMPTY_STRING_SET : collapsedProjectKeys,
        collapsedWorkspaceGroupKeys: hasActiveSearchQuery
          ? EMPTY_STRING_SET
          : collapsedWorkspaceGroupKeys,
      }),
    [
      collapsedProjectKeys,
      collapsedWorkspaceGroupKeys,
      groupMode,
      hasActiveSearchQuery,
      pinnedCollapsed,
      structuralProjection.pinnedGroups,
      workspaceGroups,
      workspacesCollapsed,
    ],
  );
  const revealRequest = useSidebarRevealStore((state) => state.request);

  useEffect(() => {
    if (!revealRequest) {
      return;
    }
    const { serverId, workspaceId, workspaceKey } = revealRequest;
    const viewState = useSidebarViewStore.getState();
    const collapsedState = useSidebarCollapsedSectionsStore.getState();

    const projectViewKey =
      list.projects.find((project) =>
        project.workspaces.some((workspace) => workspace.workspaceKey === workspaceKey),
      )?.viewKey ?? null;
    const statusGroupKey =
      workspaceGroups.find((group) => group.rows.some((row) => row.workspaceKey === workspaceKey))
        ?.key ?? null;
    const sessionWorkspace = getRevealWorkspace(serverId, workspaceId);
    const isBackgroundWorkspace = Boolean(sessionWorkspace?.background);
    const isPinned =
      structuralProjection.pinnedGroups.pinnedChats.some(
        (item) => item.workspaceKey === workspaceKey,
      ) || sessionWorkspace?.pinnedAt != null;

    const hydratedEntry = workspaceEntriesByKey.get(workspaceKey) ?? null;
    const excludedByLabelFilter = labelsExcludeRevealTarget(hydratedEntry, viewState.labelFilter);

    const clearSearch = searchExcludesRevealTarget(hydratedEntry, {
      query: viewState.searchQuery,
      agents: aggregatedAgents,
      hostLabelsByServerId,
    });
    // Search already displays every match and temporarily opens the matching groups.
    const needsExpansion = clearSearch || !hasActiveSidebarSearchQuery(viewState.searchQuery);
    if (clearSearch) viewState.clearSearchQuery();
    if (projectViewKey && !isPinned && collapsedState.collapsedWorkspaces && needsExpansion) {
      collapsedState.toggleWorkspacesCollapsed();
    }

    const plan = resolveRevealSidebarPlan({
      serverId,
      workspaceKey,
      groupMode: viewState.groupMode,
      hostFilters: viewState.hostFilters,
      resolvedProjectFilters,
      labelFilter: viewState.labelFilter,
      showBackground: viewState.showBackground,
      isBackgroundWorkspace,
      excludedByLabelFilter,
      isPinned,
      projectViewKey,
      statusGroupKey,
      collapsedPinned: needsExpansion && collapsedState.collapsedPinned,
      collapsedProjectKeys: needsExpansion ? collapsedState.collapsedProjectKeys : EMPTY_STRING_SET,
      collapsedWorkspaceGroupKeys: needsExpansion
        ? collapsedState.collapsedWorkspaceGroupKeys
        : EMPTY_STRING_SET,
    });
    applyRevealSidebarPlan(plan);
  }, [
    aggregatedAgents,
    hostLabelsByServerId,
    list.projects,
    searchQuery,
    structuralProjection.pinnedGroups.pinnedChats,
    workspaceGroups,
    resolvedProjectFilters,
    revealRequest,
    workspaceEntriesByKey,
  ]);

  const entriesStoreRef = useRef<SidebarEntriesStoreController | null>(null);
  if (!entriesStoreRef.current) {
    entriesStoreRef.current = new SidebarEntriesStoreController(filteredWorkspaceEntriesByKey);
  }
  const entriesStore = entriesStoreRef.current;
  useIsomorphicLayoutEffect(() => {
    entriesStore.publish(filteredWorkspaceEntriesByKey);
  }, [entriesStore, filteredWorkspaceEntriesByKey]);

  const displayValue = useMemo<SidebarDisplayModel>(
    () => ({
      allProjects: list.projects,
      resolvedProjectFilters,
      workspaceSortSupported: list.workspaceSortSupported,
    }),
    [list.projects, list.workspaceSortSupported, resolvedProjectFilters],
  );
  const listValue = useMemo<SidebarListModel>(
    () => ({
      ...list,
      entriesStore,
      workspaceEntriesByKey: dynamicEntriesByKey,
      projects: filteredProjects,
      allProjects: list.projects,
      resolvedProjectFilters,
      hasProjectsBeforeFilter: list.projects.length > 0,
      hasActiveSearchQuery,
      matchedAgentByWorkspaceKey,
      groupMode,
      workspaceGroups,
      projectIconTargets: structuralProjection.projectIconTargets,
      pinnedGroups: structuralProjection.pinnedGroups,
      collapsedProjectKeys,
      toggleProjectCollapsed,
      shortcutModel,
    }),
    [
      collapsedProjectKeys,
      dynamicEntriesByKey,
      entriesStore,
      filteredProjects,
      groupMode,
      hasActiveSearchQuery,
      list,
      matchedAgentByWorkspaceKey,
      resolvedProjectFilters,
      shortcutModel,
      structuralProjection,
      toggleProjectCollapsed,
      workspaceGroups,
    ],
  );
  const value = useMemo<SidebarModel>(
    () => ({
      shortcutModel,
    }),
    [shortcutModel],
  );

  return (
    <SidebarModelContext.Provider value={value}>
      <SidebarDisplayModelContext.Provider value={displayValue}>
        <SidebarListModelContext.Provider value={listValue}>
          {children}
        </SidebarListModelContext.Provider>
      </SidebarDisplayModelContext.Provider>
    </SidebarModelContext.Provider>
  );
}

export function useSidebarModel(): SidebarModel {
  const model = useContext(SidebarModelContext);
  if (!model) throw new Error("SidebarModelProvider is required");
  return model;
}

export function useSidebarDisplayModel(): SidebarDisplayModel {
  const model = useContext(SidebarDisplayModelContext);
  if (!model) throw new Error("SidebarModelProvider is required");
  return model;
}

export function useSidebarListModel(): SidebarListModel {
  const model = useContext(SidebarListModelContext);
  if (!model) throw new Error("SidebarModelProvider is required");
  return model;
}

export function useSidebarEntriesMap(
  entriesStore: SidebarEntriesStore,
): ReadonlyMap<string, SidebarWorkspaceEntry> {
  return useSyncExternalStore(
    entriesStore.subscribeAll,
    entriesStore.getSnapshot,
    entriesStore.getSnapshot,
  );
}
