import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { usePathname } from "expo-router";
import { useTranslation } from "react-i18next";
import type { CommandCenterWorkspaceAgent } from "@/command-center/results";
import { useSidebarRowItems } from "@/components/sidebar/display-preferences/model";
import {
  filterWorkspacesByQuery,
  hasActiveSidebarSearchQuery,
} from "@/components/sidebar/sidebar-agent-filter";
import { filterWorkspacesByLabels } from "@/components/sidebar/sidebar-labels";
import {
  filterWorkspacesByProjects,
  resolveActiveProjectFilters,
} from "@/components/sidebar/sidebar-project-filter";
import {
  useSidebarSelectedWorkspace,
  useSidebarWorkspaceHighlightEnabled,
} from "@/components/sidebar/sidebar-selected-workspace";
import { useAggregatedAgents } from "@/hooks/use-aggregated-agents";
import { usePinnedSidebarKeys } from "@/hooks/use-sidebar-pins";
import { useSidebarWorkspaceEntries } from "@/hooks/use-sidebar-workspace-entries";
import {
  formatRegisteredHostIdsKey,
  shouldShowSidebarHostLabels,
  useSidebarWorkspacesList,
  type SidebarProjectEntry,
  type SidebarWorkspaceEntry,
  type SidebarWorkspacePlacement,
} from "@/hooks/use-sidebar-workspaces-list";
import type { HostBadgeModel } from "@/hosts/appearance";
import { useHostBadges } from "@/hosts/use-host-badges";
import { useProjectIcons } from "@/projects/icons";
import { useHostFeatureMap } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeConnectionStatuses,
  useHosts,
} from "@/runtime/host-runtime";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import {
  hasActiveSidebarLabelFilter,
  useSidebarViewStore,
  type SidebarGroupMode,
} from "@/stores/sidebar-view-store";
import { resolveSidebarProjectIconTargets } from "@/utils/sidebar-project-row-model";
import type { SidebarShortcutModel } from "@/utils/sidebar-shortcuts";
import {
  hasAuthoritativeWorkspaceLabelCatalog,
  useWorkspaceLabelProjection,
} from "@/workspace-labels";
import {
  buildSidebarProjection,
  buildSidebarShortcutsProjection,
  resolveEffectiveSidebarSelection,
} from "./projection";
import type { HostSidebarCapabilities, SidebarProjection, WorkspaceRef } from "./types";

const EMPTY_WORKSPACE_ENTRIES: ReadonlyMap<string, SidebarWorkspaceEntry> = new Map();
const EMPTY_PLACEMENTS: SidebarWorkspacePlacement[] = [];
const EMPTY_PROJECTS: SidebarProjectEntry[] = [];
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_MATCHED_AGENTS: ReadonlyMap<string, CommandCenterWorkspaceAgent> = new Map();
const EMPTY_RANKS: ReadonlyMap<string, number> = new Map();
const EMPTY_ICONS: ReadonlyMap<string, string | null> = new Map();
const EMPTY_BADGES: ReadonlyMap<string, HostBadgeModel> = new Map();
const NOOP = () => {};
const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

const EMPTY_SHORTCUT_MODEL: SidebarShortcutModel = {
  shortcutTargets: [],
  shortcutIndexByWorkspaceKey: new Map(),
};

const EMPTY_PROJECTION: SidebarProjection = {
  searchActive: false,
  sections: [],
  shortcuts: EMPTY_SHORTCUT_MODEL,
  scrollTestID: "sidebar-project-workspace-list-scroll",
};

class ExternalValueStore<T> {
  private snapshot: T;
  private readonly listeners = new Set<() => void>();

  constructor(initial: T) {
    this.snapshot = initial;
  }

  getSnapshot = () => this.snapshot;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  publishSilent(next: T): void {
    this.snapshot = next;
  }

  publish(next: T, isEqual: (a: T, b: T) => boolean = Object.is): void {
    if (isEqual(this.snapshot, next)) return;
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}

class KeyedListeners {
  private readonly listenersByKey = new Map<string, Set<() => void>>();

  subscribeKey = (key: string, listener: () => void) => {
    let listeners = this.listenersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listenersByKey.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.listenersByKey.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listenersByKey.delete(key);
      }
    };
  };

  subscribeKeys = (keys: readonly string[], listener: () => void) => {
    const unsubscribes = keys.map((key) => this.subscribeKey(key, listener));
    return () => {
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
    };
  };

  notifyKeys(keys: readonly string[]): void {
    if (this.listenersByKey.size === 0 || keys.length === 0) return;
    const notified = new Set<() => void>();
    for (const key of keys) {
      const listeners = this.listenersByKey.get(key);
      if (!listeners) continue;
      for (const listener of listeners) {
        if (!notified.has(listener)) {
          notified.add(listener);
          listener();
        }
      }
    }
  }
}

