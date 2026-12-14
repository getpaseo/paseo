import type { TFunction } from "i18next";
import type { ToastApi } from "@/components/toast-host";
import type { WorkspaceCopyOutcome } from "./host";

/** Shows a copy outcome as the toast users have always seen for it. */
export function showCopyOutcome(
  toast: ToastApi,
  t: TFunction,
  outcome: WorkspaceCopyOutcome,
): void {
  if (outcome.kind === "failed") {
    toast.error(t("workspace.tabs.toasts.copyFailed"));
    return;
  }
  if (outcome.kind === "copied") {
    toast.copied(t(COPIED_LABEL_KEYS[outcome.subject]));
    return;
  }
  toast.error(t(UNAVAILABLE_KEYS[outcome.subject]));
}

const COPIED_LABEL_KEYS = {
  agentId: "workspace.tabs.toasts.agentIdCopiedLabel",
  terminalId: "workspace.tabs.toasts.terminalIdCopiedLabel",
  resumeCommand: "workspace.tabs.toasts.resumeCommandCopiedLabel",
  sessionFile: "workspace.tabs.toasts.sessionFileCopiedLabel",
  workspacePath: "workspace.header.toasts.workspacePathCopiedLabel",
  branchName: "workspace.header.toasts.branchNameCopiedLabel",
} as const;

const UNAVAILABLE_KEYS = {
  resumeSession: "workspace.tabs.toasts.resumeIdUnavailable",
  resumeCommand: "workspace.tabs.toasts.resumeCommandUnavailable",
  sessionFile: "workspace.tabs.toasts.sessionFileUnavailable",
  workspacePath: "workspace.header.toasts.workspacePathUnavailable",
  branchName: "workspace.header.toasts.branchNameUnavailable",
} as const;
