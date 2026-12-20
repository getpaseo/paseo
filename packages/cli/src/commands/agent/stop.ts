import { Command } from "commander";
import {
  type AgentLookupClient,
  compareAgentsByUpdate,
  fetchAllAgents,
  parseAgentSelection,
} from "../../utils/agent-directory.js";
import { connectToDaemon } from "../../utils/client.js";
import { isSameOrDescendantPath } from "../../utils/paths.js";
import type {
  CommandOptions,
  SingleResult,
  OutputSchema,
  CommandError,
} from "../../output/index.js";

/** Result type for agent stop command */
export interface StopResult {
  stoppedCount: number;
  agentIds: string[];
}

/** Schema for stop command output */
export const stopSchema: OutputSchema<StopResult> = {
  // For quiet mode, output the stopped agent IDs (one per line)
  idField: (item) => item.agentIds.join("\n"),
  columns: [{ header: "INTERRUPTED", field: "stoppedCount" }],
};

export function addStopOptions(cmd: Command): Command {
  return cmd
    .description("Interrupt an agent if it is running (no-op for idle agents)")
    .argument("[id]", "Agent ID (or prefix) - optional if --all or --cwd specified")
    .option("--all", "Stop all agents")
    .option("--cwd <path>", "Stop all agents in directory");
}

export interface AgentStopOptions extends CommandOptions {
  all?: boolean;
  cwd?: string;
}

export type AgentStopResult = SingleResult<StopResult>;

export async function runStopCommand(
  id: string | undefined,
  options: AgentStopOptions,
  _command: Command,
): Promise<AgentStopResult> {
  return stopAgents(id, options, connectToDaemon);
}

export async function stopAgents(
  id: string | undefined,
  options: AgentStopOptions,
  connect: (
    options: Parameters<typeof connectToDaemon>[0],
  ) => Promise<
    AgentLookupClient & { cancelAgent(id: string): Promise<void> } & { close(): Promise<void> }
  >,
): Promise<AgentStopResult> {
  const selection = parseAgentSelection("stop", id, options);

  const client = await connect({ target: options.daemonTarget });

  try {
    const runningIds = await runningAgentIds(client, selection);
    const stoppedIds: string[] = [];

    // Interrupt each running agent. Idle agents are a no-op.
    const stopResults = await Promise.all(
      runningIds.map(async (agentId) => {
        try {
          await client.cancelAgent(agentId);
          return { ok: true as const, id: agentId };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { ok: false as const, id: agentId, message };
        }
      }),
    );
    for (const result of stopResults) {
      if (!result.ok) {
        console.error(`Warning: Failed to stop agent ${result.id.slice(0, 7)}: ${result.message}`);
        continue;
      }
      stoppedIds.push(result.id);
    }

    await client.close();

    return {
      type: "single",
      data: {
        stoppedCount: stoppedIds.length,
        agentIds: stoppedIds,
      },
      schema: stopSchema,
    };
  } catch (err) {
    await client.close().catch(() => {});
    // Re-throw if it's already a CommandError
    if (err && typeof err === "object" && "code" in err) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const error: CommandError = {
      code: "STOP_AGENT_FAILED",
      message: `Failed to stop agent(s): ${message}`,
    };
    throw error;
  }
}

async function runningAgentIds(
  client: AgentLookupClient,
  selection: ReturnType<typeof parseAgentSelection>,
) {
  const runningIds: string[] = [];

  if (selection.kind !== "id") {
    const agents = await fetchAllAgents(client, { filter: { statuses: ["running"] } });
    agents.sort(compareAgentsByUpdate);
    for (const agent of agents) {
      if (selection.kind === "all" || isSameOrDescendantPath(selection.cwd, agent.cwd)) {
        runningIds.push(agent.id);
      }
    }
  } else {
    // Stop specific agent
    const fetchResult = await client.fetchAgent({ agentId: selection.id });
    if (!fetchResult) {
      const error: CommandError = {
        code: "AGENT_NOT_FOUND",
        message: `No agent found matching: ${selection.id}`,
        details: "Use `paseo ls` to list available agents",
      };
      throw error;
    }
    if (fetchResult.agent.status === "running") runningIds.push(fetchResult.agent.id);
  }

  return runningIds;
}
