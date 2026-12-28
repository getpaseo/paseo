import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type { CommandError, OutputSchema, SingleResult } from "../../output/index.js";

interface WorkspaceArchiveResult {
  workspaceId: string;
  status: "archived";
  archivedAt: string;
  removedDirectory?: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}

const workspaceArchiveSchema: OutputSchema<WorkspaceArchiveResult> = {
  idField: "workspaceId",
  columns: [
    { header: "WORKSPACE ID", field: "workspaceId", width: 20 },
    { header: "STATUS", field: "status", width: 10 },
    { header: "ARCHIVED AT", field: "archivedAt", width: 26 },
    { header: "RETAINED PATH", field: (item) => item.directoryLeftBehind?.path },
    { header: "REASON", field: (item) => item.directoryLeftBehind?.reason },
  ],
};

export function formatArchiveBlockedMessage(warnings: readonly WorkspaceArchiveWarning[]): string {
  return [
    "Archive blocked:",
    ...warnings.map((warning) =>
      warning.plugin ? `  - ${warning.plugin.name}: ${warning.message}` : `  - ${warning.message}`,
    ),
    "Nothing was changed. Re-run with --force to archive anyway.",
  ].join("\n");
}

export async function runArchiveCommand(
  workspaceId: string,
  options: {
    host?: string;
    force?: boolean;
    daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
  },
  _command: Command,
): Promise<SingleResult<WorkspaceArchiveResult>> {
  return runArchiveCommandWithDeps(workspaceId, options, { connectToDaemon });
}

export async function runArchiveCommandWithDeps(
  workspaceId: string,
  options: {
    host?: string;
    force?: boolean;
    daemonTarget: import("../../utils/daemon-target.js").DaemonTarget;
  },
  deps: { connectToDaemon: typeof connectToDaemon },
): Promise<SingleResult<WorkspaceArchiveResult>> {
  const host = getDaemonHost({ target: options.daemonTarget });
  const client = await deps
    .connectToDaemon({ target: options.daemonTarget })
    .catch((error: unknown) => {
      if (error && typeof error === "object" && "code" in error) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw {
        code: "DAEMON_NOT_RUNNING",
        message: `Cannot connect to daemon at ${host}: ${message}`,
      } satisfies CommandError;
    });
  try {
    const payload = await client.archiveWorkspace(workspaceId, undefined, { force: options.force });
    if (payload.warnings && payload.warnings.length > 0) {
      throw {
        code: "WORKSPACE_ARCHIVE_BLOCKED",
        message: formatArchiveBlockedMessage(payload.warnings),
        details: {
          workspaceId,
          warnings: payload.warnings,
        },
      } satisfies CommandError;
    }
    if (payload.error) {
      throw new Error(payload.error);
    }
    if (!payload.archivedAt) {
      throw new Error("Workspace archive did not return an archive timestamp");
    }
    return {
      type: "single",
      data: {
        workspaceId,
        status: "archived",
        archivedAt: payload.archivedAt,
        removedDirectory: payload.removedDirectory,
        directoryLeftBehind: payload.directoryLeftBehind,
      },
      schema: workspaceArchiveSchema,
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "WORKSPACE_ARCHIVE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
