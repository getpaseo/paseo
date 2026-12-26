import { Command } from "commander";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client-core";
import { connectToDaemon } from "../../utils/client.js";
import { resolveAgentEntry, type AgentLookupClient } from "../../utils/agent-directory.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for agent archive command */
export interface AgentArchiveResult {
  agentId: string;
  status: "archived";
  archivedAt: string;
}

/** Schema for archive command output */
export const archiveSchema: OutputSchema<AgentArchiveResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "STATUS", field: "status" },
    { header: "ARCHIVED AT", field: "archivedAt" },
  ],
};

export function addArchiveOptions(cmd: Command): Command {
  return cmd
    .description("Archive an agent (soft-delete)")
    .argument("<id>", "Agent ID, prefix, or name")
    .option("--force", "Force archive running agent (interrupts active run first)");
}

export interface AgentArchiveOptions extends CommandOptions {
  force?: boolean;
  host?: string;
}

export type AgentArchiveCommandResult = SingleResult<AgentArchiveResult>;

export interface AgentArchiveClient extends AgentLookupClient {
  archiveAgent(
    agentId: string,
    options?: { refuseIfRunning?: boolean },
  ): Promise<{ archivedAt: string }>;
  close(): Promise<void>;
}

function agentRunningError(agentId: string): CommandError {
  return {
    code: "AGENT_RUNNING",
    message: `Agent ${agentId.slice(0, 7)} is currently running`,
    details:
      "Use --force to archive a running agent (it will interrupt the active run), or stop it first with: paseo agent stop. Use paseo agent delete to hard-delete it.",
  };
}

export async function runArchiveCommand(
  agentIdArg: string,
  options: AgentArchiveOptions,
  _command: Command,
): Promise<AgentArchiveCommandResult> {
  return archiveAgent(agentIdArg, options);
}

export async function archiveAgent(
  agentIdArg: string,
  options: AgentArchiveOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<AgentArchiveClient> = connectToDaemon,
): Promise<AgentArchiveCommandResult> {
  // Validate arguments
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent archive <id-or-name>",
    };
    throw error;
  }

  const client = await connect({ target: options.daemonTarget });
  let agentId: string | undefined;

  try {
    const agent = await resolveAgentEntry(client, agentIdArg);
    if (!agent) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
        details: 'Use "paseo ls" to list available agents',
      };
      throw error;
    }
    agentId = agent.id;

    // Check if agent is already archived
    if (agent.archivedAt) {
      const error: CommandError = {
        code: "AGENT_ALREADY_ARCHIVED",
        message: `Agent ${agentId.slice(0, 7)} is already archived`,
        details: `Archived at: ${agent.archivedAt}`,
      };
      throw error;
    }

    // Check if agent is running and reject unless --force is set. The daemon repeats the
    // check atomically on arrival so a run that starts after this read is not interrupted.
    if (agent.status === "running" && !options.force) {
      throw agentRunningError(agentId);
    }

    // Archive the agent
    const result = await client.archiveAgent(agentId, { refuseIfRunning: !options.force });

    await client.close();

    return {
      type: "single",
      data: {
        agentId,
        status: "archived",
        archivedAt: result.archivedAt,
      },
      schema: archiveSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});

    if (err instanceof DaemonRpcError && err.code === "agent_running" && agentId) {
      throw agentRunningError(agentId);
    }

    // Re-throw CommandError as-is
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "ARCHIVE_FAILED",
      message: `Failed to archive agent: ${message}`,
    };
    throw error;
  }
}
