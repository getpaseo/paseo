import { memo, useCallback, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { useIsCompactFormFactor } from "@/constants/layout";
import { HostRefusalHeaderButton } from "@/hosts/host-refusal-sheet";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import {
  CompactWorkspaceHeader,
  MobileWorkspaceTabSwitcher,
  WorkspaceWindowActions,
} from "@/screens/workspace/compact-workspace-header";
import { WorkspaceHeaderMenuMobile } from "@/screens/workspace/workspace-header-menu";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import { getWorkspaceScripts } from "@/screens/workspace/workspace-selectors";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import type { WorkspaceHeaderFields } from "./header-fields";
import { useHeaderMenuActions, useHeaderScriptActions } from "./use-header-bindings";

export interface WorkspaceCompactHeaderProps {
  /** `"full"` draws only the window actions, for layouts showing the full header. */
  headerVariant: "compact" | "full";
  isFocused: boolean;
  fields: WorkspaceHeaderFields;
  /** The presented pane's tabs, or `null` above a split, whose panes keep their tab rails. */
  paneTabs: WorkspaceCompactHeaderTabs | null;
  liveTerminalIds: readonly string[];
  explorerAction: ReactNode;
  inDesktopTitlebar: boolean;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
}

/** The compact header of the enclosing workspace. */
export const WorkspaceCompactHeader = memo(function WorkspaceCompactHeader({
  headerVariant,
  isFocused,
  fields,
  paneTabs,
  liveTerminalIds,
  explorerAction,
  inDesktopTitlebar,
  showWorkspaceSetup,
  onOpenSetupTab,
  onReloadAgent,
}: WorkspaceCompactHeaderProps) {
  const workspace = useWorkspaceRef();
  const { serverId } = workspace;
  const { commands } = useWorkspaceScreenModel();
  const isCompact = useIsCompactFormFactor();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const menuActions = useHeaderMenuActions({
    currentBranchName: fields.currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const createTerminalDisabled = useIsCreatingTerminal();
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(workspace.key);
  const scripts = useMenuScripts(liveTerminalIds);
  const renderWindowActions = useCallback(
    (actions: ReactNode) => (
      <WorkspaceWindowActions isFocused={isFocused} isCompact={isCompact}>
        {actions}
      </WorkspaceWindowActions>
    ),
    [isFocused, isCompact],
  );

  const subtitle = useMemo(
    () => (
      <WorkspaceHeaderProjectRow
        subtitle={fields.subtitle}
        isSubtitleDistinct={fields.isSubtitleDistinct}
        serverId={serverId}
      />
    ),
    [fields.subtitle, fields.isSubtitleDistinct, serverId],
  );
  const hostNotice = useMemo(() => <HostRefusalHeaderButton serverId={serverId} />, [serverId]);
  const tabSwitcher = useMemo(
    () =>
      paneTabs ? (
        <CompactTabSwitcher
          paneTabs={paneTabs}
          createTerminalDisabled={createTerminalDisabled}
          onReloadAgent={onReloadAgent}
        />
      ) : null,
    [paneTabs, createTerminalDisabled, onReloadAgent],
  );
  const showCreateBrowserTab = commands.create.isBrowserSupported();
  const menu = useMemo(
    () => (
      <WorkspaceHeaderMenuMobile
        {...menuActions}
        pane={paneTabs?.actions.pane}
        onExitFocusMode={isFocusModeEnabled ? toggleFocusMode : undefined}
        workspace={workspace}
        scripts={scripts}
        showCreateBrowserTab={showCreateBrowserTab}
        createTerminalDisabled={createTerminalDisabled}
        canReopenClosedTab={canReopenClosedTab}
        onReopenClosedTab={commands.tabs.reopenClosed}
        onCreateTerminal={commands.create.terminal}
        onCreateBrowser={commands.create.browser}
      />
    ),
    [
      menuActions,
      paneTabs?.actions.pane,
      isFocusModeEnabled,
      toggleFocusMode,
      workspace,
      scripts,
      showCreateBrowserTab,
      createTerminalDisabled,
      canReopenClosedTab,
      commands,
    ],
  );

  return (
    <CompactWorkspaceHeader
      headerVariant={headerVariant}
      isLoading={fields.isLoading}
      title={fields.title}
      subtitle={subtitle}
      inDesktopTitlebar={inDesktopTitlebar}
      hostNotice={hostNotice}
      tabSwitcher={tabSwitcher}
      menu={menu}
      explorerAction={explorerAction}
      renderWindowActions={renderWindowActions}
    />
  );
});

function CompactTabSwitcher({
  paneTabs,
  createTerminalDisabled,
  onReloadAgent,
}: {
  paneTabs: WorkspaceCompactHeaderTabs;
  createTerminalDisabled: boolean;
  onReloadAgent: (agentId: string) => Promise<void> | void;
}) {
  const workspace = useWorkspaceRef();
  const { commands, dialogs } = useWorkspaceScreenModel();
  const { tabs, activeTabKey, actions } = paneTabs;
  return (
    <MobileWorkspaceTabSwitcher
      paneId={actions.pane?.id}
      tabs={tabs}
      activeTabKey={activeTabKey}
      workspace={workspace}
      onSelectSwitcherTab={commands.tabs.reveal}
      createTerminalDisabled={createTerminalDisabled}
      onCreateDraftTab={commands.create.draft}
      onCreateTerminal={commands.create.terminal}
      onCopyResumeCommand={commands.copy.resumeCommand}
      onCopyAgentId={commands.copy.agentId}
      onCopyTerminalId={commands.copy.terminalId}
      onReloadAgent={onReloadAgent}
      onRenameTab={dialogs.openRenameTab}
      onCloseTab={commands.tabs.close}
      onCloseTabsAbove={actions.closeAbove}
      onCloseTabsBelow={actions.closeBelow}
      onCloseOtherTabs={actions.closeOthers}
    />
  );
}

function useIsCreatingTerminal(): boolean {
  const { terminals } = useWorkspaceScreenModel();
  return useSyncExternalStore(terminals.subscribe, terminals.getSnapshot).tag !== "idle";
}

/** What the compact menu's Scripts page binds to. */
function useMenuScripts(liveTerminalIds: readonly string[]) {
  const { serverId, workspaceId } = useWorkspaceRef();
  const { commands, scripts } = useWorkspaceScreenModel();
  const workspaceScripts = getWorkspaceScripts(useWorkspace(serverId, workspaceId));
  const actions = useHeaderScriptActions();
  return useMemo(
    () => ({
      actions,
      scripts: workspaceScripts,
      liveTerminalIds,
      onViewTerminal: scripts.viewTerminal,
      onOpenUrlInBrowserTab: commands.create.browserUrl,
    }),
    [actions, workspaceScripts, liveTerminalIds, scripts, commands],
  );
}
