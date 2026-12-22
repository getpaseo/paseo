import { useEffect } from "react";
import { create } from "zustand";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSessionStore } from "@/stores/session-store";

interface PromptJump {
  serverId: string;
  agentId: string;
  seq: number;
}

// An open that never shows the chat (host offline, reader moved on) must not jump a later visit.
const EXPIRES_AFTER_MS = 60_000;

/** The prompt the last agent navigation asked for, until that agent's chat has loaded. */
const usePromptJumpStore = create<{ pending: (PromptJump & { expiresAt: number }) | null }>(() => ({
  pending: null,
}));

export function requestPromptJump({ serverId, agentId, seq }: PromptJump): void {
  if (!Number.isInteger(seq) || seq < 0) throw new Error("seq must be a non-negative integer.");
  const expiresAt = Date.now() + EXPIRES_AFTER_MS;
  usePromptJumpStore.setState({ pending: { serverId, agentId, seq, expiresAt } });
}

/** Runs the jump requested for this chat once `ready`: its timeline is loaded and on screen. */
export function usePromptJump(input: {
  serverId: string;
  agentId: string;
  ready: boolean;
  jump: (seq: number) => void;
}): void {
  const { serverId, agentId, ready } = input;
  const pending = usePromptJumpStore((state) =>
    state.pending?.serverId === serverId && state.pending.agentId === agentId
      ? state.pending
      : null,
  );
  // Hosts without the outline cannot merge the page around an unloaded prompt.
  const isSupported = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.agentTimelinePromptIndex === true,
  );
  const jump = useStableEvent(input.jump);
  useEffect(() => {
    if (!pending || !ready || !isSupported) return;
    usePromptJumpStore.setState({ pending: null });
    if (Date.now() < pending.expiresAt) jump(pending.seq);
  }, [isSupported, jump, pending, ready]);
}
