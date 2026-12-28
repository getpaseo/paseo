import { useEffect } from "react";
import { useSessionStore } from "@/stores/session-store";

/**
 * Keeps an agent's transcript while its chat panel is mounted, hidden or not. Call it from the
 * panel itself: the message list mounts only once history arrives, and a chat can be hidden first.
 */
export function useMountedAgentTimeline(serverId: string, agentId: string | undefined): void {
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  // A passive effect on purpose: a hidden panel stays mounted but loses its layout effects.
  useEffect(() => {
    if (!agentId || !hasSession) return;
    return useSessionStore.getState().mountAgentTimeline(serverId, agentId);
  }, [agentId, hasSession, serverId]);
}
