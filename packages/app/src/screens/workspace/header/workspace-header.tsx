import { Fragment, memo, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  SidebarMenuToggle,
  useWideSidebarMenuToggleSlot,
} from "@/components/headers/sidebar-menu-toggle";
import { ToolbarCapsule, useToolbarStyle } from "@/components/ui/toolbar-chrome";
import { useIsCompactFormFactor } from "@/constants/layout";
import { isIOS, isWeb } from "@/constants/platform";
import { WorkspaceActions as WorkspaceGitActions } from "@/git/workspace-actions";
import { useHostRefusalHeaderAction } from "@/hosts/host-refusal-sheet";
import { PluginHeaderButtons, useWidePluginHeaderButtonsMaxWidth } from "@/plugins";
import { WorkspaceScriptsButton } from "@/screens/workspace/scripts";
import {
  WorkspaceHeaderMenuDesktop,
  type WorkspaceHeaderCollapsedAccessories,
} from "@/screens/workspace/workspace-header-menu";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { useOwnedTopBandTrailingObstructionWidth } from "@/utils/desktop-window";
import { useVerticalBarUse } from "@/window-layout";
import { useWorkspaceRef } from "@/workspace/context";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { WorkspaceOpenInEditorButton } from "@/workspace/open-in-editor/button";
import type { WorkspaceHeaderFields } from "./header-fields";
import { useHeaderMenuActions, useHeaderProjectRow, useHeaderScripts } from "./use-header-bindings";
import { shouldCollapseWideWorkspaceAccessories } from "./wide-workspace-accessories";
import { WorkspaceHeaderBar } from "./workspace-header-bar";

const SIDEBAR_MENU_TOGGLE_BARE = <SidebarMenuToggle />;
const SIDEBAR_MENU_TOGGLE_PILL = <SidebarMenuToggle pill />;

export interface WorkspaceHeaderProps {
  fields: WorkspaceHeaderFields;
  /** The focused pane's tab. Open in editor opens its file. */
  activeTab: WorkspaceTabDescriptor | null;
  liveTerminalIds: readonly string[];
  explorerAction: ReactNode;
  showWorkspaceSetup: boolean;
  onOpenSetupTab: () => void;
}

