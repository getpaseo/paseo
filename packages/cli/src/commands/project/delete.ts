import { ProjectRemoveBlockedError } from "@getpaseo/client/internal/daemon-client-core";
import type { ProjectRemoveBlockedWorkspace } from "@getpaseo/protocol/messages";
import type { Command } from "commander";
import type { CommandError, CommandOptions, SingleResult } from "../../output/index.js";
import { buildDaemonConnectionCommandError, connectToDaemon } from "../../utils/client.js";

interface ProjectDeleteResult {
  projectId: string;
  removedWorkspaceIds: string[];
}

interface ProjectDeleteOptions extends CommandOptions {
  force?: boolean;
}

const projectDeleteSchema = {
  idField: "projectId" as const,
  columns: [
    { header: "PROJECT ID", field: "projectId" as const, width: 20 },
    {
      header: "REMOVED WORKSPACES",
      field: (result: ProjectDeleteResult) => result.removedWorkspaceIds.length,
      width: 18,
    },
  ],
};

export function formatProjectRemoveBlockedMessage(
  blocked: readonly ProjectRemoveBlockedWorkspace[],
  removedWorkspaceIds: readonly string[] = [],
): string {
  const lines = ["Project removal blocked:"];
  for (const entry of blocked) {
    for (const warning of entry.warnings) {
      const text = warning.plugin ? `${warning.plugin.name}: ${warning.message}` : warning.message;
      lines.push(`  - ${entry.workspaceId}: ${text}`);
    }
  }
  if (removedWorkspaceIds.length > 0) {
    const noun = removedWorkspaceIds.length === 1 ? "workspace" : "workspaces";
    lines.push(
      `Archived ${removedWorkspaceIds.length} ${noun} before removal stopped (${removedWorkspaceIds.join(", ")}); the project was kept. Re-run with --force to remove the remaining workspaces and project.`,
    );
  } else {
    lines.push("Nothing was changed. Re-run with --force to remove anyway.");
  }
  return lines.join("\n");
}

export async function runDeleteCommand(
  projectId: string,
  options: ProjectDeleteOptions,
  _command: Command,
): Promise<SingleResult<ProjectDeleteResult>> {
  const client = await connectToDaemon({ target: options.daemonTarget }).catch((error: unknown) => {
    throw buildDaemonConnectionCommandError({ target: options.daemonTarget, error });
  });

  try {
    const result = options.force
      ? await client.removeProject(projectId, { force: true })
      : await client.removeProject(projectId);
    return {
      type: "single",
      data: { projectId, removedWorkspaceIds: result.removedWorkspaceIds },
      schema: projectDeleteSchema,
    };
  } catch (error) {
    if (error instanceof ProjectRemoveBlockedError) {
      throw {
        code: "PROJECT_REMOVE_BLOCKED",
        message: formatProjectRemoveBlockedMessage(error.blocked, error.removedWorkspaceIds),
        details: {
          projectId,
          blocked: error.blocked,
          ...(error.removedWorkspaceIds.length > 0
            ? { removedWorkspaceIds: error.removedWorkspaceIds }
            : {}),
        },
      } satisfies CommandError;
    }
    if (error && typeof error === "object" && "code" in error) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw { code: "PROJECT_DELETE_FAILED", message } satisfies CommandError;
  } finally {
    await client.close().catch(() => undefined);
  }
}
