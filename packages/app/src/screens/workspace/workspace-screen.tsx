import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "./adaptive-workspace-chrome";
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
import { memo, useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { View } from "react-native";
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
import { useToast } from "@/contexts/toast-context";
import { useOpenOutsideWorkspaceFolder } from "@/workspace/open-in-file-manager/outside-folder";
import { usePanelStore } from "@/stores/panel-store";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { traceInstant } from "@/performance/native-trace";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  findPaneById,
  FOCUSED_PANE_PLACEMENT,
  selectExplorerSidebarPaneId,
  selectFocusedPaneId,
  type SheetTab,
  useWorkspaceLayoutStore,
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
import { normalizeWorkspaceTabTarget } from "@/workspace-tabs/identity";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { shouldShowWorkspaceSetup } from "@/stores/workspace-setup-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useWorkspaceNewTabKeyboardAction, WorkspaceTabs } from "@/screens/workspace/tabs";
import { useReloadAgent } from "@/screens/workspace/use-reload-agent";
import { useWorkspaceSwitchDestination } from "@/mobile-panels/switch-cover";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useWorkspaceExplorerControls } from "@/screens/workspace/workspace-explorer-toggle";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { rendersSplitPanes, WorkspaceBody } from "@/screens/workspace/body";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { type SheetPaneHost } from "@/screens/workspace/sheet-pane";
import { SheetTabs } from "@/screens/workspace/sheet-tabs";
import { WorkspaceActions } from "@/workspace/actions";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";
import { useRegisterAppShellToastChrome } from "@/components/toast-host";
import { BAR_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { useWorkspaceTerminals } from "@/screens/workspace/terminals/use-workspace-terminals";
import { type OpenFileDisposition, type WorkspaceFileLocation } from "@/workspace/file-open";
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
  const centerChrome = useCenterChromeLayout();
  const toast = useToast();
  const isMobile = useIsCompactFormFactor();
  const layoutMode = resolveWorkspaceLayoutMode({ canDockSidebars: !isMobile });
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const desktopFocusModeEnabled = isFocusModeEnabled && !isMobile;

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
  const { openRenameTab } = model.dialogs;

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
  const workspaceSetupStatus = workspaceDescriptor?.setupStatus ?? null;
  const supportsSetupObservation = useHostFeature(normalizedServerId, "workspaceSetupObservation");
  const showWorkspaceSetup = shouldShowWorkspaceSetup(
    workspaceSetupStatus,
    supportsSetupObservation,
  );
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

  const activeTabKey = useMemo(() => activeTabId ?? "", [activeTabId]);

  const fileActions = useWorkspaceFileActions({
    workspace,
    workspaceRoot: workspaceDirectory ?? "",
  });

  const handleReloadAgent = useReloadAgent(normalizedServerId);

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
  const focusedPaneId = useMemo(
    () => focusedPaneTabState.pane?.id ?? null,
    [focusedPaneTabState.pane],
  );
  const sheetPaneHost = useMemo<SheetPaneHost>(
    () => ({ isWorkspaceFocused: gate.isPaneRouteFocused }),
    [gate.isPaneRouteFocused],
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
  const rendersDesktopSplitContent = rendersSplitPanes({
    hasLayout: workspaceLayout !== null,
    isMissingWorkspaceDirectory,
  });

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
            <WorkspaceTabs
              paneId={focusedPaneIdOrUndefined}
              isFocused={isRouteFocused}
              tabs={tabs}
              activeTabId={activeTabDescriptor?.tabId ?? null}
              focusModeEnabled={desktopFocusModeEnabled}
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
    tabs,
    activeTabDescriptor,
    desktopFocusModeEnabled,
    centerChrome.tabRailWidth,
  ]);
  const compactSheets = useMemo(() => (isMobile ? <SheetTabs /> : null), [isMobile]);

  const workspaceBody = (
    <WorkspaceBody
      isPaneFocused={gate.isPaneRouteFocused}
      paneFocusSuspended={gate.paneFocusSuspended}
      isGated={gate.cover !== null}
      isMissingWorkspaceDirectory={isMissingWorkspaceDirectory}
      compact={isMobile}
      focusModeEnabled={desktopFocusModeEnabled}
      focusedPane={focusedPaneTabState}
      hasHydratedAgents={agentsHydratedForTabs}
      hasLoadedTerminals={terminalsSettledForTabs}
      switchDestination={workspaceSwitchDestination}
      hideCompactHeader={hideCompactSplitHeader}
      renderMainHeader={renderMainHeader}
      renderCompactHeader={renderCompactHeader}
    />
  );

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
        headerAction={explorerControls.dockAction}
      />
    );
    return (
      <ExplorerFrame isWorkspaceActive={isRouteFocused} persistenceKey={workspaceKey}>
        {dock}
      </ExplorerFrame>
    );
  }, [
    explorerPane,
    workspaceKey,
    uiTabs,
    workspace,
    isRouteFocused,
    gate.isPaneRouteFocused,
    gate.paneFocusSuspended,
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
}));
