import { useEffect } from "react";
import { useSessionStore } from "@/stores/session-store";

/**
 * Keeps a chat's transcript in memory while the caller is mounted, including while it is hidden,
 * as a background tab or a retained workspace is.
 */
export function useMountedAgentTimeline(serverId: string, agentId: string | null | undefined) {
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  // A passive effect on purpose: a hidden panel stays mounted but loses its layout effects.
  useEffect(() => {
    if (!agentId || !hasSession) return;
    return useSessionStore.getState().mountAgentTimeline(serverId, agentId);
  }, [agentId, hasSession, serverId]);
}
