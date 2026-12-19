import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "./adaptive-workspace-chrome";
import { planTimelineTailFetch } from "@/timeline/timeline-sync-plan";
import { useHostFeature } from "@/runtime/host-features";
import {
  AssistantFileLinkResolverProvider,
  createInlinePathOpener,
  type AssistantFileLinkResolverProviderProps,
  type InlinePathTarget,
} from "@/assistant-file-links";
import { openWorkspaceExplorerDirectory } from "@/file-explorer/workspace-tree";
import { useWorkspaceFileActions } from "@/workspace/file-actions";
import { ExplorerSidebarDock } from "@/screens/workspace/explorer-sidebar";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { ExplorerFrame } from "./explorer-sidebar/frame";
import { WorkspaceTabDragScope } from "@/components/workspace-tab-drag-scope";
import {
  WorkspaceComposerEditingSessionsProvider,
  useComposerTabFullscreen,
} from "@/composer/editing-session";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import invariant from "tiny-invariant";
import { resolveWorkspaceLayoutMode } from "@/shell-layout/layout-mode";
import {
  useCenterChromeLayout,
  useLeadingRegionLayout,
  useTrailingRegionLayout,
} from "@/shell-layout/provider";
import { supportsStreamTopOverlay } from "@/agent-stream/top-overlay";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import {
  FloatingPanelPortalHost,
  FloatingPanelPortalHostNameProvider,
} from "@/components/ui/floating-panel-portal";
import { SplitContainer } from "@/components/split-container";
import { RetainedPanel } from "@/components/retained-panel";
import { useToast } from "@/contexts/toast-context";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { usePanelStore } from "@/stores/panel-store";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import {
  openPreferredWorkspacePreview,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import { traceInstant } from "@/performance/native-trace";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  findPaneById,
  FOCUSED_PANE_PLACEMENT,
  paneLocalPlacement,
  selectExplorerSidebarPaneId,
  selectFocusedPaneId,
  type WorkspaceLayout,
  type SheetTab,
  useWorkspaceLayoutStore,
  useWorkspaceLayoutStoreHydrated,
} from "@/stores/workspace-layout-store";
import { useWorkspaceGate, WorkspaceGate } from "@/screens/workspace/gate";
import { WorkspaceSync } from "@/screens/workspace/sync";
import { WorkspaceDialogs } from "@/screens/workspace/workspace-dialogs";
import {
  deriveWorkspaceHeaderFields,
  WorkspaceCompactHeader,
  WorkspaceHeader,
} from "@/screens/workspace/header";
import {
  getWorkspaceDirectory,
  getWorkspaceScripts,
  isWorkspaceDirectoryMissing,
  useAgentsHydratedForTabs,
  useWorkspaceAgentVisibility,
  useWorkspaceLayoutTabs,
} from "@/screens/workspace/workspace-selectors";
import type { WorkspaceTab } from "@/workspace-tabs/model";
import { useSettings } from "@/hooks/use-settings";
import { normalizeWorkspaceTabTarget, workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import { shouldShowWorkspaceSetup } from "@/stores/workspace-setup-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  WorkspaceDesktopTabsRow,
  useWorkspaceNewTabKeyboardAction,
  type WorkspaceDesktopTabRowItem,
} from "@/screens/workspace/workspace-desktop-tabs-row";
import {
  SwitchDestinationProvider,
  useScopedSwitchDestination,
  useSwitchDestinationReport,
  useWorkspaceSwitchDestination,
  type FirstContent,
  type SwitchDestination,
} from "@/mobile-panels/switch-cover";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useWorkspaceExplorerControls } from "@/screens/workspace/workspace-explorer-toggle";
import { WorkspaceLoading } from "@/screens/workspace/workspace-route-state-views";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import {
  buildWorkspacePaneContentModel,
  WorkspacePaneContent,
  type WorkspacePaneContentModel,
} from "@/screens/workspace/workspace-pane-content";
import { useMountedTabs } from "@/screens/workspace/use-mounted-tabs";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { SheetTabs } from "@/screens/workspace/sheet-tabs";
import type { PaneHost } from "@/panels/panel-manifest";
import { WorkspaceActions } from "@/workspace/actions";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { useClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import { useModifiedPanelTabIds } from "@/panels/panel-instance-attributes";
import { useRegisterAppShellToastChrome } from "@/components/toast-host";
import { BAR_HEIGHT, supportsDesktopPaneSplits, useIsCompactFormFactor } from "@/constants/layout";
import { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import {
  type OpenFileDisposition,
  type WorkspaceFileLocation,
  type WorkspaceFileOpenRequest,
} from "@/workspace/file-open";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceCheckoutStatus } from "@/screens/workspace/use-workspace-checkout-status";
import { useWorkspacePullRequestDiscovery } from "@/panels/pull-request/discovery";

const NO_SHEETS: readonly SheetTab[] = [];
const WORKSPACE_FLOATING_PANEL_PORTAL_HOST_PREFIX = "workspace-floating-panels";

export interface WorkspaceScreenProps {
  workspace: WorkspaceRef;
  model: WorkspaceScreenModel;
  isFocused: boolean;
}

const SWITCH_NON_CHAT_USABLE: FirstContent = { kind: "usable", view: "other" };
const SWITCH_ERROR_USABLE: FirstContent = { kind: "usable", view: "error" };
const SWITCH_EMPTY_USABLE: FirstContent = { kind: "usable", view: "empty" };

function resolveWorkspaceContentFallbackSwitchReport(input: {
  hasGate: boolean;
  isMissingWorkspaceDirectory: boolean;
  hasActiveTab: boolean;
  hasHydratedLayout: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
}): FirstContent | null {
  if (input.hasGate) return null;
  if (input.isMissingWorkspaceDirectory) return SWITCH_ERROR_USABLE;
  if (
    !input.hasActiveTab &&
    input.hasHydratedLayout &&
    input.hasHydratedAgents &&
    input.hasLoadedTerminals
  ) {
    return SWITCH_EMPTY_USABLE;
  }
  return null;
}

function useWorkspaceSwitchContentScopes(input: {
  workspaceSwitchDestination: SwitchDestination | null;
  hasGate: boolean;
  isMissingWorkspaceDirectory: boolean;
  activeTabDescriptor: WorkspaceTabDescriptor | null;
  hasHydratedLayout: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
}) {
  const contentSwitchDestination = input.hasGate ? null : input.workspaceSwitchDestination;
  const activeTabSwitchScopeKey = input.activeTabDescriptor
    ? `${input.activeTabDescriptor.tabId}:${JSON.stringify(input.activeTabDescriptor.target)}`
    : null;
  const scopedActiveTabSwitchDestination = useScopedSwitchDestination(
    contentSwitchDestination,
    activeTabSwitchScopeKey,
  );
  const contentFallbackSwitchReport = resolveWorkspaceContentFallbackSwitchReport({
    hasGate: input.hasGate,
    isMissingWorkspaceDirectory: input.isMissingWorkspaceDirectory,
    hasActiveTab: input.activeTabDescriptor !== null,
    hasHydratedLayout: input.hasHydratedLayout,
    hasHydratedAgents: input.hasHydratedAgents,
    hasLoadedTerminals: input.hasLoadedTerminals,
  });
  useSwitchDestinationReport(contentSwitchDestination, contentFallbackSwitchReport);
  return { contentSwitchDestination, scopedActiveTabSwitchDestination };
}

interface MobileMountedTabSlotProps {
  tabDescriptor: WorkspaceTabDescriptor;
  isVisible: boolean;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  paneId: string | null;
  onFocusPane: (paneId: string) => void;
  buildPaneContentModel: (input: {
    paneId: string | null;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  switchDestination: SwitchDestination | null;
}

const MobileMountedTabSlot = memo(function MobileMountedTabSlot({
  tabDescriptor,
  isVisible,
  isWorkspaceFocused,
  isPaneFocused,
  paneId,
  onFocusPane,
  buildPaneContentModel,
  switchDestination,
}: MobileMountedTabSlotProps) {
  const isConversationTab =
    tabDescriptor.target.kind === "agent" || tabDescriptor.target.kind === "draft";
  useSwitchDestinationReport(
    isConversationTab ? null : switchDestination,
    isConversationTab ? null : SWITCH_NON_CHAT_USABLE,
  );
  const content = useMemo(
    () =>
      buildPaneContentModel({
        paneId,
        tab: tabDescriptor,
      }),
    [buildPaneContentModel, paneId, tabDescriptor],
  );
  const handleTouch = useCallback(() => {
    if (paneId) onFocusPane(paneId);
    return false;
  }, [onFocusPane, paneId]);

  return (
    <RenderProfile id={`MobileMountedTabSlot:${tabDescriptor.kind}:${tabDescriptor.tabId}`}>
      <RetainedPanel active={isVisible} style={styles.mobileMountedTabSlot}>
        <View style={styles.mobileMountedTabSlot} onStartShouldSetResponderCapture={handleTouch}>
          <SwitchDestinationProvider value={isConversationTab ? switchDestination : null}>
            <WorkspacePaneContent
              content={content}
              isWorkspaceFocused={isWorkspaceFocused}
              isPaneFocused={isPaneFocused}
            />
          </SwitchDestinationProvider>
        </View>
      </RetainedPanel>
    </RenderProfile>
  );
});

function useStableTabDescriptorMap(tabDescriptors: WorkspaceTabDescriptor[]) {
  const cacheRef = useRef(new Map<string, WorkspaceTabDescriptor>());
  const tabDescriptorMap = useMemo(() => {
    const next = new Map<string, WorkspaceTabDescriptor>();
    for (const tabDescriptor of tabDescriptors) {
      const cachedDescriptor = cacheRef.current.get(tabDescriptor.tabId);
      if (
        cachedDescriptor &&
        cachedDescriptor.key === tabDescriptor.key &&
        cachedDescriptor.kind === tabDescriptor.kind &&
        cachedDescriptor.state === tabDescriptor.state &&
        workspaceTabTargetsEqual(cachedDescriptor.target, tabDescriptor.target)
      ) {
        next.set(tabDescriptor.tabId, cachedDescriptor);
        continue;
      }
      next.set(tabDescriptor.tabId, tabDescriptor);
    }
    return next;
  }, [tabDescriptors]);
  useEffect(() => {
    cacheRef.current = tabDescriptorMap;
  }, [tabDescriptorMap]);

  return tabDescriptorMap;
}

export const WorkspaceScreen = memo(function WorkspaceScreen({
  workspace,
  model,
  isFocused,
}: WorkspaceScreenProps) {
  invariant(model.workspace === workspace, "WorkspaceScreen model must match workspace");
  // Every reader of the panel registry renders inside the workspace screen, so it registers the
  // panels before any of them renders. A reader importing the registration instead would import
  // every panel, and the panels render readers.
  ensurePanelsRegistered();
  useEffect(() => {
    traceInstant("paseo.workspace.mount", {
      serverId: workspace.serverId,
      workspaceId: workspace.workspaceId,
    });
    return () => {
      traceInstant("paseo.workspace.unmount", {
        serverId: workspace.serverId,
        workspaceId: workspace.workspaceId,
      });
    };
  }, [workspace]);
  return (
    <WorkspaceProvider workspace={workspace}>
      <WorkspaceScreenModelProvider model={model}>
        <WorkspaceScreenContent workspace={workspace} model={model} isFocused={isFocused} />
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
});

interface RenderWorkspaceContentInput {
  isMissingWorkspaceDirectory: boolean;
  activeTabDescriptor: WorkspaceTabDescriptor | null;
  hasHydratedWorkspaceLayoutStore: boolean;
  hasHydratedAgents: boolean;
  hasLoadedTerminals: boolean;
  mountedFocusedPaneTabIds: readonly string[];
  focusedPaneTabDescriptorMap: Map<string, WorkspaceTabDescriptor>;
  isRouteFocused: boolean;
  focusedPaneId: string | null;
  paneFocusSuspended: boolean;
  onFocusPane: (paneId: string) => void;
  buildMobilePaneContentModel: (input: {
    paneId: string | null;
    tab: WorkspaceTabDescriptor;
  }) => WorkspacePaneContentModel;
  contentSwitchDestination: SwitchDestination | null;
  activeTabSwitchDestination: SwitchDestination | null;
}

function renderWorkspaceContent(input: RenderWorkspaceContentInput): React.ReactNode {
  const {
    isMissingWorkspaceDirectory,
    activeTabDescriptor,
    hasHydratedWorkspaceLayoutStore,
    hasHydratedAgents,
    hasLoadedTerminals,
    mountedFocusedPaneTabIds,
    focusedPaneTabDescriptorMap,
    isRouteFocused,
    focusedPaneId,
    paneFocusSuspended,
    onFocusPane,
    buildMobilePaneContentModel,
    contentSwitchDestination,
    activeTabSwitchDestination,
  } = input;

  if (isMissingWorkspaceDirectory) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          Workspace directory is missing. Reload workspace data before opening tabs.
        </Text>
      </View>
    );
  }
  // The saved tabs come from local storage. Without them, the tabs wait on the host's agents
  // and terminals.
  if (!activeTabDescriptor && !hasHydratedWorkspaceLayoutStore) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="cache" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTabDescriptor && (!hasHydratedAgents || !hasLoadedTerminals)) {
    return (
      <SwitchDestinationProvider value={contentSwitchDestination}>
        <WorkspaceLoading waitingFor="workspace" />
      </SwitchDestinationProvider>
    );
  }
  if (!activeTabDescriptor) {
    return (
      <View style={styles.emptyState}>
        <Text style={styles.emptyStateText}>
          No tabs are available yet. Use New tab to create an agent or terminal.
        </Text>
      </View>
    );
  }
  return mountedFocusedPaneTabIds.map((tabId) => {
    const tabDescriptor = focusedPaneTabDescriptorMap.get(tabId);
    if (!tabDescriptor) {
      return null;
    }
    const isActiveTab = isRouteFocused && tabId === activeTabDescriptor.tabId;
    return (
      <MobileMountedTabSlot
        key={tabId}
        tabDescriptor={tabDescriptor}
        isVisible={isActiveTab}
        isWorkspaceFocused={isRouteFocused}
        isPaneFocused={!paneFocusSuspended && tabId === activeTabDescriptor.tabId}
        paneId={focusedPaneId}
        onFocusPane={onFocusPane}
        buildPaneContentModel={buildMobilePaneContentModel}
        switchDestination={isActiveTab ? activeTabSwitchDestination : null}
      />
    );
  });
}

function WorkspacePanelSurface({
  launcher,
  children,
  tabIds,
  workspaceKey,
}: {
  workspaceKey: string;
  launcher: NewTabLauncher;
  children: ReactNode;
  tabIds: readonly string[];
}) {
  const isCompact = useIsCompactFormFactor();
  return (
    <WorkspaceComposerEditingSessionsProvider workspaceKey={workspaceKey} tabIds={tabIds}>
      <NewTabLauncherProvider value={launcher}>
        <SheetHostScope enabled={!isCompact}>
          <View style={styles.threePaneRow}>{children}</View>
        </SheetHostScope>
      </NewTabLauncherProvider>
    </WorkspaceComposerEditingSessionsProvider>
  );
}

const WorkspaceToastChromeSlot = memo(function WorkspaceToastChromeSlot({
  active,
  focusMode,
}: {
  active: boolean;
  focusMode: boolean;
}) {
  const isMobile = useIsCompactFormFactor();
  const centerChrome = useCenterChromeLayout();
  const leading = useLeadingRegionLayout();
  const trailing = useTrailingRegionLayout();
  const desktopWithTabs = active && !isMobile && centerChrome.showsTabRail;
  const chrome = useMemo(
    () => ({
      topExtra: desktopWithTabs && !focusMode ? BAR_HEIGHT.pointer + 2 : 0,
      left: desktopWithTabs && leading.visible && leading.placement === "dock" ? leading.width : 0,
      right:
        desktopWithTabs && trailing.visible && trailing.placement === "dock" ? trailing.width : 0,
    }),
    [
      desktopWithTabs,
      focusMode,
      leading.placement,
      leading.visible,
      leading.width,
      trailing.placement,
      trailing.visible,
      trailing.width,
    ],
  );
  useRegisterAppShellToastChrome(desktopWithTabs, chrome);
  return null;
});

/**
 * The header floats over a conversation's timeline. A draft and the agent it creates share one
 * timeline, so their surfaces match and the timeline does not move when the tab retargets.
 */
function floatsHeaderOverContent(activeTab: WorkspaceTabDescriptor | null): boolean {
  return supportsStreamTopOverlay && (activeTab?.kind === "agent" || activeTab?.kind === "draft");
}

/** A fullscreen composer covers the compact header; the column lays out without it. */
function resolveCompactHeaderLayout(input: {
  header: ReactNode;
  activeTab: WorkspaceTabDescriptor | null;
  composerFullscreen: boolean;
}): { header: ReactNode; floating: boolean } {
  if (input.composerFullscreen) return { header: null, floating: false };
  return { header: input.header, floating: floatsHeaderOverContent(input.activeTab) };
}

function useLastMainPane(input: {
  workspaceKey: string;
  layout: WorkspaceLayout | null;
  explorerSidebarPaneId: string | null;
}) {
  const lastMainPaneRef = useRef<{ workspaceKey: string; paneId: string | null }>({
    workspaceKey: input.workspaceKey,
    paneId: null,
  });
  if (lastMainPaneRef.current.workspaceKey !== input.workspaceKey) {
    lastMainPaneRef.current = { workspaceKey: input.workspaceKey, paneId: null };
  }
  const focusedPaneId = input.layout?.focusedPaneId ?? null;
  if (focusedPaneId && focusedPaneId !== input.explorerSidebarPaneId) {
    lastMainPaneRef.current.paneId = focusedPaneId;
  }
  return lastMainPaneRef;
}

function resolveCenterColumnChromeState(input: {
  isMobile: boolean;
  rendersDesktopSplitContent: boolean;
  isExplorerSidebarShowing: boolean;
  desktopFocusModeEnabled: boolean;
  compactHeaderFloating: boolean;
}) {
  const corners =
    !input.isMobile && input.isExplorerSidebarShowing && !input.desktopFocusModeEnabled
      ? ("top-left" as const)
      : ("both" as const);
  const floating =
    input.isMobile && !input.rendersDesktopSplitContent && input.compactHeaderFloating;
  let headerMode: "none" | "compact" | "adaptive" = "adaptive";
  if (input.rendersDesktopSplitContent) {
    headerMode = "none";
  } else if (input.isMobile) {
    headerMode = "compact";
  }
  return { corners, floating, headerMode };
}

function useHoveredCloseTabKey(uiTabs: readonly WorkspaceTab[]) {
  const [hoveredCloseTabKey, setHoveredCloseTabKey] = useState<string | null>(null);
  const hasHoveredCloseTab =
    hoveredCloseTabKey !== null && uiTabs.some((tab) => tab.tabId === hoveredCloseTabKey);
  if (hoveredCloseTabKey !== null && !hasHoveredCloseTab) {
    setHoveredCloseTabKey(null);
  }
  return [hasHoveredCloseTab ? hoveredCloseTabKey : null, setHoveredCloseTabKey] as const;
}

function WorkspaceScreenContent({
  workspace,
  model,
  isFocused: isRouteFocused,
}: WorkspaceScreenProps) {
  const { commands } = model;
  const {
    serverId: normalizedServerId,
    workspaceId: normalizedWorkspaceId,
    key: workspaceKey,
  } = workspace;
  const { t } = useTranslation();
  const centerChrome = useCenterChromeLayout();
  const toast = useToast();
  const isMobile = useIsCompactFormFactor();
  const canRenderDesktopPaneSplits = supportsDesktopPaneSplits();
  const layoutMode = resolveWorkspaceLayoutMode({ canDockSidebars: !isMobile });
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const desktopFocusModeEnabled = isFocusModeEnabled && !isMobile;
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);

  const layoutTabs = useWorkspaceLayoutTabs(workspaceKey);
  const { workspaceLayout, uiTabs } = layoutTabs;
  const agentVisibility = useWorkspaceAgentVisibility(workspace);
  const gate = useWorkspaceGate(workspace, isRouteFocused, { layoutTabs, agentVisibility });
  const workspaceDescriptor = useWorkspace(normalizedServerId, normalizedWorkspaceId);
  const workspaceScripts = getWorkspaceScripts(workspaceDescriptor);
  const client = useHostRuntimeClient(normalizedServerId);
  const isConnected = useHostRuntimeIsConnected(normalizedServerId);
  const workspaceDirectory = getWorkspaceDirectory(workspaceDescriptor);
  const isMissingWorkspaceDirectory = isWorkspaceDirectoryMissing(workspaceDescriptor);
  const { openImportSheet, openRenameTab } = model.dialogs;

  const panelRevisions = useWorkspaceLayoutStore(
    (state) => state.panelRevisionByWorkspace[workspaceKey],
  );
  const scriptOperations = useSyncExternalStore(model.scripts.subscribe, model.scripts.getSnapshot);
  const terminals = useWorkspaceTerminals({
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
    workspaceScripts,
    pendingScriptTerminalIds: scriptOperations.pendingTerminalIds,
  });
  const { hasSettled: terminalsSettledForTabs, liveTerminalIds } = terminals;
  const terminalCreate = useSyncExternalStore(
    model.terminals.subscribe,
    model.terminals.getSnapshot,
  );
  const isTerminalCreateActive = terminalCreate.tag !== "idle";

  const { checkoutQuery, isCheckoutStatusLoading } = useWorkspaceCheckoutStatus({
    client,
    isConnected,
    isRouteFocused,
    normalizedServerId,
    normalizedWorkspaceId,
    workspaceDirectory,
  });
  const agentsHydratedForTabs = useAgentsHydratedForTabs(workspace);
  const headerFields = useMemo(
    () =>
      deriveWorkspaceHeaderFields({
        workspace: workspaceDescriptor,
        checkoutStatus: {
          isLoading: isCheckoutStatusLoading,
          isError: checkoutQuery.isError,
          data: checkoutQuery.data,
        },
      }),
    [workspaceDescriptor, isCheckoutStatusLoading, checkoutQuery.isError, checkoutQuery.data],
  );
  const { isGitCheckout, currentBranchName } = headerFields;
  const isExplorerSidebarShowing = useIsExplorerSidebarOpen({
    isCompact: isMobile,
    workspaceKey,
  });
  const hasPullRequest = useWorkspacePullRequestDiscovery({
    workspaceKey,
    serverId: normalizedServerId,
    cwd: workspaceDirectory,
    workspaceActive: isRouteFocused,
    isGit: isGitCheckout,
    layoutMode,
    explorerOpen: isExplorerSidebarShowing,
  });

  const focusedPaneOrParkedId = useWorkspaceLayoutStore((state) =>
    selectFocusedPaneId(state, workspaceKey),
  );
  const explorerSidebarPaneId = useWorkspaceLayoutStore((state) =>
    selectExplorerSidebarPaneId(state, workspaceKey),
  );
  const lastMainPaneRef = useLastMainPane({
    workspaceKey,
    layout: workspaceLayout,
    explorerSidebarPaneId,
  });
  const lastMainPaneId = lastMainPaneRef.current.paneId;
  const hasHydratedWorkspaceLayoutStore = useWorkspaceLayoutStoreHydrated();
  const workspaceSetupStatus = workspaceDescriptor?.setupStatus ?? null;
  const supportsSetupObservation = useHostFeature(normalizedServerId, "workspaceSetupObservation");
  const showWorkspaceSetup = shouldShowWorkspaceSetup(
    workspaceSetupStatus,
    supportsSetupObservation,
  );
  const closingTabIds = useClosingWorkspaceTabIds(workspaceKey);
  const openInSidePane = useSettings((settings) => settings.openInSidePane);
  const sheets = useWorkspaceLayoutStore(
    (state) => state.sheetsByWorkspace[workspaceKey] ?? NO_SHEETS,
  );
  const handleToggleExplorerSidebar = useCallback(() => {
    commands.explorer.toggle({ isCompact: isMobile });
  }, [commands, isMobile]);
  const focusedPaneTabState = useMemo(
    () =>
      deriveWorkspacePaneState({
        layout: workspaceLayout,
        tabs: uiTabs,
        paneId: focusedPaneOrParkedId,
      }),
    [uiTabs, workspaceLayout, focusedPaneOrParkedId],
  );
  const activeTabId = focusedPaneTabState.activeTabId;
  const activeTab = focusedPaneTabState.activeTab;

  const tabs = useMemo<WorkspaceTabDescriptor[]>(
    () => focusedPaneTabState.tabs.map((tab) => tab.descriptor),
    [focusedPaneTabState.tabs],
  );
  const workspaceSwitchDestination = useWorkspaceSwitchDestination(
    normalizedServerId,
    normalizedWorkspaceId,
    isRouteFocused,
  );
  const [effectiveHoveredCloseTabKey, setHoveredCloseTabKey] = useHoveredCloseTabKey(uiTabs);

  const activeTabKey = useMemo(() => activeTabId ?? "", [activeTabId]);

  const fileActions = useWorkspaceFileActions({
    workspace,
    workspaceRoot: workspaceDirectory ?? "",
  });

  const handleReloadAgent = useCallback(
    async (agentId: string) => {
      if (!client || !isConnected) {
        toast.error(t("workspace.terminal.hostDisconnected"));
        return;
      }

      toast.show(t("workspace.tabs.toasts.reloadingAgent"), { durationMs: null });
      try {
        const refreshed = await client.refreshAgent(agentId);
        // Send the existing cursor: Reload agent keeps the history, so the server
        // returns only the rows it added. When the history was imported again
        // under a new epoch, the cursor reads as stale and the server resets.
        const sessionState = useSessionStore.getState().sessions[normalizedServerId];
        const currentCursor = sessionState?.agentTimelineCursor.get(agentId);
        await getHostRuntimeStore().fetchAgentTimeline(normalizedServerId, agentId, {
          ...planTimelineTailFetch(),
          ...(currentCursor
            ? { cursor: { epoch: currentCursor.epoch, seq: currentCursor.endSeq } }
            : {}),
        });
        if (refreshed.historyDiverged) {
          toast.show(t("workspace.tabs.toasts.reloadedAgentHistoryDiverged"), {
            variant: "warning",
          });
        } else {
          toast.show(t("workspace.tabs.toasts.reloadedAgent"), { variant: "success" });
        }
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("workspace.tabs.toasts.failedToReloadAgent"),
        );
      }
    },
    [client, isConnected, normalizedServerId, toast, t],
  );

  const handleOpenSetupTab = useCallback(() => {
    const target = normalizeWorkspaceTabTarget({
      kind: "setup",
      workspaceId: normalizedWorkspaceId,
    });
    if (!target) {
      return;
    }
    commands.tabs.open(target, { placement: FOCUSED_PANE_PLACEMENT });
  }, [commands, normalizedWorkspaceId]);

  const activeTabDescriptor = useMemo(() => activeTab?.descriptor ?? null, [activeTab]);
  const shouldRenderDesktopPaneFallback = layoutMode === "single-pane";
  const buildPaneContentModel = useCallback(
    (input: {
      tab: WorkspaceTabDescriptor;
      paneId?: string | null;
      focusPaneBeforeOpen?: boolean;
      host?: PaneHost;
      /** Overrides the guarded tab close, for a host that closes the tab its own way. */
      onCloseCurrentTab?: () => void;
    }) =>
      buildWorkspacePaneContentModel({
        tab: input.tab,
        workspace,
        host:
          input.host ??
          (input.paneId !== null && input.paneId === explorerSidebarPaneId ? "explorer" : "main"),
        panelRevision: panelRevisions?.[input.tab.tabId] ?? 0,
        onOpenTab: (target) => {
          const tabId = commands.tabs.open(target, {
            parentTabId: input.tab.tabId,
            placement: paneLocalPlacement(input.focusPaneBeforeOpen ? input.paneId : null),
          });
          if (tabId) {
            commands.tabs.reveal(tabId);
          }
        },
        onOpenPreferredTarget: (target, source) => {
          openPreferredWorkspacePreview({
            workspaceKey,
            explorerSidebarPaneId,
            lastMainPaneId,
            target,
            source,
            preferences: openInSidePane,
          });
        },
        onOpenTargetToSide:
          canRenderDesktopPaneSplits &&
          input.paneId !== null &&
          input.paneId === explorerSidebarPaneId
            ? (target) => {
                openWorkspaceTargetBeside({
                  workspaceKey,
                  target,
                  parentTabId: input.tab.tabId,
                });
              }
            : undefined,
        onCloseCurrentTab:
          input.onCloseCurrentTab ??
          (() => {
            void commands.tabs.close(input.tab.tabId);
          }),
        onRetargetCurrentTab: (target) => {
          commands.tabs.replace(input.tab.tabId, target);
        },
        onSetCurrentTabState: (state) => {
          commands.tabs.setState(input.tab.tabId, state);
        },
        onOpenWorkspaceFile: (request: WorkspaceFileOpenRequest) => {
          commands.files.openFromPane({
            request,
            paneId: input.paneId,
            parentTabId: input.tab.tabId,
            focusPaneBeforeOpen: input.focusPaneBeforeOpen,
          });
        },
        onOpenImportSheet: openImportSheet,
      }),
    [
      commands,
      panelRevisions,
      canRenderDesktopPaneSplits,
      openImportSheet,
      openInSidePane,
      workspace,
      workspaceKey,
      explorerSidebarPaneId,
      lastMainPaneId,
    ],
  );
  const focusedPaneId = useMemo(
    () => focusedPaneTabState.pane?.id ?? null,
    [focusedPaneTabState.pane],
  );
  const focusedPaneTabIds = useMemo(() => tabs.map((tab) => tab.tabId), [tabs]);
  const modifiedFocusedPaneTabIds = useModifiedPanelTabIds({
    workspace,
    tabIds: focusedPaneTabIds,
  });
  const focusedPaneTabDescriptorMap = useStableTabDescriptorMap(tabs);
  const mountedFocusedPaneTabIds = useMountedTabs(model.mountedTabs, {
    activeTabId,
    tabIds: focusedPaneTabIds,
    retainedTabIds: modifiedFocusedPaneTabIds,
    cap: 3,
  });
  const buildMobilePaneContentModel = useCallback(
    function buildMobilePaneContentModel(input: {
      paneId: string | null;
      tab: WorkspaceTabDescriptor;
    }) {
      return buildPaneContentModel({
        tab: input.tab,
        paneId: input.paneId,
        focusPaneBeforeOpen: false,
      });
    },
    [buildPaneContentModel],
  );
  const buildSheetPaneContentModel = useCallback(
    function buildSheetPaneContentModel(tab: WorkspaceTabDescriptor, closeCurrentTab: () => void) {
      return buildPaneContentModel({
        tab,
        paneId: null,
        focusPaneBeforeOpen: false,
        host: "sheet",
        onCloseCurrentTab: closeCurrentTab,
      });
    },
    [buildPaneContentModel],
  );
  const sheetPaneHost = useMemo<SheetPaneHost>(
    () => ({
      isWorkspaceFocused: gate.isPaneRouteFocused,
      buildContent: buildSheetPaneContentModel,
    }),
    [buildSheetPaneContentModel, gate.isPaneRouteFocused],
  );
  const { contentSwitchDestination, scopedActiveTabSwitchDestination } =
    useWorkspaceSwitchContentScopes({
      workspaceSwitchDestination,
      hasGate: gate.cover !== null,
      isMissingWorkspaceDirectory,
      activeTabDescriptor,
      hasHydratedLayout: hasHydratedWorkspaceLayoutStore,
      hasHydratedAgents: agentsHydratedForTabs,
      hasLoadedTerminals: terminalsSettledForTabs,
    });

  const content = renderWorkspaceContent({
    isMissingWorkspaceDirectory,
    activeTabDescriptor,
    hasHydratedWorkspaceLayoutStore,
    hasHydratedAgents: agentsHydratedForTabs,
    hasLoadedTerminals: terminalsSettledForTabs,
    mountedFocusedPaneTabIds,
    focusedPaneTabDescriptorMap,
    isRouteFocused: gate.isPaneRouteFocused,
    focusedPaneId,
    paneFocusSuspended: gate.paneFocusSuspended,
    onFocusPane: commands.panes.focus,
    buildMobilePaneContentModel,
    contentSwitchDestination,
    activeTabSwitchDestination: scopedActiveTabSwitchDestination,
  });

  const buildDesktopPaneContentModel = useCallback(
    function buildDesktopPaneContentModel(input: { paneId: string; tab: WorkspaceTabDescriptor }) {
      return buildPaneContentModel({
        tab: input.tab,
        paneId: input.paneId,
        focusPaneBeforeOpen: !isMobile,
      });
    },
    [buildPaneContentModel, isMobile],
  );

  const desktopTabRowItems = useMemo<WorkspaceDesktopTabRowItem[]>(
    () =>
      tabs.map((tab) => ({
        tab,
        isActive: tab.tabId === activeTabDescriptor?.tabId,
        isCloseHovered: effectiveHoveredCloseTabKey === tab.key,
        isClosingTab: closingTabIds.has(tab.tabId),
      })),
    [activeTabDescriptor?.tabId, closingTabIds, effectiveHoveredCloseTabKey, tabs],
  );

  const handleReorderTabsInFocusedPane = useCallback(
    (nextTabs: WorkspaceTabDescriptor[]) => {
      if (!focusedPaneId) {
        return;
      }
      commands.tabs.reorder(
        focusedPaneId,
        nextTabs.map((tab) => tab.tabId),
      );
    },
    [commands, focusedPaneId],
  );

  const containerStyle = useMemo(() => [styles.container, styles.containerWorkspaceBackground], []);

  const explorerControls = useWorkspaceExplorerControls({
    hasWorkspace: !!workspaceDirectory,
    compact: isMobile,
    focusMode: desktopFocusModeEnabled,
    expanded: isExplorerSidebarShowing,
    onToggle: handleToggleExplorerSidebar,
  });
  const showCreateBrowserTab = commands.create.isBrowserSupported();
  const newTabLauncher = useMemo<NewTabLauncher>(
    () => ({
      showChanges: isGitCheckout,
      showPullRequest: hasPullRequest,
      showBrowser: showCreateBrowserTab,
      terminalDisabled: isTerminalCreateActive,
      launch: commands.create.launch,
    }),
    [commands, isTerminalCreateActive, hasPullRequest, isGitCheckout, showCreateBrowserTab],
  );
  const focusedPaneIdOrUndefined = useMemo(() => focusedPaneId ?? undefined, [focusedPaneId]);
  const workspaceFloatingPanelPortalHostName = `${WORKSPACE_FLOATING_PANEL_PORTAL_HOST_PREFIX}:${workspaceKey}`;
  const renderMainHeader = useCallback(
    () => (
      <WorkspaceHeader
        fields={headerFields}
        activeTab={activeTabDescriptor}
        liveTerminalIds={liveTerminalIds}
        explorerAction={explorerControls.headerAction}
        showWorkspaceSetup={showWorkspaceSetup}
        onOpenSetupTab={handleOpenSetupTab}
      />
    ),
    [
      headerFields,
      activeTabDescriptor,
      liveTerminalIds,
      explorerControls.headerAction,
      showWorkspaceSetup,
      handleOpenSetupTab,
    ],
  );
  const renderCompactHeader = useCallback(
    (
      paneTabs: WorkspaceCompactHeaderTabs | null,
      headerVariant: "compact" | "full" = "compact",
    ) => (
      <WorkspaceCompactHeader
        headerVariant={headerVariant}
        isFocused={isRouteFocused}
        fields={headerFields}
        paneTabs={paneTabs}
        liveTerminalIds={liveTerminalIds}
        createTerminalDisabled={isTerminalCreateActive}
        explorerAction={explorerControls.compactAction}
        inDesktopTitlebar={explorerControls.inDesktopTitlebar}
        showWorkspaceSetup={showWorkspaceSetup}
        onOpenSetupTab={handleOpenSetupTab}
        onReloadAgent={handleReloadAgent}
      />
    ),
    [
      isRouteFocused,
      headerFields,
      liveTerminalIds,
      isTerminalCreateActive,
      explorerControls.compactAction,
      explorerControls.inDesktopTitlebar,
      showWorkspaceSetup,
      handleOpenSetupTab,
      handleReloadAgent,
    ],
  );
  const focusedPaneHeaderTabs = useMemo<WorkspaceCompactHeaderTabs>(
    () => ({
      tabs,
      activeTabKey,
      actions: {
        closeAbove: commands.tabs.closeToLeft,
        closeBelow: commands.tabs.closeToRight,
        closeOthers: commands.tabs.closeOthers,
      },
    }),
    [tabs, activeTabKey, commands],
  );
  const compactHeader = renderCompactHeader(focusedPaneHeaderTabs);
  const compactHeaderLayout = resolveCompactHeaderLayout({
    header: compactHeader,
    activeTab: activeTabDescriptor,
    composerFullscreen: useComposerTabFullscreen(workspaceKey, activeTabId),
  });
  const hideCompactSplitHeader = isMobile && compactHeaderLayout.header === null;
  const desktopSplitContent = useMemo(() => {
    if (!canRenderDesktopPaneSplits || !workspaceLayout || isMissingWorkspaceDirectory) {
      return null;
    }
    return (
      <SplitContainer
        layout={workspaceLayout}
        renderMainHeader={renderMainHeader}
        renderCompactHeader={renderCompactHeader}
        focusModeEnabled={desktopFocusModeEnabled}
        compact={isMobile}
        hideCompactHeader={hideCompactSplitHeader}
        onExitFocusMode={toggleFocusMode}
        workspace={workspace}
        isWorkspaceFocused={gate.isPaneRouteFocused}
        uiTabs={uiTabs}
        hoveredCloseTabKey={effectiveHoveredCloseTabKey}
        setHoveredCloseTabKey={setHoveredCloseTabKey}
        closingTabIds={closingTabIds}
        onCopyResumeCommand={commands.copy.resumeCommand}
        onCopyAgentId={commands.copy.agentId}
        onCopyTerminalId={commands.copy.terminalId}
        onReloadAgent={handleReloadAgent}
        onRenameTab={openRenameTab}
        buildPaneContentModel={buildDesktopPaneContentModel}
      />
    );
  }, [
    commands,
    canRenderDesktopPaneSplits,
    workspaceLayout,
    isMissingWorkspaceDirectory,
    renderMainHeader,
    renderCompactHeader,
    desktopFocusModeEnabled,
    isMobile,
    hideCompactSplitHeader,
    toggleFocusMode,
    workspace,
    gate.isPaneRouteFocused,
    uiTabs,
    effectiveHoveredCloseTabKey,
    setHoveredCloseTabKey,
    closingTabIds,
    handleReloadAgent,
    openRenameTab,
    buildDesktopPaneContentModel,
  ]);
  const rendersDesktopSplitContent = desktopSplitContent !== null;
  const workspaceBody = desktopSplitContent ?? content;

  const workspacePanelTabIds = useMemo(
    () => [...uiTabs.map((tab) => tab.tabId), ...sheets.map((sheet) => sheet.tab.tabId)],
    [uiTabs, sheets],
  );
  const createFallbackTab = useCallback(() => {
    commands.tabs.openNewTab({ paneId: focusedPaneIdOrUndefined });
  }, [commands, focusedPaneIdOrUndefined]);
  const ownsFallbackKeyboardShortcuts = useMemo(
    () => shouldRenderDesktopPaneFallback && isRouteFocused,
    [shouldRenderDesktopPaneFallback, isRouteFocused],
  );
  useWorkspaceNewTabKeyboardAction({
    ownsKeyboardShortcuts: ownsFallbackKeyboardShortcuts,
    createNewTab: createFallbackTab,
  });

  const centerColumnChromeState = resolveCenterColumnChromeState({
    isMobile,
    rendersDesktopSplitContent,
    isExplorerSidebarShowing,
    desktopFocusModeEnabled,
    compactHeaderFloating: compactHeaderLayout.floating,
  });
  const centerColumnHeader = useMemo(() => {
    if (centerColumnChromeState.headerMode === "none") return null;
    if (centerColumnChromeState.headerMode === "compact") return compactHeaderLayout.header;
    return (
      <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
        {renderCompactHeader(focusedPaneHeaderTabs, "full")}
        {renderMainHeader()}

        {shouldRenderDesktopPaneFallback ? (
          <NewTabLauncherProvider value={newTabLauncher}>
            <WorkspaceDesktopTabsRow
              paneId={focusedPaneIdOrUndefined}
              ownsKeyboardShortcuts={false}
              isFocused={isRouteFocused}
              tabs={desktopTabRowItems}
              workspace={workspace}
              setHoveredCloseTabKey={setHoveredCloseTabKey}
              onNavigateTab={commands.tabs.reveal}
              onCloseTab={commands.tabs.close}
              onCopyResumeCommand={commands.copy.resumeCommand}
              onCopyAgentId={commands.copy.agentId}
              onCopyTerminalId={commands.copy.terminalId}
              onReloadAgent={handleReloadAgent}
              onRenameTab={openRenameTab}
              onCloseTabsToLeft={commands.tabs.closeToLeft}
              onCloseTabsToRight={commands.tabs.closeToRight}
              onCloseOtherTabs={commands.tabs.closeOthers}
              onCreateNewTab={commands.tabs.openNewTab}
              onReorderTabs={handleReorderTabsInFocusedPane}
              focusModeEnabled={desktopFocusModeEnabled}
              onExitFocusMode={toggleFocusMode}
              availableWidth={centerChrome.tabRailWidth}
            />
          </NewTabLauncherProvider>
        ) : null}
      </AdaptiveWorkspaceChrome>
    );
  }, [
    centerColumnChromeState.headerMode,
    compactHeaderLayout.header,
    compactHeader,
    renderCompactHeader,
    focusedPaneHeaderTabs,
    renderMainHeader,
    shouldRenderDesktopPaneFallback,
    newTabLauncher,
    focusedPaneIdOrUndefined,
    isRouteFocused,
    desktopTabRowItems,
    workspace,
    setHoveredCloseTabKey,
    commands,
    handleReloadAgent,
    openRenameTab,
    handleReorderTabsInFocusedPane,
    desktopFocusModeEnabled,
    toggleFocusMode,
    centerChrome.tabRailWidth,
  ]);
  const compactSheets = useMemo(() => (isMobile ? <SheetTabs /> : null), [isMobile]);

  // Compact sheets escape to the app overlay host, above both sidebars.
  const workspaceCenterColumn = (
    <WorkspaceCenterColumn
      corners={centerColumnChromeState.corners}
      header={centerColumnHeader}
      floating={centerColumnChromeState.floating}
      headerHeight={centerChrome.headerHeight}
      sheets={compactSheets}
      shouldPaintPaneSurface={shouldRenderDesktopPaneFallback}
    >
      {workspaceBody}
    </WorkspaceCenterColumn>
  );

  const explorerPane = useMemo(
    () =>
      workspaceLayout && explorerSidebarPaneId
        ? findPaneById(workspaceLayout.root, explorerSidebarPaneId)
        : null,
    [workspaceLayout, explorerSidebarPaneId],
  );

  const sharedExplorer = useMemo(() => {
    if (!explorerPane) return null;
    const dock = (
      <ExplorerSidebarDock
        pane={explorerPane}
        uiTabs={uiTabs}
        workspace={workspace}
        isWorkspaceFocused={gate.isPaneRouteFocused}
        paneFocusSuspended={gate.paneFocusSuspended}
        closingTabIds={closingTabIds}
        hoveredCloseTabKey={effectiveHoveredCloseTabKey}
        setHoveredCloseTabKey={setHoveredCloseTabKey}
        onCopyResumeCommand={commands.copy.resumeCommand}
        onCopyAgentId={commands.copy.agentId}
        onCopyTerminalId={commands.copy.terminalId}
        onReloadAgent={handleReloadAgent}
        onRenameTab={openRenameTab}
        onExitFocusMode={toggleFocusMode}
        buildPaneContentModel={buildDesktopPaneContentModel}
        headerAction={explorerControls.dockAction}
      />
    );
    return (
      <ExplorerFrame isWorkspaceActive={isRouteFocused} persistenceKey={workspaceKey}>
        {dock}
      </ExplorerFrame>
    );
  }, [
    commands,
    explorerPane,
    workspaceKey,
    uiTabs,
    workspace,
    isRouteFocused,
    gate.isPaneRouteFocused,
    gate.paneFocusSuspended,
    closingTabIds,
    effectiveHoveredCloseTabKey,
    setHoveredCloseTabKey,
    handleReloadAgent,
    openRenameTab,
    toggleFocusMode,
    buildDesktopPaneContentModel,
    explorerControls.dockAction,
  ]);

  const openMarkdownFile = useStableEvent((location: WorkspaceFileLocation) => {
    commands.files.openPreferred({ location, parentTabId: activeTabId });
  });
  const openMarkdownOutsideDirectory = useOpenOutsideWorkspaceFolder(normalizedServerId);
  const openMarkdownDirectory = useStableEvent((directoryPath: string) => {
    openWorkspaceExplorerDirectory({
      workspace,
      workspaceRoot: workspaceDirectory,
      directoryPath,
      isCompact: isMobile,
      onOutsideDirectory: openMarkdownOutsideDirectory,
    });
  });
  const markdownPathOpener = useMemo(
    () =>
      createInlinePathOpener({
        workspaceRoot: workspaceDirectory ?? "",
        client,
        openFile: openMarkdownFile,
        openDirectory: openMarkdownDirectory,
        openOutsideDirectory: openMarkdownOutsideDirectory,
      }),
    [
      workspaceDirectory,
      client,
      openMarkdownFile,
      openMarkdownDirectory,
      openMarkdownOutsideDirectory,
    ],
  );
  const openMarkdownPath = useStableEvent(
    (target: InlinePathTarget, disposition: OpenFileDisposition) => {
      if (isRouteFocused) void markdownPathOpener.open(target, disposition);
    },
  );

  const renderedWorkspaceScreen = (
    <RenderProfile id="WorkspaceScreenContent">
      <View style={containerStyle}>
        <WorkspaceToastChromeSlot active={isRouteFocused} focusMode={desktopFocusModeEnabled} />
        <WorkspacePanelSurface
          launcher={newTabLauncher}
          workspaceKey={workspaceKey}
          tabIds={workspacePanelTabIds}
        >
          <FloatingPanelPortalHostNameProvider hostName={workspaceFloatingPanelPortalHostName}>
            <WorkspaceTabDragScope
              layout={workspaceLayout}
              explorerSidebarPaneId={explorerSidebarPaneId}
              allowCrossPane={layoutMode === "split-panes"}
              workspace={workspace}
              uiTabs={uiTabs}
              onMoveTabToPane={commands.panes.moveTab}
              onReorderTabsInPane={commands.tabs.reorder}
              onSplitPane={commands.panes.split}
            >
              {explorerControls.titlebarAction}
              {workspaceCenterColumn}
              {sharedExplorer}
            </WorkspaceTabDragScope>
          </FloatingPanelPortalHostNameProvider>
          <FloatingPanelPortalHost name={workspaceFloatingPanelPortalHostName} />
        </WorkspacePanelSurface>
        <WorkspaceDialogs visible={isRouteFocused} />
      </View>
    </RenderProfile>
  );

  const linkedWorkspaceScreen = (
    <WorkspaceMarkdownLinks
      workspaceDescriptor={workspaceDescriptor}
      client={client}
      serverId={normalizedServerId}
      workspace={workspace}
      workspaceRoot={workspaceDirectory ?? undefined}
      onOpenWorkspaceFile={openMarkdownPath}
      onOpenBrowserUrl={commands.create.browserUrl}
      toast={toast}
    >
      {renderedWorkspaceScreen}
    </WorkspaceMarkdownLinks>
  );

  const workspaceShell = (
    <WorkspaceGate
      gate={gate}
      isFocused={isRouteFocused}
      switchDestination={workspaceSwitchDestination}
      sheetPaneHost={sheetPaneHost}
    >
      {linkedWorkspaceScreen}
    </WorkspaceGate>
  );

  return (
    <>
      <WorkspaceActions
        enabled={isRouteFocused}
        focusedPane={focusedPaneTabState}
        isGitCheckout={isGitCheckout}
        showWorkspaceSetup={showWorkspaceSetup}
        openSetupTab={handleOpenSetupTab}
        renameTab={openRenameTab}
        reloadAgent={handleReloadAgent}
        copyFilePath={fileActions.copyPath}
        revealFileInFiles={fileActions.revealInFiles}
      />
      {workspaceShell}
      {/* Last, so its effects run after the effects of everything it syncs for. */}
      <WorkspaceSync
        isFocused={isRouteFocused}
        isPaneFocused={gate.isPaneRouteFocused}
        isContentMounted={gate.isContentMounted}
        visibleAgentIds={gate.visibleAgentIds}
        layoutTabs={layoutTabs}
        focusedPane={focusedPaneTabState}
        terminals={terminals}
        isTerminalCreateActive={isTerminalCreateActive}
        agentVisibility={agentVisibility}
        agentsHydrated={agentsHydratedForTabs}
        branchName={currentBranchName}
        markdownPathOpener={markdownPathOpener}
      />
    </>
  );
}

