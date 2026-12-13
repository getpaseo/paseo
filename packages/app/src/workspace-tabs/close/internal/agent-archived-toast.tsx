import { useTranslation } from "react-i18next";
import type { DismissToast, ToastApi } from "@/components/toast-host";
import { ActionUndoToast } from "@/components/ui/action-undo-toast";
import { WORKSPACE_ARCHIVE_UNDO_WINDOW_MS } from "@/workspace/archive-undo/internal/undo-window";

export function AgentArchivedToast({ count = 1, onUndo }: { count?: number; onUndo: () => void }) {
  const { t } = useTranslation();
  const message =
    count === 1
      ? t("workspace.tabs.toasts.agentArchived")
      : t("workspace.tabs.toasts.agentsArchivedCount", { count });

  return (
    <ActionUndoToast
      message={message}
      undoLabel={t("workspace.tabs.toasts.undoArchive")}
      shortcutActionId={count === 1 ? "paseo/workspace.tab.reopen-closed" : null}
      undoTestID="agent-archived-toast-undo"
      onUndo={onUndo}
    />
  );
}

export function showAgentArchivedToast(
  toast: ToastApi,
  input: {
    count: number;
    onUndo: () => void;
    onDismiss: () => void;
  },
): DismissToast {
  return toast.show(<AgentArchivedToast count={input.count} onUndo={input.onUndo} />, {
    variant: "default",
    layout: "action",
    durationMs: WORKSPACE_ARCHIVE_UNDO_WINDOW_MS,
    testID: "agent-archived-toast",
    onDismiss: input.onDismiss,
  });
}
