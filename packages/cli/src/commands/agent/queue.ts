import type { Command } from "commander";
import type { AgentQueueReadiness, QueuedAgentMessagePayload } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import type {
  CommandError,
  CommandOptions,
  OutputSchema,
  SingleResult,
} from "../../output/index.js";

export interface AgentQueueCommandResult {
  agentId: string;
  held: boolean;
  readiness: AgentQueueReadiness | null;
  items: QueuedAgentMessagePayload[];
}

export const agentQueueSchema: OutputSchema<AgentQueueCommandResult> = {
  idField: "agentId",
  columns: [
    { header: "AGENT ID", field: "agentId", width: 12 },
    {
      header: "HELD",
      field: (item) => (item.held ? "yes" : "no"),
    },
    {
      header: "QUEUED",
      field: (item) => String(item.items.length),
    },
    {
      header: "STEER",
      field: (item) => {
        if (!item.readiness) return "-";
        return item.readiness.steerBlockedReason
          ? `blocked:${item.readiness.steerBlockedReason}`
          : "ready";
      },
    },
  ],
};

export interface AgentQueueOptions extends CommandOptions {}

export function addQueueOptions(cmd: Command): Command {
  return cmd
    .description("Show queued messages and soft-steer readiness for an agent")
    .argument("<id>", "Agent ID (or prefix)");
}

export async function runQueueCommand(
  agentIdArg: string,
  options: AgentQueueOptions,
  _command: Command,
): Promise<SingleResult<AgentQueueCommandResult>> {
  if (!agentIdArg || agentIdArg.trim().length === 0) {
    const error: CommandError = {
      code: "MISSING_AGENT_ID",
      message: "Agent ID is required",
      details: "Usage: paseo agent queue <id>",
    };
    throw error;
  }

  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const fetchResult = await client.fetchAgent({ agentId: agentIdArg });
    if (!fetchResult) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `Agent not found: ${agentIdArg}`,
        details: 'Use "paseo ls" to list available agents',
      };
      throw error;
    }

    const agentId = fetchResult.agent.id;
    const queue = await client.listAgentQueue(agentId);
    await client.close();

    return {
      type: "single",
      data: {
        agentId,
        held: queue.held,
        readiness: queue.readiness ?? null,
        items: queue.items,
      },
      schema: agentQueueSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});

    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }

    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "QUEUE_FAILED",
      message: `Failed to inspect agent queue: ${message}`,
    };
    throw error;
  }
}
