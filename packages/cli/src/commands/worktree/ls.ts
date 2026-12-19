import type { Command } from "commander";
import { basename } from "node:path";
import { type AgentDirectoryClient, fetchAllAgents } from "../../utils/agent-directory.js";
import { connectToDaemon } from "../../utils/client.js";
import { shortenHomePath } from "../../utils/paths.js";
import { resolveRepositoryDirectory } from "./repository-directory.js";
import type { CommandOptions, ListResult, OutputSchema, CommandError } from "../../output/index.js";

/** Worktree list item for display */
export interface WorktreeListItem {
  name: string;
  branch: string;
  cwd: string;
  agent: string;
}

/** Extract worktree name from path */
function extractWorktreeName(path: string): string {
  return basename(path);
}

/** Schema for worktree ls output */
export const worktreeLsSchema: OutputSchema<WorktreeListItem> = {
  idField: "name",
  columns: [
    { header: "NAME", field: "name", width: 20 },
    { header: "BRANCH", field: "branch", width: 25 },
    { header: "CWD", field: "cwd", width: 45 },
    { header: "AGENT", field: "agent", width: 10 },
  ],
};

export type WorktreeLsResult = ListResult<WorktreeListItem>;

export interface WorktreeLsOptions extends CommandOptions {
  host?: string;
  cwd?: string;
}

export async function runLsCommand(
  options: WorktreeLsOptions,
  _command: Command,
): Promise<WorktreeLsResult> {
  return listWorktrees(options, connectToDaemon);
}

export async function listWorktrees(
  options: WorktreeLsOptions,
  connect: (options: Parameters<typeof connectToDaemon>[0]) => Promise<
    AgentDirectoryClient & {
      getPaseoWorktreeList(options: { cwd: string }): Promise<{
        error?: { message: string } | null;
        worktrees: { worktreePath: string; branchName?: string | null }[];
      }>;
    } & { close(): Promise<void> }
  >,
): Promise<WorktreeLsResult> {
  const cwd = resolveRepositoryDirectory(options);
  const client = await connect({ target: options.daemonTarget });

  try {
    const worktreeAgentMap = await worktreeAgents(client);
    // Get worktree list from daemon
    const response = await client.getPaseoWorktreeList({ cwd });

    await client.close();

    if (response.error) {
      const error: CommandError = {
        code: "WORKTREE_LIST_FAILED",
        message: `Failed to list worktrees: ${response.error.message}`,
      };
      throw error;
    }

    const items: WorktreeListItem[] = response.worktrees.map((wt) => ({
      name: extractWorktreeName(wt.worktreePath),
      branch: wt.branchName ?? "-",
      cwd: shortenHomePath(wt.worktreePath),
      agent: worktreeAgentMap.get(wt.worktreePath) ?? "-",
    }));

    return {
      type: "list",
      data: items,
      schema: worktreeLsSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});

    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "WORKTREE_LIST_FAILED",
      message: `Failed to list worktrees: ${message}`,
    };
    throw error;
  }
}

async function worktreeAgents(client: AgentDirectoryClient) {
  const agents = await fetchAllAgents(client, { filter: { includeArchived: true } });

  // Restore the directory's update order before resolving shared worktree paths.
  agents.sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id),
  );
  const worktreeAgentMap = new Map<string, string>();
  for (const agent of agents) {
    worktreeAgentMap.set(agent.cwd, agent.id.slice(0, 7));
  }

  return worktreeAgentMap;
}
