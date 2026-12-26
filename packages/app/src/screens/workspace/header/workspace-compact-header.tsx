import { memo, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useHostRefusalHeaderAction } from "@/hosts/host-refusal-sheet";
import { useKeyedState } from "@/hooks/use-keyed-state";
import type { WorkspaceCompactHeaderTabs } from "@/screens/workspace/adaptive-workspace-chrome";
import {
  CompactWorkspaceHeader,
  MobileWorkspaceTabSwitcher,
  MobileWorkspaceTabSwitcherTrigger,
  type OverflowableHeaderAction,
} from "@/screens/workspace/compact-workspace-header";
import {
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobile,
} from "@/screens/workspace/workspace-header-menu";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import type { WorkspaceHeaderFields } from "./header-fields";
import { useHeaderMenuActions, useHeaderProjectRow, useHeaderScripts } from "./use-header-bindings";

export interface WorkspaceCompactHeaderProps {
  /** `"full"` mounts only the unfolded-landscape vertical bar actions, for layouts showing the full header. */
  headerVariant: "compact" | "full";
  isFocused: boolean;
  fields: WorkspaceHeaderFields;
  /** The presented pane's tabs, or `null` above a split, whose panes keep their tab rails. */
  paneTabs: WorkspaceCompactHeaderTabs | null;
  liveTerminalIds: readonly string[];
  createTerminalDisabled: boolean;
  explorerAction: OverflowableHeaderAction | null;
  inDesktopTitlebar: boolean;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
}

/**
 * The compact header of the enclosing workspace. Its action slots can render in `VerticalBarSlot`,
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
  inDesktopTitlebar,
  showWorkspaceSetup,
  onOpenSetupTab,
  onReloadAgent,
}: WorkspaceCompactHeaderProps) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const { serverId } = workspace;
  const { commands, dialogs } = useWorkspaceScreenModel();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const hostNotice = useHostRefusalHeaderAction(serverId);
  // Keying by workspace + headerVariant closes an open phone switcher when unfolding to the full
  // header (where the tab strip replaces the trigger and its anchor unmounts), while preserving
  // open state across compact <-> wide transitions that keep headerVariant === "compact".
  const [tabSwitcherOpen, setTabSwitcherOpen] = useKeyedState(
    `${workspace.key}:${headerVariant}`,
    false,
  );
  const tabSwitcherAnchorRef = useRef<View>(null);
  const openTabSwitcher = useCallback(() => setTabSwitcherOpen(true), [setTabSwitcherOpen]);
  const menuActions = useHeaderMenuActions({
    currentBranchName: fields.currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(workspace.key);
  const scripts = useHeaderScripts(liveTerminalIds);

  const subtitle = useHeaderProjectRow(fields);
  const tabSwitcher = useMemo<OverflowableHeaderAction | null>(
    () =>
      paneTabs
        ? {
            trigger: (
              <MobileWorkspaceTabSwitcherTrigger
                tabCount={paneTabs.tabs.length}
                onOpen={openTabSwitcher}
                anchorRef={tabSwitcherAnchorRef}
              />
            ),
            overflowMenuItem: (
              <DropdownMenuItem testID="workspace-bar-overflow-tabs" onSelect={openTabSwitcher}>
                {t("workspace.tabs.switcher.title")}
              </DropdownMenuItem>
            ),
          }
        : null,
    [openTabSwitcher, paneTabs, t],
  );
  const showCreateBrowserTab = commands.create.isBrowserSupported();
  const mobileMenu = useMemo(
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
  const desktopMenu = useMemo(
    () => <WorkspaceHeaderMenuDesktop workspace={workspace} {...menuActions} />,
    [menuActions, workspace],
  );

  return (
    <>
      <CompactWorkspaceHeader
        headerVariant={headerVariant}
        isFocused={isFocused}
        isLoading={fields.isLoading}
        title={fields.title}
        subtitle={subtitle}
        inDesktopTitlebar={inDesktopTitlebar}
        hostNotice={hostNotice}
        tabSwitcher={tabSwitcher}
        mobileMenu={mobileMenu}
        desktopMenu={desktopMenu}
        explorerAction={explorerAction}
      />
      {paneTabs ? (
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
          open={tabSwitcherOpen}
          onOpenChange={setTabSwitcherOpen}
          anchorRef={tabSwitcherAnchorRef}
        />
      ) : null}
    </>
  );
});
