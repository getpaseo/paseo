import type { Agent, WorkspaceDescriptor } from "@/stores/session-store";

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

/** Newest first, as the sidebar lists them by default. */
export function compareNewestFirst(a: WorkspaceDescriptor, b: WorkspaceDescriptor): number {
  return (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
}

/**
 * The folder line under a destination, or null for a folder Paseo made: it is named after the
 * workspace id, which tells the user nothing. A long path keeps its end.
 */
export function destinationPath(workspaceId: string, path: string): string | null {
  const segments = path.split(/[\\/]/);
  if (segments.at(-1) === workspaceId) return null;
  return segments.length > 4 ? `…/${segments.slice(-2).join("/")}` : path;
}
