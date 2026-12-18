import type { SessionOutboundMessage, WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import { confirmDialog, type ConfirmDialogInput } from "@/utils/confirm-dialog";

type WorkspaceArchiveInspectPayload = Extract<
  SessionOutboundMessage,
  { type: "workspace.archive.inspect.response" }
>["payload"];

export interface WorkspaceArchiveInspectClient {
  inspectWorkspaceArchive: (
    workspaceIds: readonly string[],
  ) => Promise<WorkspaceArchiveInspectPayload>;
}

/** A workspace about to be archived and what the archive would lose, in the user's words. */
export interface WarnedWorkspace {
  workspaceName: string;
  reasons: readonly string[];
}

/**
 * True when the host checks what an archive would lose and blocks an unconfirmed archive.
 * COMPAT(workspaceArchiveWarnings): added in v0.22.0, remove after 2027-06-15 with the client-side
 * git and running-agent checks that hosts without it still need.
 */
export function supportsWorkspaceArchiveWarnings(serverId: string): boolean {
  return (
    useSessionStore.getState().sessions[serverId]?.serverInfo?.features
      ?.workspaceArchiveWarnings === true
  );
}

/**
 * Asks the host what archiving these workspaces together would lose. Pass the whole set: a
 * worktree shared by two selected workspaces is only deleted with the last of them, so the host
 * judges deletion against the workspaces outside the set.
 */
export async function inspectWorkspaceArchiveWarnings(
  client: WorkspaceArchiveInspectClient,
  workspaceIds: readonly string[],
): Promise<Map<string, WorkspaceArchiveWarning[]>> {
  const payload = await client.inspectWorkspaceArchive(workspaceIds);
  if (payload.error) {
    throw new Error(payload.error);
  }
  const warningsByWorkspaceId = new Map<string, WorkspaceArchiveWarning[]>();
  for (const result of payload.results) {
    if (result.error) {
      throw new Error(result.error);
    }
    warningsByWorkspaceId.set(result.workspaceId, result.warnings);
  }
  return warningsByWorkspaceId;
}

function readCount(warning: WorkspaceArchiveWarning, name: string): number | null {
  const value = warning.params?.[name];
  return typeof value === "number" ? value : null;
}

function describeLineChanges(additions: number, deletions: number): string | null {
  const parts: string[] = [];
  if (additions > 0) {
    parts.push(
      i18n.t(
        additions === 1
          ? "workspace.git.actions.archiveWarning.addedLine"
          : "workspace.git.actions.archiveWarning.addedLines",
        {
          count: additions,
        },
      ),
    );
  }
  if (deletions > 0) {
    parts.push(
      i18n.t(
        deletions === 1
          ? "workspace.git.actions.archiveWarning.deletedLine"
          : "workspace.git.actions.archiveWarning.deletedLines",
        {
          count: deletions,
        },
      ),
    );
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

function describeUncommittedChanges(warning: WorkspaceArchiveWarning): string | null {
  const files = readCount(warning, "files");
  if (files === null) {
    return null;
  }
  const reason = i18n.t(
    files === 1
      ? "workspace.git.actions.archiveWarning.uncommittedFileDeleted"
      : "workspace.git.actions.archiveWarning.uncommittedFilesDeleted",
    { count: files },
  );
  const lineChanges = describeLineChanges(
    readCount(warning, "additions") ?? 0,
    readCount(warning, "deletions") ?? 0,
  );
  return lineChanges
    ? i18n.t("workspace.git.actions.archiveWarning.reasonWithDiffStat", {
        reason,
        diffStat: lineChanges,
      })
    : reason;
}

function describeBuiltInWarning(warning: WorkspaceArchiveWarning): string | null {
  switch (warning.code) {
    case "agents.running": {
      const count = readCount(warning, "count");
      if (count === null) return null;
      return i18n.t(
        count === 1
          ? "workspace.git.actions.archiveWarning.runningAgent"
          : "workspace.git.actions.archiveWarning.runningAgents",
        { count },
      );
    }
    case "worktree.uncommitted_changes":
      return describeUncommittedChanges(warning);
    case "directory.not_empty": {
      const count = readCount(warning, "entries");
      if (count === null) return null;
      return i18n.t(
        count === 1
          ? "workspace.git.actions.archiveWarning.folderItemDeleted"
          : "workspace.git.actions.archiveWarning.folderItemsDeleted",
        {
          count,
        },
      );
    }
    case "check_failed":
      return i18n.t("workspace.git.actions.archiveWarning.checkFailed", {
        message: warning.message,
      });
    default:
      return null;
  }
}

/**
 * One line for the confirm dialog. Warnings the app knows are localized. Any other warning shows
 * the host's own message, and a plugin's warning names the plugin.
 */
export function describeWorkspaceArchiveWarning(warning: WorkspaceArchiveWarning): string {
  if (warning.plugin) {
    return i18n.t("workspace.git.actions.archiveWarning.pluginWarning", {
      plugin: warning.plugin.name,
      warning: warning.message,
    });
  }
  return describeBuiltInWarning(warning) ?? warning.message;
}

/** The confirm dialog for an archive of `totalCount` workspaces, or null when nothing warns. */
export function buildWorkspaceArchiveWarningPrompt(input: {
  totalCount: number;
  workspaces: readonly WarnedWorkspace[];
}): ConfirmDialogInput | null {
  const warned = input.workspaces.filter((workspace) => workspace.reasons.length > 0);
  const [first] = warned;
  if (!first) {
    return null;
  }
  const buttons = {
    confirmLabel: i18n.t("workspace.git.actions.archiveWarning.confirm"),
    cancelLabel: i18n.t("workspace.git.actions.archiveWarning.cancel"),
    destructive: true,
  };
  if (input.totalCount === 1) {
    return {
      title: i18n.t("workspace.git.actions.archiveWarning.title", {
        workspaceName: first.workspaceName,
      }),
      message: first.reasons.join("\n"),
      ...buttons,
    };
  }
  return {
    title: i18n.t("workspace.git.actions.archiveWarning.bulkTitle", { count: input.totalCount }),
    message: warned
      .map((workspace) =>
        i18n.t("workspace.git.actions.archiveWarning.bulkWorkspaceReason", {
          workspaceName: workspace.workspaceName,
          reason: workspace.reasons.join(", "),
        }),
      )
      .join("\n"),
    ...buttons,
  };
}

/** Resolves true when nothing warns or the user confirms the archive anyway. */
export async function confirmWorkspaceArchiveWarnings(
  input: { totalCount: number; workspaces: readonly WarnedWorkspace[] },
  options?: { onPromptOpen?: () => void },
): Promise<boolean> {
  const prompt = buildWorkspaceArchiveWarningPrompt(input);
  if (!prompt) {
    return true;
  }
  options?.onPromptOpen?.();
  return await confirmDialog(prompt);
}
