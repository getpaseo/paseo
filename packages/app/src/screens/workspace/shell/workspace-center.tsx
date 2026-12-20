import { useCallback, useMemo, type ReactNode } from "react";
import { supportsStreamTopOverlay } from "@/agent-stream/top-overlay";
import { useComposerTabFullscreen } from "@/composer/editing-session";
import { useIsCompactFormFactor } from "@/constants/layout";
import {
  AdaptiveWorkspaceChrome,
  type WorkspaceCompactHeaderTabs,
} from "@/screens/workspace/adaptive-workspace-chrome";
import { rendersSplitPanes, WorkspaceBody } from "@/screens/workspace/body";
import type { useWorkspaceExplorerControls } from "@/screens/workspace/explorer-sidebar";
import { WorkspaceCompactHeader, WorkspaceHeader } from "@/screens/workspace/header";
import { WorkspaceTabs } from "@/screens/workspace/tabs";
import { useDesktopFocusMode } from "@/screens/workspace/use-desktop-focus-mode";
import { useReloadAgent } from "@/screens/workspace/use-reload-agent";
import type { WorkspaceScreenState } from "@/screens/workspace/use-workspace-screen-state";
import { WorkspaceCenterColumn } from "@/screens/workspace/workspace-center-column";
import { isWorkspaceDirectoryMissing } from "@/screens/workspace/workspace-selectors";
import { WorkspaceSheets } from "@/screens/workspace/workspace-sheets";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { resolveWorkspaceLayoutMode } from "@/shell-layout/layout-mode";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useIsExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { NewTabLauncherProvider, type NewTabLauncher } from "@/workspace-tabs/launcher";

/** Renders nothing where panes own their sheets, so the column's topology never changes. */
const COMPACT_SHEETS = <WorkspaceSheets />;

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

/** The workspace's center column: its header, its panes and, on compact, its sheets. */
export function WorkspaceCenter({
  screen,
  isFocused,
  explorerControls,
  launcher,
}: {
  screen: WorkspaceScreenState;
  isFocused: boolean;
  explorerControls: ReturnType<typeof useWorkspaceExplorerControls>;
  launcher: NewTabLauncher;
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

  const shouldRenderDesktopPaneFallback =
    resolveWorkspaceLayoutMode({ canDockSidebars: !isMobile }) === "single-pane";
  const activeTabId = focusedPane.activeTabId;
  const activeTabDescriptor = focusedPane.activeTab?.descriptor ?? null;
  const focusedPaneId = focusedPane.pane?.id;
  const tabs = useMemo<WorkspaceTabDescriptor[]>(
    () => focusedPane.tabs.map((tab) => tab.descriptor),
    [focusedPane.tabs],
  );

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
      headerVariant: "compact" | "full" = "compact",
    ) => (
      <WorkspaceCompactHeader
        headerVariant={headerVariant}
        isFocused={isFocused}
        fields={headerFields}
        paneTabs={paneTabs}
        liveTerminalIds={liveTerminalIds}
        createTerminalDisabled={isTerminalCreateActive}
        explorerAction={explorerControls.compactAction}
        inDesktopTitlebar={explorerControls.inDesktopTitlebar}
        showWorkspaceSetup={showWorkspaceSetup}
        onOpenSetupTab={openSetupTab}
        onReloadAgent={handleReloadAgent}
      />
    ),
    [
      isFocused,
      headerFields,
      liveTerminalIds,
      isTerminalCreateActive,
      explorerControls.compactAction,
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
  const compactHeader = renderCompactHeader(focusedPaneHeaderTabs);
  const compactHeaderLayout = resolveCompactHeaderLayout({
    header: compactHeader,
    activeTab: activeTabDescriptor,
    composerFullscreen: useComposerTabFullscreen(workspaceKey, activeTabId),
  });
  const rendersDesktopSplitContent = rendersSplitPanes({
    hasLayout: screen.layoutTabs.workspaceLayout !== null,
    isMissingWorkspaceDirectory,
  });

  const chromeState = resolveCenterColumnChromeState({
    isMobile,
    rendersDesktopSplitContent,
    isExplorerSidebarShowing,
    desktopFocusModeEnabled,
    compactHeaderFloating: compactHeaderLayout.floating,
  });
  const header = useMemo(() => {
    if (chromeState.headerMode === "none") return null;
    if (chromeState.headerMode === "compact") return compactHeaderLayout.header;
    return (
      <AdaptiveWorkspaceChrome compactHeader={compactHeader}>
        {renderCompactHeader(focusedPaneHeaderTabs, "full")}
        {renderMainHeader()}

        {shouldRenderDesktopPaneFallback ? (
          <NewTabLauncherProvider value={launcher}>
            <WorkspaceTabs
              paneId={focusedPaneId}
              isFocused={isFocused}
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
    chromeState.headerMode,
    compactHeaderLayout.header,
    compactHeader,
    renderCompactHeader,
    focusedPaneHeaderTabs,
    renderMainHeader,
    shouldRenderDesktopPaneFallback,
    launcher,
    focusedPaneId,
    isFocused,
    tabs,
    activeTabDescriptor,
    desktopFocusModeEnabled,
    centerChrome.tabRailWidth,
  ]);

  // Compact sheets escape to the app overlay host, above both sidebars.
  return (
    <WorkspaceCenterColumn
      corners={chromeState.corners}
      header={header}
      floating={chromeState.floating}
      headerHeight={centerChrome.headerHeight}
      sheets={COMPACT_SHEETS}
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
        hideCompactHeader={isMobile && compactHeaderLayout.header === null}
        renderMainHeader={renderMainHeader}
        renderCompactHeader={renderCompactHeader}
      />
    </WorkspaceCenterColumn>
  );
}
