import {
  useHardwareKeyboardPresent,
  useOverlayRegistration,
  type KeyboardInputEvent,
} from "@/keyboard";
import { Modal } from "@/components/ui/modal";
import equal from "fast-deep-equal";
import { recordRenderProfileReasons } from "@/utils/render-profiler";
import {
  FlatList,
  Keyboard,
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
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import Check from "lucide-react-native/icons/check";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import UserRound from "lucide-react-native/icons/user-round";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { BottomSheetFlatList, type BottomSheetFlatListMethods } from "@gorhom/bottom-sheet";
import { resolveAgentLabel } from "@/agent-presentation";
import { requestMessageJump } from "@/agent-stream/message-jump";
import { useArchivedWorkspaceSearch, type ArchivedWorkspace } from "@/archived-workspaces";
import { ArchivedBadge } from "@/components/archived-badge";
import { StatusIcon } from "@/components/status-icon";
import { useWorkspaceStatus } from "@/workspace-status";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
import { SPACING, type Theme } from "@/styles/theme";
import { HighlightedText, type HighlightedTextProps } from "@/components/ui/highlighted-text";
import { findHighlightRanges } from "@/components/ui/highlighted-text-segments";
import { MaterialFileIcon } from "@/components/material-file-icon";
import { useProviderIcon } from "@/components/provider-icons";
import { ProjectIconView } from "@/components/project-icon-view";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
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
import {
  IsolatedBottomSheetModal,
  useIsolatedBottomSheetVisibility,
} from "@/components/ui/isolated-bottom-sheet-modal";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isNative, isWeb } from "@/constants/platform";
import { usesCompactBottomSheet } from "@/constants/presentation";
import { useAggregatedAgents, type AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useProjects } from "@/hooks/use-projects";
import { useTimeAgo } from "@/hooks/use-time-ago";
import { createProjectIconTarget } from "@/projects/icon-target";
import { useProjectIcons } from "@/projects/icons";
import { OverlayLayerProvider, useGlobalOverlayLayer } from "@/lib/overlay-root";
import { useHostRuntimeConnectionStatuses, useHosts } from "@/runtime/host-runtime";
import { useHydratedWorkspaceServerIds } from "@/stores/session-store-hooks";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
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
  COMMAND_CENTER_LINE_HEIGHT,
  COMMAND_CENTER_LIST_METRICS,
  COMMAND_CENTER_SECTION_GAP,
  type CommandCenterListMetrics,
} from "./list-metrics";
import { COMMAND_CENTER_SCOPE, useCommandCenterContributions } from "./provider";
import { createWorkspaceRanker } from "./workspace-search";
import {
  joinSubtitleParts,
  projectCommandCenterRows,
  type CommandCenterFileResult,
  type CommandCenterListRow,
  type CommandCenterMessageResult,
  type CommandCenterResult,
  type CommandCenterWorkspaceAgent,
  type CommandCenterWorkspaceResult,
} from "./results";
import { buildCommandCenterSections } from "./sections";
import type { CommandCenterSublist } from "./contributions";
import { resolveCommandCenterSublist } from "./sublist";
import {
  availableCommandCenterTabs,
  resolveCommandCenterTab,
  rotateCommandCenterTab,
  type CommandCenterTab,
} from "./tabs";
import { createCommandCenterInteraction, type CommandCenterInteraction } from "./interaction";
import { useWorkspaceFileSearch } from "./workspace-file-search";
import {
  MESSAGE_SEARCH_LIMIT,
  useAgentMessageSearch,
  type MessageSearchHit,
} from "./message-search";

