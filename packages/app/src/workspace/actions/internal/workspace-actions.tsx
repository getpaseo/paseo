import { useActionHandler } from "@/actions";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSettings } from "@/hooks/use-settings";
import type { WorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { selectIsAgentListOpen, usePanelStore } from "@/stores/panel-store";
import { deriveWorkspacePaneState } from "@/screens/workspace/workspace-pane-state";
import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { isExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { canReopenClosedWorkspaceTabNow } from "@/workspace-tabs/close";
import { openWorkspaceTargetBeside } from "@/workspace-tabs/open-beside";
import { openWorkspacePullRequest } from "@/workspace-tabs/open-supporting-view";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import {
  dispatchWorkspaceAction,
  WORKSPACE_ACTION_GROUPS,
  type WorkspaceActionContext,
  type WorkspaceActionGroup,
  type WorkspaceActionHost,
} from "./dispatch";

/** `focusedPane` and the callbacks are what only the screen has until Phase 3 moves its dialogs into the model. */
export interface WorkspaceActionsProps {
  /** These actions only exist on a focused workspace route. */
  enabled: boolean;
  focusedPane: WorkspacePaneState;
  isGitCheckout: boolean;
  showWorkspaceSetup: boolean;
  openSetupTab(): void;
  renameTab(descriptor: WorkspaceTabDescriptor): void;
  reloadAgent(agentId: string): Promise<void>;
  copyFilePath(path: string): Promise<unknown>;
  revealFileInFiles(path: string): Promise<unknown>;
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

/** Binds every workspace action to the model's commands while `enabled`. */
export function WorkspaceActions({
  enabled,
  focusedPane,
  isGitCheckout,
  showWorkspaceSetup,
  openSetupTab,
  renameTab,
  reloadAgent,
  copyFilePath,
  revealFileInFiles,
}: WorkspaceActionsProps) {
  const workspace = useWorkspaceRef();
  const { commands } = useWorkspaceScreenModel();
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
    renameTab,
    reloadAgent,
    copyFilePath,
    revealFileInFiles,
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
