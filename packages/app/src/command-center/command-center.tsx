import {
  displayKeysFor,
  getDisplayPlatform,
  useHardwareKeyboardPresent,
  useKeybindings,
  useOverlayRegistration,
  type KeyboardInputEvent,
} from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import equal from "fast-deep-equal";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import {
  FlatList,
  Pressable,
  Text,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type PressableStateCallbackType,
  type ScrollView as NativeScrollView,
} from "react-native";
import {
  memo,
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import Archive from "lucide-react-native/icons/archive";
import ArchiveRestore from "lucide-react-native/icons/archive-restore";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import Check from "lucide-react-native/icons/check";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { NoProjectFolderIcon } from "@/components/icons/no-project-folder-icon";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { resolveAgentLabel } from "@/agent-presentation";
import {
  openArchivedWorkspace,
  unarchiveWorkspace,
  useHoldArchivedWorkspaceHeads,
  useWorkspaceUnarchiving,
  type ArchivedWorkspace,
  type ArchivedWorkspaceHit,
} from "@/archived-workspaces";
import {
  openArchivedAgent,
  useHoldArchivedAgentHead,
  type ArchivedAgent,
  type WorkspaceRef,
} from "@/archived-agents";
import { ArchivedBadge } from "@/components/archived-mark";
import type { PlacedRow } from "@/search";
import { StatusIcon } from "@/components/status-icon";
import { useWorkspaceStatus } from "@/workspace-status";
import { useOptionalToast } from "@/contexts/toast-api-context";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { SPACING, type Theme } from "@/styles/theme";
import { HighlightedText, type HighlightedTextProps } from "@/components/ui/highlighted-text";
import { MaterialFileIcon } from "@/components/material-file-icon";
import { useProviderIcon } from "@/components/provider-icons";
import { ProjectIconView, projectIconRadius } from "@/components/project-icon-view";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressRow } from "@/components/ui/press-row";
import { SkeletonPulse, useSkeletonPulse } from "@/components/ui/skeleton";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import {
  EditingTextInput as TextInput,
  type EditingTextInputHandle,
} from "@/components/ui/text-input";
import { Button } from "@/components/ui/button";
import { getScrollOffsetToRevealItem } from "@/components/ui/scroll-reveal";
import { ScrollView } from "@/components/ui/scroll-view";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { Shortcut } from "@/components/ui/shortcut";
import { FloatingBarRow } from "@/components/ui/floating-bar";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useGetLeadingPresentation } from "@/shell-layout";
import { Icon } from "@/components/ui/icon";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { SearchField } from "@/components/ui/search-field";
import { ToolbarChrome, ToolbarPill } from "@/components/ui/toolbar-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { usesCompactBottomSheet } from "@/constants/presentation";
import { useAggregatedAgents, type AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useSidebarJump } from "@/components/sidebar/sidebar-jump";
import { revealSidebarProject } from "@/components/sidebar/project-reveal";
import { useSidebarViewSelection } from "@/plugins/sidebar-view/selection";
import { useProjects } from "@/hooks/use-projects";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { useUnarchiveAgent } from "@/hooks/use-unarchive-agent";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { createPortal } from "react-dom";
import { getOverlayRoot, OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { useHostRuntimeConnectionStatuses, useHosts } from "@/runtime/host-runtime";
import { useHydratedWorkspaceServerIds } from "@/stores/session-store-hooks";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
  useDeferredActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { ActionScope, useActionRegistry } from "@/actions";
import {
  clearCommandCenterFocusRestoreElement,
  takeCommandCenterFocusRestoreElement,
} from "@/utils/command-center-focus-restore";
import { focusWithRetries } from "@/utils/web-focus";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { projectIconPlaceholderLabelFromDisplayName } from "@/utils/project-display-name";
import { getProjectSummaryForHostProject } from "@/utils/projects";
import {
  COMMAND_CENTER_SECTION_GAP,
  getCommandCenterLineHeight,
  getCommandCenterListMetrics,
  type CommandCenterListMetrics,
} from "./list-metrics";
import { COMMAND_CENTER_SCOPE, useCommandCenterContributions } from "./provider";
import { createWorkspaceRanker, type WorkspaceVisitOrder } from "./workspace-search";
import { workspaceMruStore } from "@/workspace-switcher/mru";
import {
  joinSubtitleParts,
  moveForArrowKey,
  projectCommandCenterRows,
  type CommandCenterArchivedAgentResult,
  type CommandCenterFileResult,
  type CommandCenterListDirection,
  type CommandCenterListRow,
  type CommandCenterResult,
  type CommandCenterShowAllResult,
  type CommandCenterWorkspaceAgent,
  type CommandCenterWorkspaceResult,
} from "./results";
import { projectSearchContributions } from "./project-results";
import {
  buildCommandCenterSections,
  listsEveryArchivedAgent,
  type CommandCenterSectionsInput,
} from "./sections";
import { getCommandCenterIcon } from "./icon";
import { useCommandCenterArchiveSearch, type CommandCenterArchiveSearch } from "./search";
import type {
  CommandCenterActionPresentation,
  CommandCenterContribution,
  CommandCenterSublist,
} from "./contributions";
import { resolveCommandCenterSublist } from "./sublist";
import {
  availableCommandCenterTabs,
  resolveCommandCenterTab,
  rotateCommandCenterTab,
  type CommandCenterTab,
} from "./tabs";
import { createCommandCenterInteraction, type CommandCenterInteraction } from "./interaction";
import { CommandCenterPhoneResults, type CommandCenterListScroller } from "./phone-results";
import {
  CommandCenterRowStateProvider,
  useCommandCenterPointerHover,
  useIsActiveCommandCenterRow,
  useQueryHighlightRanges,
} from "./row-state";
import { useWorkspaceFileSearch } from "./workspace-file-search";
import { CommandCenterFullscreen } from "./fullscreen";
import { toErrorMessage } from "@/utils/error-messages";

const ThemedCheck = withUnistyles(Check, (theme) => ({ color: theme.colors.foreground }));
const ThemedChevronRight = withUnistyles(ChevronRight, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const KEYBOARD_SHOULD_PERSIST_TAPS = "always" as const;

function createWorkspaceResultAction(serverId: string, workspaceId: string) {
  return () => {
    clearCommandCenterFocusRestoreElement();
    useSidebarJump.setState({ pending: { kind: "workspace", key: `${serverId}:${workspaceId}` } });
    navigateToWorkspace({ serverId, workspaceId });
  };
}

function createAgentResultAction(serverId: string) {
  return (agentId: string) => {
    clearCommandCenterFocusRestoreElement();
    navigateToAgent({ serverId, agentId });
  };
}

const NO_WORKSPACE_AGENTS: readonly CommandCenterWorkspaceAgent[] = [];

/** Each workspace's titled agents, most recent first, keyed `serverId:workspaceId`. */
function groupWorkspaceAgents(
  agents: readonly AggregatedAgent[],
): Map<string, CommandCenterWorkspaceAgent[]> {
  const byWorkspace = new Map<string, CommandCenterWorkspaceAgent[]>();
  const newestFirst = [...agents].sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
  for (const agent of newestFirst) {
    const title = resolveAgentLabel(agent.title);
    if (!agent.workspaceId || !title) continue;
    const key = `${agent.serverId}:${agent.workspaceId}`;
    const list = byWorkspace.get(key) ?? [];
    list.push({ id: agent.id, title, provider: agent.provider });
    byWorkspace.set(key, list);
  }
  return byWorkspace;
}

function titledAgents(
  agents: readonly { id: string; title: string | null; provider: string }[],
): CommandCenterWorkspaceAgent[] {
  return agents.flatMap((agent) => {
    const title = resolveAgentLabel(agent.title);
    return title ? [{ id: agent.id, title, provider: agent.provider }] : [];
  });
}

interface WorkspaceRows {
  projects: CommandCenterContribution[];
  active: CommandCenterWorkspaceResult[];
  /** The row for an archived workspace a search found. The same hit gives the same row. */
  archivedResult(hit: ArchivedWorkspaceHit): CommandCenterWorkspaceResult;
  /** The workspace list has not loaded yet, so rows are still arriving. */
  loading: boolean;
}

function archivedWorkspaceResult(input: {
  hit: ArchivedWorkspaceHit;
  hostLabels: ReadonlyMap<string, string>;
  projects: ReturnType<typeof useProjects>["projects"];
  iconDataByProjectViewKey: ReadonlyMap<string, string | null>;
  showHost: boolean;
}): CommandCenterWorkspaceResult {
  const { workspace, matchedAgent } = input.hit;
  const project = workspace.projectKey
    ? getProjectSummaryForHostProject(input.projects, workspace.serverId, workspace.projectKey)
    : undefined;
  // A workspace that belongs to no project has no project to name or draw.
  const projectName =
    workspace.projectKey === null
      ? null
      : (project?.projectName ?? workspace.projectName ?? workspace.name);
  const openAgent = (agentId?: string) => {
    clearCommandCenterFocusRestoreElement();
    openArchivedWorkspace(workspace, agentId);
  };
  const matched = matchedAgent ? (titledAgents([matchedAgent])[0] ?? null) : null;
  return {
    kind: "workspace",
    id: `workspace:${workspace.key}`,
    title: workspace.name,
    subtitle: joinSubtitleParts([
      input.showHost ? (input.hostLabels.get(workspace.serverId) ?? workspace.serverId) : null,
      projectName,
      workspace.branch,
    ]),
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
    project:
      projectName === null
        ? null
        : {
            viewKey: project?.viewKey ?? `archived:${workspace.key}`,
            name: projectName,
            iconDataUri: project
              ? (input.iconDataByProjectViewKey.get(project.viewKey) ?? null)
              : null,
          },
    changeRequestNumber: null,
    activityAt: workspace.archivedAt,
    agents: titledAgents(workspace.agents),
    matchedAgent: matched,
    archived: true,
    background: false,
    run: () => openAgent(matched?.id),
    openAgent,
    unarchive: () => unarchiveWorkspace(workspace),
  };
}

/**
 * Build every workspace row. Deliberately not keyed on `query`: none of this work depends on
 * what was typed. Ordering belongs to the workspace ranker, which ranks on every keystroke.
 */
function useWorkspaceRows(
  open: boolean,
  canRevealProjects: boolean,
  scopedServerId?: string,
): WorkspaceRows {
  const { t } = useTranslation();
  const sidebarView = useSidebarViewSelection();
  const selectedView = sidebarView.state.status === "ready" ? sidebarView.state.selection : null;
  const selectView = sidebarView.setSelection;
  const previousRows = useRef(new Map<string, CommandCenterWorkspaceResult>());
  const { agents, isInitialLoad: agentsLoading } = useAggregatedAgents({ demand: open });
  const isCompact = useIsCompactFormFactor();
  const getLeadingPresentation = useGetLeadingPresentation();
  const {
    projects,
    unownedWorkspaces,
    isLoading: projectsLoading,
  } = useProjects({ enabled: open });
  const hosts = useHosts();
  const workspacesArriving = useWorkspacesArriving(open, hosts);
  const showHost = hosts.length > 1;
  const iconTargets = useMemo(
    () =>
      open
        ? projects.flatMap((project) =>
            project.hosts.flatMap((host) => {
              const target = createProjectIconTarget({
                projectViewKey: project.viewKey,
                placement: { ...host, iconWorkingDir: host.repoRoot },
              });
              return target ? [target] : [];
            }),
          )
        : [],
    [open, projects],
  );
  const iconDataByProjectViewKey = useProjectIcons({ projects: iconTargets });

  const active = useMemo(() => {
    if (!open) {
      previousRows.current.clear();
      return [];
    }
    // Workspace IDs identify immutable navigation targets. Reuse their callbacks and unchanged
    // row data so a directory update does not invalidate every mounted ResultRow.
    const nextRows = new Map<string, CommandCenterWorkspaceResult>();
    const preserve = (row: CommandCenterWorkspaceResult): CommandCenterWorkspaceResult => {
      const previous = previousRows.current.get(row.id);
      if (previous) {
        row.run = previous.run;
        row.openAgent = previous.openAgent;
      }
      const stable = previous && equal(previous, row) ? previous : row;
      nextRows.set(row.id, stable);
      return stable;
    };
    const agentsByWorkspace = groupWorkspaceAgents(agents);
    const rows: CommandCenterWorkspaceResult[] = [];
    for (const project of projects) {
      const workspaceProject = {
        viewKey: project.viewKey,
        name: project.projectName,
        iconDataUri: iconDataByProjectViewKey.get(project.viewKey) ?? null,
      };
      for (const host of project.hosts) {
        for (const workspace of host.workspaces) {
          if (workspace.archivingAt) continue;
          const key = `${host.serverId}:${workspace.id}`;
          rows.push(
            preserve({
              kind: "workspace",
              id: `workspace:${key}`,
              title: workspace.title ?? workspace.name,
              subtitle: joinSubtitleParts([
                showHost ? host.serverName : null,
                project.projectName,
                workspace.currentBranch,
              ]),
              serverId: host.serverId,
              workspaceId: workspace.id,
              project: workspaceProject,
              changeRequestNumber: workspace.changeRequestNumber,
              activityAt: workspace.statusEnteredAt,
              agents: agentsByWorkspace.get(key) ?? NO_WORKSPACE_AGENTS,
              matchedAgent: null,
              archived: false,
              background: workspace.background,
              run: createWorkspaceResultAction(host.serverId, workspace.id),
              openAgent: createAgentResultAction(host.serverId),
            }),
          );
        }
      }
    }
    for (const { serverId, serverName, workspace } of unownedWorkspaces) {
      if (workspace.archivingAt) continue;
      const key = `${serverId}:${workspace.id}`;
      rows.push(
        preserve({
          kind: "workspace",
          id: `workspace:${key}`,
          title: workspace.title ?? workspace.name,
          subtitle: joinSubtitleParts([showHost ? serverName : null, workspace.currentBranch]),
          serverId,
          workspaceId: workspace.id,
          project: null,
          changeRequestNumber: workspace.changeRequestNumber,
          activityAt: workspace.statusEnteredAt,
          agents: agentsByWorkspace.get(key) ?? NO_WORKSPACE_AGENTS,
          matchedAgent: null,
          archived: false,
          background: workspace.background,
          run: createWorkspaceResultAction(serverId, workspace.id),
          openAgent: createAgentResultAction(serverId),
        }),
      );
    }
    previousRows.current = nextRows;
    return rows;
  }, [agents, iconDataByProjectViewKey, open, projects, showHost, unownedWorkspaces]);

  const archivedResult = useMemo(() => {
    const hostLabels = new Map(hosts.map((host) => [host.serverId, host.label]));
    const rows = new WeakMap<ArchivedWorkspaceHit, CommandCenterWorkspaceResult>();
    return (hit: ArchivedWorkspaceHit) => {
      let row = rows.get(hit);
      if (!row) {
        row = archivedWorkspaceResult({
          hit,
          hostLabels,
          projects,
          iconDataByProjectViewKey,
          showHost,
        });
        rows.set(hit, row);
      }
      return row;
    };
  }, [hosts, iconDataByProjectViewKey, projects, showHost]);

  const projectRows = useMemo(
    () =>
      open && canRevealProjects
        ? projectSearchContributions(
            projects,
            t("settings.projects"),
            (project) => {
              clearCommandCenterFocusRestoreElement();
              if (selectedView !== "default") selectView("default");
              revealSidebarProject(project, {
                isCompact,
                docked: getLeadingPresentation() === "dock",
              });
            },
            scopedServerId,
          )
        : [],
    [
      scopedServerId,
      open,
      canRevealProjects,
      projects,
      selectedView,
      selectView,
      t,
      isCompact,
      getLeadingPresentation,
    ],
  );

  // Opening a workspace route loads that workspace before the rest of the directory, so rows
  // are no sign that the list is complete.
  const loading = agentsLoading || projectsLoading || workspacesArriving;
  // A new object would rebuild every section, and every mounted row, on each render.
  return useMemo(
    () => ({ active, archivedResult, loading, projects: projectRows }),
    [active, archivedResult, loading, projectRows],
  );
}

/**
 * An online host's workspaces have not arrived yet. Its agent directory reports ready before
 * the workspace snapshot lands, so until then the workspace rows are incomplete.
 */
function useWorkspacesArriving(open: boolean, hosts: readonly { serverId: string }[]): boolean {
  const serverIds = useMemo(() => (open ? hosts.map((host) => host.serverId) : []), [hosts, open]);
  const connectionStatuses = useHostRuntimeConnectionStatuses(serverIds);
  const hydratedServerIds = useHydratedWorkspaceServerIds(serverIds);
  return serverIds.some(
    (serverId) =>
      connectionStatuses.get(serverId) === "online" && !hydratedServerIds.includes(serverId),
  );
}

interface CommandCenterState {
  open: boolean;
  /** Active drill-down sub-list, or null when viewing the root tabs. */
  activeSublist: CommandCenterSublist | null;
  exitSublist(): void;
  /** The tabs on offer at root, in the order Tab walks them. */
  tabs: readonly CommandCenterTab[];
  tab: CommandCenterTab;
  selectTab(tab: CommandCenterTab): void;
  query: string;
  setQuery(query: string): void;
  rows: readonly CommandCenterListRow[];
  offsets: readonly number[];
  /** Any remote search source is currently in flight (drives input spinner). */
  remoteSearchLoading: boolean;
  remoteSearchLoadingLabel: string;
  /** Calm muted footer line shown at the far end while remote search is pending. */
  remoteSearchFooterText: string | null;
  /** Why the open list is missing results. */
  searchError: string | null;
  /** Any search or primary hydration is still pending, so an empty list does not mean no matches. */
  searchPending: boolean;
  /** True while the Archived tab has nothing to show yet. */
  showArchivedSkeleton: boolean;
  /** What an empty list says. */
  emptyText: string;
  /** Asks for the next page when the list reaches its end. */
  loadMore(): void;
  close(): void;
  requestClose(): void;
  select(result: CommandCenterResult): void;
  key(event: { key: string; shiftKey?: boolean }): boolean;
}

/** The sub-list's rows come from a host's search, so they are not ready the moment it opens. */
function sublistSearchesHost(sublist: CommandCenterSublist | null): boolean {
  return sublist !== null && sublist.kind !== "items";
}

/** The row for one of the open workspace's archived agents. */
function archivedAgentResult(
  agent: ArchivedAgent,
  fallbackTitle: string,
): CommandCenterArchivedAgentResult {
  return {
    kind: "archived-agent",
    id: `archived-agent:${agent.serverId}:${agent.id}`,
    serverId: agent.serverId,
    workspaceId: agent.workspaceId,
    agentId: agent.id,
    provider: agent.provider,
    title: agent.title || fallbackTitle,
    activityAt: agent.archivedAt,
    run: () => {
      clearCommandCenterFocusRestoreElement();
      openArchivedAgent(agent);
    },
  };
}

function resolveEmptyText(input: {
  isArchivedTab: boolean;
  query: string;
  noArchivedWorkspacesText: string;
  noMatchesText: string;
}): string {
  if (input.isArchivedTab && !input.query.trim()) {
    return input.noArchivedWorkspacesText;
  }
  return input.noMatchesText;
}

function useCommandCenterCloseFocusRestore(open: boolean) {
  const actionRegistry = useActionRegistry();
  const previousOpenRef = useRef(open);
  useEffect(() => {
    const wasOpen = previousOpenRef.current;
    previousOpenRef.current = open;
    if (open || !wasOpen) return;
    const element = takeCommandCenterFocusRestoreElement();
    if (!element) return;
    return focusWithRetries({
      focus: () => element.focus(),
      isFocused: () => typeof document !== "undefined" && document.activeElement === element,
      onTimeout: () => actionRegistry.dispatch("paseo.message-input.focus"),
    });
  }, [actionRegistry, open]);
}

function useCommandCenterOpenInputFocus(getInputHandle: () => EditingTextInputHandle | null) {
  useEffect(() => {
    const timer = setTimeout(() => getInputHandle()?.focus(), 0);
    return () => clearTimeout(timer);
  }, [getInputHandle]);
}

function handleCommandCenterKey(input: {
  event: { key: string; shiftKey?: boolean };
  open: boolean;
  activeSublist: CommandCenterSublist | null;
  tab: CommandCenterTab;
  tabs: readonly CommandCenterTab[];
  query: string;
  listDirection: CommandCenterListDirection;
  interaction: CommandCenterInteraction;
  requestClose(): void;
  exitSublist(): void;
  setTab(tab: CommandCenterTab): void;
  select(result: CommandCenterResult): void;
}): boolean {
  if (!input.open) return false;
  const pressed = input.event.key;
  if (pressed === "Escape") {
    input.requestClose();
    return true;
  }
  if (pressed === "Tab") {
    if (input.activeSublist) return false;
    input.setTab(
      rotateCommandCenterTab(input.tab, input.event.shiftKey ? "previous" : "next", input.tabs),
    );
    return true;
  }
  if (pressed === "Backspace" && !input.query) {
    if (input.activeSublist) {
      input.exitSublist();
      return true;
    }
    if (input.tab !== "all") {
      input.setTab("all");
      return true;
    }
  }
  if (pressed === "Enter") {
    return input.interaction.confirm(input.select);
  }
  if (pressed !== "ArrowDown" && pressed !== "ArrowUp") return false;
  return input.interaction.move(moveForArrowKey(input.listDirection, pressed));
}

/**
 * The Archived tab shows a skeleton until its first rows land, while nothing is typed. A query
 * leaves the rows it placed for the previous one in view instead.
 */
interface SearchStatus {
  /** Something the list is waiting for: the archive, files, or the active workspaces. */
  loading: boolean;
  filesLoading: boolean;
  archivePending: boolean;
  error: string | null;
  /** Archived opened with nothing typed and nothing placed yet. */
  showArchivedSkeleton: boolean;
}

function resolveSearchStatus(input: {
  archive: CommandCenterArchiveSearch;
  /** The archive search the rows on screen came from. */
  shownArchive: CommandCenterArchiveSearch;
  shownQuery: string;
  isArchivedTab: boolean;
  files: { searching: boolean; loading: boolean; error: string | null };
  workspacesLoading: boolean;
}): SearchStatus {
  const { archive, shownArchive, files } = input;
  const archivePending = archive.asked && archive.snapshot.pending;
  const filesLoading = files.searching && files.loading;
  const archiveError = archive.asked ? archive.snapshot.errors[0]?.message : undefined;
  const error = archiveError ?? (files.searching ? files.error : null);
  return {
    loading: archivePending || filesLoading || input.workspacesLoading,
    filesLoading,
    archivePending,
    error,
    showArchivedSkeleton:
      isArchivedListLanding(shownArchive, input.isArchivedTab, input.shownQuery) && !error,
  };
}

function useCommandCenterNavigation(input: {
  open: boolean;
  activeSublist: CommandCenterSublist | null;
  requestedSublist: ReturnType<typeof useKeyboardShortcutsStore.getState>["commandCenterSublist"];
  tab: CommandCenterTab;
  tabs: readonly CommandCenterTab[];
  query: string;
  listDirection: CommandCenterListDirection;
  interaction: CommandCenterInteraction;
  getInputHandle: () => EditingTextInputHandle | null;
  setOpen: (open: boolean) => void;
  setTab: (tab: CommandCenterTab) => void;
  setSublist: (sublist: { id: string; openedDirectly: boolean } | null) => void;
}) {
  const {
    open,
    activeSublist,
    requestedSublist,
    tab,
    tabs,
    query,
    listDirection,
    interaction,
    getInputHandle,
    setOpen,
    setTab,
    setSublist,
  } = input;
  const clearQueryAndFocus = useCallback(() => {
    interaction.setQuery("");
    const field = getInputHandle();
    field?.replaceText("");
    field?.focus();
  }, [getInputHandle, interaction]);

  const enterSublist = useCallback(
    (sublistId: string) => {
      setSublist({ id: sublistId, openedDirectly: false });
      clearQueryAndFocus();
    },
    [clearQueryAndFocus, setSublist],
  );

  const exitSublist = useCallback(() => {
    interaction.cancelConfirm();
    setSublist(null);
    clearQueryAndFocus();
  }, [clearQueryAndFocus, interaction, setSublist]);

  const close = useCallback(() => {
    interaction.cancelConfirm();
    setOpen(false);
  }, [interaction, setOpen]);

  const requestClose = useCallback(() => {
    if (activeSublist && !requestedSublist?.openedDirectly) {
      exitSublist();
      return;
    }
    close();
  }, [activeSublist, close, exitSublist, requestedSublist?.openedDirectly]);

  const select = useCallback(
    (result: CommandCenterResult) => {
      if (result.kind === "contribution" && result.contribution.disabled) {
        return;
      }
      if (result.kind === "contribution" && result.contribution.sublist) {
        enterSublist(result.contribution.sublist.id);
        return;
      }
      if (result.kind === "show-all") {
        result.run();
        // The list changed under the field; typing goes on there.
        getInputHandle()?.focus();
        return;
      }
      setOpen(false);
      void result.run?.();
    },
    [enterSublist, getInputHandle, setOpen],
  );

  const selectTab = useCallback(
    (next: CommandCenterTab) => {
      setTab(next);
      // A tab click must not take typing away from the search field.
      getInputHandle()?.focus();
    },
    [getInputHandle, setTab],
  );

  const key = useCallback(
    (event: { key: string; shiftKey?: boolean }): boolean =>
      handleCommandCenterKey({
        event,
        open,
        activeSublist,
        tab,
        tabs,
        query,
        listDirection,
        interaction,
        requestClose,
        exitSublist,
        setTab,
        select,
      }),
    [
      activeSublist,
      exitSublist,
      open,
      query,
      requestClose,
      tab,
      tabs,
      select,
      setTab,
      interaction,
      listDirection,
    ],
  );

  return { exitSublist, close, requestClose, select, selectTab, key };
}

/** The archived rows the search placed, as Command Center results, and the line under them. */
function workspaceResultId(workspace: WorkspaceRef | null): string | null {
  return workspace ? `workspace:${workspace.serverId}:${workspace.workspaceId}` : null;
}

/** The workspaces this device visited, most recent first. */
function useWorkspaceVisitOrder(): WorkspaceVisitOrder {
  return useSyncExternalStore(
    workspaceMruStore.subscribe,
    workspaceMruStore.getOrder,
    workspaceMruStore.getOrder,
  );
}

/**
 * Archived with nothing typed lists the archive rather than searching it, and lands whole: its
 * skeleton holds until every list has answered once, then the whole list paints at once. A list
 * asked again because a host came online stays on screen.
 */
function isArchivedListLanding(
  search: CommandCenterArchiveSearch,
  archivedTab: boolean,
  query: string,
): boolean {
  return archivedTab && !query.trim() && search.asked && !search.snapshot.landed;
}

function useArchivedRows(input: {
  archive: CommandCenterArchiveSearch;
  archivedTab: boolean;
  query: string;
  workspaceResult(hit: ArchivedWorkspaceHit): CommandCenterWorkspaceResult;
}): readonly PlacedRow<CommandCenterResult>[] {
  const { t } = useTranslation();
  const { archive, archivedTab, query, workspaceResult } = input;
  const fallbackTitle = t("agentList.fallbackTitle");
  const agentResult = useMemo(() => {
    const results = new WeakMap<ArchivedAgent, CommandCenterArchivedAgentResult>();
    return (agent: ArchivedAgent) => {
      let result = results.get(agent);
      if (!result) {
        result = archivedAgentResult(agent, fallbackTitle);
        results.set(agent, result);
      }
      return result;
    };
  }, [fallbackTitle]);
  const landing = isArchivedListLanding(archive, archivedTab, query);
  return useMemo(() => {
    if (!archive.asked || landing) return NO_ROWS;
    return archive.snapshot.rows.map<PlacedRow<CommandCenterResult>>((row) => ({
      ...row,
      value:
        row.value.kind === "archived-workspace"
          ? workspaceResult(row.value)
          : agentResult(row.value),
    }));
  }, [agentResult, archive, landing, workspaceResult]);
}

const NO_ROWS: readonly PlacedRow<CommandCenterResult>[] = [];

/** The held archived preview as workspace rows. A workspace keeps its row while it is held. */
function useArchivedPreviewRows(
  preview: readonly ArchivedWorkspace[],
  workspaceResult: (hit: ArchivedWorkspaceHit) => CommandCenterWorkspaceResult,
): readonly CommandCenterWorkspaceResult[] {
  const [hits] = useState(() => new WeakMap<ArchivedWorkspace, ArchivedWorkspaceHit>());
  return useMemo(
    () =>
      preview.map((workspace) => {
        let hit = hits.get(workspace);
        if (!hit) {
          hit = { kind: "archived-workspace", workspace, matchedAgent: null };
          hits.set(workspace, hit);
        }
        return workspaceResult(hit);
      }),
    [hits, preview, workspaceResult],
  );
}

const SHOW_ALL_ARCHIVED_ICON = getCommandCenterIcon(Archive);
const SHOW_ALL_ARCHIVED_AGENTS_ICON = getCommandCenterIcon(ChevronDown);

function useShowAllRows(): CommandCenterSectionsInput["showAll"] {
  const { t } = useTranslation();
  const bindings = useKeybindings();
  const archivedKeys = useMemo(
    () =>
      displayKeysFor(bindings, "paseo.command-center.archived", getDisplayPlatform()) ?? undefined,
    [bindings],
  );
  return useMemo(
    () => ({
      archived: {
        kind: "show-all",
        id: "show-all-archived",
        title: t("shell.commandCenter.showAllArchived"),
        icon: SHOW_ALL_ARCHIVED_ICON,
        shortcutKeys: archivedKeys,
        testId: "command-center-show-all-archived",
        run: () => useKeyboardShortcutsStore.getState().showCommandCenterTab("archived"),
      },
      archivedAgents: {
        kind: "show-all",
        id: "show-all-archived-agents",
        title: t("shell.commandCenter.showAllArchivedAgents"),
        icon: SHOW_ALL_ARCHIVED_AGENTS_ICON,
        testId: "command-center-show-all-archived-agents",
        run: () => useKeyboardShortcutsStore.getState().expandCommandCenterArchivedAgents(),
      },
    }),
    [archivedKeys, t],
  );
}

function useCommandCenterState(
  listMetrics: CommandCenterListMetrics,
  listDirection: CommandCenterListDirection,
  interaction: CommandCenterInteraction,
  getInputHandle: () => EditingTextInputHandle | null,
  canRevealProjects: boolean,
  serverId?: string,
): CommandCenterState {
  const { t } = useTranslation();
  const open = useKeyboardShortcutsStore((state) => state.commandCenterOpen);
  const requestedTab = useKeyboardShortcutsStore((state) => state.commandCenterTab);
  const requestedSublist = useKeyboardShortcutsStore((state) => state.commandCenterSublist);
  const setOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const setTab = useKeyboardShortcutsStore((state) => state.setCommandCenterTab);
  const setSublist = useKeyboardShortcutsStore((state) => state.setCommandCenterSublist);
  const archivedAgentsExpanded = useKeyboardShortcutsStore(
    (state) => state.commandCenterArchivedAgentsExpanded,
  );
  const snapshot = useCommandCenterContributions();
  // Only the query: rows read the active row and hover themselves (see `./row-state`), so moving
  // the active row does not re-render the command center.
  const query = useSyncExternalStore(interaction.subscribe, () => interaction.getSnapshot().query);
  // Decouple ranking/projection from urgent TextInput updates so fast typing stays smooth.
  const deferredQuery = useDeferredValue(query);
  const activeWorkspace = useActiveWorkspaceSelection();
  const hasWorkspace = activeWorkspace !== null;
  const tabs = availableCommandCenterTabs(canRevealProjects);
  const tab = resolveCommandCenterTab(requestedTab, tabs);
  const activeSublist = useMemo(
    () =>
      resolveCommandCenterSublist({
        activeSublist: requestedSublist,
        contributions: snapshot.contributions,
      }),
    [requestedSublist, snapshot.contributions],
  );
  const showBackground = useSidebarViewStore((state) => state.showBackground);
  const listsWorkspaces = !activeSublist && (tab === "all" || tab === "workspaces");
  const isFileSublist = activeSublist?.kind === "workspace-files";
  const isArchivedTab = !activeSublist && tab === "archived";
  const { search: archive, loadMore: loadMoreArchived } = useCommandCenterArchiveSearch({
    open,
    interaction,
    workspace: activeWorkspace,
    showBackground,
    serverId,
  });
  // Archived agents cut to the latest few page no further: the list end pages workspaces.
  const pagesArchivedAgents =
    !isArchivedTab || listsEveryArchivedAgent({ query: deferredQuery, archivedAgentsExpanded });
  const loadMore = useCallback(
    () => loadMoreArchived({ archivedAgents: pagesArchivedAgents }),
    [loadMoreArchived, pagesArchivedAgents],
  );
  // The archived rows render with the workspaces ranked for the same query. While typing runs
  // ahead of the deferred query, that is the deferred search; otherwise the live one, so opening
  // Archived paints its skeleton and its rows in the frames they are ready.
  const deferredArchive = useDeferredValue(archive);
  const shownArchive =
    archive.snapshot.query === deferredQuery || deferredArchive.serverId !== serverId
      ? archive
      : deferredArchive;
  const isDeferred = deferredQuery !== query || shownArchive !== archive;
  const workspaceRows = useWorkspaceRows(open, canRevealProjects, serverId);
  const activeRows = useMemo(
    () =>
      serverId
        ? workspaceRows.active.filter((row) => row.serverId === serverId)
        : workspaceRows.active,
    [serverId, workspaceRows.active],
  );
  const [rankWorkspaces] = useState(createWorkspaceRanker);
  const visitOrder = useWorkspaceVisitOrder();
  const currentWorkspaceId = workspaceResultId(activeWorkspace);
  const {
    entries: fileSearchEntries,
    loading: fileSearchLoading,
    error: fileSearchError,
    openFile,
  } = useWorkspaceFileSearch({
    enabled: open && hasWorkspace && isFileSublist,
    query,
  });
  const files = useMemo(
    () =>
      fileSearchEntries.map<CommandCenterFileResult>((entry) => ({
        kind: "file",
        id: `file:${entry.path}`,
        filePath: entry.path,
        title: entry.name,
        subtitle: entry.directory,
        run: () => openFile(entry.path),
      })),
    [fileSearchEntries, openFile],
  );
  const archivedPreview = useArchivedPreviewRows(archive.preview, workspaceRows.archivedResult);
  const showAll = useShowAllRows();
  const archivedRows = useArchivedRows({
    archive: shownArchive,
    archivedTab: isArchivedTab,
    query: deferredQuery,
    workspaceResult: workspaceRows.archivedResult,
  });
  const sections = useMemo(
    () =>
      open
        ? buildCommandCenterSections({
            tab,
            sublist: activeSublist,
            query: deferredQuery,
            rankWorkspaces,
            projects: workspaceRows.projects,
            visitOrder,
            workspaces: activeRows,
            archived: archivedRows,
            archivedPreview,
            archivedAgentsExpanded,
            showAll,
            showBackground,
            currentWorkspaceId,
            contributions: snapshot.contributions,
            files,
            titles: {
              recentWorkspaces: t("shell.commandCenter.recentWorkspaces"),
              workspaces: t("shell.commandCenter.workspaces"),
              archived: t("sidebar.archived.title"),
              archivedAgents: t("archivedAgents.title"),
              archivedWorkspaces: t("shell.commandCenter.archivedWorkspaces"),
              moreArchivedAgents: t("shell.commandCenter.moreArchivedAgents"),
              moreArchivedWorkspaces: t("shell.commandCenter.moreArchivedWorkspaces"),
              recentlyArchived: t("shell.commandCenter.recentlyArchived"),
              files: t("shell.commandCenter.files"),
            },
          })
        : [],
    [
      activeSublist,
      activeRows,
      archivedAgentsExpanded,
      archivedPreview,
      archivedRows,
      currentWorkspaceId,
      deferredQuery,
      files,
      open,
      rankWorkspaces,
      visitOrder,
      showAll,
      showBackground,
      snapshot.contributions,
      t,
      tab,
      workspaceRows,
    ],
  );
  const projection = useMemo(
    () => projectCommandCenterRows(sections, listMetrics, listDirection),
    [listDirection, listMetrics, sections],
  );
  const { exitSublist, close, requestClose, select, selectTab, key } = useCommandCenterNavigation({
    open,
    activeSublist,
    requestedSublist,
    tab,
    tabs,
    query,
    listDirection,
    interaction,
    getInputHandle,
    setOpen,
    setTab,
    setSublist,
  });
  const status = resolveSearchStatus({
    archive,
    shownArchive,
    shownQuery: deferredQuery,
    isArchivedTab,
    files: { searching: isFileSublist, loading: fileSearchLoading, error: fileSearchError },
    workspacesLoading: (listsWorkspaces || tab === "projects") && workspaceRows.loading,
  });
  const { loading, filesLoading, archivePending, showArchivedSkeleton } = status;
  const searchingArchivedLabel = t("shell.commandCenter.searchingArchived");
  const emptyText = resolveEmptyText({
    isArchivedTab,
    query,
    noArchivedWorkspacesText: t("shell.commandCenter.noArchivedWorkspaces"),
    noMatchesText: t("shell.commandCenter.noMatches"),
  });
  const scopeKey = activeSublist ? `sublist:${activeSublist.id}` : JSON.stringify([tab, serverId]);
  useLayoutEffect(() => {
    interaction.update({
      open,
      scopeKey,
      deferSelectionWhileLoading: sublistSearchesHost(activeSublist),
      followWhileLoading: listsWorkspaces && workspaceRows.loading,
      // Match the query that produced `projection`, so a deferred render never publishes stale
      // rows as the live query's results.
      query: deferredQuery,
      projection,
      loading,
      onConfirm: select,
    });
  }, [
    interaction,
    open,
    scopeKey,
    activeSublist,
    listsWorkspaces,
    workspaceRows.loading,
    deferredQuery,
    projection,
    loading,
    select,
  ]);

  // If the contributor that owned an open sub-list unmounts, prune the store back to root.
  useEffect(() => {
    if (open && requestedSublist && !activeSublist) {
      setSublist(null);
    }
  }, [activeSublist, open, requestedSublist, setSublist]);

  useCommandCenterOpenInputFocus(getInputHandle);

  return {
    open,
    activeSublist,
    exitSublist,
    tabs,
    tab,
    selectTab,
    query,
    setQuery: interaction.setQuery,
    rows: projection.rows,
    offsets: projection.offsets,
    remoteSearchLoading: filesLoading || (archivePending && !showArchivedSkeleton),
    remoteSearchLoadingLabel: filesLoading
      ? t("shell.commandCenter.searchingFiles")
      : searchingArchivedLabel,
    remoteSearchFooterText: archivePending && query.trim() ? searchingArchivedLabel : null,
    searchError: status.error,
    searchPending: loading || isDeferred,
    showArchivedSkeleton,
    emptyText,
    loadMore,
    close,
    requestClose,
    select,
    key,
  };
}

interface ResultRowProps {
  result: CommandCenterResult;
  height: number;
  onSelect(result: CommandCenterResult): void;
}

export const CommandCenterResultRow = memo(function ResultRow({
  result,
  height,
  onSelect,
}: ResultRowProps) {
  recordRenderProfileReasons(`CommandCenterResultRow:${result.id}`, ["render"]);
  if (result.kind === "workspace" && result.archived && result.unarchive) {
    return (
      <ArchivedWorkspaceResultRow
        result={result}
        unarchive={result.unarchive}
        height={height}
        onSelect={onSelect}
      />
    );
  }
  if (result.kind === "archived-agent") {
    return <ArchivedAgentResultRow result={result} height={height} onSelect={onSelect} />;
  }
  return <PlainResultRow result={result} height={height} onSelect={onSelect} />;
});

function PlainResultRow({ result, height, onSelect }: ResultRowProps) {
  const active = useIsActiveCommandCenterRow(result.id);
  const pointerHoverEnabled = useCommandCenterPointerHover();
  const disabled = result.kind === "contribution" && result.contribution.disabled === true;
  const press = useCallback(() => {
    if (!disabled) onSelect(result);
  }, [disabled, onSelect, result]);
  const presentation = result.kind === "contribution" ? result.contribution.presentation : null;
  const choice = presentation?.kind === "choice" ? presentation : null;
  let accessibilityLabel = choice?.path.join(" › ");
  if (result.kind === "file") {
    accessibilityLabel = [result.title, result.subtitle].filter(Boolean).join(" ");
  } else if (result.kind === "archived-agent") {
    accessibilityLabel = result.title;
  }
  const accessibilityState = useMemo(() => {
    if (!disabled && !(isNative && choice)) return undefined;
    return {
      ...(disabled ? { disabled: true } : {}),
      ...(isNative && choice ? { selected: choice.selected } : {}),
    };
  }, [choice, disabled]);
  const style = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => {
      const showHover = !disabled && pointerHoverEnabled && Boolean(hovered);
      let stateStyle = null;
      if (active || (!disabled && pressed)) {
        stateStyle = styles.activeRow;
      } else if (showHover) {
        stateStyle = styles.hoveredRow;
      }
      return [styles.row, { height }, stateStyle, disabled && styles.rowDisabled];
    },
    [active, disabled, height, pointerHoverEnabled],
  );
  let testID = presentation?.testId;
  if (result.kind === "show-all") {
    testID = result.testId;
  } else if (result.kind === "file") {
    testID = `command-center-file-row-${result.filePath}`;
  } else if (result.kind === "archived-agent") {
    testID = `command-center-archived-agent-${result.agentId}`;
  }
  return (
    <Pressable
      style={style}
      disabled={disabled}
      onPress={press}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      aria-pressed={isWeb ? choice?.selected : undefined}
      tabIndex={isWeb ? -1 : undefined}
      testID={testID}
    >
      {(state) => {
        const showHover =
          pointerHoverEnabled &&
          Boolean((state as PressableStateCallbackType & { hovered?: boolean }).hovered);
        let backdrop: "surfaceSelected" | "surfaceHover" | "surface0" = "surface0";
        if (active || state.pressed) {
          backdrop = "surfaceSelected";
        } else if (showHover) {
          backdrop = "surfaceHover";
        }
        return <ResultContent result={result} backdrop={backdrop} />;
      }}
    </Pressable>
  );
}

interface ArchivedRowFrameProps {
  result: CommandCenterResult;
  accessibilityLabel: string;
  rowTestID: string;
  unarchiveLabel: string;
  unarchiveAriaLabel: string;
  unarchiveTestID: string;
  unarchiving: boolean;
  onUnarchive(): void;
  height: number;
  onSelect(result: CommandCenterResult): void;
  children: ReactNode;
}

function ArchivedRowFrame({
  result,
  accessibilityLabel,
  rowTestID,
  unarchiveLabel,
  unarchiveAriaLabel,
  unarchiveTestID,
  unarchiving,
  onUnarchive,
  height,
  onSelect,
  children,
}: ArchivedRowFrameProps) {
  const active = useIsActiveCommandCenterRow(result.id);
  const pointerHoverEnabled = useCommandCenterPointerHover();
  const [pointerInside, setPointerInside] = useState(false);
  const [pressed, setPressed] = useState(false);

  const handlePointerEnter = useCallback(() => setPointerInside(true), []);
  const handlePointerLeave = useCallback(() => setPointerInside(false), []);
  const handlePress = useCallback(() => onSelect(result), [onSelect, result]);

  const showHover = pointerHoverEnabled && pointerInside;
  let stateStyle = null;
  if (active || pressed) {
    stateStyle = styles.activeRow;
  } else if (showHover) {
    stateStyle = styles.hoveredRow;
  }

  const rowStyle = useMemo(
    () => [styles.row, styles.pressRow, { height }, stateStyle],
    [height, stateStyle],
  );

  const unarchiveButton = useMemo(
    () => (
      <Button
        variant="outline"
        size="sm"
        leftIcon={ArchiveRestore}
        loading={unarchiving}
        onPress={onUnarchive}
        accessibilityLabel={unarchiveAriaLabel}
        tabIndex={isWeb ? -1 : undefined}
        style={styles.unarchiveButton}
        testID={unarchiveTestID}
      >
        {unarchiveLabel}
      </Button>
    ),
    [onUnarchive, unarchiveAriaLabel, unarchiveLabel, unarchiveTestID, unarchiving],
  );

  return (
    <PressRow
      style={rowStyle}
      highlightStyle={styles.activeRow}
      onHighlightChange={setPressed}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      tabIndex={isWeb ? -1 : undefined}
      testID={rowTestID}
      contentStyle={styles.pressRowMain}
      actions={unarchiveButton}
    >
      {children}
    </PressRow>
  );
}

function ArchivedWorkspaceResultRow({
  result,
  unarchive,
  height,
  onSelect,
}: {
  result: CommandCenterWorkspaceResult;
  unarchive: () => Promise<void>;
  height: number;
  onSelect(result: CommandCenterResult): void;
}) {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const key = result.id.slice("workspace:".length);
  const unarchiving = useWorkspaceUnarchiving(key);

  const handleUnarchive = useCallback(() => {
    void unarchive().catch((error: unknown) => {
      toast?.error(toErrorMessage(error));
    });
  }, [toast, unarchive]);

  const accessibilityLabel = [result.title, result.subtitle, result.matchedAgent?.title]
    .filter(Boolean)
    .join(" ");
  const unarchiveLabel = t("sidebar.archived.unarchive");

  return (
    <ArchivedRowFrame
      result={result}
      accessibilityLabel={accessibilityLabel}
      rowTestID={`command-center-workspace-${key}`}
      unarchiveLabel={unarchiveLabel}
      unarchiveAriaLabel={`${unarchiveLabel} ${result.title}`}
      unarchiveTestID={`command-center-unarchive-${key}`}
      unarchiving={unarchiving}
      onUnarchive={handleUnarchive}
      height={height}
      onSelect={onSelect}
    >
      <WorkspaceResultMain result={result} backdrop="surface0" />
    </ArchivedRowFrame>
  );
}

function ArchivedAgentResultRow({
  result,
  height,
  onSelect,
}: {
  result: CommandCenterArchivedAgentResult;
  height: number;
  onSelect(result: CommandCenterResult): void;
}) {
  const { t } = useTranslation();
  const toast = useOptionalToast();
  const { unarchive, isUnarchiving } = useUnarchiveAgent({
    serverId: result.serverId,
    agentId: result.agentId,
  });

  const handleUnarchive = useCallback(() => {
    void (async () => {
      try {
        await unarchive({
          onRefreshed: (refreshed) => {
            if (refreshed.historyDiverged) {
              toast?.show(t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"), {
                variant: "warning",
              });
            }
          },
        });
      } catch (error: unknown) {
        toast?.error(toErrorMessage(error));
      }
    })();
  }, [t, toast, unarchive]);

  const unarchiveLabel = t("agentPanel.archived.unarchive");

  return (
    <ArchivedRowFrame
      result={result}
      accessibilityLabel={result.title}
      rowTestID={`command-center-archived-agent-${result.agentId}`}
      unarchiveLabel={unarchiveLabel}
      unarchiveAriaLabel={`${unarchiveLabel} ${result.title}`}
      unarchiveTestID={`command-center-unarchive-agent-${result.agentId}`}
      unarchiving={isUnarchiving}
      onUnarchive={handleUnarchive}
      height={height}
      onSelect={onSelect}
    >
      <ArchivedAgentMain result={result} />
    </ArchivedRowFrame>
  );
}

