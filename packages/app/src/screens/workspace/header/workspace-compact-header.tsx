import { memo, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { isIOS } from "@/constants/platform";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useHostRefusalHeaderAction } from "@/hosts/host-refusal-sheet";
import type {
  WorkspaceCompactHeaderActions,
  WorkspaceCompactHeaderTabs,
} from "@/screens/workspace/adaptive-workspace-chrome";
import {
  CompactWorkspaceHeader,
  MobileWorkspaceTabSwitcher,
  MobileWorkspaceTabSwitcherTrigger,
  type OverflowableHeaderAction,
} from "@/screens/workspace/compact-workspace-header";
import {
  useKeyedSheetOpenState,
  WorkspaceHeaderMenuDesktop,
  WorkspaceHeaderMenuMobileContent,
  WorkspaceHeaderMenuMobileShell,
} from "@/screens/workspace/workspace-header-menu";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceScreenModel } from "@/workspace/screen-model";
import { useCanReopenClosedWorkspaceTab } from "@/workspace-tabs/close";
import type { WorkspaceHeaderFields } from "./header-fields";
import {
  useHeaderMenuActionsForWorkspace,
  useHeaderProjectRow,
  useHeaderScriptsForWorkspace,
  useWorkspaceScriptsNeedAttention,
} from "./use-header-bindings";

export interface WorkspaceCompactHeaderProps {
  /** `"full"` mounts only the unfolded-landscape vertical bar actions, for layouts showing the full header. */
  headerVariant: "compact" | "full";
  isFocused: boolean;
  fields: WorkspaceHeaderFields;
  /** The presented pane's tabs, or `null` above a split, whose panes keep their tab rails. */
  paneTabs: WorkspaceCompactHeaderTabs | null;
  liveTerminalIds: readonly string[];
  explorerAction: OverflowableHeaderAction | null;
  inDesktopTitlebar: boolean;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
  onReloadAgent: (agentId: string) => Promise<void> | void;
}

interface CompactHeaderMobileMenuProps {
  workspace: WorkspaceRef;
  activeAgentId?: string;
  model: WorkspaceScreenModel;
  pane?: WorkspaceCompactHeaderActions["pane"];
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
  liveTerminalIds: readonly string[];
}

