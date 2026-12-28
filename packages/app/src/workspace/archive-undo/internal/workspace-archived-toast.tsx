import { useTranslation } from "react-i18next";
import { ActionToast } from "@/components/ui/action-toast";

export function WorkspaceArchivedToast({
  count = 1,
  message: customMessage,
  onUndo,
}: {
  count?: number;
  message?: string;
  onUndo: () => void;
}) {
  const { t } = useTranslation();
  const message =
    customMessage ??
    (count === 1
      ? t("sidebar.workspace.toasts.archived")
      : t("sidebar.workspace.toasts.archivedCount", { count }));

  return (
    <ActionToast
      message={message}
      actionLabel={t("sidebar.workspace.toasts.undoArchive")}
      shortcutActionId="paseo.workspace.archive.undo"
      actionTestID="workspace-archived-toast-undo"
      onAction={onUndo}
    />
  );
}
