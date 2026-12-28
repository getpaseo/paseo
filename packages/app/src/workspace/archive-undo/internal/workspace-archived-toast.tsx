import { useTranslation } from "react-i18next";
import { ActionUndoToast } from "@/components/ui/action-undo-toast";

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
    <ActionUndoToast
      message={message}
      undoLabel={t("sidebar.workspace.toasts.undoArchive")}
      shortcutActionId="paseo/workspace.archive.undo"
      undoTestID="workspace-archived-toast-undo"
      onUndo={onUndo}
    />
  );
}
