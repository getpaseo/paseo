import { deriveAgentStateBucket, isAgentRunning } from "@getpaseo/protocol/agent-state-bucket";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import type { TodoEntry } from "@/types/stream";

export type BoardColumn = "running" | "needsInput" | "failed" | "idle";

function getBoardColumn(agent: AggregatedAgent): BoardColumn {
  if (deriveAgentStateBucket(agent) === "needs_input") return "needsInput";
  const startingOrOpen = agent.status === "initializing" || agent.turn.phase === "open";
  if (startingOrOpen || isAgentRunning(agent)) return "running";
  if (agent.status === "error") return "failed";
  return "idle";
}

export function groupBoardAgents(agents: readonly AggregatedAgent[]) {
  const columns: Record<BoardColumn, AggregatedAgent[]> = {
    running: [],
    needsInput: [],
    failed: [],
    idle: [],
  };
  for (const agent of agents) columns[getBoardColumn(agent)].push(agent);
  return columns;
}

export function checklistPercentRemaining(tasks: readonly TodoEntry[] | undefined): number | null {
  if (!tasks?.length) return null;
  const completed = tasks.filter((task) => task.completed || task.status === "completed").length;
  return Math.ceil(((tasks.length - completed) / tasks.length) * 100);
}
