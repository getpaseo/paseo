import { memo, useMemo, type ReactNode } from "react";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { useIsCompactFormFactor } from "@/constants/layout";
import { WorkspaceActions as WorkspaceGitActions } from "@/git/workspace-actions";
import { HostRefusalHeaderButton } from "@/hosts/host-refusal-sheet";
import { PluginHeaderButtons } from "@/plugins";
import { WorkspaceScriptsButton } from "@/screens/workspace/scripts";
import { WorkspaceHeaderMenuDesktop } from "@/screens/workspace/workspace-header-menu";
import { WorkspaceHeaderProjectRow } from "@/screens/workspace/workspace-header-project-row";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import { usePanelStore } from "@/stores/panel-store";
import { useWorkspace } from "@/stores/session-store-hooks";
import { resolveWorkspaceActionPlacement, useWindowLayout } from "@/window-layout";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceFileLocation } from "@/workspace/file-open";
import { WorkspaceOpenInEditorButton } from "@/workspace/open-in-editor/button";
import type { WorkspaceHeaderFields } from "./header-fields";
import { useHeaderMenuActions, useHeaderScriptActions } from "./use-header-bindings";
import { WorkspaceHeaderBar } from "./workspace-header-bar";

const SIDEBAR_MENU_TOGGLE = <SidebarMenuToggle />;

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
  const { commands, scripts } = useWorkspaceScreenModel();
  const isCompact = useIsCompactFormFactor();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const actionsInBar = useCenterChromeLayout().actionsPlacement === "vertical-bar";
  const menuInBar = resolveWorkspaceActionPlacement(useWindowLayout()) === "vertical-bar";
  const descriptor = useWorkspace(serverId, workspaceId);
  const workspaceDirectory = getWorkspaceDirectory(descriptor);
  const activeFile = useActiveFileLocation(activeTab);
  const menuActions = useHeaderMenuActions({
    currentBranchName: fields.currentBranchName,
    showWorkspaceSetup,
    onOpenSetupTab,
  });
  const scriptActions = useHeaderScriptActions();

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
  const menu = useMemo(
    () =>
      menuInBar ? null : <WorkspaceHeaderMenuDesktop workspace={workspace} {...menuActions} />,
    [menuInBar, workspace, menuActions],
  );
  const trailing = useMemo(
    () => (
      <>
        {actionsInBar ? null : <HostRefusalHeaderButton serverId={serverId} />}
        <PluginHeaderButtons serverId={serverId} workspaceId={workspaceId} />
        {descriptor && descriptor.scripts.length > 0 ? (
          <WorkspaceScriptsButton
            actions={scriptActions}
            scripts={descriptor.scripts}
            liveTerminalIds={liveTerminalIds}
            onViewTerminal={scripts.viewTerminal}
            onOpenUrlInBrowserTab={commands.create.browserUrl}
            hideLabels
          />
        ) : null}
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
            {actionsInBar ? null : explorerAction}
          </>
        ) : null}
      </>
    ),
    [
      actionsInBar,
      serverId,
      workspaceId,
      descriptor,
      scriptActions,
      liveTerminalIds,
      scripts,
      commands,
      workspaceDirectory,
      activeFile,
      explorerAction,
    ],
  );

  if (isFocusModeEnabled && !isCompact) {
    return null;
  }

  return (
    <WorkspaceHeaderBar
      isLoading={fields.isLoading}
      title={fields.title}
      subtitle={subtitle}
      leading={SIDEBAR_MENU_TOGGLE}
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
