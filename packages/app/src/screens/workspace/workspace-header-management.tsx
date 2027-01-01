import { useCallback, useMemo } from "react";
import Circle from "lucide-react-native/icons/circle";
import CircleCheck from "lucide-react-native/icons/circle-check";
import Tag from "lucide-react-native/icons/tag";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { DropdownMenuItem, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/contexts/toast-context";
import { GIT_ACTION_ICONS } from "@/git/action-icons";
import { useWorkspaceReadState } from "@/hooks/use-workspace-read-state";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { useWorkspaceLabelMenuPages, WORKSPACE_LABEL_PAGE_ID } from "@/workspace-labels/picker";
import { useWorkspaceStatus } from "@/workspace-status";
import { OpenInFileManagerMenuItem } from "@/workspace/open-in-file-manager/menu-item";
import type { WorkspaceRef } from "@/workspace/ref";
import { useWorkspaceArchiveAction } from "@/workspace/use-workspace-archive-action";

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedCircle = withUnistyles(Circle);
const ThemedCircleCheck = withUnistyles(CircleCheck);
const ThemedTag = withUnistyles(Tag);
const unreadIcon = <ThemedCircle size={16} uniProps={mutedColorMapping} />;
const readIcon = <ThemedCircleCheck size={16} uniProps={mutedColorMapping} />;
const labelsIcon = <ThemedTag size={16} uniProps={mutedColorMapping} />;

function WorkspaceReadStateMenuItem({
  serverId,
  workspaceId,
  statusBucket,
}: {
  serverId: string;
  workspaceId: string;
  statusBucket: WorkspaceDescriptor["status"];
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const { hasClearableAttention, canMarkUnread, clearAttention, markUnread } =
    useWorkspaceReadState({ serverId, workspaceId, statusBucket });
  const handleSelect = useCallback(() => {
    const update = hasClearableAttention ? clearAttention : markUnread;
    void update().catch((error: unknown) => {
      const fallback = hasClearableAttention
        ? t("sidebar.workspace.toasts.markAsReadFailed")
        : t("sidebar.workspace.toasts.markAsUnreadFailed");
      toast.error(error instanceof Error ? error.message : fallback);
    });
  }, [clearAttention, hasClearableAttention, markUnread, t, toast]);
  if (!hasClearableAttention && !canMarkUnread) return null;
  return (
    <DropdownMenuItem
      leading={hasClearableAttention ? readIcon : unreadIcon}
      onSelect={handleSelect}
    >
      {t(
        hasClearableAttention
          ? "sidebar.workspace.actions.markAsRead"
          : "sidebar.workspace.actions.markAsUnread",
      )}
    </DropdownMenuItem>
  );
}

function WorkspaceArchiveMenuItem({ workspace }: { workspace: WorkspaceRef }) {
  const { t } = useTranslation();
  const { canArchive, archive } = useWorkspaceArchiveAction(workspace);
  return (
    <DropdownMenuItem
      testID="workspace-header-archive-workspace"
      leading={GIT_ACTION_ICONS.archive}
      disabled={!canArchive}
      onSelect={archive}
    >
      {t("sidebar.workspace.actions.archiveWorkspace")}
    </DropdownMenuItem>
  );
}

export function useWorkspaceHeaderManagement({
  workspace,
  descriptor,
}: {
  workspace: WorkspaceRef;
  descriptor: WorkspaceDescriptor | null;
}) {
  const { t } = useTranslation();
  const { serverId } = workspace;
  const workspaceId = descriptor?.id ?? "";
  const workspaceDirectory = descriptor?.workspaceDirectory ?? "";
  const statusBucket = useWorkspaceStatus(serverId, workspaceId);
  const assignedLabels = descriptor?.labels;
  const labelTarget = useMemo(
    () => (workspaceId ? { serverId, workspaceId, labels: assignedLabels ?? [] } : null),
    [assignedLabels, serverId, workspaceId],
  );
  const pages = useWorkspaceLabelMenuPages(labelTarget);

  return useMemo(
    () => ({
      pages,
      items: workspaceId ? (
        <>
          <DropdownMenuSubTrigger id={WORKSPACE_LABEL_PAGE_ID} leading={labelsIcon}>
            {t("workspaceLabels.title")}
          </DropdownMenuSubTrigger>
          {statusBucket ? (
            <WorkspaceReadStateMenuItem
              serverId={serverId}
              workspaceId={workspaceId}
              statusBucket={statusBucket}
            />
          ) : null}
          <OpenInFileManagerMenuItem
            serverId={serverId}
            path={workspaceDirectory}
            testID="workspace-header-open-folder"
          />
          <WorkspaceArchiveMenuItem workspace={workspace} />
        </>
      ) : null,
    }),
    [pages, serverId, statusBucket, t, workspace, workspaceDirectory, workspaceId],
  );
}
