import type { DaemonTarget } from "../../utils/daemon-target.js";
import { resolve } from "node:path";
import type { DaemonClientCore } from "@getpaseo/client/internal/daemon-client-core";
import { connectToDaemon, getDaemonHost } from "../../utils/client.js";
import type { CommandError, CommandOptions } from "../../output/index.js";

export interface WorkspaceScriptCommandOptions extends CommandOptions {
  host?: string;
  cwd?: string;
  workspace?: string;
}

export async function connectWorkspaceScriptClient(
  target: DaemonTarget,
): Promise<DaemonClientCore> {
  const daemonHost = getDaemonHost({ target });
  try {
    const client = await connectToDaemon({ target });
    // COMPAT(workspaceScriptManagement): added in v0.1.105, remove gate after 2027-01-10.
    if (!client.getLastServerInfoMessage()?.features?.workspaceScriptManagement) {
      await client.close().catch(() => {});
      throw {
        code: "DAEMON_UPDATE_REQUIRED",
        message: "Update the host to use workspace script management.",
      } satisfies CommandError;
    }
    return client;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && "message" in error) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    throw {
      code: "DAEMON_NOT_RUNNING",
      message: `Cannot connect to daemon at ${daemonHost}: ${message}`,
      details: "Start the daemon with: paseo daemon start",
    } satisfies CommandError;
  }
}

export async function resolveWorkspaceScriptWorkspaceId(
  client: DaemonClientCore,
  options: WorkspaceScriptCommandOptions,
): Promise<string> {
  if (options.workspace) {
    return options.workspace;
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  let match: string | undefined;
  let cursor: string | undefined;
  do {
    const payload = await client.fetchWorkspaces({
      // Activity changes should not move a workspace across the cursor.
      sort: [{ key: "project_id", direction: "asc" }],
      page: { limit: 200, cursor },
    });
    for (const workspace of payload.entries) {
      if (resolve(workspace.workspaceDirectory) !== cwd) continue;
      if (match) {
        throw {
          code: "WORKSPACE_AMBIGUOUS",
          message: `Multiple workspaces use ${cwd}`,
          details: "Pass --workspace <workspace-id> to select one.",
        } satisfies CommandError;
      }
      match = workspace.id;
    }
    cursor = payload.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  if (match) return match;
  throw {
    code: "WORKSPACE_NOT_FOUND",
    message: `No Paseo workspace found for ${cwd}`,
    details: "Open the directory in Paseo first, or pass --workspace <workspace-id>.",
  } satisfies CommandError;
}

export function toWorkspaceScriptCommandError(
  code: string,
  action: string,
  error: unknown,
): CommandError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    return error as CommandError;
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code, message: `Failed to ${action}: ${message}` };
}
