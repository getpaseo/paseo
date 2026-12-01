import { stripVTControlCharacters } from "node:util";
import { Command, Option } from "commander";
import { summarizeAgentQueue } from "@getpaseo/protocol/agent-queue";
import type { AgentQueueMissReason, AgentQueueSummary } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { withOutput, type CommandOptions, type OutputSchema } from "../../output/index.js";

type QueueItem = AgentQueueSummary["items"][number];

export function queueSourceLabel(source: QueueItem["source"]): string {
  switch (source.kind) {
    case "user":
      return "person";
    case "change_request_update":
      return "change request update";
    default:
      return stripVTControlCharacters(
        source.title ? `${source.title} (${source.agentId})` : source.agentId,
      ).replace(/[\r\n\u2028\u2029]/g, " ");
  }
}

const queueSchema: OutputSchema<QueueItem> = {
  idField: "messageId",
  columns: [
    { header: "POSITION", field: "position" },
    { header: "MESSAGE ID", field: "messageId" },
    { header: "STATE", field: "state" },
    { header: "SOURCE", field: ({ source }) => queueSourceLabel(source) },
    { header: "MESSAGE", field: ({ firstLine }) => stripVTControlCharacters(firstLine) },
  ],
};

interface QueueActionResult {
  agentId: string;
  messageId?: string;
  resumed?: boolean;
  status: string;
}

const actionSchema: OutputSchema<QueueActionResult> = {
  idField: ({ agentId, messageId }) => messageId ?? agentId,
  columns: [{ header: "STATUS", field: "status" }],
  renderHuman: (result) => (result.type === "single" ? result.data.status : ""),
};

async function forAgent<T>(
  agent: string,
  options: CommandOptions,
  action: (client: Awaited<ReturnType<typeof connectToDaemon>>, agentId: string) => Promise<T>,
): Promise<T> {
  const client = await connectToDaemon({ target: options.daemonTarget });
  try {
    const target = await client.fetchAgent({ agentId: agent });
    if (!target) throw { code: "AGENT_NOT_FOUND", message: `Agent not found: ${agent}` };
    return await action(client, target.agent.id);
  } finally {
    await client.close().catch(() => {});
  }
}

function queueActionError(messageId: string, reason: AgentQueueMissReason): Error {
  return new Error(
    reason === "already_dispatching"
      ? `Message ${messageId} is already dispatching.`
      : `Message ${messageId} is no longer in the queue.`,
  );
}

export function createQueueCommand(): Command {
  const queue = new Command("queue").description("View and manage an agent's message queue");
  const subcommand = (name: string, description: string) =>
    addJsonAndDaemonHostOptions(queue.command(name).description(description)).argument(
      "<agent>",
      "Agent ID, prefix, or name",
    );

  subcommand("ls", "List queued messages in delivery order").action(
    withOutput<QueueItem, [string]>((agent, options) =>
      forAgent(agent, options, async (client, id) => {
        const summary = summarizeAgentQueue(await client.listAgentQueue(id));
        return { type: "list" as const, data: summary.items, schema: queueSchema };
      }),
    ),
  );

  subcommand("cancel", "Withdraw a queued message")
    .argument("<messageId>", "Queued message ID")
    .action(
      withOutput<QueueActionResult, [string, string]>((agent, messageId, options) =>
        forAgent(agent, options, async (client, agentId) => {
          const result = await client.withdrawAgentQueueItem(agentId, messageId);
          if (!result.withdrawn) throw queueActionError(messageId, result.reason);
          return {
            type: "single" as const,
            data: { agentId, messageId, status: "Message canceled." },
            schema: actionSchema,
          };
        }),
      ),
    );

  subcommand("send-now", "Send a queued message and the messages ahead of it now")
    .argument("<messageId>", "Queued message ID")
    .addOption(
      new Option("--behavior <behavior>", "How to deliver during a running turn")
        .choices(["steer", "interrupt"])
        .default("steer"),
    )
    .action(
      withOutput<QueueActionResult, [string, string]>((agent, messageId, options) =>
        forAgent(agent, options, async (client, agentId) => {
          const behavior = options.behavior === "interrupt" ? "interrupt" : "steer";
          const result = await client.promoteAgentQueueItem(agentId, messageId, behavior);
          if (!result.promoted) throw queueActionError(messageId, result.reason);
          return {
            type: "single" as const,
            data: { agentId, messageId, status: "Message released for immediate delivery." },
            schema: actionSchema,
          };
        }),
      ),
    );

  subcommand("resume", "Release a held queue for normal delivery").action(
    withOutput<QueueActionResult, [string]>((agent, options) =>
      forAgent(agent, options, async (client, agentId) => {
        // COMPAT(agentQueueResume): added after v0.18.2, remove once the minimum host version supports resume.
        if (client.getLastServerInfoMessage()?.features?.agentQueueResume !== true) {
          throw new Error("Update the host to resume an agent's message queue.");
        }
        const resumed = await client.resumeAgentQueue(agentId);
        return {
          type: "single" as const,
          data: { agentId, resumed, status: resumed ? "Queue resumed." : "Queue is not held." },
          schema: actionSchema,
        };
      }),
    ),
  );

  return queue;
}
