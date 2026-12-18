import path from "path";
import type { Command } from "commander";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import { formatArchiveBlockedMessage } from "../workspace/archive.js";
import { resolveRepositoryDirectory } from "./repository-directory.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for worktree archive command */
export interface WorktreeArchiveResult {
  name: string;
  status: "archived";
  removedAgents: string[];
  removedDirectory?: boolean;
  directoryLeftBehind?: { path: string; reason: string };
}

/** Schema for archive command output */
export const archiveSchema: OutputSchema<WorktreeArchiveResult> = {
  idField: "name",
  columns: [
    { header: "NAME", field: "name" },
    { header: "STATUS", field: "status" },
    { header: "RETAINED PATH", field: (item) => item.directoryLeftBehind?.path },
    { header: "REASON", field: (item) => item.directoryLeftBehind?.reason },
    {
      header: "REMOVED AGENTS",
      field: (item) => (item.removedAgents.length > 0 ? item.removedAgents.join(", ") : "-"),
    },
  ],
};

export interface WorktreeArchiveOptions extends CommandOptions {
  host?: string;
  cwd?: string;
  force?: boolean;
}

export type WorktreeArchiveCommandResult = SingleResult<WorktreeArchiveResult>;

export async function runArchiveCommand(
  nameArg: string,
  options: WorktreeArchiveOptions,
  _command: Command,
): Promise<WorktreeArchiveCommandResult> {
  return runArchiveCommandWithDeps(nameArg, options, { connectToDaemon });
}

export async function runArchiveCommandWithDeps(
  nameArg: string,
  options: WorktreeArchiveOptions,
  deps: { connectToDaemon: typeof connectToDaemon },
): Promise<WorktreeArchiveCommandResult> {
  const host = getDaemonHost({ target: options.daemonTarget });
  const cwd = resolveRepositoryDirectory(options);

  // Validate arguments
  if (!nameArg || nameArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_WORKTREE_NAME",
      message: "Worktree name is required",
      details: "Usage: paseo worktree archive <name>",
    };
    throw error;
  }

  let client: DaemonClient;
  try {
    client = await deps.connectToDaemon({ target: options.daemonTarget });
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "DAEMON_NOT_RUNNING",
      message: `Cannot connect to daemon at ${host}: ${message}`,
      details: "Start the daemon with: paseo daemon start",
    };
    throw error;
  }

  try {
    const worktreePath = await resolveWorktreePath(client, cwd, nameArg);
    const response = await client.archivePaseoWorktree({
      worktreePath,
      scope: "worktree",
      force: options.force,
    });

    if (response.warnings && response.warnings.length > 0) {
      const error: CommandError = {
        code: "WORKTREE_ARCHIVE_BLOCKED",
        message: formatArchiveBlockedMessage(response.warnings),
        details: {
          worktreePath,
          warnings: response.warnings,
        },
      };
      throw error;
    }

    if (response.error) {
      const error: CommandError = {
        code: "WORKTREE_ARCHIVE_FAILED",
        message: `Failed to archive worktree: ${response.error.message}`,
      };
      throw error;
    }

    const worktreeName = basename(worktreePath) || nameArg;

    return {
      type: "single",
      data: {
        name: worktreeName,
        status: "archived",
        removedAgents: response.removedAgents ?? [],
        removedDirectory: response.removedDirectory,
        directoryLeftBehind: response.directoryLeftBehind,
      },
      schema: archiveSchema,
    };
  } catch (err) {
    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "WORKTREE_ARCHIVE_FAILED",
      message: `Failed to archive worktree: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => {});
  }
}

async function resolveWorktreePath(
  client: DaemonClient,
  cwd: string,
  name: string,
): Promise<string> {
  if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) return name;

  const listResponse = await client.getPaseoWorktreeList({ cwd });

  if (listResponse.error) {
    const error: CommandError = {
      code: "WORKTREE_LIST_FAILED",
      message: `Failed to list worktrees: ${listResponse.error.message}`,
    };
    throw error;
  }

  const worktree = listResponse.worktrees.find(
    (entry) => basename(entry.worktreePath) === name || entry.branchName === name,
  );

  if (!worktree) {
    const error: CommandError = {
      code: "WORKTREE_NOT_FOUND",
      message: `Worktree not found: ${name}`,
      details: 'Use "paseo worktree ls" to list available worktrees',
    };
    throw error;
  }
  return worktree.worktreePath;
}

function basename(worktreePath: string): string {
  return path.posix.isAbsolute(worktreePath)
    ? path.posix.basename(worktreePath)
    : path.win32.basename(worktreePath);
}
