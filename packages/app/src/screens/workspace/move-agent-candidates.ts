import type { Agent } from "@/stores/session-store";

export function canMoveAgent(agent: Agent | null | undefined): boolean {
  return (
    !!agent?.persistence?.sessionId && (agent.provider === "claude" || agent.provider === "codex")
  );
}

export function isMovableAgent(agent: Agent): boolean {
  return !agent.archivedAt && !agent.background && !agent.parentAgentId && canMoveAgent(agent);
}

/** The conversations a workspace row can move, most recently active first. */
export function listMovableAgents(agents: Iterable<Agent> | undefined): Agent[] {
  return Array.from(agents ?? [])
    .filter(isMovableAgent)
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
}

export function pickDefaultAgentId(
  candidates: readonly Agent[],
  focusedAgentId: string | null,
): string | undefined {
  return (candidates.find((agent) => agent.id === focusedAgentId) ?? candidates[0])?.id;
}

/** Keeps the end of a long path, which is what tells sibling workspaces apart. */
export function compactPathTail(path: string): string {
  const segments = path.split(/[\\/]/);
  return segments.length > 4 ? `…/${segments.slice(-2).join("/")}` : path;
}
