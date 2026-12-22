import { useEffect } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useSessionStore } from "@/stores/session-store";

// The view retains its last visible transcript. Selecting a stable value here
// also prevents incoming chunks from scheduling React work in a hidden panel.
// Revealing the panel reads the current tail directly from the model.
// A mounted reader, hidden or not, also keeps the transcript in memory.
export function useAgentStreamTail(serverId: string, agentId: string | undefined) {
  const active = useRetainedPanelActive();
  const hasSession = useSessionStore((state) => Boolean(state.sessions[serverId]));
  // A passive effect on purpose: a hidden panel stays mounted but loses its layout effects.
  useEffect(() => {
    if (!agentId || !hasSession) return;
    return useSessionStore.getState().mountAgentTimeline(serverId, agentId);
  }, [agentId, hasSession, serverId]);
  return useSessionStore((state) =>
    active && agentId ? state.sessions[serverId]?.agentStreamTail.get(agentId) : undefined,
  );
}
