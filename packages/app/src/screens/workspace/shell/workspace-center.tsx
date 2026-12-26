import { useCallback, useMemo, type ReactNode } from "react";
import { supportsStreamTopOverlay } from "@/agent-stream/top-overlay";
import { useComposerTabFullscreen } from "@/composer/editing-session";
import { useIsCompactFormFactor } from "@/constants/layout";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import { rendersSplitPanes, WorkspaceBody } from "@/screens/workspace/body";
import type { useWorkspaceExplorerControls } from "@/screens/workspace/explorer-sidebar";
import { WorkspaceCompactHeader, WorkspaceHeader } from "@/screens/workspace/header";
import { WorkspaceTabs } from "@/screens/workspace/tabs";
import { useDesktopFocusMode } from "@/screens/workspace/use-desktop-focus-mode";
import { useReloadAgent } from "@/workspace/use-reload-agent";
import type { WorkspaceScreenState } from "@/screens/workspace/use-workspace-screen-state";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import { isWorkspaceDirectoryMissing } from "@/screens/workspace/workspace-selectors";
import { WorkspaceSheets } from "@/screens/workspace/workspace-sheets";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import type { ShellHeaderVariant } from "@/shell-layout/types";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";

/**
 * The header floats over a conversation's timeline. A draft and the agent it creates share one
 * timeline, so their surfaces match and the timeline does not move when the tab retargets.
 */
function floatsHeaderOverContent(activeTab: WorkspaceTabDescriptor | null): boolean {
  return supportsStreamTopOverlay && (activeTab?.kind === "agent" || activeTab?.kind === "draft");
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
  return { corners, floating, hasHeader: !input.rendersDesktopSplitContent };
}

/**
 * Single stable header root for `WorkspaceCenter` across compact <-> wide transitions.
 * Keeping `compactHeader` at slot 0 instead of swapping `<WorkspaceCompactHeader>` vs
 * `<AdaptiveWorkspaceChrome>` avoids unmounting the header host and tab-switcher state when
 * crossing the 600pt boundary.
 */
export function WorkspaceCenterHeader({
  hideCompactHeader,
  compactHeader,
  mainHeader,
  tabs,
}: {
  hideCompactHeader: boolean;
  compactHeader: ReactNode;
  mainHeader: ReactNode;
  tabs: ReactNode;
}) {
  return (
    <>
      {hideCompactHeader ? null : compactHeader}
      {mainHeader}
      {tabs}
    </>
  );
}