/** The full header of the enclosing workspace. Focus mode hides it, except on compact. */
export const WorkspaceHeader = memo(function WorkspaceHeader({
  fields,
  activeTab,
  liveTerminalIds,
  explorerAction,
  showWorkspaceSetup,
  onOpenSetupTab,
}: WorkspaceHeaderProps) {
  const workspace = useWorkspaceRef();
  const { serverId, workspaceId } = workspace;
  const isCompact = useIsCompactFormFactor();
  const toolbarStyle = useToolbarStyle();
  const isWideTouchPill = !isCompact && toolbarStyle === "pill";
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const actionsInBar = useVerticalBarUse("center") !== "nothing";
  const centerChrome = useCenterChromeLayout();
  const leadingSlot = useWideSidebarMenuToggleSlot();
  const topBandTrailingObstructionWidth = useOwnedTopBandTrailingObstructionWidth();
  const pluginButtonsMaxWidth = useWidePluginHeaderButtonsMaxWidth(serverId, workspaceId);
  const descriptor = useWorkspace(serverId, workspaceId);
  const workspaceDirectory = getWorkspaceDirectory(descriptor);
  const activeFile = useActiveFileLocation(activeTab);
  const activeAgentId =
    isIOS && activeTab?.target.kind === "agent" ? activeTab.target.agentId : undefined;
  const hostNotice = useHostRefusalHeaderAction(serverId);
  const menuActions = useHeaderMenuActions({
    currentBranchName: fields.currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const scripts = useHeaderScripts(liveTerminalIds);
  const subtitle = useHeaderProjectRow(fields);

  const collapseAccessories = shouldCollapseWideWorkspaceAccessories({
    toolbarStyle: isWideTouchPill ? "pill" : "bare-icon",
    centerWidth: centerChrome.width,
    topRightObstructionWidth: topBandTrailingObstructionWidth,
    leadingSlot: isWideTouchPill ? leadingSlot : "hidden",
    actionsInVerticalBar: actionsInBar,
    pluginButtonsMaxWidth,
    hasHostNotice: hostNotice !== null,
    hasOpenInEditor: isWeb && Boolean(workspaceDirectory),
  });
  const collapsedAccessories = useMemo<WorkspaceHeaderCollapsedAccessories | null>(
    () =>
      collapseAccessories
        ? {
            cwd: workspaceDirectory,
            projectId: descriptor?.projectId ?? null,
            activeFile,
            scripts,
          }
        : null,
    [activeFile, collapseAccessories, descriptor?.projectId, scripts, workspaceDirectory],
  );

  // Desktop pointer keeps ⋯ right after the title; wide touch places ⋯ last inside the trailing
  // capsule (or in the vertical bar on unfolded Duo landscape).
  const menu = useMemo(
    () =>
      isWideTouchPill || actionsInBar ? null : (
        <WorkspaceHeaderMenuDesktop
          key={workspace.key}
          activeAgentId={activeAgentId}
          workspace={workspace}
          {...menuActions}
        />
      ),
    [actionsInBar, activeAgentId, isWideTouchPill, menuActions, workspace],
  );

  const accessories = useMemo(() => {
    if (collapseAccessories) return null;
    return (
      <>
        <PluginHeaderButtons serverId={serverId} workspaceId={workspaceId} />
        {scripts.scripts.length > 0 ? <WorkspaceScriptsButton {...scripts} hideLabels /> : null}
        {workspaceDirectory ? (
          <>
            <WorkspaceOpenInEditorButton
              serverId={serverId}
              cwd={workspaceDirectory}
              projectId={descriptor?.projectId ?? null}
              activeFile={activeFile}
              hideLabels
            />
            <WorkspaceGitActions
              serverId={serverId}
              workspaceId={workspaceId}
              cwd={workspaceDirectory}
            />
          </>
        ) : null}
      </>
    );
  }, [
    activeFile,
    collapseAccessories,
    descriptor?.projectId,
    scripts,
    serverId,
    workspaceDirectory,
    workspaceId,
  ]);

  const trailing = useMemo(() => {
    if (isWideTouchPill) {
      const trailingCapsule = actionsInBar ? null : (
        <ToolbarCapsule floating={false} testID="workspace-header-trailing-capsule">
          {hostNotice}
          {workspaceDirectory ? explorerAction : null}
          <WorkspaceHeaderMenuDesktop
            key={workspace.key}
            workspace={workspace}
            activeAgentId={activeAgentId}
            collapsedAccessories={collapsedAccessories}
            {...menuActions}
          />
        </ToolbarCapsule>
      );
      return (
        // Its menus and pending actions belong to the workspace they were opened from.
        <Fragment key={workspace.key}>
          {accessories ? (
            <View style={styles.accessoriesRow} testID="workspace-header-accessories">
              {accessories}
            </View>
          ) : null}
          {trailingCapsule}
        </Fragment>
      );
    }

    return (
      // Its menus and pending actions belong to the workspace they were opened from.
      <Fragment key={workspace.key}>
        {actionsInBar ? null : hostNotice}
        {accessories}
        {workspaceDirectory && !actionsInBar ? explorerAction : null}
      </Fragment>
    );
  }, [
    accessories,
    actionsInBar,
    activeAgentId,
    collapsedAccessories,
    explorerAction,
    hostNotice,
    isWideTouchPill,
    menuActions,
    workspace,
    workspaceDirectory,
  ]);

  if (isFocusModeEnabled && !isCompact) {
    return null;
  }

  return (
    <WorkspaceHeaderBar
      isLoading={fields.isLoading}
      title={fields.title}
      subtitle={subtitle}
      leading={isWideTouchPill ? SIDEBAR_MENU_TOGGLE_PILL : SIDEBAR_MENU_TOGGLE_BARE}
      menu={menu}
      trailing={trailing}
    />
  );
});

function useActiveFileLocation(tab: WorkspaceTabDescriptor | null): WorkspaceFileLocation | null {
  const target = tab?.target.kind === "file" ? tab.target : null;
  const path = target?.path ?? null;
  const lineStart = target?.lineStart;
  const lineEnd = target?.lineEnd;
  return useMemo(
    () => (path === null ? null : { path, lineStart, lineEnd }),
    [path, lineStart, lineEnd],
  );
}

const styles = StyleSheet.create((theme) => ({
  accessoriesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
}));
