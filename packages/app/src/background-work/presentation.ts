import type { AgentBackgroundWorkSummary } from "@getpaseo/protocol/messages";
import { countedBackgroundWork } from "@getpaseo/protocol/agent-state-bucket";

/** Heartbeats have their own pill: the agent is not doing them between runs. */
export function listedBackgroundWork<T extends { kind: string }>(items: readonly T[]): T[] {
  return items.filter((item) => item.kind !== "heartbeat");
}

/**
 * What the pill counts. The agent's summary cannot tell a heartbeat from a PR watch, so only the
 * list can leave heartbeats out. Until it arrives, count running work, which never includes one.
 * If it fails, count everything so the pill and its Retry stay reachable.
 */
export function backgroundWorkCount({
  listed,
  status,
  summary,
}: {
  listed: readonly unknown[] | null;
  status: "loading" | "stale" | "ready" | "error";
  summary: AgentBackgroundWorkSummary | undefined;
}): number {
  if (listed) return listed.length;
  return status === "error" ? (summary?.count ?? 0) : countedBackgroundWork(summary);
}

export function backgroundWorkText(
  item: { description: string | null; command?: string },
  kind: string,
): { title: string; command: string | null } {
  const title = item.description ?? item.command ?? kind;
  return { title, command: item.command && item.command !== title ? item.command : null };
}
