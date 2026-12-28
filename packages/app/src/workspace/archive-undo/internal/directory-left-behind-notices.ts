import type { ToastApi } from "@/components/toast-host";
import { i18n } from "@/i18n/i18next";
import type { WorkspaceDirectoryLeftBehind } from "@/workspace/workspace-archive";

/** Full filesystem paths need enough time to read on a post-archive warning toast. */
export const DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS = 5000;

/**
 * Per-host queue of folder-left-behind notices that arrived while an unrelated Undo toast
 * occupied that specific toast host. Scoped per `ToastApi` so separate hosts (such as sidebar and
 * app-shell) never bleed notices into each other.
 */
const queuedNoticesByHost = new WeakMap<ToastApi, string[]>();

/** Formats a folder-left-behind diagnostic in the user's words. */
export function formatDirectoryLeftBehindMessage(directory: WorkspaceDirectoryLeftBehind): string {
  // The host logs the reason. The toast names the folder, which is what you clean up.
  return i18n.t("sidebar.workspace.toasts.archivedDirectoryLeftBehind", {
    path: directory.path,
  });
}

/**
 * Presents a post-archive folder-left-behind notice on `toast`, or holds it on that host's queue
 * when `defer` is true (an unrelated Undo toast currently owns `toast`).
 */
export function presentDirectoryLeftBehindNotice(
  toast: ToastApi,
  directory: WorkspaceDirectoryLeftBehind,
  options?: { defer?: boolean },
): void {
  const message = formatDirectoryLeftBehindMessage(directory);
  const queued = queuedNoticesByHost.get(toast);
  if (options?.defer) {
    if (queued) {
      queued.push(message);
    } else {
      queuedNoticesByHost.set(toast, [message]);
    }
    return;
  }
  const messages = queued ? [...queued.splice(0), message] : [message];
  toast.show(messages.join("\n"), {
    variant: "warning",
    durationMs: DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS,
  });
}

/** Flushes any folder-left-behind notices held for `toast` once its Undo window settles. */
export function flushDirectoryLeftBehindNotices(toast: ToastApi): void {
  const queued = queuedNoticesByHost.get(toast);
  if (!queued || queued.length === 0) return;
  const messages = queued.splice(0);
  toast.show(messages.join("\n"), {
    variant: "warning",
    durationMs: DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS,
  });
}
