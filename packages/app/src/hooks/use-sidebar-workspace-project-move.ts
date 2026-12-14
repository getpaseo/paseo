import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { useToast } from "@/contexts/toast-context";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type {
  MovableSidebarWorkspace,
  WorkspaceProjectMoveTarget,
} from "@/components/sidebar/workspace-project-move";

export type MoveSidebarWorkspaceToProject = (
  workspace: MovableSidebarWorkspace,
  target: WorkspaceProjectMoveTarget,
) => void;

// Module-scoped so concurrent drag drops and menu picks for the same workspace cannot race.
const pendingWorkspaceKeys = new Set<string>();

export function useSidebarWorkspaceProjectMoveController(): MoveSidebarWorkspaceToProject {
  const { t } = useTranslation();
  const toast = useToast();
  const mutation = useMutation({
    mutationFn: async ({
      workspace,
      target,
    }: {
      workspace: MovableSidebarWorkspace;
      target: WorkspaceProjectMoveTarget;
    }) => {
      const client = getHostRuntimeStore().getClient(workspace.serverId);
      if (!client) {
        throw new Error(t("sidebar.workspace.toasts.hostDisconnected"));
      }
      await client.setWorkspaceProject(workspace.workspaceId, target.projectId);
    },
    onError: (error) => {
      toast.error(
        error instanceof Error ? error.message : t("sidebar.workspace.toasts.moveProjectFailed"),
      );
    },
    onSettled: (_data, _error, { workspace }) => {
      pendingWorkspaceKeys.delete(workspace.workspaceKey);
    },
  });
  const mutate = mutation.mutate;

  return useCallback(
    (workspace: MovableSidebarWorkspace, target: WorkspaceProjectMoveTarget) => {
      if (pendingWorkspaceKeys.has(workspace.workspaceKey)) {
        return;
      }
      pendingWorkspaceKeys.add(workspace.workspaceKey);
      mutate({ workspace, target });
    },
    [mutate],
  );
}
