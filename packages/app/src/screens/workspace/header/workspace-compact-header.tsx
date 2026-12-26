import { memo, useMemo, type ReactNode } from "react";
import PanelRight from "lucide-react-native/icons/panel-right";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { HostRefusalHeaderButton } from "@/hosts/host-refusal-sheet";
import { useHostRuntimeHelloRejection } from "@/runtime/host-runtime";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import {
  CompactWorkspaceHeader,
  MobileWorkspaceTabSwitcher,
} from "@/screens/workspace/compact-workspace-header";
import { WorkspaceHeaderMenuMobile } from "@/screens/workspace/workspace-header-menu";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import type { WorkspaceHeaderFields } from "./header-fields";
import { useHeaderMenuActions, useHeaderProjectRow, useHeaderScripts } from "./use-header-bindings";

const ThemedPanelRight = withUnistyles(PanelRight);
const EXPLORER_OVERFLOW_ICON = <ThemedPanelRight size={16} uniProps={mutedIconColorMapping} />;

export interface WorkspaceCompactHeaderProps {
  /** `"full"` draws only the vertical bar actions, for layouts showing the full header. */
  headerVariant: "compact" | "full";
  isFocused: boolean;
  fields: WorkspaceHeaderFields;
  /** The presented pane's tabs, or `null` above a split, whose panes keep their tab rails. */
  paneTabs: WorkspaceCompactHeaderTabs | null;
  liveTerminalIds: readonly string[];
  createTerminalDisabled: boolean;
  explorerAction: ReactNode;
  explorerLabel?: string;
  onToggleExplorer?: () => void;
  inDesktopTitlebar: boolean;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
}

/**
 * The compact header of the enclosing workspace. Its action slots can render in the vertical bar,
 * through a portal that drops the workspace providers: pass them everything they need.
 */
export const WorkspaceCompactHeader = memo(function WorkspaceCompactHeader({
  headerVariant,
  isFocused,
  fields,
  paneTabs,
  liveTerminalIds,
  createTerminalDisabled,
  explorerAction,
  explorerLabel,
  onToggleExplorer,
  inDesktopTitlebar,
  showWorkspaceSetup,
  onOpenSetupTab,
  onReloadAgent,
}: WorkspaceCompactHeaderProps) {
  const workspace = useWorkspaceRef();
  const { serverId } = workspace;
  const { commands, dialogs } = useWorkspaceScreenModel();
  const hasHostRefusal = useHostRuntimeHelloRejection(serverId) !== null;
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const menuActions = useHeaderMenuActions({
    currentBranchName: fields.currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(workspace.key);
  const scripts = useHeaderScripts(liveTerminalIds);

  const subtitle = useHeaderProjectRow(fields);
  const hostNotice = useMemo(
    () => (hasHostRefusal ? <HostRefusalHeaderButton serverId={serverId} /> : null),
    [hasHostRefusal, serverId],
  );
  const tabSwitcher = useMemo(
    () =>
      paneTabs ? (
        <MobileWorkspaceTabSwitcher
          paneId={paneTabs.actions.pane?.id}
          tabs={paneTabs.tabs}
          activeTabKey={paneTabs.activeTabKey}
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
          onCloseTabsAbove={paneTabs.actions.closeAbove}
          onCloseTabsBelow={paneTabs.actions.closeBelow}
          onCloseOtherTabs={paneTabs.actions.closeOthers}
        />
      ) : null,
    [paneTabs, workspace, commands, dialogs, createTerminalDisabled, onReloadAgent],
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
  const explorerOverflowItem = useMemo(
    () =>
      explorerLabel && onToggleExplorer ? (
        <DropdownMenuItem
          testID="workspace-header-overflow-explorer"
          leading={EXPLORER_OVERFLOW_ICON}
          onSelect={onToggleExplorer}
        >
          {explorerLabel}
        </DropdownMenuItem>
      ) : null,
    [explorerLabel, onToggleExplorer],
  );

  return (
    <CompactWorkspaceHeader
      headerVariant={headerVariant}
      isFocused={isFocused}
      isLoading={fields.isLoading}
      title={fields.title}
      subtitle={subtitle}
      inDesktopTitlebar={inDesktopTitlebar}
      hostNotice={hostNotice}
      tabSwitcher={tabSwitcher}
      menu={menu}
      explorerAction={explorerAction}
      explorerOverflowItem={explorerOverflowItem}
    />
  );
});
