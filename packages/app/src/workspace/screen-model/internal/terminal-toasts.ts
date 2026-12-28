import type { TFunction } from "i18next";
import type { ToastApi } from "@/components/toast-host";
import type { WorkspaceTerminalNotice } from "./host";

/** Shows a terminal create failure as a toast when there is no tab to show it in. */
export function showTerminalNotice(
  toast: ToastApi,
  t: TFunction,
  notice: WorkspaceTerminalNotice,
): void {
  if (notice.kind === "directoryUnavailable") {
    toast.error(t("workspace.header.toasts.workspacePathUnavailable"));
    return;
  }
  toast.error(notice.reason);
}
