import { useSessionStore } from "@/stores/session-store";

export function useAgentMcpSupport(serverId: string, agentId: string): boolean {
  return useSessionStore((state) => {
    const host = state.sessions[serverId];
    const serverInfo = host?.serverInfo;
    const agent = host?.agents?.get(agentId) ?? host?.agentDetails?.get(agentId);
    // COMPAT(agentMcpServers): added after v0.23.2, remove the gate once the host floor supports it.
    return (
      serverInfo?.features?.agentMcpServers === true &&
      (serverInfo.permissions === undefined || serverInfo.permissions.includes("workspace.read")) &&
      agent?.provider === "claude" &&
      !agent.archivedAt
    );
  });
}