export interface SidebarEntriesStore {
  getSnapshot: () => ReadonlyMap<string, SidebarWorkspaceEntry>;
  getEntry: (workspaceKey: string) => SidebarWorkspaceEntry | undefined;
  subscribeKey: (workspaceKey: string, listener: () => void) => () => void;
  subscribeKeys: (keys: readonly string[], listener: () => void) => () => void;
  subscribeAll: (listener: () => void) => () => void;
}

class SidebarEntriesStoreController implements SidebarEntriesStore {
  private snapshot: ReadonlyMap<string, SidebarWorkspaceEntry>;
  private readonly allListeners = new Set<() => void>();
  private readonly keyedListeners = new KeyedListeners();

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

  subscribeKey = this.keyedListeners.subscribeKey;

  subscribeKeys = this.keyedListeners.subscribeKeys;

  publish(nextSnapshot: ReadonlyMap<string, SidebarWorkspaceEntry>): void {
    const prevSnapshot = this.snapshot;
    if (prevSnapshot === nextSnapshot) return;

    const changedKeys: string[] = [];
    for (const [key, nextEntry] of nextSnapshot) {
      if (prevSnapshot.get(key) !== nextEntry) {
        changedKeys.push(key);
      }
    }
    for (const key of prevSnapshot.keys()) {
      if (!nextSnapshot.has(key)) {
        changedKeys.push(key);
      }
    }
    if (changedKeys.length === 0) return;

    this.snapshot = nextSnapshot;

    for (const listener of this.allListeners) {
      listener();
    }
    this.keyedListeners.notifyKeys(changedKeys);
  }
}

interface SidebarSelectionSnapshot {
  raw: WorkspaceRef | null;
  effective: WorkspaceRef | null;
  effectiveKey: string | null;
}

const EMPTY_SELECTION_SNAPSHOT: SidebarSelectionSnapshot = {
  raw: null,
  effective: null,
  effectiveKey: null,
};

function areWorkspaceRefsEqual(a: WorkspaceRef | null, b: WorkspaceRef | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.serverId === b.serverId && a.workspaceId === b.workspaceId;
}

class SidebarSelectionStoreController {
  private snapshot: SidebarSelectionSnapshot = EMPTY_SELECTION_SNAPSHOT;
  private readonly keyedListeners = new KeyedListeners();

  getEffectiveKey = (): string | null => this.snapshot.effectiveKey;

  getEffectiveSelection = (): WorkspaceRef | null => this.snapshot.effective;

  getRawServerId = (): string | null => this.snapshot.raw?.serverId ?? null;

  isKeySelected = (workspaceKey: string): boolean => this.snapshot.effectiveKey === workspaceKey;

  subscribeKey = this.keyedListeners.subscribeKey;

  subscribeKeys = this.keyedListeners.subscribeKeys;

  publish(next: { raw: WorkspaceRef | null; effective: WorkspaceRef | null }): void {
    const prev = this.snapshot;
    const nextEffectiveKey = next.effective
      ? `${next.effective.serverId}:${next.effective.workspaceId}`
      : null;
    const rawEqual = areWorkspaceRefsEqual(prev.raw, next.raw);
    const effectiveEqual = prev.effectiveKey === nextEffectiveKey;
    if (rawEqual && effectiveEqual) return;

    const prevEffectiveKey = prev.effectiveKey;
    this.snapshot = {
      raw: rawEqual ? prev.raw : next.raw,
      effective: effectiveEqual ? prev.effective : next.effective,
      effectiveKey: nextEffectiveKey,
    };

    if (effectiveEqual) return;
    const changedKeys: string[] = [];
    if (prevEffectiveKey !== null) changedKeys.push(prevEffectiveKey);
    if (nextEffectiveKey !== null) changedKeys.push(nextEffectiveKey);
    this.keyedListeners.notifyKeys(changedKeys);
  }
}

type ArrangementBucket = "project" | "grouped";

interface ExpandedStoreState {
  bucket: ArrangementBucket | null;
  keys: ReadonlySet<string>;
  scrollResetVersion: number;
}