function CompactHeaderMobileMenuContent({
  workspace,
  activeAgentId,
  model,
  pane,
  currentBranchName,
  showWorkspaceSetup,
  onOpenSetupTab,
  liveTerminalIds,
  onDismissed,
}: CompactHeaderMobileMenuProps & { onDismissed: () => void }) {
  const { commands } = model;
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const menuActions = useHeaderMenuActionsForWorkspace({
    workspace,
    model,
    currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const canReopenClosedTab = useCanReopenClosedWorkspaceTab(workspace.key);
  const scripts = useHeaderScriptsForWorkspace({ workspace, model, liveTerminalIds });
  return (
    <WorkspaceHeaderMenuMobileContent
      {...menuActions}
      activeAgentId={activeAgentId}
      pane={pane}
      onExitFocusMode={isFocusModeEnabled ? toggleFocusMode : undefined}
      workspace={workspace}
      scripts={scripts}
      showCreateBrowserTab={commands.create.isBrowserSupported()}
      canReopenClosedTab={canReopenClosedTab}
      onReopenClosedTab={commands.tabs.reopenClosed}
      onCreateTerminal={commands.create.terminal}
      onCreateBrowser={commands.create.browser}
      onDismissed={onDismissed}
    />
  );
}

const CompactHeaderMobileMenu = memo(function CompactHeaderMobileMenu(
  props: CompactHeaderMobileMenuProps,
) {
  const needsAttention = useWorkspaceScriptsNeedAttention(
    props.workspace.serverId,
    props.workspace.workspaceId,
  );
  const renderContent = useCallback(
    (onDismissed: () => void) => (
      <CompactHeaderMobileMenuContent {...props} onDismissed={onDismissed} />
    ),
    [props],
  );
  return (
    <WorkspaceHeaderMenuMobileShell
      workspaceKey={props.workspace.key}
      needsAttention={needsAttention}
      renderContent={renderContent}
    />
  );
});

const CompactHeaderDesktopMenu = memo(function CompactHeaderDesktopMenu({
  workspace,
  activeAgentId,
  model,
  currentBranchName,
  showWorkspaceSetup,
  onOpenSetupTab,
}: {
  workspace: WorkspaceRef;
  activeAgentId?: string;
  model: WorkspaceScreenModel;
  currentBranchName: string | null;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
}) {
  const menuActions = useHeaderMenuActionsForWorkspace({
    workspace,
    model,
    currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  return (
    <WorkspaceHeaderMenuDesktop
      activeAgentId={activeAgentId}
      workspace={workspace}
      {...menuActions}
    />
  );
});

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
  explorerAction,
  inDesktopTitlebar,
  showWorkspaceSetup,
  onOpenSetupTab,
  onReloadAgent,
}: WorkspaceCompactHeaderProps) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const { serverId } = workspace;
  const model = useWorkspaceScreenModel();
  const { commands, dialogs } = model;
  const hostNotice = useHostRefusalHeaderAction(serverId);
  const isCompactHeader = headerVariant === "compact";
  // Keying by workspace + headerVariant closes an open phone switcher when unfolding to the full
  // header (where the tab strip replaces the trigger and its anchor unmounts), while preserving
  // open state across compact <-> wide transitions that keep headerVariant === "compact".
  const {
    open: tabSwitcherOpen,
    setOpen: setTabSwitcherOpen,
    mounted: tabSwitcherMounted,
    release: releaseTabSwitcher,
  } = useKeyedSheetOpenState(`${workspace.key}:${headerVariant}`);
  const tabSwitcherAnchorRef = useRef<View>(null);
  const openTabSwitcher = useCallback(() => setTabSwitcherOpen(true), [setTabSwitcherOpen]);
  const subtitle = useHeaderProjectRow(fields);
  const pane = paneTabs?.actions.pane;
  const tabCount = paneTabs?.tabs.length ?? 0;
  const activeTarget = isIOS
    ? paneTabs?.tabs.find((tab) => tab.key === paneTabs.activeTabKey)?.target
    : undefined;
  const activeAgentId = activeTarget?.kind === "agent" ? activeTarget.agentId : undefined;
  const hasPaneTabs = paneTabs !== null;

  const tabSwitcher = useMemo<OverflowableHeaderAction | null>(
    () =>
      isCompactHeader && hasPaneTabs
        ? {
            trigger: (
              <MobileWorkspaceTabSwitcherTrigger
                tabCount={tabCount}
                open={tabSwitcherOpen}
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
    [hasPaneTabs, isCompactHeader, openTabSwitcher, t, tabCount, tabSwitcherOpen],
  );
  const mobileMenu = useMemo(
    () =>
      isCompactHeader ? (
        <CompactHeaderMobileMenu
          workspace={workspace}
          activeAgentId={activeAgentId}
          model={model}
          pane={pane}
          currentBranchName={fields.currentBranchName}
          showWorkspaceSetup={showWorkspaceSetup}
          onOpenSetupTab={onOpenSetupTab}
          liveTerminalIds={liveTerminalIds}
        />
      ) : null,
    [
      activeAgentId,
      fields.currentBranchName,
      isCompactHeader,
      liveTerminalIds,
      model,
      onOpenSetupTab,
      pane,
      showWorkspaceSetup,
      workspace,
    ],
  );
  const desktopMenu = useMemo(
    () =>
      isCompactHeader ? null : (
        <CompactHeaderDesktopMenu
          workspace={workspace}
          activeAgentId={activeAgentId}
          model={model}
          currentBranchName={fields.currentBranchName}
          showWorkspaceSetup={showWorkspaceSetup}
          onOpenSetupTab={onOpenSetupTab}
        />
      ),
    [
      activeAgentId,
      fields.currentBranchName,
      isCompactHeader,
      model,
      onOpenSetupTab,
      showWorkspaceSetup,
      workspace,
    ],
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
      {isCompactHeader && paneTabs && tabSwitcherMounted ? (
        <MobileWorkspaceTabSwitcher
          paneId={pane?.id}
          tabs={paneTabs.tabs}
          activeTabKey={paneTabs.activeTabKey}
          workspace={workspace}
          onSelectSwitcherTab={commands.tabs.reveal}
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
          onDismissed={releaseTabSwitcher}
          anchorRef={tabSwitcherAnchorRef}
        />
      ) : null}
    </>
  );
});
