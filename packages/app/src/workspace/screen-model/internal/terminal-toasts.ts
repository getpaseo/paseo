import type { TFunction } from "i18next";
import type { ToastApi } from "@/components/toast-host";
import type { WorkspaceTerminalNotice } from "./host";

/** Shows a terminal create notice as the toast users have always seen for it. */
export function showTerminalNotice(
  toast: ToastApi,
  t: TFunction,
  notice: WorkspaceTerminalNotice,
): void {
  if (notice.kind === "queued") {
    toast.show(t("workspace.header.toasts.terminalQueued"));
    return;
  }
  if (notice.kind === "directoryUnavailable") {
    toast.error(t("workspace.header.toasts.workspacePathUnavailable"));
    return;
  }
  toast.error(notice.reason);
}
