import { useSessionStore } from "@/stores/session-store";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";

/** Whether the host and provider can report this agent's session file. */
export function useCanCopySessionFile(serverId: string | null, target?: WorkspaceTabTarget) {
  return useSessionStore((state) => {
    if (!serverId || target?.kind !== "agent") return false;
    const session = state.sessions[serverId];
    if (!session?.serverInfo?.features?.agentSessionFile) return false;
    const agent = session.agents.get(target.agentId);
    return Boolean(
      agent?.persistence?.sessionId &&
      agent.capabilities.supportsSessionFilePath &&
      !agent.archivedAt,
    );
  });
}