const ThemedCheck = withUnistyles(Check, (theme) => ({ color: theme.colors.foreground }));
const ThemedChevronRight = withUnistyles(ChevronRight, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedUserRound = withUnistyles(UserRound, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner, (theme) => ({
  color: theme.colors.foregroundMuted,
}));
const COMMAND_CENTER_SNAP_POINTS = ["60%", "90%"];
const KEYBOARD_SHOULD_PERSIST_TAPS = "always" as const;

function createWorkspaceResultAction(serverId: string, workspaceId: string) {
  return () => {
    clearCommandCenterFocusRestoreElement();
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

function createArchivedAgentAction(serverId: string, workspaceId: string) {
  // Opening on an agent with the tab pinned is what offers Unarchive, as History does.
  return (agentId: string) => {
    clearCommandCenterFocusRestoreElement();
    navigateToAgent({ serverId, agentId, workspaceId, pin: true });
  };
}

/** Opens the message's agent and lands its chat on the message, marking what the query found. */
function createMessageResultAction(hit: MessageSearchHit) {
  return () => {
    clearCommandCenterFocusRestoreElement();
    // The jump is for reading. Android otherwise hands the closing sheet's focus to the chat's
    // composer and raises the keyboard over the message it lands on.
    if (isNative) Keyboard.dismiss();
    requestMessageJump({
      serverId: hit.serverId,
      agentId: hit.agentId,
      epoch: hit.epoch,
      seq: hit.seq,
      role: hit.role,
      query: hit.query,
    });
    // As History opens a session: an archived agent opens pinned, which offers Unarchive.
    navigateToAgent({
      serverId: hit.serverId,
      agentId: hit.agentId,
      workspaceId: hit.workspaceId,
      pin: true,
    });
  };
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
  active: CommandCenterWorkspaceResult[];
  archived: CommandCenterWorkspaceResult[];
  /** The workspace list has not loaded yet, so rows are still arriving. */
  loading: boolean;
}

/**
 * Build every workspace row. Deliberately not keyed on `query`: none of this work depends on
 * what was typed. Ordering belongs to the workspace ranker, which ranks on every keystroke.
 * Archived rows come from the host's history search, so they change with its results.
 */
function useWorkspaceRows(
  open: boolean,
  archivedWorkspaces: readonly ArchivedWorkspace[],
): WorkspaceRows {
  const previousRows = useRef(new Map<string, CommandCenterWorkspaceResult>());
  const { agents, isInitialLoad: agentsLoading } = useAggregatedAgents({ demand: open });
  const { projects, isLoading: projectsLoading } = useProjects({ enabled: open });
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
    previousRows.current = nextRows;
    return rows;
  }, [agents, iconDataByProjectViewKey, open, projects, showHost]);

  const archived = useMemo(() => {
    const activeIds = new Set(active.map((row) => row.id));
    const hostLabels = new Map(hosts.map((host) => [host.serverId, host.label]));
    return archivedWorkspaces.flatMap<CommandCenterWorkspaceResult>((workspace) => {
      const id = `workspace:${workspace.key}`;
      // The host's history can trail its workspace list; the active row wins.
      if (activeIds.has(id)) return [];
      const project = workspace.projectKey
        ? getProjectSummaryForHostProject(projects, workspace.serverId, workspace.projectKey)
        : undefined;
      const projectName = project?.projectName ?? workspace.projectName ?? workspace.name;
      const openAgent = createArchivedAgentAction(workspace.serverId, workspace.workspaceId);
      const latestAgentId = workspace.agents[0].id;
      return [
        {
          kind: "workspace",
          id,
          title: workspace.name,
          subtitle: joinSubtitleParts([
            showHost ? (hostLabels.get(workspace.serverId) ?? workspace.serverId) : null,
            projectName,
            workspace.branch,
          ]),
          serverId: workspace.serverId,
          workspaceId: workspace.workspaceId,
          project: {
            viewKey: project?.viewKey ?? `archived:${workspace.key}`,
            name: projectName,
            iconDataUri: project ? (iconDataByProjectViewKey.get(project.viewKey) ?? null) : null,
          },
          changeRequestNumber: null,
          activityAt: workspace.archivedAt,
          agents: titledAgents(workspace.agents),
          matchedAgent: null,
          archived: true,
          background: false,
          run: () => openAgent(latestAgentId),
          openAgent,
        },
      ];
    });
  }, [active, archivedWorkspaces, hosts, iconDataByProjectViewKey, projects, showHost]);

  return {
    active,
    archived,
    // Opening a workspace route loads that workspace before the rest of the directory, so rows
    // are no sign that the list is complete.
    loading: agentsLoading || projectsLoading || workspacesArriving,
  };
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

interface CommandCenterMessages {
  results: readonly CommandCenterMessageResult[];
  limited: boolean;
  loading: boolean;
  /** An empty list is not "no matches": hosts are still indexing, or none could be searched. */
  inconclusive: boolean;
  error: string | null;
  /** Hosts whose messages are missing from the results, and why. */
  notice: string | null;
}

/** The Messages tab's rows. Disabled, it searches nothing and reports nothing. */
function useCommandCenterMessages(input: {
  enabled: boolean;
  query: string;
}): CommandCenterMessages {
  const { t } = useTranslation();
  const search = useAgentMessageSearch(input);
  const showHost = useHosts().length > 1;
  const results = useMemo(
    () =>
      search.hits.map<CommandCenterMessageResult>((hit) => ({
        kind: "message",
        id: `message:${hit.serverId}:${hit.agentId}:${hit.epoch}:${hit.seq}`,
        serverId: hit.serverId,
        agentId: hit.agentId,
        provider: hit.provider,
        role: hit.role,
        title: hit.preview,
        matches: hit.matches,
        subtitle: joinSubtitleParts([
          resolveAgentLabel(hit.agentTitle) ?? t("agentList.fallbackTitle"),
          hit.projectName,
          showHost ? hit.serverLabel : null,
        ]),
        activityAt: new Date(hit.timestamp),
        archived: hit.archived,
        run: createMessageResultAction(hit),
      })),
    [search.hits, showHost, t],
  );
  const notice = useMemo(() => {
    const notices: string[] = [];
    if (search.unsupportedHosts.length > 0) {
      notices.push(
        t("shell.commandCenter.messageSearchUnsupported", {
          hosts: search.unsupportedHosts.join(", "),
        }),
      );
    }
    if (search.indexing > 0) {
      notices.push(t("shell.commandCenter.messageSearchIndexing", { sessions: search.indexing }));
    }
    if (search.unavailable > 0) {
      notices.push(
        t("shell.commandCenter.messageSearchUnavailable", { sessions: search.unavailable }),
      );
    }
    if (search.failedHosts.length > 0) {
      notices.push(
        t("shell.commandCenter.messageSearchHostFailed", { hosts: search.failedHosts.join(", ") }),
      );
    }
    return notices.length > 0 ? notices.join(" ") : null;
  }, [search.failedHosts, search.indexing, search.unavailable, search.unsupportedHosts, t]);
  return {
    results,
    limited: search.limited,
    loading: search.loading,
    inconclusive: input.enabled && (search.indexing > 0 || search.unsearchable),
    error: search.error,
    notice: input.enabled ? notice : null,
  };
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
  activeId: string | null;
  pointerHoverEnabled: boolean;
  rows: readonly CommandCenterListRow[];
  offsets: readonly number[];
  /** A host search for the current view is in flight (files or messages). */
  searchLoading: boolean;
  searchError: string | null;
  /** Shown above the list in Messages: hosts whose messages are missing from the results. */
  messageSearchNotice: string | null;
  /** Hosts are still importing older sessions, or none could be searched, so an empty list is
   * not "no matches". */
  messageSearchInconclusive: boolean;
  close(): void;
  requestClose(): void;
  select(result: CommandCenterResult): void;
  key(event: { key: string; shiftKey?: boolean }): boolean;
}

function useCommandCenterState(
  listMetrics: CommandCenterListMetrics,
  interaction: CommandCenterInteraction,
  getInputHandle: () => EditingTextInputHandle | null,
): CommandCenterState {
  const actionRegistry = useActionRegistry();
  const { t } = useTranslation();
  const open = useKeyboardShortcutsStore((state) => state.commandCenterOpen);
  const requestedTab = useKeyboardShortcutsStore((state) => state.commandCenterTab);
  const requestedSublist = useKeyboardShortcutsStore((state) => state.commandCenterSublist);
  const setOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const setTab = useKeyboardShortcutsStore((state) => state.setCommandCenterTab);
  const setSublist = useKeyboardShortcutsStore((state) => state.setCommandCenterSublist);
  const snapshot = useCommandCenterContributions();
  const previousOpenRef = useRef(open);
  const { query, activeId, pointerHoverEnabled } = useSyncExternalStore(
    interaction.subscribe,
    interaction.getSnapshot,
  );
  const activeWorkspace = useActiveWorkspaceSelection();
  const hasWorkspace = activeWorkspace !== null;
  const tabs = availableCommandCenterTabs();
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
  const listsMessages = !activeSublist && tab === "messages";
  const isFileSublist = activeSublist?.kind === "workspace-files";
  const messageSearch = useCommandCenterMessages({ enabled: open && listsMessages, query });
  const archivedSearch = useArchivedWorkspaceSearch(query, {
    enabled: open && listsWorkspaces,
  });
  const workspaceRows = useWorkspaceRows(open, archivedSearch.workspaces);
  const [rankWorkspaces] = useState(createWorkspaceRanker);
  const currentWorkspaceId = activeWorkspace
    ? `workspace:${activeWorkspace.serverId}:${activeWorkspace.workspaceId}`
    : null;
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
  const sections = useMemo(
    () =>
      open
        ? buildCommandCenterSections({
            tab,
            sublist: activeSublist,
            query,
            rankWorkspaces,
            workspaces: workspaceRows.active,
            archivedWorkspaces: workspaceRows.archived,
            archivedMatchedByHost: archivedSearch.matchedByHost,
            showBackground,
            currentWorkspaceId,
            contributions: snapshot.contributions,
            files,
            messages: messageSearch.results,
            messagesLimited: messageSearch.limited,
            titles: {
              recentWorkspaces: t("shell.commandCenter.recentWorkspaces"),
              workspaces: t("shell.commandCenter.workspaces"),
              files: t("shell.commandCenter.files"),
              limitedMessages: t("shell.commandCenter.newestMessageMatches", {
                limit: MESSAGE_SEARCH_LIMIT,
              }),
            },
          })
        : [],
    [
      activeSublist,
      archivedSearch.matchedByHost,
      currentWorkspaceId,
      files,
      messageSearch.limited,
      messageSearch.results,
      open,
      query,
      rankWorkspaces,
      showBackground,
      snapshot.contributions,
      t,
      tab,
      workspaceRows,
    ],
  );
  const projection = useMemo(
    () => projectCommandCenterRows(sections, listMetrics),
    [listMetrics, sections],
  );
  const clearQueryAndFocus = useCallback(() => {
    interaction.setQuery("");
    const input = getInputHandle();
    input?.replaceText("");
    input?.focus();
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
      if (result.kind === "contribution" && result.contribution.sublist) {
        enterSublist(result.contribution.sublist.id);
        return;
      }
      setOpen(false);
      void result.run?.();
    },
    [enterSublist, setOpen],
  );
  const loading =
    fileSearchLoading ||
    messageSearch.loading ||
    (listsWorkspaces && (archivedSearch.pending || workspaceRows.loading));
  const scopeKey = activeSublist ? `sublist:${activeSublist.id}` : `tab:${tab}`;
  useLayoutEffect(() => {
    interaction.update({
      open,
      scopeKey,
      // Host searches keep the previous query's rows while the next query's load.
      deferSelectionWhileLoading: isFileSublist || listsMessages,
      followWhileLoading: listsWorkspaces && workspaceRows.loading,
      query,
      projection,
      loading,
      onConfirm: select,
    });
  }, [
    interaction,
    open,
    scopeKey,
    isFileSublist,
    listsMessages,
    listsWorkspaces,
    workspaceRows.loading,
    query,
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

  const selectTab = useCallback(
    (next: CommandCenterTab) => {
      setTab(next);
      // A tab click must not take typing away from the search field.
      getInputHandle()?.focus();
    },
    [getInputHandle, setTab],
  );
  const key = useCallback(
    (event: { key: string; shiftKey?: boolean }): boolean => {
      if (!open) return false;
      const pressed = event.key;
      if (pressed === "Escape") {
        requestClose();
        return true;
      }
      if (pressed === "Tab") {
        if (activeSublist) return false;
        setTab(rotateCommandCenterTab(tab, event.shiftKey ? "previous" : "next", tabs));
        return true;
      }
      if (pressed === "Backspace" && !query) {
        if (activeSublist) {
          exitSublist();
          return true;
        }
        if (tab !== "all") {
          setTab("all");
          return true;
        }
      }
      if (pressed === "Enter") {
        return interaction.confirm(select);
      }
      if (pressed !== "ArrowDown" && pressed !== "ArrowUp") return false;
      return interaction.move(pressed === "ArrowDown" ? "next" : "previous");
    },
    [activeSublist, exitSublist, open, query, requestClose, tab, tabs, select, setTab, interaction],
  );

  useEffect(() => {
    const wasOpen = previousOpenRef.current;
    previousOpenRef.current = open;
    if (open) {
      const timer = setTimeout(() => getInputHandle()?.focus(), 0);
      return () => clearTimeout(timer);
    }
    if (!wasOpen) return;
    const element = takeCommandCenterFocusRestoreElement();
    if (!element) return;
    const cancel = focusWithRetries({
      focus: () => element.focus(),
      isFocused: () => typeof document !== "undefined" && document.activeElement === element,
      onTimeout: () => actionRegistry.dispatch("paseo/message-input.focus"),
    });
    return cancel;
  }, [actionRegistry, getInputHandle, open]);

  return {
    open,
    activeSublist,
    exitSublist,
    tabs,
    tab,
    selectTab,
    query,
    setQuery: interaction.setQuery,
    activeId,
    pointerHoverEnabled,
    rows: projection.rows,
    offsets: projection.offsets,
    searchLoading: fileSearchLoading || messageSearch.loading,
    searchError: fileSearchError ?? messageSearch.error,
    messageSearchNotice: messageSearch.notice,
    messageSearchInconclusive: messageSearch.inconclusive,
    close,
    requestClose,
    select,
    key,
  };
}

interface ResultRowProps {
  result: CommandCenterResult;
  height: number;
  query: string;
  active: boolean;
  pointerHoverEnabled: boolean;
  onSelect(result: CommandCenterResult): void;
}

export const CommandCenterResultRow = memo(function ResultRow({
  result,
  height,
  query,
  active,
  pointerHoverEnabled,
  onSelect,
}: ResultRowProps) {
  recordRenderProfileReasons(`CommandCenterResultRow:${result.id}`, ["render"]);
  const press = useCallback(() => onSelect(result), [onSelect, result]);
  const presentation = result.kind === "contribution" ? result.contribution.presentation : null;
  const choice = presentation?.kind === "choice" ? presentation : null;
  const accessibilityLabel =
    result.kind === "file" || result.kind === "message"
      ? [result.title, result.subtitle].filter(Boolean).join(" ")
      : choice?.path.join(" › ");
  const accessibilityState = useMemo(
    () => (isNative && choice ? { selected: choice.selected } : undefined),
    [choice],
  );
  const style = useCallback(
    ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => {
      const showHover = pointerHoverEnabled && Boolean(hovered);
      let stateStyle = null;
      if (active || pressed) {
        stateStyle = styles.activeRow;
      } else if (showHover) {
        stateStyle = styles.hoveredRow;
      }
      return [styles.row, { height }, stateStyle];
    },
    [active, height, pointerHoverEnabled],
  );
  return (
    <Pressable
      style={style}
      onPress={press}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={accessibilityState}
      aria-pressed={isWeb ? choice?.selected : undefined}
      tabIndex={isWeb ? -1 : undefined}
      testID={resultRowTestId(result)}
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
        return <ResultContent result={result} query={query} backdrop={backdrop} />;
      }}
    </Pressable>
  );
});

function resultRowTestId(result: CommandCenterResult): string | undefined {
  if (result.kind === "file") return `command-center-file-row-${result.filePath}`;
  if (result.kind === "message") return `command-center-message-row-${result.agentId}`;
  return result.kind === "contribution" ? result.contribution.presentation.testId : undefined;
}

/**
 * Text with the query's terms marked. Marks use the same matcher options the rows were ranked
 * with, so a mark always points at something that made the row match.
 */
function QueryHighlightedText({
  query,
  text,
  ...props
}: { query: string } & Omit<HighlightedTextProps, "ranges">) {
  const ranges = useMemo(() => findHighlightRanges(query, text), [query, text]);
  return <HighlightedText text={text} ranges={ranges} {...props} />;
}

/**
 * The subtitle line of a workspace or agent row. The timestamp is its own text so a long branch
 * truncates without pushing the time out of view, and so the time is never part of what the
 * query matches against. It keeps itself current while the command center stays open.
 */
function SubtitleWithTimestamp({
  query,
  subtitle,
  activityAt,
  testID,
}: {
  query: string;
  subtitle: string;
  activityAt: Date | null;
  testID: string;
}) {
  const timeAgo = useTimeAgo(activityAt);
  return (
    <View style={styles.subtitleLine}>
      <QueryHighlightedText
        query={query}
        text={subtitle}
        style={[styles.subtitle, styles.subtitleText]}
        numberOfLines={1}
        testID={testID}
      />
      {timeAgo ? (
        <Text style={styles.subtitle} numberOfLines={1} testID="command-center-result-timestamp">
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
  query,
}: {
  agent: CommandCenterWorkspaceAgent;
  serverId: string;
  query: string;
}) {
  const ProviderIcon = useProviderIcon(agent.provider, serverId);
  const Icon = useMemo(() => withUnistyles(ProviderIcon, providerIconMapping), [ProviderIcon]);
  return (
    <View style={styles.agentLine} testID="command-center-workspace-agent">
      <View style={styles.agentLineIcon}>
        <Icon size={12} />
      </View>
      <QueryHighlightedText
        query={query}
        text={agent.title}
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

function FileResultContent({ result, query }: { result: CommandCenterFileResult; query: string }) {
  return (
    <View style={styles.rowContent}>
      <View style={[styles.rowMain, styles.rowMainSingleLine]}>
        <View style={styles.iconSlot} testID="command-center-file-icon">
          <MaterialFileIcon fileName={result.title} size={16} />
        </View>
        <Text style={styles.fileLine} numberOfLines={1} testID="command-center-file-line">
          <QueryHighlightedText
            query={query}
            text={result.title}
            style={styles.fileName}
            testID="command-center-file-name"
          />
          {result.subtitle ? (
            <Text style={styles.filePath} testID="command-center-file-path">
              {" "}
              <QueryHighlightedText query={query} text={result.subtitle} />
            </Text>
          ) : null}
        </Text>
      </View>
    </View>
  );
}

function WorkspaceResultContent({
  result,
  query,
  backdrop,
}: {
  result: CommandCenterWorkspaceResult;
  query: string;
  backdrop: SurfaceBackdrop;
}) {
  const key = result.id.slice("workspace:".length);
  return (
    <View style={styles.rowContent} testID={`command-center-workspace-${key}`}>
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
            query={query}
            text={result.title}
            style={styles.title}
            numberOfLines={1}
          />
          <SubtitleWithTimestamp
            query={query}
            subtitle={result.subtitle}
            activityAt={result.activityAt}
            testID="command-center-workspace-subtitle"
          />
          {result.matchedAgent ? (
            <MatchedAgentLine
              agent={result.matchedAgent}
              serverId={result.serverId}
              query={query}
            />
          ) : null}
        </View>
      </View>
      {result.archived ? <ArchivedBadge /> : null}
    </View>
  );
}

function ActionResultContent({
  result,
  query,
}: {
  result: Extract<CommandCenterResult, { kind: "contribution" }>;
  query: string;
}) {
  const shortcutsAvailable = useHardwareKeyboardPresent();
  const presentation = result.contribution.presentation;
  if (presentation.kind !== "action") return null;
  const Icon = presentation.icon;
  const hasSublist = Boolean(result.contribution.sublist);
  const hasSubtitle = Boolean(presentation.subtitle);
  const hasShortcut = Boolean(shortcutsAvailable && presentation.shortcutKeys);
  const hasTrailing = Boolean(presentation.value || hasShortcut);
  const titleStyle = hasSubtitle ? styles.title : styles.titleSingleLine;
  return (
    <View style={styles.rowContent}>
      <View
        style={[styles.rowMain, hasSubtitle ? styles.rowMainMultiLine : styles.rowMainSingleLine]}
      >
        {Icon ? (
          <View style={[styles.iconSlot, hasSubtitle ? styles.iconSlotMultiLine : null]}>
            <Icon size={16} />
          </View>
        ) : null}
        <View style={styles.textContent}>
          {hasSublist ? (
            <View style={styles.titleRow}>
              <QueryHighlightedText
                query={query}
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
            <QueryHighlightedText
              query={query}
              text={presentation.title}
              style={titleStyle}
              numberOfLines={1}
            />
          )}
          {presentation.subtitle ? (
            <QueryHighlightedText
              query={query}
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
  query,
}: {
  result: Extract<CommandCenterResult, { kind: "contribution" }>;
  query: string;
}) {
  const presentation = result.contribution.presentation;
  if (presentation.kind !== "choice") return null;
  const Icon = presentation.icon;
  return (
    <View style={styles.rowContent}>
      <View style={[styles.rowMain, styles.rowMainSingleLine]}>
        {Icon ? (
          <View style={styles.iconSlot}>
            <Icon size={16} />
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
                query={query}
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
      {presentation.selected ? (
        <View style={styles.iconSlot}>
          <ThemedCheck size={16} strokeWidth={2.2} />
        </View>
      ) : null}
    </View>
  );
}

function ResultContent({
  result,
  query,
  backdrop,
}: {
  result: CommandCenterResult;
  query: string;
  backdrop: SurfaceBackdrop;
}) {
  if (result.kind === "file") {
    return <FileResultContent result={result} query={query} />;
  }
  if (result.kind === "message") {
    return <MessageResultContent result={result} />;
  }
  if (result.kind === "workspace") {
    return <WorkspaceResultContent result={result} query={query} backdrop={backdrop} />;
  }
  if (result.contribution.presentation.kind === "action") {
    return <ActionResultContent result={result} query={query} />;
  }
  return <ChoiceResultContent result={result} query={query} />;
}

/** A user message leads with a person; an agent message leads with its provider's icon. */
function MessageResultIcon({ result }: { result: CommandCenterMessageResult }) {
  const ProviderIcon = useProviderIcon(result.provider, result.serverId);
  const Icon = useMemo(() => withUnistyles(ProviderIcon, providerIconMapping), [ProviderIcon]);
  return result.role === "user" ? <ThemedUserRound size={16} /> : <Icon size={16} />;
}

/**
 * The matched text first, marked where the host found the query, then the session it belongs
 * to. The marks come from the host's matcher, the one chat find lands with.
 */
function MessageResultContent({ result }: { result: CommandCenterMessageResult }) {
  return (
    <View style={styles.rowContent}>
      <View style={[styles.rowMain, styles.rowMainMultiLine]}>
        <View
          style={[styles.iconSlot, styles.iconSlotMultiLine]}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <MessageResultIcon result={result} />
        </View>
        <View style={styles.textContent}>
          <HighlightedText
            text={result.title}
            ranges={result.matches}
            style={styles.title}
            numberOfLines={1}
            testID="command-center-message-preview"
          />
          <SubtitleWithTimestamp
            query=""
            subtitle={result.subtitle}
            activityAt={result.activityAt}
            testID="command-center-message-subtitle"
          />
        </View>
      </View>
      {result.archived ? <ArchivedBadge /> : null}
    </View>
  );
}

function SectionRow({ row }: { row: Extract<CommandCenterListRow, { kind: "section" }> }) {
  const style = useMemo(() => [styles.section, { height: row.height }], [row.height]);
  return (
    <View style={style}>
      {row.divider ? <View style={styles.sectionDivider} /> : null}
      {row.title ? <Text style={styles.sectionLabel}>{row.title}</Text> : null}
    </View>
  );
}

// Escape arrives without asking; it is registered for `agent.interrupt` anyway.
// Backspace stays off deliberately — on web it returns a tab to All when the field is empty,
// but a registered command would stop the search field deleting text.

const ROOT_OVERLAY_KEYS = ["Escape", "Enter", "ArrowUp", "ArrowDown", "Tab"] as const;
const SUBLIST_OVERLAY_KEYS = ["Escape", "Enter", "ArrowUp", "ArrowDown"] as const;

const TAB_PLACEHOLDER_KEYS = {
  all: "shell.commandCenter.placeholder",
  workspaces: "shell.commandCenter.workspacePlaceholder",
  messages: "shell.commandCenter.messagePlaceholder",
  actions: "shell.commandCenter.actionPlaceholder",
} as const satisfies Record<CommandCenterTab, string>;

export function CommandCenter() {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const listRef = useRef<FlatList<CommandCenterListRow>>(null);
  const bottomSheetListRef = useRef<BottomSheetFlatListMethods>(null);
  const inputRef = useRef<EditingTextInputHandle>(null);
  const bottomSheetInputRef = useRef<EditingTextInputHandle>(null);
  const showBottomSheet = isCompact && usesCompactBottomSheet;
  const getInputHandle = useCallback(
    () => (showBottomSheet ? bottomSheetInputRef.current : inputRef.current),
    [showBottomSheet],
  );
  const [interaction] = useState(() =>
    createCommandCenterInteraction((offset) => {
      const list = listRef.current ?? bottomSheetListRef.current;
      list?.scrollToOffset({ offset, animated: false });
    }),
  );
  const state = useCommandCenterState(
    isCompact ? COMMAND_CENTER_LIST_METRICS.compact : COMMAND_CENTER_LIST_METRICS.desktop,
    interaction,
    getInputHandle,
  );
  const modalLayer = useGlobalOverlayLayer("modal", state.open);
  const { sheetRef, handleSheetChange, handleSheetDismiss } = useIsolatedBottomSheetVisibility({
    visible: state.open,
    isEnabled: showBottomSheet,
    onClose: state.close,
  });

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
  useEffect(() => {
    if (!showBottomSheet || !state.open) return;
    const timer = setTimeout(() => bottomSheetInputRef.current?.focus(), 300);
    return () => clearTimeout(timer);
  }, [showBottomSheet, state.open]);

  const renderItem = useCallback(
    ({ item }: ListRenderItemInfo<CommandCenterListRow>) =>
      item.kind === "section" ? (
        <SectionRow row={item} />
      ) : (
        <CommandCenterResultRow
          result={item.result}
          height={item.height}
          query={state.query}
          active={item.result.id === state.activeId}
          pointerHoverEnabled={state.pointerHoverEnabled}
          onSelect={state.select}
        />
      ),
    [state.activeId, state.pointerHoverEnabled, state.query, state.select],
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
  const listsMessages = !state.activeSublist && state.tab === "messages";
  const empty = useMemo(() => {
    if (state.searchError || state.searchLoading || state.messageSearchInconclusive) return null;
    if (listsMessages && !state.query.trim()) {
      return (
        <Text style={styles.emptyText} testID="command-center-messages-hint">
          {t("shell.commandCenter.messagesHint")}
        </Text>
      );
    }
    return <Text style={styles.emptyText}>{t("shell.commandCenter.noMatches")}</Text>;
  }, [
    listsMessages,
    state.messageSearchInconclusive,
    state.query,
    state.searchError,
    state.searchLoading,
    t,
  ]);
  const searchError = useMemo(
    () =>
      state.searchError ? (
        <Text
          accessibilityLiveRegion="polite"
          style={styles.errorText}
          testID="command-center-file-search-error"
        >
          {t("common.errors.error")}: {state.searchError}
        </Text>
      ) : null,
    [state.searchError, t],
  );
  const messageSearchNotice = state.messageSearchNotice ? (
    <Text
      accessibilityLiveRegion="polite"
      style={styles.noticeText}
      testID="command-center-message-search-notice"
    >
      {state.messageSearchNotice}
    </Text>
  ) : null;
  const searchingLabel = t(
    listsMessages ? "shell.commandCenter.searchingMessages" : "shell.commandCenter.searchingFiles",
  );
  const commonListProps = {
    data: state.rows,
    renderItem,
    keyExtractor,
    getItemLayout,
    ListEmptyComponent: empty,
    style: styles.results,
    testID: "command-center-results",
    keyboardShouldPersistTaps: KEYBOARD_SHOULD_PERSIST_TAPS,
    showsVerticalScrollIndicator: false,
    initialNumToRender: 12,
    maxToRenderPerBatch: 10,
    windowSize: 5,
    onLayout: handleListLayout,
    onScroll: handleListScroll,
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
  const scopeBar = state.activeSublist ? (
    <View style={styles.sublistBar} testID="command-center-sublist-header">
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
    </View>
  ) : (
    <CommandCenterTabPills options={tabOptions} value={state.tab} onValueChange={state.selectTab} />
  );
  const placeholder = state.activeSublist?.placeholder ?? t(TAB_PLACEHOLDER_KEYS[state.tab]);

  if (showBottomSheet) {
    return (
      <IsolatedBottomSheetModal
        ref={sheetRef}
        contextBridge={null}
        snapPoints={COMMAND_CENTER_SNAP_POINTS}
        index={0}
        enableDynamicSizing={false}
        onChange={handleSheetChange}
        onDismiss={handleSheetDismiss}
        backdropOpacity={0.45}
        enablePanDownToClose
        backgroundStyle={styles.sheetBackground}
        handleIndicatorStyle={styles.sheetHandle}
        keyboardBehavior="extend"
        keyboardBlurBehavior="restore"
        accessible={false}
      >
        <OverlayLayerProvider layer={modalLayer}>
          <ActionScope activation={overlayHandle.actionScope}>
            <CommandCenterSearchHeader
              inputRef={bottomSheetInputRef}
              variant="bottom-sheet"
              query={state.query}
              onChangeQuery={state.setQuery}
              onSubmit={submit}
              placeholder={placeholder}
              loading={state.searchLoading}
              loadingLabel={searchingLabel}
            />
            <View style={styles.tabBar}>{scopeBar}</View>
            {searchError}
            {messageSearchNotice}
            <BottomSheetFlatList ref={bottomSheetListRef} {...commonListProps} />
          </ActionScope>
        </OverlayLayerProvider>
      </IsolatedBottomSheetModal>
    );
  }
  if (!state.open) return null;
  return (
    <OverlayLayerProvider layer={modalLayer}>
      {/* On web, useOverlayRegistration owns Escape on keydown; React Native Web's Modal listens
          for Escape on keyup and would close right after a sub-list pops back to root. */}
      <Modal
        visible
        transparent
        animationType="fade"
        onRequestClose={isNative ? state.requestClose : undefined}
      >
        <ActionScope activation={overlayHandle.actionScope}>
          <View style={styles.overlay}>
            <Pressable style={styles.backdrop} onPress={state.close} />
            <View
              ref={overlayHandle.ref}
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
                loading={state.searchLoading}
                loadingLabel={searchingLabel}
              />
              <View style={styles.tabBar}>{scopeBar}</View>
              {searchError}
              {messageSearchNotice}
              <FlatList ref={listRef} {...commonListProps} />
            </View>
          </View>
        </ActionScope>
      </Modal>
    </OverlayLayerProvider>
  );
}

function CommandCenterTabPills({
  options,
  value,
  onValueChange,
}: {
  options: SegmentedControlOption<CommandCenterTab>[];
  value: CommandCenterTab;
  onValueChange(tab: CommandCenterTab): void;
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
        onOptionLayout={handlePillLayout}
        style={styles.tabList}
      />
    </ScrollView>
  );
}

function CommandCenterSearchHeader({
  inputRef,
  variant,
  query,
  onChangeQuery,
  onSubmit,
  placeholder,
  loading,
  loadingLabel,
}: {
  inputRef: React.RefObject<EditingTextInputHandle | null>;
  variant?: "bottom-sheet";
  query: string;
  onChangeQuery: (query: string) => void;
  onSubmit?: () => void;
  placeholder: string;
  loading: boolean;
  loadingLabel: string;
}) {
  return (
    <View style={styles.header} testID="command-center-header">
      <View style={styles.searchRow}>
        <TextInput
          testID="command-center-input"
          ref={inputRef}
          initialValue={query}
          variant={variant}
          onChangeText={onChangeQuery}
          onSubmitEditing={onSubmit}
          placeholder={placeholder}
          style={[styles.input, styles.growingInput]}
          autoCapitalize="none"
          autoCorrect={false}
          autoFocus
        />
        <FileSearchLoadingIndicator loading={loading} label={loadingLabel} />
      </View>
    </View>
  );
}

function FileSearchLoadingIndicator({ loading, label }: { loading: boolean; label: string }) {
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
    paddingHorizontal: theme.spacing[4],
  },
  // Overhang into the bar's padding so the back arrow's ink lands on the content rail.
  sublistBackButton: {
    marginLeft: -(theme.spacing[3] + theme.borderWidth[1]),
  },
  sublistTitle: {
    color: theme.colors.foreground,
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
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.sectionLabel,
    color: theme.colors.foregroundMuted,
  },
  sectionDivider: {
    height: 1,
    marginVertical: COMMAND_CENTER_SECTION_GAP,
    backgroundColor: theme.colors.border,
  },
  row: { paddingHorizontal: theme.spacing[4], justifyContent: "center" },
  hoveredRow: { backgroundColor: theme.colors.surfaceHover },
  activeRow: { backgroundColor: theme.colors.surfaceSelected },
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
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.title,
    flexShrink: 1,
    minWidth: 0,
  },
  titleSingleLine: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.singleLine,
    flexShrink: 1,
    minWidth: 0,
  },
  fileLine: {
    flex: 1,
    minWidth: 0,
    fontSize: theme.fontSize.base,
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.singleLine,
  },
  fileName: { color: theme.colors.foreground },
  filePath: { color: theme.colors.foregroundMuted },
  subtitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.subtitle,
  },
  subtitleLine: { flexDirection: "row", minWidth: 0 },
  subtitleText: { flexShrink: 1, minWidth: 0 },
  agentLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    minWidth: 0,
    height: COMMAND_CENTER_LINE_HEIGHT.agent,
  },
  agentLineIcon: { width: 12, alignItems: "center", justifyContent: "center" },
  iconSlot: {
    width: 16,
    height: COMMAND_CENTER_LINE_HEIGHT.singleLine,
    alignItems: "center",
    justifyContent: "center",
  },
  iconSlotMultiLine: {
    height: COMMAND_CENTER_LINE_HEIGHT.title,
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
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.singleLine,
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
    lineHeight: COMMAND_CENTER_LINE_HEIGHT.singleLine,
    flexShrink: 0,
  },
  emptyText: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[6],
    textAlign: "center",
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  noticeText: {
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[2],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  errorText: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.base,
  },
  sheetBackground: { backgroundColor: theme.colors.surface0 },
  sheetHandle: { backgroundColor: theme.colors.palette.zinc[600] },
}));