/**
 * Text with the query's terms marked. Marks use the same matcher options the rows were ranked
 * with, so a mark always points at something that made the row match.
 */
function QueryHighlightedText({
  text,
  typoTolerant,
  ...props
}: Omit<HighlightedTextProps, "ranges"> & { typoTolerant?: boolean }) {
  const ranges = useQueryHighlightRanges(text, typoTolerant ? { typoTolerant: true } : undefined);
  return <HighlightedText text={text} ranges={ranges} {...props} />;
}

/**
 * The subtitle line of a workspace or agent row. The timestamp is its own text, which never
 * shrinks: the project and branch truncate, the time does not. Being separate also keeps the
 * time out of what the query matches. It keeps itself current while the command center is open.
 */
function SubtitleWithTimestamp({
  subtitle,
  activityAt,
  typoTolerant,
  testID,
}: {
  subtitle: string;
  activityAt: Date | null;
  typoTolerant?: boolean;
  testID: string;
}) {
  const timeAgo = useTimeAgo(activityAt);
  return (
    <View style={styles.subtitleLine}>
      {subtitle ? (
        <QueryHighlightedText
          text={subtitle}
          typoTolerant={typoTolerant}
          style={[styles.subtitle, styles.subtitleText]}
          numberOfLines={1}
          testID={testID}
        />
      ) : null}
      {timeAgo ? (
        <Text
          style={[styles.subtitle, styles.subtitleTime]}
          numberOfLines={1}
          testID="command-center-result-timestamp"
        >
          {/* Non-breaking: web collapses a leading plain space in its own flex item. */}
          {subtitle ? `\u00a0· ${timeAgo}` : timeAgo}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * The third line of a workspace that matched only through one of its agents: which agent, so the
 * user can tell why the row is here. It starts on the title's rail.
 */
function MatchedAgentLine({
  agent,
  serverId,
  typoTolerant,
}: {
  agent: CommandCenterWorkspaceAgent;
  serverId: string;
  typoTolerant?: boolean;
}) {
  const ProviderIcon = useProviderIcon(agent.provider, serverId);
  const RowProviderIcon = useMemo(
    () => withUnistyles(ProviderIcon, providerIconMapping),
    [ProviderIcon],
  );
  return (
    <View style={styles.agentLine} testID="command-center-workspace-agent">
      <View style={styles.agentLineIcon}>
        <RowProviderIcon size={12} />
      </View>
      <QueryHighlightedText
        text={agent.title}
        typoTolerant={typoTolerant}
        style={[styles.subtitle, styles.subtitleText]}
        numberOfLines={1}
      />
    </View>
  );
}

const providerIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function WorkspaceResultIcon({
  result,
  backdrop,
}: {
  result: CommandCenterWorkspaceResult;
  backdrop: SurfaceBackdrop;
}) {
  const statusBucket = useWorkspaceStatus(result.serverId, result.workspaceId);
  return (
    <StatusIcon statusBucket={statusBucket} size={16} backdrop={backdrop}>
      <DecorativeProjectIcon project={result.project} />
    </StatusIcon>
  );
}

/**
 * The same project icon the sidebar's workspace rows lead with: its image, or a lettered square.
 * Hidden from assistive tech so the fallback's initial does not prefix the row's name.
 */
function DecorativeProjectIcon({ project }: { project: CommandCenterWorkspaceResult["project"] }) {
  if (project === null) {
    return <NoProjectIcon />;
  }
  const initial = projectIconPlaceholderLabelFromDisplayName(project.name).charAt(0).toUpperCase();
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden>
      <ProjectIconView
        iconDataUri={project.iconDataUri}
        initial={initial}
        projectViewKey={project.viewKey}
        size={16}
        textStyle={styles.projectIconFallbackText}
      />
    </View>
  );
}

const ThemedNoProjectIcon = getCommandCenterIcon(NoProjectFolderIcon);

/** The glyph the sidebar's No project group leads with, for a workspace that has no project. */
function NoProjectIcon() {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
      testID="command-center-no-project-icon"
    >
      <ThemedNoProjectIcon size={16} />
    </View>
  );
}

function FileResultContent({ result }: { result: CommandCenterFileResult }) {
  return (
    <View style={styles.rowContent}>
      <View style={[styles.rowMain, styles.rowMainSingleLine]}>
        <View style={styles.iconSlot} testID="command-center-file-icon">
          <MaterialFileIcon fileName={result.title} size={16} />
        </View>
        <Text style={styles.fileLine} numberOfLines={1} testID="command-center-file-line">
          <QueryHighlightedText
            text={result.title}
            style={styles.fileName}
            testID="command-center-file-name"
          />
          {result.subtitle ? (
            <Text style={styles.filePath} testID="command-center-file-path">
              {" "}
              <QueryHighlightedText text={result.subtitle} />
            </Text>
          ) : null}
        </Text>
      </View>
    </View>
  );
}

function WorkspaceResultMain({
  result,
  backdrop,
}: {
  result: CommandCenterWorkspaceResult;
  backdrop: SurfaceBackdrop;
}) {
  return (
    <View style={[styles.rowMain, styles.rowMainMultiLine]}>
      <View style={[styles.iconSlot, styles.iconSlotMultiLine]}>
        {/* An archived workspace runs nothing, so it has no status to show. */}
        {result.archived ? (
          <DecorativeProjectIcon project={result.project} />
        ) : (
          <WorkspaceResultIcon result={result} backdrop={backdrop} />
        )}
      </View>
      <View style={styles.textContent}>
        <QueryHighlightedText
          text={result.title}
          typoTolerant={result.archived}
          style={styles.title}
          numberOfLines={1}
        />
        <SubtitleWithTimestamp
          subtitle={result.subtitle}
          activityAt={result.activityAt}
          typoTolerant={result.archived}
          testID="command-center-workspace-subtitle"
        />
        {result.matchedAgent ? (
          <MatchedAgentLine
            agent={result.matchedAgent}
            serverId={result.serverId}
            typoTolerant={result.archived}
          />
        ) : null}
      </View>
    </View>
  );
}

function ArchivedAgentIcon({ provider, serverId }: { provider: string; serverId: string }) {
  const ProviderIcon = useProviderIcon(provider, serverId);
  const RowProviderIcon = useMemo(
    () => withUnistyles(ProviderIcon, providerIconMapping),
    [ProviderIcon],
  );
  return <RowProviderIcon size={16} />;
}

function ArchivedAgentMain({ result }: { result: CommandCenterArchivedAgentResult }) {
  return (
    <View style={[styles.rowMain, styles.rowMainMultiLine]}>
      <View style={[styles.iconSlot, styles.iconSlotMultiLine]}>
        <ArchivedAgentIcon provider={result.provider} serverId={result.serverId} />
      </View>
      <View style={styles.textContent}>
        <QueryHighlightedText
          text={result.title}
          typoTolerant
          style={styles.title}
          numberOfLines={1}
        />
        <SubtitleWithTimestamp
          subtitle=""
          activityAt={result.activityAt}
          typoTolerant
          testID="command-center-agent-subtitle"
        />
      </View>
    </View>
  );
}

function WorkspaceResultContent({
  result,
  backdrop,
}: {
  result: CommandCenterWorkspaceResult;
  backdrop: SurfaceBackdrop;
}) {
  const key = result.id.slice("workspace:".length);
  return (
    <View style={styles.rowContent} testID={`command-center-workspace-${key}`}>
      <WorkspaceResultMain result={result} backdrop={backdrop} />
      {result.archived ? <ArchivedBadge /> : null}
    </View>
  );
}

function ActionResultContent({
  result,
}: {
  result: Extract<CommandCenterResult, { kind: "contribution" }>;
}) {
  const presentation = result.contribution.presentation;
  if (presentation.kind !== "action") return null;
  return (
    <ActionRowContent
      presentation={presentation}
      hasSublist={Boolean(result.contribution.sublist)}
    />
  );
}

function ShowAllResultContent({ result }: { result: CommandCenterShowAllResult }) {
  const presentation = useMemo<CommandCenterActionPresentation>(
    () => ({
      kind: "action",
      title: result.title,
      icon: result.icon,
      shortcutKeys: result.shortcutKeys,
    }),
    [result],
  );
  return <ActionRowContent presentation={presentation} hasSublist={false} />;
}

/** An action-shaped row: icon, title, optional subtitle, then its value and shortcut. */
function ActionRowContent({
  presentation,
  hasSublist,
}: {
  presentation: CommandCenterActionPresentation;
  hasSublist: boolean;
}) {
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const EntryIcon = presentation.icon;
  const hasSubtitle = Boolean(presentation.subtitle);
  const hasShortcut = Boolean(shortcutsAvailable && presentation.shortcutKeys);
  const hasTrailing = Boolean(presentation.value || hasShortcut);
  const titleStyle = hasSubtitle ? styles.title : styles.titleSingleLine;
  return (
    <View style={styles.rowContent}>
      <View
        style={[styles.rowMain, hasSubtitle ? styles.rowMainMultiLine : styles.rowMainSingleLine]}
      >
        {EntryIcon ? (
          <View style={[styles.iconSlot, hasSubtitle ? styles.iconSlotMultiLine : null]}>
            <EntryIcon size={16} />
          </View>
        ) : null}
        <View style={styles.textContent}>
          {hasSublist ? (
            <View style={styles.titleRow}>
              <QueryHighlightedText
                text={presentation.title}
                style={titleStyle}
                numberOfLines={1}
              />
              <View
                style={styles.sublistChevron}
                testID="command-center-sublist-chevron"
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                aria-hidden
              >
                <ThemedChevronRight size={14} strokeWidth={2} />
              </View>
            </View>
          ) : (
            <QueryHighlightedText text={presentation.title} style={titleStyle} numberOfLines={1} />
          )}
          {presentation.subtitle ? (
            <QueryHighlightedText
              text={presentation.subtitle}
              style={styles.subtitle}
              numberOfLines={1}
            />
          ) : null}
        </View>
      </View>
      {hasTrailing ? (
        <View style={styles.rowTrailing} testID="command-center-row-trailing">
          {presentation.value ? (
            <Text style={styles.rowValue} numberOfLines={1}>
              {presentation.value}
            </Text>
          ) : null}
          {hasShortcut && presentation.shortcutKeys ? (
            <Shortcut chord={presentation.shortcutKeys} style={styles.rowShortcut} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ChoiceResultContent({
  result,
}: {
  result: Extract<CommandCenterResult, { kind: "contribution" }>;
}) {
  const presentation = result.contribution.presentation;
  if (presentation.kind !== "choice") return null;
  const EntryIcon = presentation.icon;
  return (
    <View style={styles.rowContent}>
      <View style={[styles.rowMain, styles.rowMainSingleLine]}>
        {EntryIcon ? (
          <View style={styles.iconSlot}>
            <EntryIcon size={16} />
          </View>
        ) : null}
        <View style={styles.breadcrumb}>
          {presentation.path.map((part, index) => (
            <View
              key={presentation.path.slice(0, index + 1).join("\u0000")}
              style={styles.breadcrumbPart}
            >
              {index > 0 ? <ThemedChevronRight size={13} strokeWidth={2} /> : null}
              <QueryHighlightedText
                text={part}
                style={
                  index === presentation.path.length - 1
                    ? styles.titleSingleLine
                    : styles.breadcrumbGroup
                }
                numberOfLines={1}
              />
            </View>
          ))}
        </View>
      </View>
      {presentation.hint || presentation.selected ? (
        <View style={styles.rowTrailing}>
          {presentation.hint ? (
            <Text style={styles.rowValue} numberOfLines={1}>
              {presentation.hint}
            </Text>
          ) : null}
          {presentation.selected ? (
            <View style={styles.iconSlot}>
              <ThemedCheck size={16} strokeWidth={2.2} />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ResultContent({
  result,
  backdrop,
}: {
  result: CommandCenterResult;
  backdrop: SurfaceBackdrop;
}) {
  if (result.kind === "file") {
    return <FileResultContent result={result} />;
  }
  if (result.kind === "workspace") {
    return <WorkspaceResultContent result={result} backdrop={backdrop} />;
  }
  if (result.kind === "archived-agent") {
    return (
      <View style={styles.rowContent}>
        <ArchivedAgentMain result={result} />
      </View>
    );
  }
  if (result.kind === "show-all") {
    return <ShowAllResultContent result={result} />;
  }
  if (result.contribution.presentation.kind === "action") {
    return <ActionResultContent result={result} />;
  }
  return <ChoiceResultContent result={result} />;
}

const SectionRow = memo(function SectionRow({
  title,
  divider,
  height,
}: Pick<Extract<CommandCenterListRow, { kind: "section" }>, "title" | "divider" | "height">) {
  const style = useMemo(() => [styles.section, { height }], [height]);
  return (
    <View style={style}>
      {divider ? <View style={styles.sectionDivider} /> : null}
      {title ? <Text style={styles.sectionLabel}>{title}</Text> : null}
    </View>
  );
});

// Escape arrives without asking; it is registered for `agent.interrupt` anyway.
// Backspace stays off deliberately — on web it returns a tab to All when the field is empty,
// but a registered command would stop the search field deleting text.

const ROOT_OVERLAY_KEYS = ["Escape", "Enter", "ArrowUp", "ArrowDown", "Tab", "F2"] as const;
const SUBLIST_OVERLAY_KEYS = ["Escape", "Enter", "ArrowUp", "ArrowDown"] as const;

const ARCHIVED_SKELETON_ROWS = [
  { key: "0", opacity: 1, titleWidth: "44%", subtitleWidth: "34%" },
  { key: "1", opacity: 0.85, titleWidth: "56%", subtitleWidth: "40%" },
  { key: "2", opacity: 0.7, titleWidth: "38%", subtitleWidth: "28%" },
  { key: "3", opacity: 0.55, titleWidth: "50%", subtitleWidth: "36%" },
  { key: "4", opacity: 0.4, titleWidth: "42%", subtitleWidth: "30%" },
] as const;

function ArchivedTabSkeleton({ rowHeight }: { rowHeight: number }) {
  const { t } = useTranslation();
  const pulse = useSkeletonPulse();
  return (
    <View
      testID="command-center-archived-skeleton"
      accessibilityRole="progressbar"
      accessibilityLabel={t("common.states.loading")}
    >
      {ARCHIVED_SKELETON_ROWS.map((row) => (
        <View key={row.key} style={[styles.row, { height: rowHeight, opacity: row.opacity }]}>
          <View style={styles.rowContent}>
            <View style={[styles.rowMain, styles.rowMainMultiLine]}>
              <View style={[styles.iconSlot, styles.iconSlotMultiLine]}>
                <SkeletonPulse pulse={pulse} style={styles.skeletonIcon} />
              </View>
              <View style={styles.skeletonText}>
                <SkeletonPulse
                  pulse={pulse}
                  style={[styles.skeletonTitle, { width: row.titleWidth }]}
                />
                <SkeletonPulse
                  pulse={pulse}
                  style={[styles.skeletonSubtitle, { width: row.subtitleWidth }]}
                />
              </View>
            </View>
            <SkeletonPulse pulse={pulse} style={styles.skeletonButton} />
          </View>
        </View>
      ))}
    </View>
  );
}

const WEB_DIALOG_PROPS = isWeb ? { role: "dialog" as const, "aria-modal": true } : {};

const TAB_PLACEHOLDER_KEYS = {
  all: "shell.commandCenter.placeholder",
  workspaces: "shell.commandCenter.workspacePlaceholder",
  projects: "shell.commandCenter.projectPlaceholder",
  archived: "shell.commandCenter.archivedPlaceholder",
  actions: "shell.commandCenter.actionPlaceholder",
} as const satisfies Record<CommandCenterTab, string>;

function CommandCenterArchiveAgentHeadHold(): null {
  const activeWorkspace = useDeferredActiveWorkspaceSelection();
  useHoldArchivedAgentHead(activeWorkspace);
  return null;
}

function CommandCenterView({
  baseFontSize,
  compactBottomSheet = usesCompactBottomSheet,
  canRevealProjects = false,
}: {
  baseFontSize: number;
  compactBottomSheet?: boolean;
  canRevealProjects?: boolean;
}) {
  const open = useKeyboardShortcutsStore((state) => state.commandCenterOpen);
  // Keeps every host's archived workspaces and the open workspace's archived agents in memory,
  // so a search matches them on the keystroke and Archived opens on them without asking.
  useHoldArchivedWorkspaceHeads();
  useCommandCenterCloseFocusRestore(open);

  return (
    <>
      <CommandCenterArchiveAgentHeadHold />
      {open ? (
        <CommandCenterOpen
          canRevealProjects={canRevealProjects}
          baseFontSize={baseFontSize}
          compactBottomSheet={compactBottomSheet}
        />
      ) : null}
    </>
  );
}

function CommandCenterOpen({
  canRevealProjects,
  baseFontSize,
  compactBottomSheet,
}: {
  baseFontSize: number;
  compactBottomSheet: boolean;
  canRevealProjects: boolean;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  // The phone's LegendList or the panel's FlatList: both scroll by offset.
  const listRef = useRef<CommandCenterListScroller | null>(null);
  const setList = useCallback((list: CommandCenterListScroller | null) => {
    listRef.current = list;
  }, []);
  const inputRef = useRef<EditingTextInputHandle>(null);
  const showFullscreen = isCompact && compactBottomSheet;
  const getInputHandle = useCallback(() => inputRef.current, []);
  const [interaction] = useState(() =>
    createCommandCenterInteraction((offset) => {
      listRef.current?.scrollToOffset({ offset, animated: false });
    }),
  );
  const listMetrics = useMemo(
    () => getCommandCenterListMetrics(baseFontSize, isCompact),
    [baseFontSize, isCompact],
  );
  const hosts = useHosts();
  const [requestedHost, setRequestedHost] = useState<string>();
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const selectedHost = hosts.find((host) => host.serverId === requestedHost);
  const state = useCommandCenterState(
    listMetrics,
    showFullscreen ? "bottom-up" : "top-down",
    interaction,
    getInputHandle,
    canRevealProjects,
    selectedHost?.serverId,
  );
  const changeHostMenuOpen = useCallback(
    (next: boolean) => {
      setHostMenuOpen(next);
      if (!next) requestAnimationFrame(() => getInputHandle()?.focus());
    },
    [getInputHandle],
  );
  const modalLayer = useGlobalOverlayLayer("modal", state.open);
  const overlayStyle = useMemo(
    () => [styles.overlay, isWeb && { ...StyleSheet.absoluteFill, zIndex: modalLayer }],
    [modalLayer],
  );

  const handleListLayout = useCallback(
    (event: LayoutChangeEvent) => {
      interaction.layout(event.nativeEvent.layout.height);
    },
    [interaction],
  );
  const handleListScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      interaction.scrolled(event.nativeEvent.contentOffset.y);
    },
    [interaction],
  );
  const renderRow = useCallback(
    (row: CommandCenterListRow) =>
      row.kind === "section" ? (
        <SectionRow title={row.title} divider={row.divider} height={row.height} />
      ) : (
        <CommandCenterResultRow result={row.result} height={row.height} onSelect={state.select} />
      ),
    [state.select],
  );
  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<CommandCenterListRow>) => renderRow(item),
    [renderRow],
  );
  const getItemLayout = useCallback(
    (_data: ArrayLike<CommandCenterListRow> | null | undefined, index: number) => ({
      index,
      length: state.rows[index].height,
      offset: state.offsets[index],
    }),
    [state.offsets, state.rows],
  );
  const keyExtractor = useCallback((row: CommandCenterListRow) => row.key, []);
  const empty = useMemo(() => {
    if (state.searchError) return null;
    if (state.showArchivedSkeleton) {
      return <ArchivedTabSkeleton rowHeight={listMetrics.twoLineRow} />;
    }
    if (state.searchPending) return null;
    return (
      <Text style={styles.emptyText} testID="command-center-empty">
        {state.emptyText}
      </Text>
    );
  }, [
    listMetrics.twoLineRow,
    state.emptyText,
    state.searchError,
    state.searchPending,
    state.showArchivedSkeleton,
  ]);
  // Below every row, so a note or a host's failure never pushes placed rows down.
  const listFooter = useMemo(
    () =>
      state.remoteSearchFooterText || state.searchError ? (
        <>
          {state.remoteSearchFooterText ? (
            <Text
              style={styles.remoteSearchFooter}
              accessibilityLiveRegion="polite"
              testID="command-center-searching-footer"
            >
              {state.remoteSearchFooterText}
            </Text>
          ) : null}
          {state.searchError ? (
            <Text
              accessibilityLiveRegion="polite"
              style={styles.errorText}
              testID="command-center-search-error"
            >
              {t("common.errors.error")}: {state.searchError}
            </Text>
          ) : null}
        </>
      ) : null,
    [state.remoteSearchFooterText, state.searchError, t],
  );
  const commonListProps = {
    data: state.rows,
    renderItem,
    keyExtractor,
    getItemLayout,
    ListEmptyComponent: empty,
    ListFooterComponent: listFooter,
    style: styles.results,
    testID: "command-center-results",
    keyboardShouldPersistTaps: KEYBOARD_SHOULD_PERSIST_TAPS,
    showsVerticalScrollIndicator: false,
    initialNumToRender: 12,
    maxToRenderPerBatch: 10,
    windowSize: 5,
    onLayout: handleListLayout,
    onScroll: handleListScroll,
    onEndReached: state.loadMore,
    onEndReachedThreshold: 0.5,
    onScrollBeginDrag: interaction.beginManualScroll,
    onTouchStart: interaction.beginManualScroll,
    ...(isWeb
      ? {
          onWheel: interaction.beginManualScroll,
          onMouseDown: interaction.beginManualScroll,
        }
      : {}),
    scrollEventThrottle: 16,
  };
  const submit = useCallback(() => state.key({ key: "Enter" }), [state]);
  const handleOverlayKeyDown = useCallback(
    (event: KeyboardInputEvent) => {
      if (event.key === "F2" && !state.activeSublist) {
        setHostMenuOpen(true);
        event.preventDefault();
        return true;
      }
      // Only let the sub-list Back button handle Enter natively when reached via Tab; result rows
      // also use role="button", and Enter must always confirm the highlighted activeId row.
      if (
        isWeb &&
        event.key === "Enter" &&
        typeof document !== "undefined" &&
        document.activeElement?.getAttribute("data-testid") === "command-center-sublist-back"
      ) {
        return false;
      }
      if (!state.key(event)) return false;
      event.preventDefault();
      return true;
    },
    [state],
  );
  const overlayHandle = useOverlayRegistration({
    name: COMMAND_CENTER_SCOPE,
    keys: state.activeSublist ? SUBLIST_OVERLAY_KEYS : ROOT_OVERLAY_KEYS,
    active: state.open,
    layer: modalLayer,
    onKeyDown: handleOverlayKeyDown,
  });

  const tabOptions = useMemo<SegmentedControlOption<CommandCenterTab>[]>(
    () =>
      state.tabs.map((tab) => ({
        value: tab,
        label: t(`shell.commandCenter.tabs.${tab}`),
        testID: `command-center-tab-${tab}`,
      })),
    [state.tabs, t],
  );
  const scopeBar = useMemo(
    () =>
      state.activeSublist ? (
        <View style={styles.sublistBar} testID="command-center-sublist-header">
          {showFullscreen ? (
            <CommandCenterFullscreenSublistBack
              title={state.activeSublist.title}
              onBack={state.exitSublist}
            />
          ) : (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={ArrowLeft}
              onPress={state.exitSublist}
              accessibilityHint={t("common.actions.back")}
              testID="command-center-sublist-back"
              style={styles.sublistBackButton}
              textStyle={styles.sublistTitle}
            >
              {state.activeSublist.title}
            </Button>
          )}
        </View>
      ) : (
        <CommandCenterTabPills
          options={tabOptions}
          value={state.tab}
          onValueChange={state.selectTab}
          touchLine={showFullscreen}
        />
      ),
    [
      showFullscreen,
      state.activeSublist,
      state.exitSublist,
      state.selectTab,
      state.tab,
      t,
      tabOptions,
    ],
  );
  const hostScope = useMemo(
    () =>
      state.activeSublist ? null : (
        <CommandCenterHostScope
          hosts={hosts}
          selectedHost={selectedHost}
          open={hostMenuOpen}
          onOpenChange={changeHostMenuOpen}
          onSelect={setRequestedHost}
        />
      ),
    [changeHostMenuOpen, hostMenuOpen, hosts, selectedHost, state.activeSublist],
  );
  const fullscreenField = useMemo(
    () => (
      <CommandCenterFullscreenField
        inputRef={inputRef}
        query={state.query}
        onChangeQuery={state.setQuery}
        onSubmit={submit}
        onClose={state.close}
        loading={state.remoteSearchLoading}
        loadingLabel={state.remoteSearchLoadingLabel}
        hostScope={hostScope}
      />
    ),
    [
      hostScope,
      inputRef,
      state.close,
      state.query,
      state.remoteSearchLoading,
      state.remoteSearchLoadingLabel,
      state.setQuery,
      submit,
    ],
  );
  const placeholder = state.activeSublist?.placeholder ?? t(TAB_PLACEHOLDER_KEYS[state.tab]);

  if (!state.open) return null;
  if (showFullscreen) {
    return (
      <OverlayLayerProvider layer={modalLayer}>
        <ActionScope activation={overlayHandle.actionScope}>
          <CommandCenterFullscreen
            panelRef={overlayHandle.ref}
            onRequestClose={state.requestClose}
            scopeBar={scopeBar}
            fieldRow={fullscreenField}
            onListScroll={handleListScroll}
            onListScrollBeginDrag={interaction.beginManualScroll}
          >
            {(frame) => (
              <CommandCenterRowStateProvider value={interaction}>
                <CommandCenterPhoneResults
                  listRef={setList}
                  rows={state.rows}
                  listMetrics={listMetrics}
                  renderRow={renderRow}
                  empty={empty}
                  footer={listFooter}
                  frame={frame}
                  onViewportLength={interaction.layout}
                  onTouchStart={interaction.beginManualScroll}
                  onEndReached={state.loadMore}
                />
              </CommandCenterRowStateProvider>
            )}
          </CommandCenterFullscreen>
        </ActionScope>
      </OverlayLayerProvider>
    );
  }
  const panel = (
    <OverlayLayerProvider layer={modalLayer}>
      <ActionScope activation={overlayHandle.actionScope}>
        <View style={overlayStyle} pointerEvents="auto">
          <Pressable style={styles.backdrop} onPress={state.close} />
          <View
            ref={overlayHandle.ref}
            {...WEB_DIALOG_PROPS}
            testID="command-center-panel"
            tabIndex={isWeb ? -1 : undefined}
            style={styles.panel}
            onPointerMove={isWeb ? interaction.pointerMoved : undefined}
          >
            <CommandCenterSearchHeader
              inputRef={inputRef}
              query={state.query}
              onChangeQuery={state.setQuery}
              placeholder={placeholder}
              loading={state.remoteSearchLoading}
              loadingLabel={state.remoteSearchLoadingLabel}
              hostScope={hostScope}
            />
            <View style={styles.tabBar}>{scopeBar}</View>
            <CommandCenterRowStateProvider value={interaction}>
              <FlatList ref={setList} {...commonListProps} />
            </CommandCenterRowStateProvider>
          </View>
        </View>
      </ActionScope>
    </OverlayLayerProvider>
  );
  return <CommandCenterModal onClose={state.requestClose}>{panel}</CommandCenterModal>;
}

function CommandCenterModal({ children, onClose }: { children: ReactNode; onClose(): void }) {
  // The host menu is portalled into this same root, above the command center.
  if (isWeb && typeof document !== "undefined") {
    return createPortal(children, getOverlayRoot());
  }
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      {children}
    </Modal>
  );
}

function CommandCenterHostScope({
  hosts,
  selectedHost,
  open,
  onOpenChange,
  onSelect,
}: {
  hosts: ReturnType<typeof useHosts>;
  selectedHost?: ReturnType<typeof useHosts>[number];
  open: boolean;
  onOpenChange(open: boolean): void;
  onSelect(serverId?: string): void;
}) {
  const { t } = useTranslation();
  const allHosts = t("shell.commandCenter.allHosts");
  const options = useMemo(
    () => [
      { key: "all", label: allHosts, select: () => onSelect() },
      ...hosts.map((host) => ({
        key: host.serverId,
        label: host.label,
        select: () => onSelect(host.serverId),
      })),
    ],
    [allHosts, hosts, onSelect],
  );
  const selectedKey = selectedHost?.serverId ?? "all";
  const label = selectedHost?.label ?? allHosts;
  const accessibilityValue = useMemo(() => ({ text: label }), [label]);
  return (
    <View style={styles.hostScope}>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownTrigger
          size="sm"
          accessibilityLabel={t("shell.commandCenter.hostScope")}
          accessibilityHint="F2"
          accessibilityValue={accessibilityValue}
          testID="command-center-host-scope"
        >
          {label}
        </DropdownTrigger>
        <DropdownMenuContent sheetTitle={t("shell.commandCenter.hostScope")} scrollable>
          {options.map((option) => (
            <DropdownMenuItem
              key={option.key}
              selected={selectedKey === option.key}
              showSelectedCheck
              onSelect={option.select}
              testID={`command-center-host-${option.key}`}
            >
              {option.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

export const CommandCenter = withUnistyles(CommandCenterView, (theme: Theme) => ({
  baseFontSize: theme.fontSize.base,
}));

function CommandCenterTabPills({
  options,
  value,
  onValueChange,
  touchLine,
}: {
  options: SegmentedControlOption<CommandCenterTab>[];
  value: CommandCenterTab;
  onValueChange(tab: CommandCenterTab): void;
  /** Standing alone on a phone, each tab takes presses across a full touch-target line. */
  touchLine: boolean;
}) {
  const scrollRef = useRef<NativeScrollView>(null);
  const viewportWidthRef = useRef(0);
  const scrollOffsetRef = useRef(0);
  const pillLayoutsRef = useRef<Partial<Record<CommandCenterTab, { x: number; width: number }>>>(
    {},
  );

  const revealTab = useCallback((tab: CommandCenterTab) => {
    const layout = pillLayoutsRef.current[tab];
    const scroll = scrollRef.current;
    const viewportWidth = viewportWidthRef.current;
    if (!layout || !scroll || viewportWidth <= 0) return;
    const edgeMargin = SPACING[4];
    const nextOffset = getScrollOffsetToRevealItem({
      currentOffset: scrollOffsetRef.current,
      viewportHeight: Math.floor(viewportWidth),
      itemTop: Math.max(0, Math.floor(layout.x) - edgeMargin),
      itemHeight: Math.ceil(layout.width) + edgeMargin * 2,
    });
    const clampedOffset = Math.ceil(nextOffset);
    if (Math.abs(clampedOffset - scrollOffsetRef.current) < 1) return;
    scrollOffsetRef.current = clampedOffset;
    scroll.scrollTo({ x: clampedOffset, animated: false });
  }, []);

  useEffect(() => {
    revealTab(value);
  }, [revealTab, value]);

  const handleViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportWidthRef.current = event.nativeEvent.layout.width;
      revealTab(value);
    },
    [revealTab, value],
  );

  const handlePillLayout = useCallback(
    (tab: CommandCenterTab, event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      pillLayoutsRef.current[tab] = { x, width };
      if (tab === value) {
        revealTab(tab);
      }
    },
    [revealTab, value],
  );

  const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollOffsetRef.current = event.nativeEvent.contentOffset.x;
  }, []);

  return (
    <ScrollView
      ref={scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps={KEYBOARD_SHOULD_PERSIST_TAPS}
      scrollEventThrottle={16}
      onLayout={handleViewportLayout}
      onScroll={handleScroll}
      style={styles.tabScroll}
      testID="command-center-tabs"
    >
      <SegmentedControl
        variant="pills"
        size="sm"
        options={options}
        value={value}
        onValueChange={onValueChange}
        touchLine={touchLine}
        onOptionLayout={handlePillLayout}
        style={styles.tabList}
      />
    </ScrollView>
  );
}

function CommandCenterSearchHeader({
  inputRef,
  query,
  onChangeQuery,
  onSubmit,
  placeholder,
  loading,
  loadingLabel,
  hostScope,
}: {
  inputRef: React.RefObject<EditingTextInputHandle | null>;
  query: string;
  onChangeQuery: (query: string) => void;
  onSubmit?: () => void;
  placeholder: string;
  loading: boolean;
  loadingLabel: string;
  hostScope: ReactNode;
}) {
  return (
    <View style={styles.header} testID="command-center-header">
      <View style={styles.searchRow}>
        <TextInput
          testID="command-center-input"
          ref={inputRef}
          initialValue={query}
          onChangeText={onChangeQuery}
          onSubmitEditing={onSubmit}
          placeholder={placeholder}
          style={[styles.input, styles.growingInput]}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
        />
        <SearchLoadingIndicator loading={loading} label={loadingLabel} />
        {hostScope}
      </View>
    </View>
  );
}

function CommandCenterFullscreenSublistBack({
  title,
  onBack,
}: {
  title: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <ToolbarPill floating={false} testID="command-center-sublist-back-pill">
        <ToolbarButton
          size="large"
          label={t("common.actions.back")}
          onPress={onBack}
          testID="command-center-sublist-back"
        >
          <Icon name="back" />
        </ToolbarButton>
      </ToolbarPill>
      <Text style={styles.fullscreenSublistTitle} numberOfLines={1}>
        {title}
      </Text>
    </>
  );
}

function CommandCenterFullscreenCloseButton({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  return (
    <ToolbarButton
      size="large"
      label={t("common.actions.close")}
      onPress={onClose}
      testID="command-center-close"
    >
      <Icon name="close" />
    </ToolbarButton>
  );
}

/**
 * The phone's search field and close button, floating above the keyboard. The tabs or the
 * sub-list's Back at the top name the scope, so the field only says Search.
 */
function CommandCenterFullscreenField({
  inputRef,
  query,
  onChangeQuery,
  onSubmit,
  onClose,
  loading,
  loadingLabel,
  hostScope,
}: {
  inputRef: React.RefObject<EditingTextInputHandle | null>;
  query: string;
  onChangeQuery: (query: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  loading: boolean;
  loadingLabel: string;
  hostScope: ReactNode;
}) {
  const { t } = useTranslation();
  const loadingIndicator = useMemo(
    () => <SearchLoadingIndicator loading={loading} label={loadingLabel} />,
    [loading, loadingLabel],
  );
  return (
    <FloatingBarRow>
      <SearchField
        ref={inputRef}
        testID="command-center-input"
        variant="floating"
        fullWidth
        value={query}
        onChangeText={onChangeQuery}
        onSubmitEditing={onSubmit}
        placeholder={t("common.placeholders.search")}
        clearAccessibilityLabel={t("shell.commandCenter.clearSearch")}
        autoFocus
        trailing={loadingIndicator}
      />
      {hostScope}
      <ToolbarChrome bareChromeScope="header-island">
        <ToolbarPill testID="command-center-close-pill">
          <CommandCenterFullscreenCloseButton onClose={onClose} />
        </ToolbarPill>
      </ToolbarChrome>
    </FloatingBarRow>
  );
}

function SearchLoadingIndicator({ loading, label }: { loading: boolean; label: string }) {
  return (
    <View style={styles.fileSearchStatus} testID="command-center-file-search-status">
      {loading ? (
        <View
          accessibilityLabel={label}
          accessibilityRole="progressbar"
          testID="command-center-file-search-loading"
        >
          <ThemedLoadingSpinner size={14} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  overlay: {
    flex: 1,
    justifyContent: "flex-start",
    alignItems: "center",
    paddingTop: theme.spacing[12],
  },
  backdrop: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0, 0, 0, 0.5)" },
  panel: {
    width: 640,
    height: 560,
    maxWidth: "92%",
    maxHeight: "80%",
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
    backgroundColor: theme.colors.surface0,
    ...theme.shadow.lg,
  },
  header: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
  },
  // Below the divider, above the list. Holds either the root tab pills or the active sub-list's
  // Back header at one fixed height (`CONTROL_HEIGHTS.sm`) with bottom breathing room, so
  // switching tabs or entering a sub-list never shifts the search field or the list below it.
  tabBar: {
    paddingTop: COMMAND_CENTER_SECTION_GAP,
    paddingBottom: theme.spacing[3],
  },
  hostScope: { maxWidth: "38%", flexShrink: 0 },
  tabScroll: {
    flexGrow: 0,
    flexShrink: 0,
  },
  tabList: {
    flexShrink: 0,
    paddingHorizontal: theme.spacing[4],
  },
  sublistBar: {
    minHeight: CONTROL_HEIGHTS.sm,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
  },
  // Overhang into the bar's padding so the back arrow's ink lands on the content rail.
  sublistBackButton: {
    marginLeft: -(theme.spacing[3] + theme.borderWidth[1]),
  },
  sublistTitle: {
    color: theme.colors.foreground,
  },
  fullscreenSublistTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
    minWidth: 0,
  },
  input: {
    fontSize: theme.fontSize.base,
    paddingVertical: theme.spacing[1],
    color: theme.colors.foreground,
    outlineWidth: 0,
  },
  growingInput: { flex: 1, minWidth: 0 },
  searchRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  fileSearchStatus: { width: 14, height: 14, alignItems: "center", justifyContent: "center" },
  results: { flex: 1 },
  // Sections and rows take their height from list-metrics; these styles only place content in it.
  section: { justifyContent: "flex-end" },
  sectionLabel: {
    paddingHorizontal: theme.spacing[4],
    paddingBottom: COMMAND_CENTER_SECTION_GAP,
    fontSize: theme.fontSize.sm,
    lineHeight: getCommandCenterLineHeight("sectionLabel", theme.fontSize.base),
    color: theme.colors.foregroundMuted,
  },
  sectionDivider: {
    height: 1,
    marginVertical: COMMAND_CENTER_SECTION_GAP,
    backgroundColor: theme.colors.border,
  },
  row: { paddingHorizontal: theme.spacing[4], justifyContent: "center" },
  pressRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  pressRowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
  },
  unarchiveButton: {
    flexShrink: 0,
  },
  skeletonText: {
    flex: 1,
    minWidth: 0,
  },
  skeletonIcon: {
    width: 16,
    height: 16,
    borderRadius: projectIconRadius(16),
    backgroundColor: theme.colors.surface2,
  },
  skeletonTitle: {
    height: 12,
    marginVertical: 3,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonSubtitle: {
    height: 10,
    marginVertical: 3,
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors.surface2,
  },
  skeletonButton: {
    width: 84,
    height: CONTROL_HEIGHTS.sm,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface2,
    flexShrink: 0,
  },
  hoveredRow: { backgroundColor: theme.colors.surfaceHover },
  activeRow: { backgroundColor: theme.colors.surfaceSelected },
  rowDisabled: { opacity: 0.55 },
  rowContent: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  rowMainSingleLine: {
    alignItems: "center",
  },
  rowMainMultiLine: {
    alignItems: "flex-start",
  },
  textContent: { flex: 1, minWidth: 0 },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    minWidth: 0,
  },
  // Optical nudge: center the chevron glyph on the title text's x-height.
  sublistChevron: {
    width: 14,
    height: 14,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
  title: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: getCommandCenterLineHeight("title", theme.fontSize.base),
    flexShrink: 1,
    minWidth: 0,
  },
  titleSingleLine: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: getCommandCenterLineHeight("singleLine", theme.fontSize.base),
    flexShrink: 1,
    minWidth: 0,
  },
  fileLine: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    lineHeight: getCommandCenterLineHeight("singleLine", theme.fontSize.base),
  },
  fileName: { color: theme.colors.foreground },
  filePath: { color: theme.colors.foregroundMuted },
  subtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: getCommandCenterLineHeight("subtitle", theme.fontSize.base),
  },
  subtitleLine: { flexDirection: "row", minWidth: 0 },
  subtitleText: { flexShrink: 1, minWidth: 0 },
  // Web text shrinks unless told not to.
  subtitleTime: { flexShrink: 0 },
  agentLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    height: getCommandCenterLineHeight("agent", theme.fontSize.base),
  },
  agentLineIcon: { width: 12, alignItems: "center", justifyContent: "center" },
  iconSlot: {
    width: 16,
    height: getCommandCenterLineHeight("singleLine", theme.fontSize.base),
    alignItems: "center",
    justifyContent: "center",
  },
  iconSlotMultiLine: {
    height: getCommandCenterLineHeight("title", theme.fontSize.base),
  },
  projectIconFallbackText: { fontSize: 9 },
  rowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
    maxWidth: "45%",
  },
  rowValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: getCommandCenterLineHeight("singleLine", theme.fontSize.base),
    flexShrink: 1,
    minWidth: 0,
  },
  rowShortcut: { flexShrink: 0 },
  breadcrumb: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  breadcrumbPart: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 1,
    minWidth: 0,
  },
  breadcrumbGroup: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: getCommandCenterLineHeight("singleLine", theme.fontSize.base),
    flexShrink: 0,
  },
  emptyText: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    textAlign: "center",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  remoteSearchFooter: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: COMMAND_CENTER_SECTION_GAP,
    fontSize: theme.fontSize.sm,
    lineHeight: getCommandCenterLineHeight("sectionLabel", theme.fontSize.base),
    color: theme.colors.foregroundMuted,
  },
  errorText: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.base,
  },
}));
