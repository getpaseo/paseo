import { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { resolveAgentEntry, type AgentLookupClient } from "../../utils/agent-directory.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for agent unarchive command */
export interface AgentUnarchiveResult {
  agentId: string;
  status: "unarchived";
}

/** Schema for unarchive command output */
export const unarchiveSchema: OutputSchema<AgentUnarchiveResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId" },
    { header: "STATUS", field: "status" },
  ],
};

export function addUnarchiveOptions(cmd: Command): Command {
  return cmd
    .description("Restore an archived agent without reloading its provider session")
    .argument("<id>", "Agent ID, prefix, or name");
}

export interface AgentUnarchiveOptions extends CommandOptions {
  host?: string;
}

export type AgentUnarchiveCommandResult = SingleResult<AgentUnarchiveResult>;

export interface AgentUnarchiveClient extends AgentLookupClient {
  unarchiveAgent(agentId: string): Promise<void>;
  close(): Promise<void>;
}

export async function runUnarchiveCommand(
  agentIdArg: string,
  options: AgentUnarchiveOptions,
  _command: Command,
): Promise<AgentUnarchiveCommandResult> {
  return unarchiveAgent(agentIdArg, options);
}

export async function unarchiveAgent(
  agentIdArg: string,
  options: AgentUnarchiveOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<AgentUnarchiveClient> = connectToDaemon,
): Promise<AgentUnarchiveCommandResult> {
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent unarchive <id-or-name>",
    };
    throw error;
  }

  const client = await connect({ target: options.daemonTarget });

  try {
    const agent = await resolveAgentEntry(client, agentIdArg);
    if (!agent) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
        details: 'Use "paseo ls --all" to list archived agents',
      };
      throw error;
    }
    const agentId = agent.id;

    if (!agent.archivedAt) {
      const error: CommandError = {
        code: "AGENT_NOT_ARCHIVED",
        message: `Agent ${agentId.slice(0, 7)} is not archived`,
        details: "Only archived agents can be unarchived",
      };
      throw error;
    }

    await client.unarchiveAgent(agentId);

    return {
      type: "single",
      data: {
        agentId,
        status: "unarchived",
      },
      schema: unarchiveSchema,
    };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "UNARCHIVE_FAILED",
      message: `Failed to unarchive agent: ${message}`,
    };
    throw error;
  } finally {
    await client.close().catch(() => undefined);
  }
}