/** The workspace's center column: its header, its panes and, on compact, its sheets. */
export function WorkspaceCenter({
  screen,
  isFocused,
  explorerControls,
}: {
  screen: WorkspaceScreenState;
  isFocused: boolean;
  explorerControls: ReturnType<typeof useWorkspaceExplorerControls>;
}) {
  const {
    focusedPane,
    gate,
    headerFields,
    terminals,
    isTerminalCreateActive,
    showWorkspaceSetup,
    openSetupTab,
  } = screen;
  const { liveTerminalIds } = terminals;
  const { serverId, workspaceId, key: workspaceKey } = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
  const isMobile = useIsCompactFormFactor();
  const desktopFocusModeEnabled = useDesktopFocusMode();
  const centerChrome = useCenterChromeLayout();
  const descriptor = useWorkspace(serverId, workspaceId);
  const isMissingWorkspaceDirectory = isWorkspaceDirectoryMissing(descriptor);
  const isExplorerSidebarShowing = useIsExplorerSidebarOpen({ isCompact: isMobile, workspaceKey });
  const handleReloadAgent = useReloadAgent(serverId);

  const shouldRenderDesktopPaneFallback = screen.layoutMode === "single-pane";
  const activeTabId = focusedPane.activeTabId;
  const activeTabDescriptor = focusedPane.activeTab?.descriptor ?? null;
  const focusedPaneId = focusedPane.pane?.id;
  const tabs = useMemo<WorkspaceTabDescriptor[]>(
    () => focusedPane.tabs.map((tab) => tab.descriptor),
    [focusedPane.tabs],
  );
  const composerFullscreen = useComposerTabFullscreen(workspaceKey, activeTabId);

  const renderMainHeader = useCallback(
    () => (
      <WorkspaceHeader
        fields={headerFields}
        activeTab={activeTabDescriptor}
        liveTerminalIds={liveTerminalIds}
        explorerAction={explorerControls.headerAction}
        showWorkspaceSetup={showWorkspaceSetup}
        onOpenSetupTab={openSetupTab}
      />
    ),
    [
      headerFields,
      activeTabDescriptor,
      liveTerminalIds,
      explorerControls.headerAction,
      showWorkspaceSetup,
      openSetupTab,
    ],
  );
  const renderCompactHeader = useCallback(
    (
      paneTabs: WorkspaceCompactHeaderTabs | null,
      headerVariant: ShellHeaderVariant = "compact",
    ) => (
      <WorkspaceCompactHeader
        headerVariant={headerVariant}
        isFocused={gate.isPaneRouteFocused}
        fields={headerFields}
        paneTabs={paneTabs}
        liveTerminalIds={liveTerminalIds}
        createTerminalDisabled={isTerminalCreateActive}
        explorerAction={explorerControls.compactAction}
        explorerOverflowItem={explorerControls.compactOverflowItem}
        inDesktopTitlebar={explorerControls.inDesktopTitlebar}
        showWorkspaceSetup={showWorkspaceSetup}
        onOpenSetupTab={openSetupTab}
        onReloadAgent={handleReloadAgent}
      />
    ),
    [
      gate.isPaneRouteFocused,
      headerFields,
      liveTerminalIds,
      isTerminalCreateActive,
      explorerControls.compactAction,
      explorerControls.compactOverflowItem,
      explorerControls.inDesktopTitlebar,
      showWorkspaceSetup,
      openSetupTab,
      handleReloadAgent,
    ],
  );
  const focusedPaneHeaderTabs = useMemo<WorkspaceCompactHeaderTabs>(
    () => ({
      tabs,
      activeTabKey: activeTabId ?? "",
      actions: {
        closeAbove: commands.tabs.closeToLeft,
        closeBelow: commands.tabs.closeToRight,
        closeOthers: commands.tabs.closeOthers,
      },
    }),
    [tabs, activeTabId, commands],
  );
  const effectiveHeaderVariant: ShellHeaderVariant =
    isMobile || centerChrome.headerVariant === "compact" ? "compact" : "full";
  const hideCompactHeader = isMobile && composerFullscreen;
  const compactHeaderFloating = !composerFullscreen && floatsHeaderOverContent(activeTabDescriptor);
  const rendersDesktopSplitContent = rendersSplitPanes({
    hasLayout: screen.layoutTabs.workspaceLayout !== null,
    isMissingWorkspaceDirectory,
  });

  const chromeState = resolveCenterColumnChromeState({
    isMobile,
    rendersDesktopSplitContent,
    isExplorerSidebarShowing,
    desktopFocusModeEnabled,
    compactHeaderFloating,
  });
  // Renders nothing where panes own their sheets, so the column's topology never changes.
  const sheets = useMemo(() => <WorkspaceSheets key={workspaceKey} />, [workspaceKey]);
  const tabsNode = useMemo(
    () =>
      effectiveHeaderVariant === "full" && shouldRenderDesktopPaneFallback ? (
        <WorkspaceTabs
          key={workspaceKey}
          paneId={focusedPaneId}
          isFocused={isFocused}
          tabs={tabs}
          activeTabId={activeTabDescriptor?.tabId ?? null}
          focusModeEnabled={desktopFocusModeEnabled}
          availableWidth={centerChrome.tabRailWidth}
        />
      ) : null,
    [
      effectiveHeaderVariant,
      shouldRenderDesktopPaneFallback,
      workspaceKey,
      focusedPaneId,
      isFocused,
      tabs,
      activeTabDescriptor?.tabId,
      desktopFocusModeEnabled,
      centerChrome.tabRailWidth,
    ],
  );
  const header = useMemo(() => {
    if (!chromeState.hasHeader) return null;
    const isFull = effectiveHeaderVariant === "full";
    const compactHeaderNode = renderCompactHeader(focusedPaneHeaderTabs, effectiveHeaderVariant);
    const mainHeaderNode = isFull ? renderMainHeader() : null;
    return (
      <WorkspaceCenterHeader
        hideCompactHeader={hideCompactHeader}
        compactHeader={compactHeaderNode}
        mainHeader={mainHeaderNode}
        tabs={tabsNode}
      />
    );
  }, [
    chromeState.hasHeader,
    effectiveHeaderVariant,
    hideCompactHeader,
    renderCompactHeader,
    focusedPaneHeaderTabs,
    renderMainHeader,
    tabsNode,
  ]);

  // Compact sheets escape to the app overlay host, above both sidebars.
  return (
    <WorkspaceCenterColumn
      corners={chromeState.corners}
      header={header}
      floating={chromeState.floating}
      headerHeight={centerChrome.headerHeight}
      sheets={sheets}
      shouldPaintPaneSurface={shouldRenderDesktopPaneFallback}
    >
      <WorkspaceBody
        isPaneFocused={gate.isPaneRouteFocused}
        paneFocusSuspended={gate.paneFocusSuspended}
        isGated={gate.cover !== null}
        isMissingWorkspaceDirectory={isMissingWorkspaceDirectory}
        compact={isMobile}
        focusModeEnabled={desktopFocusModeEnabled}
        focusedPane={focusedPane}
        hasHydratedAgents={screen.agentsHydrated}
        hasLoadedTerminals={terminals.hasSettled}
        switchDestination={screen.switchDestination}
        hideCompactHeader={hideCompactHeader}
        renderMainHeader={renderMainHeader}
        renderCompactHeader={renderCompactHeader}
      />
    </WorkspaceCenterColumn>
  );
}
