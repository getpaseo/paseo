import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ToastApi } from "@/components/toast-host";
import { i18n } from "@/i18n/i18next";

export function showWorkspaceRestoreWarning(
  toast: ToastApi | null,
  result: Awaited<ReturnType<DaemonClient["restoreWorkspace"]>>,
): void {
  if (result && result.failedAgentCount > 0) {
    toast?.show(
      i18n.t("workspace.route.recovery.agentRestoreFailed", { count: result.failedAgentCount }),
      { variant: "warning" },
    );
  }
}