function arrangementBucketFor(groupMode: SidebarGroupMode): ArrangementBucket {
  return groupMode === "project" ? "project" : "grouped";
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

export interface SidebarModel {
  shortcutModel: SidebarShortcutModel;
}

export interface SidebarVisualSnapshot {
  projection: SidebarProjection;
  scrollResetVersion: number;
}

export interface SidebarListMeta {
  entriesStore: SidebarEntriesStore;
  isInitialLoad: boolean;
  isRevalidating: boolean;
  refreshAll: () => void;
}

export interface SidebarModelStores {
  shortcutStore: ExternalValueStore<SidebarModel>;
  displayStore: ExternalValueStore<SidebarDisplayModel>;
  visualStore: ExternalValueStore<SidebarVisualSnapshot>;
  listMetaStore: ExternalValueStore<SidebarListMeta>;
  primedStore: ExternalValueStore<string | null>;
  entriesStore: SidebarEntriesStoreController;
  selectionStore: SidebarSelectionStoreController;
  expandedStore: ExternalValueStore<ExpandedStoreState>;
  toggleExpanded: (expandKey: string) => void;
  commitArrangementBucket: (bucket: ArrangementBucket) => void;
}

function createSidebarModelStores(): SidebarModelStores {
  const entriesStore = new SidebarEntriesStoreController(EMPTY_WORKSPACE_ENTRIES);
  const selectionStore = new SidebarSelectionStoreController();
  const expandedStore = new ExternalValueStore<ExpandedStoreState>({
    bucket: null,
    keys: EMPTY_STRING_SET,
    scrollResetVersion: 0,
  });

  const toggleExpanded = (expandKey: string) => {
    const current = expandedStore.getSnapshot();
    const next = new Set(current.keys);
    if (!next.delete(expandKey)) {
      next.add(expandKey);
    }
    expandedStore.publish({ ...current, keys: next });
  };

  const commitArrangementBucket = (bucket: ArrangementBucket) => {
    const current = expandedStore.getSnapshot();
    if (current.bucket === bucket) return;
    if (current.bucket === null) {
      expandedStore.publishSilent({ ...current, bucket });
      return;
    }
    expandedStore.publish({
      bucket,
      keys: EMPTY_STRING_SET,
      scrollResetVersion: current.scrollResetVersion + 1,
    });
  };

  return {
    shortcutStore: new ExternalValueStore<SidebarModel>({
      shortcutModel: EMPTY_SHORTCUT_MODEL,
    }),
    displayStore: new ExternalValueStore<SidebarDisplayModel>({
      allProjects: EMPTY_PROJECTS,
      resolvedProjectFilters: EMPTY_STRINGS,
      workspaceSortSupported: true,
    }),
    visualStore: new ExternalValueStore<SidebarVisualSnapshot>({
      projection: EMPTY_PROJECTION,
      scrollResetVersion: 0,
    }),
    listMetaStore: new ExternalValueStore<SidebarListMeta>({
      entriesStore,
      isInitialLoad: true,
      isRevalidating: false,
      refreshAll: NOOP,
    }),
    primedStore: new ExternalValueStore<string | null>(null),
    entriesStore,
    selectionStore,
    expandedStore,
    toggleExpanded,
    commitArrangementBucket,
  };
}

function areDisplayModelsEqual(a: SidebarDisplayModel, b: SidebarDisplayModel): boolean {
  if (
    a.allProjects !== b.allProjects ||
    a.workspaceSortSupported !== b.workspaceSortSupported ||
    a.resolvedProjectFilters.length !== b.resolvedProjectFilters.length
  ) {
    return false;
  }
  for (let i = 0; i < a.resolvedProjectFilters.length; i += 1) {
    if (a.resolvedProjectFilters[i] !== b.resolvedProjectFilters[i]) return false;
  }
  return true;
}

function areShortcutModelsEqual(a: SidebarModel, b: SidebarModel): boolean {
  return a.shortcutModel === b.shortcutModel;
}

function areVisualSnapshotsEqual(a: SidebarVisualSnapshot, b: SidebarVisualSnapshot): boolean {
  return a.projection === b.projection && a.scrollResetVersion === b.scrollResetVersion;
}

function areListMetasEqual(a: SidebarListMeta, b: SidebarListMeta): boolean {
  return (
    a.entriesStore === b.entriesStore &&
    a.isInitialLoad === b.isInitialLoad &&
    a.isRevalidating === b.isRevalidating &&
    a.refreshAll === b.refreshAll
  );
}

const SidebarModelStoresContext = createContext<SidebarModelStores | null>(null);

function useSidebarFilteredData(options: {
  entriesEnabled: boolean;
  demandEnabled: boolean;
  initialPreviousEntries?: ReadonlyMap<string, SidebarWorkspaceEntry>;
}) {
  const list = useSidebarWorkspacesList({ enabled: true, demandEnabled: options.demandEnabled });
  const showBackground = useSidebarViewStore((state) => state.showBackground);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const workspaceSort = useSidebarViewStore((state) => state.workspaceSort);
  const labelFilter = useSidebarViewStore((state) => state.labelFilter);
  const projectFilters = useSidebarViewStore((state) => state.projectFilters);
  const hostFilters = useSidebarViewStore((state) => state.hostFilters);
  const searchQuery = useSidebarViewStore((state) => state.searchQuery);
  const reconcileLabelFilter = useSidebarViewStore((state) => state.reconcileLabelFilter);
  const { hosts: labelHosts } = useWorkspaceLabelProjection();
  const hasActiveSearchQuery = hasActiveSidebarSearchQuery(searchQuery);
  // The agent directory is only read while a query needs it: with no query this hook neither
  // subscribes to the host runtime nor rebuilds anything when an agent changes.
  const { agents: aggregatedAgents } = useAggregatedAgents({
    demand: options.demandEnabled && hasActiveSearchQuery,
  });
  const hosts = useHosts();
  const hostLabelsByServerId = useMemo(
    () =>
      hasActiveSearchQuery && hosts.length > 1
        ? new Map(hosts.map((host) => [host.serverId, host.label] as const))
        : undefined,
    [hasActiveSearchQuery, hosts],
  );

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
  const hasActiveHostFilter = hostFilters.length > 0;
  const resolvedProjectFilters = useMemo(
    () =>
      resolveActiveProjectFilters(
        projectFilters,
        new Set(list.projects.map((project) => project.viewKey)),
      ),
    [projectFilters, list.projects],
  );
  const hasActiveProjectFilter = resolvedProjectFilters.length > 0;

  const needsEntries =
    options.entriesEnabled ||
    groupMode !== "project" ||
    hasActiveLabelFilter ||
    hasActiveSearchQuery ||
    !showBackground;
  const workspaceEntriesByKey = useSidebarWorkspaceEntries(
    list.workspacePlacements,
    needsEntries,
    options.initialPreviousEntries,
  );

  const { filteredWorkspaceEntriesByKey, matchedAgentByWorkspaceKey, rankByWorkspaceKey } =
    useMemo(() => {
      if (!needsEntries) {
        return {
          filteredWorkspaceEntriesByKey: EMPTY_WORKSPACE_ENTRIES,
          matchedAgentByWorkspaceKey: EMPTY_MATCHED_AGENTS,
          rankByWorkspaceKey: EMPTY_RANKS,
        };
      }
      if (
        showBackground &&
        !hasActiveProjectFilter &&
        !hasActiveLabelFilter &&
        !hasActiveSearchQuery
      ) {
        return {
          filteredWorkspaceEntriesByKey: workspaceEntriesByKey,
          matchedAgentByWorkspaceKey: EMPTY_MATCHED_AGENTS,
          rankByWorkspaceKey: EMPTY_RANKS,
        };
      }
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
          rankByWorkspaceKey: EMPTY_RANKS,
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
      hasActiveLabelFilter,
      hasActiveProjectFilter,
      hasActiveSearchQuery,
      hostLabelsByServerId,
      labelFilter,
      needsEntries,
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

  // Project filter keeps named empty projects; label and search filters prune emptied projects.
  const filteredProjects = useMemo(() => {
    let projects = list.projects;
    if (hasActiveProjectFilter) {
      const included = new Set(resolvedProjectFilters);
      projects = projects.filter((project) => included.has(project.viewKey));
    }
    const prunesEmptyProjects = hasActiveLabelFilter || hasActiveSearchQuery;
    if (prunesEmptyProjects || !showBackground) {
      projects = projects.flatMap((project) => {
        const workspaces = project.workspaces.filter((workspace) =>
          visibleWorkspaceKeys.has(workspace.workspaceKey),
        );
        return workspaces.length > 0 || (!prunesEmptyProjects && project.workspaces.length === 0)
          ? [workspaces.length === project.workspaces.length ? project : { ...project, workspaces }]
          : [];
      });
    }
    return projects;
  }, [
    showBackground,
    hasActiveLabelFilter,
    hasActiveProjectFilter,
    hasActiveSearchQuery,
    resolvedProjectFilters,
    list.projects,
    visibleWorkspaceKeys,
  ]);

  const filteredUnownedWorkspaces = useMemo(() => {
    if (hasActiveProjectFilter) {
      return EMPTY_PLACEMENTS;
    }
    if (!hasActiveLabelFilter && !hasActiveSearchQuery && showBackground) {
      return list.unownedWorkspaces;
    }
    const workspaces = list.unownedWorkspaces.filter((workspace) =>
      visibleWorkspaceKeys.has(workspace.workspaceKey),
    );
    return workspaces.length === list.unownedWorkspaces.length
      ? list.unownedWorkspaces
      : workspaces;
  }, [
    hasActiveLabelFilter,
    hasActiveProjectFilter,
    hasActiveSearchQuery,
    list.unownedWorkspaces,
    showBackground,
    visibleWorkspaceKeys,
  ]);

  const pinnable = useMemo(
    () => ({ projects: filteredProjects, unownedWorkspaces: filteredUnownedWorkspaces }),
    [filteredProjects, filteredUnownedWorkspaces],
  );
  const pinnedKeys = usePinnedSidebarKeys(pinnable, { enabled: true });

  return {
    list,
    groupMode,
    workspaceSort,
    hasActiveHostFilter,
    hasActiveProjectFilter,
    hasActiveLabelFilter,
    hasActiveSearchQuery,
    matchedAgentByWorkspaceKey,
    rankByWorkspaceKey,
    resolvedProjectFilters,
    collapsedProjectKeys,
    collapsedWorkspaceGroupKeys,
    pinnedCollapsed,
    workspacesCollapsed,
    pinnedWorkspaceOrder,
    filteredWorkspaceEntriesByKey,
    filteredProjects,
    filteredUnownedWorkspaces,
    pinnedKeys,
  };
}

type SidebarFilteredData = ReturnType<typeof useSidebarFilteredData>;

/**
 * Mounted while the visual sidebar is active (docked or settled overlay), or during cold-hidden
 * startup until the first loaded snapshot has been committed.
 * Owns structural placement, live entries, badges, icons, and host capabilities, publishing
 * structurally shared immutable snapshots. Unmounting detaches all subscriptions while leaving
 * the last committed snapshot intact so the retained native view keeps its geometry, scroll
 * range, and gesture host with zero offscreen work.
 */
function SidebarVisualProducer({
  stores,
  demandEnabled,
}: {
  stores: SidebarModelStores;
  demandEnabled: boolean;
}) {
  const queryClient = useContext(QueryClientContext);
  const data = useSidebarFilteredData({
    entriesEnabled: true,
    demandEnabled,
    initialPreviousEntries: stores.entriesStore.getSnapshot(),
  });
  const shouldShowHostLabels = shouldShowSidebarHostLabels({
    projects: data.filteredProjects,
    unownedWorkspaces: data.filteredUnownedWorkspaces,
  });
  const projectIconTargets = useMemo(
    () => resolveSidebarProjectIconTargets(data.filteredProjects),
    [data.filteredProjects],
  );

  if (queryClient) {
    return (
      <SidebarVisualProducerWithQuery
        stores={stores}
        data={data}
        queryClient={queryClient}
        shouldShowHostLabels={shouldShowHostLabels}
        projectIconTargets={projectIconTargets}
      />
    );
  }

  return (
    <SidebarVisualProducerCore
      stores={stores}
      data={data}
      badges={EMPTY_BADGES}
      icons={EMPTY_ICONS}
    />
  );
}

function SidebarVisualProducerWithQuery({
  stores,
  data,
  queryClient,
  shouldShowHostLabels,
  projectIconTargets,
}: {
  stores: SidebarModelStores;
  data: SidebarFilteredData;
  queryClient: QueryClient;
  shouldShowHostLabels: boolean;
  projectIconTargets: ReturnType<typeof resolveSidebarProjectIconTargets>;
}) {
  const rowItems = useSidebarRowItems();
  const badges = useHostBadges({ enabled: rowItems.host && shouldShowHostLabels });
  const icons = useProjectIcons({ projects: projectIconTargets, queryClient });
  return <SidebarVisualProducerCore stores={stores} data={data} badges={badges} icons={icons} />;
}

/**
 * Always mounted inside `SidebarModelProvider` so active workspace selection stays live even when
 * the mobile drawer is closed (`active === false`). Isolates Expo Router context changes behind
 * `selectionStore`'s keyed subscriptions so switching workspaces wakes strictly the 2 affected
 * rows (and any collapsed/truncated section whose hidden set contains old or new selection).
 */
function SidebarSelectionSync({ stores }: { stores: SidebarModelStores }): null {
  const selected = useSidebarSelectedWorkspace();
  const pathname = usePathname();
  const selectionEnabled = useSidebarWorkspaceHighlightEnabled(pathname);
  const groupMode = useSidebarViewStore((state) => state.groupMode);
  const effective = useMemo(
    () => resolveEffectiveSidebarSelection({ selected, selectionEnabled, groupMode }),
    [groupMode, selected, selectionEnabled],
  );

  useIsomorphicLayoutEffect(() => {
    stores.selectionStore.publish({ raw: selected, effective });
  }, [effective, selected, stores]);

  return null;
}

function SidebarVisualProducerCore({
  stores,
  data,
  badges,
  icons,
}: {
  stores: SidebarModelStores;
  data: SidebarFilteredData;
  badges: ReadonlyMap<string, HostBadgeModel>;
  icons: ReadonlyMap<string, string | null>;
}): null {
  const { t } = useTranslation();

  const hosts = useHosts();
  const expandedState = useSyncExternalStore(
    stores.expandedStore.subscribe,
    stores.expandedStore.getSnapshot,
    stores.expandedStore.getSnapshot,
  );

  const arrangementBucket = arrangementBucketFor(data.groupMode);
  const arrangementChanged =
    expandedState.bucket !== null && expandedState.bucket !== arrangementBucket;
  const effectiveExpanded = arrangementChanged ? EMPTY_STRING_SET : expandedState.keys;
  const effectiveScrollResetVersion = arrangementChanged
    ? expandedState.scrollResetVersion + 1
    : expandedState.scrollResetVersion;

  const allServerIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const allRelevantServerIds = useMemo(() => {
    const set = new Set(allServerIds);
    for (const workspace of data.filteredUnownedWorkspaces) {
      set.add(workspace.serverId);
    }
    return [...set];
  }, [allServerIds, data.filteredUnownedWorkspaces]);

  const connectionStatusByServerId = useHostRuntimeConnectionStatuses(allRelevantServerIds);
  const connected = useMemo(() => {
    const online = new Set<string>();
    for (const serverId of allRelevantServerIds) {
      if (connectionStatusByServerId.get(serverId) === "online") {
        online.add(serverId);
      }
    }
    return online;
  }, [allRelevantServerIds, connectionStatusByServerId]);

  const supportsMultiplicityByServerId = useHostFeatureMap(
    allRelevantServerIds,
    "workspaceMultiplicity",
  );
  const supportsNoProjectByServerId = useHostFeatureMap(
    allRelevantServerIds,
    "projectlessWorkspaces",
  );
  const supportsPinningByServerId = useHostFeatureMap(allRelevantServerIds, "workspacePinning");

  const capabilities = useMemo(() => {
    const map = new Map<string, HostSidebarCapabilities>();
    for (const serverId of allRelevantServerIds) {
      map.set(serverId, {
        workspaceMultiplicity: supportsMultiplicityByServerId.get(serverId) === true,
        projectlessWorkspaces: supportsNoProjectByServerId.get(serverId) === true,
      });
    }
    return map;
  }, [allRelevantServerIds, supportsMultiplicityByServerId, supportsNoProjectByServerId]);

  const pinning = useMemo(() => {
    const set = new Set<string>();
    for (const serverId of allRelevantServerIds) {
      if (supportsPinningByServerId.get(serverId) === true) {
        set.add(serverId);
      }
    }
    return set;
  }, [allRelevantServerIds, supportsPinningByServerId]);

  const hasProjectsBeforeFilter =
    data.list.projects.length > 0 || data.list.unownedWorkspaces.length > 0;
  const sidebarFilterEmpty =
    hasProjectsBeforeFilter &&
    data.filteredProjects.length === 0 &&
    data.filteredUnownedWorkspaces.length === 0;
  const hasActiveFilter =
    data.hasActiveHostFilter ||
    data.hasActiveProjectFilter ||
    data.hasActiveLabelFilter ||
    data.hasActiveSearchQuery;

  const projection = useMemo(
    () =>
      buildSidebarProjection(
        {
          projects: data.filteredProjects,
          unownedWorkspaces: data.filteredUnownedWorkspaces,
          pinnedKeys: data.pinnedKeys,
          pinnedWorkspaceOrder: data.pinnedWorkspaceOrder,
          workspaceEntriesByKey: data.filteredWorkspaceEntriesByKey,
          projectNamesByViewKey: data.list.projectNamesByViewKey,
          groupMode: data.groupMode,
          workspaceSort: data.workspaceSort,
          workspaceSortSupported: data.list.workspaceSortSupported,
          pinnedCollapsed: data.pinnedCollapsed,
          workspacesCollapsed: data.workspacesCollapsed,
          collapsedProjectKeys: data.collapsedProjectKeys,
          collapsedWorkspaceGroupKeys: data.collapsedWorkspaceGroupKeys,
          searchActive: data.hasActiveSearchQuery,
          rankByWorkspaceKey: data.rankByWorkspaceKey,
          matchedAgentByWorkspaceKey: data.matchedAgentByWorkspaceKey,
          t,
          expanded: effectiveExpanded,
          badges,
          icons,
          pinning,
          allServerIds,
          connected,
          capabilities,
          hasActiveFilter,
          sidebarFilterEmpty,
          isInitialLoad: data.list.isInitialLoad,
        },
        stores.visualStore.getSnapshot().projection,
      ),
    [
      allServerIds,
      badges,
      capabilities,
      connected,
      data.collapsedProjectKeys,
      data.collapsedWorkspaceGroupKeys,
      data.filteredProjects,
      data.filteredUnownedWorkspaces,
      data.filteredWorkspaceEntriesByKey,
      data.groupMode,
      data.hasActiveSearchQuery,
      data.list.isInitialLoad,
      data.list.projectNamesByViewKey,
      data.list.workspaceSortSupported,
      data.matchedAgentByWorkspaceKey,
      data.pinnedCollapsed,
      data.pinnedKeys,
      data.pinnedWorkspaceOrder,
      data.rankByWorkspaceKey,
      data.workspaceSort,
      data.workspacesCollapsed,
      effectiveExpanded,
      hasActiveFilter,
      icons,
      pinning,
      sidebarFilterEmpty,
      stores.visualStore,
      t,
    ],
  );

  useIsomorphicLayoutEffect(() => {
    stores.commitArrangementBucket(arrangementBucket);
    stores.entriesStore.publish(data.filteredWorkspaceEntriesByKey);
    stores.displayStore.publish(
      {
        allProjects: data.list.projects,
        resolvedProjectFilters: data.resolvedProjectFilters,
        workspaceSortSupported: data.list.workspaceSortSupported,
      },
      areDisplayModelsEqual,
    );
    stores.shortcutStore.publish({ shortcutModel: projection.shortcuts }, areShortcutModelsEqual);
    stores.listMetaStore.publish(
      {
        entriesStore: stores.entriesStore,
        isInitialLoad: data.list.isInitialLoad,
        isRevalidating: data.list.isRevalidating,
        refreshAll: data.list.refreshAll,
      },
      areListMetasEqual,
    );
    stores.visualStore.publish(
      {
        projection,
        scrollResetVersion: effectiveScrollResetVersion,
      },
      areVisualSnapshotsEqual,
    );
    if (data.list.allCachedDirectoriesSettled) {
      stores.primedStore.publish(data.list.registeredHostIdsKey);
    }
  }, [
    arrangementBucket,
    data.filteredWorkspaceEntriesByKey,
    data.list.allCachedDirectoriesSettled,
    data.list.isInitialLoad,
    data.list.isRevalidating,
    data.list.projects,
    data.list.refreshAll,
    data.list.registeredHostIdsKey,
    data.list.workspaceSortSupported,
    data.resolvedProjectFilters,
    effectiveScrollResetVersion,
    projection,
    stores,
  ]);

  return null;
}

/**
 * Mounted ONLY while the sidebar is hidden AND hardware keyboard navigation is active.
 * Keeps `shortcutStore` live without waking the hidden visual list.
 */
function SidebarShortcutProducer({ stores }: { stores: SidebarModelStores }): null {
  const { t } = useTranslation();
  const data = useSidebarFilteredData({ entriesEnabled: false, demandEnabled: true });

  const { shortcuts } = useMemo(
    () =>
      buildSidebarShortcutsProjection(
        {
          projects: data.filteredProjects,
          unownedWorkspaces: data.filteredUnownedWorkspaces,
          pinnedKeys: data.pinnedKeys,
          pinnedWorkspaceOrder: data.pinnedWorkspaceOrder,
          workspaceEntriesByKey: data.filteredWorkspaceEntriesByKey,
          projectNamesByViewKey: data.list.projectNamesByViewKey,
          groupMode: data.groupMode,
          workspaceSort: data.workspaceSort,
          workspaceSortSupported: data.list.workspaceSortSupported,
          pinnedCollapsed: data.pinnedCollapsed,
          workspacesCollapsed: data.workspacesCollapsed,
          collapsedProjectKeys: data.collapsedProjectKeys,
          collapsedWorkspaceGroupKeys: data.collapsedWorkspaceGroupKeys,
          searchActive: data.hasActiveSearchQuery,
          rankByWorkspaceKey: data.rankByWorkspaceKey,
          t,
        },
        stores.shortcutStore.getSnapshot().shortcutModel,
      ),
    [
      data.collapsedProjectKeys,
      data.collapsedWorkspaceGroupKeys,
      data.filteredProjects,
      data.filteredUnownedWorkspaces,
      data.filteredWorkspaceEntriesByKey,
      data.groupMode,
      data.hasActiveSearchQuery,
      data.list.projectNamesByViewKey,
      data.list.workspaceSortSupported,
      data.pinnedCollapsed,
      data.pinnedKeys,
      data.pinnedWorkspaceOrder,
      data.rankByWorkspaceKey,
      data.workspaceSort,
      data.workspacesCollapsed,
      stores.shortcutStore,
      t,
    ],
  );

  useIsomorphicLayoutEffect(() => {
    stores.shortcutStore.publish({ shortcutModel: shortcuts }, areShortcutModelsEqual);
  }, [shortcuts, stores]);

  return null;
}

function getRegisteredHostIdsKey(): string {
  return formatRegisteredHostIdsKey(getHostRuntimeStore().getHosts());
}

function subscribeRegisteredHostIdsKey(onStoreChange: () => void): () => void {
  return getHostRuntimeStore().subscribeHostList(onStoreChange);
}

export function SidebarModelProvider({
  active,
  keyboardNavigationActive = false,
  children,
}: {
  active?: boolean;
  keyboardNavigationActive?: boolean;
  children: ReactNode;
}) {
  const [stores] = useState(createSidebarModelStores);
  const visualActive = active !== false;
  const hostIdsKey = useSyncExternalStore(
    subscribeRegisteredHostIdsKey,
    getRegisteredHostIdsKey,
    getRegisteredHostIdsKey,
  );
  const primedHostIdsKey = useSyncExternalStore(
    stores.primedStore.subscribe,
    stores.primedStore.getSnapshot,
    stores.primedStore.getSnapshot,
  );
  const primed = primedHostIdsKey === hostIdsKey;
  const shouldMountVisualProducer = visualActive || !primed;
  const shortcutOnlyActive = !shouldMountVisualProducer && keyboardNavigationActive;

  return (
    <SidebarModelStoresContext.Provider value={stores}>
      <SidebarSelectionSync stores={stores} />
      {shouldMountVisualProducer ? (
        <SidebarVisualProducer
          stores={stores}
          demandEnabled={visualActive || keyboardNavigationActive}
        />
      ) : null}
      {shortcutOnlyActive ? <SidebarShortcutProducer stores={stores} /> : null}
      {children}
    </SidebarModelStoresContext.Provider>
  );
}

export function useSidebarModelStores(): SidebarModelStores {
  const stores = useContext(SidebarModelStoresContext);
  if (!stores) throw new Error("SidebarModelProvider is required");
  return stores;
}

export function useSidebarModel(): SidebarModel {
  const stores = useSidebarModelStores();
  return useSyncExternalStore(
    stores.shortcutStore.subscribe,
    stores.shortcutStore.getSnapshot,
    stores.shortcutStore.getSnapshot,
  );
}

export function useSidebarDisplayModel(): SidebarDisplayModel {
  const stores = useSidebarModelStores();
  return useSyncExternalStore(
    stores.displayStore.subscribe,
    stores.displayStore.getSnapshot,
    stores.displayStore.getSnapshot,
  );
}

export function useSidebarListMeta(): SidebarListMeta {
  const stores = useSidebarModelStores();
  return useSyncExternalStore(
    stores.listMetaStore.subscribe,
    stores.listMetaStore.getSnapshot,
    stores.listMetaStore.getSnapshot,
  );
}

export function useSidebarVisualSnapshot(): SidebarVisualSnapshot {
  const stores = useSidebarModelStores();
  return useSyncExternalStore(
    stores.visualStore.subscribe,
    stores.visualStore.getSnapshot,
    stores.visualStore.getSnapshot,
  );
}

const NOOP_SUBSCRIBE = () => NOOP;
const GET_EMPTY_ENTRIES = () => EMPTY_WORKSPACE_ENTRIES;

export function useSidebarWorkspaceEntry(workspaceKey: string): SidebarWorkspaceEntry | undefined {
  const stores = useSidebarModelStores();
  const subscribe = useCallback(
    (listener: () => void) => stores.entriesStore.subscribeKey(workspaceKey, listener),
    [stores, workspaceKey],
  );
  const getSnapshot = useCallback(
    () => stores.entriesStore.getEntry(workspaceKey),
    [stores, workspaceKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useIsSidebarRowSelected(workspaceKey: string): boolean {
  const stores = useSidebarModelStores();
  const subscribe = useCallback(
    (listener: () => void) => stores.selectionStore.subscribeKey(workspaceKey, listener),
    [stores, workspaceKey],
  );
  const getSnapshot = useCallback(
    () => stores.selectionStore.isKeySelected(workspaceKey),
    [stores, workspaceKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSidebarRowShortcut(workspaceKey: string): number | null {
  const stores = useSidebarModelStores();
  const subscribe = useCallback(
    (listener: () => void) => {
      let unsubscribeShortcuts: (() => void) | null = null;
      const syncShortcutsSubscription = () => {
        const showing = useKeyboardShortcutsStore.getState().showShortcutBadges;
        if (showing && !unsubscribeShortcuts) {
          unsubscribeShortcuts = stores.shortcutStore.subscribe(listener);
        } else if (!showing && unsubscribeShortcuts) {
          unsubscribeShortcuts();
          unsubscribeShortcuts = null;
        }
      };
      syncShortcutsSubscription();
      const unsubscribeKeyboard = useKeyboardShortcutsStore.subscribe((state, prevState) => {
        if (state.showShortcutBadges === prevState.showShortcutBadges) return;
        syncShortcutsSubscription();
        listener();
      });
      return () => {
        unsubscribeKeyboard();
        unsubscribeShortcuts?.();
      };
    },
    [stores],
  );
  const getSnapshot = useCallback(
    () =>
      useKeyboardShortcutsStore.getState().showShortcutBadges
        ? (stores.shortcutStore
            .getSnapshot()
            .shortcutModel.shortcutIndexByWorkspaceKey.get(workspaceKey) ?? null)
        : null,
    [stores, workspaceKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSidebarEntriesMap(
  entriesStore: SidebarEntriesStore,
  enabled = true,
): ReadonlyMap<string, SidebarWorkspaceEntry> {
  return useSyncExternalStore(
    enabled ? entriesStore.subscribeAll : NOOP_SUBSCRIBE,
    enabled ? entriesStore.getSnapshot : GET_EMPTY_ENTRIES,
    enabled ? entriesStore.getSnapshot : GET_EMPTY_ENTRIES,
  );
}
