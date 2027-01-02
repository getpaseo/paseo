import { useCallback, useSyncExternalStore } from "react";
import { MoveAgentSheet } from "./move-agent-sheet";
import { ImportSessionSheet } from "@/components/import-session-sheet";
import { useNavigateToImportedAgent } from "@/hooks/use-import-session";
import { AfterWorkspaceSwitch } from "@/mobile-panels/switch-cover";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { getWorkspaceDirectory } from "@/screens/workspace/workspace-selectors";
import { WorkspaceTabRenameModal } from "@/screens/workspace/workspace-tab-rename-modal";
import { useWorkspace } from "@/stores/session-store-hooks";
import { FOCUSED_PANE_PLACEMENT } from "@/stores/workspace-layout-store";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceDialogsState } from "@/workspace/screen-model";

/**
 * The dialogs of the enclosing workspace. A hidden workspace keeps its dialog state and shows
 * nothing until `visible` again.
 */
export function WorkspaceDialogs({ visible }: { visible: boolean }) {
  const { dialogs } = useWorkspaceScreenModel();
  const state = useSyncExternalStore(dialogs.subscribe, dialogs.getSnapshot);
  return (
    <AfterWorkspaceSwitch
      needed={!!state.movingAgentId || state.isImportSheetOpen || state.renamingTab !== null}
    >
      <Dialogs visible={visible} state={state} />
    </AfterWorkspaceSwitch>
  );
}

function Dialogs({ visible, state }: { visible: boolean; state: WorkspaceDialogsState }) {
  const workspace = useWorkspaceRef();
  const { serverId, workspaceId } = workspace;
  const { commands, dialogs } = useWorkspaceScreenModel();
  const client = useHostRuntimeClient(serverId);
  const directory = getWorkspaceDirectory(useWorkspace(serverId, workspaceId));
  // A "Show all" import can land in another workspace entirely; that
  // agent has no tab here, so it opens its own workspace instead.
  const navigateToImportedAgent = useNavigateToImportedAgent(serverId);
  const openImportedAgent = useCallback(
    (agentId: string) => {
      const tabId = commands.tabs.open(
        { kind: "agent", agentId },
        { placement: FOCUSED_PANE_PLACEMENT },
      );
      if (tabId) {
        commands.tabs.reveal(tabId);
      }
    },
    [commands],
  );

  return (
    <>
      {visible && state.movingAgentId ? (
        <MoveAgentSheet
          key={state.movingAgentId}
          agentId={state.movingAgentId}
          workspace={workspace}
          onClose={dialogs.closeMoveAgent}
        />
      ) : null}
      <ImportSessionSheet
        visible={visible && state.isImportSheetOpen}
        client={client}
        serverId={serverId}
        cwd={directory}
        workspaceId={workspaceId}
        onClose={dialogs.closeImportSheet}
        onImportedAgent={openImportedAgent}
        onImported={navigateToImportedAgent}
      />
      <WorkspaceTabRenameModal
        renamingTab={visible ? state.renamingTab : null}
        onSubmit={dialogs.submitRenameTab}
        onClose={dialogs.closeRenameTab}
      />
    </>
  );
}