/** File links and forge references for every Markdown surface in the workspace. */
function WorkspaceMarkdownLinks({
  workspaceDescriptor,
  children,
  ...fileLinks
}: AssistantFileLinkResolverProviderProps & {
  workspaceDescriptor: WorkspaceDescriptor | null | undefined;
}) {
  return (
    <AssistantFileLinkResolverProvider {...fileLinks}>
      <ForgeShorthandProvider
        forge={workspaceDescriptor?.forge}
        remoteUrl={workspaceDescriptor?.gitRuntime?.remoteUrl}
        forgeWeb={workspaceDescriptor?.forgeWeb}
      >
        {children}
      </ForgeShorthandProvider>
    </AssistantFileLinkResolverProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  containerWorkspaceBackground: {
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  threePaneRow: {
    // Keep the Explorer overlay below the workspace sheet host on web as well as native.
    zIndex: 0,
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
    alignItems: "stretch",
  },
  newTabActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  newTabActionButton: {
    width: 30,
    height: 30,
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface1,
    alignItems: "center",
    justifyContent: "center",
  },
  newTabActionButtonHovered: {
    backgroundColor: theme.colors.surface2,
  },
  newTabTooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  newTabTooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  newTabTooltipShortcut: {},
  tabsContainer: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    flexDirection: "row",
    alignItems: "center",
  },
  tabsScroll: {
    flex: 1,
    minWidth: 0,
  },
  tabsContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  tabsActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  tab: {
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    maxWidth: 260,
  },
  tabHandle: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flex: 1,
    minWidth: 0,
  },
  tabIcon: {
    flexShrink: 0,
  },
  tabActive: {
    backgroundColor: theme.colors.surface2,
  },
  tabHovered: {
    backgroundColor: theme.colors.surface2,
  },
  tabLabel: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
  tabLabelWithCloseButton: {
    paddingRight: 0,
  },
  tabLabelActive: {
    color: theme.colors.foreground,
  },
  tabCloseButton: {
    width: 18,
    height: 18,
    marginLeft: 0,
    borderRadius: theme.borderRadius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  tabCloseButtonShown: {
    opacity: 1,
  },
  tabCloseButtonHidden: {
    opacity: 0,
  },
  tabCloseButtonActive: {
    backgroundColor: theme.colors.surface3,
  },
  content: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
    position: "relative",
  },
  mobileMountedTabSlot: {
    ...StyleSheet.absoluteFill,
  },
  contentPlaceholder: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[6],
  },
  emptyStateText: {
    color: theme.colors.foregroundMuted,
    textAlign: "center",
  },
}));
