import { useActionHandler } from "@/actions";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useIsCompactFormFactor } from "@/constants/layout";
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { useSettings } from "@/hooks/use-settings";
import { useReloadAgent } from "@/workspace/use-reload-agent";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { selectIsAgentListOpen, usePanelStore } from "@/stores/panel-store";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { isExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { canReopenClosedWorkspaceTabNow } from "@/workspace-tabs/close";
import { openWorkspaceTargetBeside } from "@/workspace-tabs/open-beside";
import { openWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
import { useWorkspaceDirectory } from "@/stores/session-store-hooks";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import { useWorkspaceFileActions } from "@/workspace/file-actions";
import {
  dispatchWorkspaceAction,
  WORKSPACE_ACTION_GROUPS,
  type WorkspaceActionContext,
  type WorkspaceActionGroup,
  type WorkspaceActionHost,
} from "./dispatch";

/** The props are what the screen reads once and shares with its other parts. */
export interface WorkspaceActionsProps {
  /** These actions only exist on a focused workspace route. */
  enabled: boolean;
  focusedPane: WorkspacePaneState;
  isGitCheckout: boolean;
  showWorkspaceSetup: boolean;
  openSetupTab(): void;
}

function readFocusedTabIdNow(workspaceKey: string): string | null {
  const layoutState = useWorkspaceLayoutStore.getState();
  const topSheetTabId = layoutState.sheetsByWorkspace[workspaceKey]?.at(-1)?.tab.tabId ?? null;
  if (topSheetTabId) return topSheetTabId;
  const layout = layoutState.layoutByWorkspace[workspaceKey];
  if (!layout) return null;
  return deriveWorkspacePaneState({
    layout,
    tabs: collectAllTabs(layout.root),
    paneId: layout.focusedPaneId,
  }).activeTabId;
}

function ActionGroupBinding({
  group,
  readContext,
  enabled,
}: {
  group: WorkspaceActionGroup;
  readContext: () => WorkspaceActionContext;
  enabled: boolean;
}) {
  useActionHandler(
    group.actionIds,
    (invocation) => dispatchWorkspaceAction(readContext(), invocation),
    { enabled: () => enabled && group.isAvailable(readContext()) },
  );
  return null;
}

/**
 * Binds every workspace action to the model's commands while `enabled`. Nothing on screen needs the
 * bindings during a switch, when the header and composer act through their own callbacks, so it binds
 * after the reveal.
 */
export function WorkspaceActions(props: WorkspaceActionsProps) {
  return (
    <AfterWorkspaceSwitch>
      <BoundWorkspaceActions {...props} />
    </AfterWorkspaceSwitch>
  );
}

function BoundWorkspaceActions({
  enabled,
  focusedPane,
  isGitCheckout,
  showWorkspaceSetup,
  openSetupTab,
}: WorkspaceActionsProps) {
  const workspace = useWorkspaceRef();
  const { commands, dialogs } = useWorkspaceScreenModel();
  const reloadAgent = useReloadAgent(workspace.serverId);
  const fileActions = useWorkspaceFileActions({
    workspace,
    workspaceRoot: useWorkspaceDirectory(workspace.serverId, workspace.workspaceId) ?? "",
  });
  const isCompact = useIsCompactFormFactor();
  const pullRequestOpenLocation = useSettings((settings) => settings.pullRequestOpenLocation);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const workspaceKey = workspace.key;

  const host: WorkspaceActionHost = {
    readFocusedTabId: () => readFocusedTabIdNow(workspaceKey),
    canReopenClosedTab: () => canReopenClosedWorkspaceTabNow(workspaceKey),
    openPullRequest: ({ isCompact: compact, destination }) => {
      openWorkspacePullRequest({ isCompact: compact, workspaceKey, destination });
    },
    openTargetBeside: (target) => {
      openWorkspaceTargetBeside({ workspaceKey, target });
    },
    toggleFocusMode,
    sidebars: {
      isAgentListOpen: () => selectIsAgentListOpen(usePanelStore.getState(), { isCompact }),
      isExplorerOpen: () => isExplorerSidebarOpen({ isCompact, workspaceKey }),
      openAgentList: () => usePanelStore.getState().openAgentListForLayout({ isCompact }),
      closeAgentList: () => usePanelStore.getState().closeAgentListForLayout({ isCompact }),
    },
    openSetupTab,
    renameTab: dialogs.openRenameTab,
    reloadAgent,
    copyFilePath: fileActions.copyPath,
    revealFileInFiles: fileActions.revealInFiles,
  };

  const readContext = useStableEvent(
    (): WorkspaceActionContext => ({
      commands,
      host,
      focusedPane,
      isCompact,
      isGitCheckout,
      showWorkspaceSetup,
      pullRequestOpenLocation,
    }),
  );

  return (
    <>
      {WORKSPACE_ACTION_GROUPS.map((group) => (
        <ActionGroupBinding
          key={group.actionIds[0]}
          group={group}
          readContext={readContext}
          enabled={enabled}
        />
      ))}
    </>
  );
}
