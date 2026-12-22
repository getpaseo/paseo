import { useEffect } from "react";
import { useStableEvent } from "@/hooks/use-stable-event";

/**
 * Prompt jumps asked for from outside an agent's chat, such as a plugin opening an agent at one
 * of its prompts. The request is filed before navigation and the chat takes it once its timeline
 * has loaded, so it lands on a chat that mounts later. Keyed by host and agent; a newer request
 * for the same agent replaces an older one.
 */
const requests = new Map<string, { seq: number; expiresAt: number }>();
const listeners = new Set<() => void>();
// An open that never shows the chat (host offline, reader moved on) must not jump a later visit.
const REQUEST_TTL_MS = 60_000;

// Navigation accepts padded IDs and the chat sees them trimmed.
function requestKey(serverId: string, agentId: string): string {
  return `${serverId.trim()}\u0000${agentId.trim()}`;
}

/** Throws for a `seq` that cannot be a timeline position, before the caller navigates. */
export function requestPromptJump(input: { serverId: string; agentId: string; seq: number }) {
  if (!Number.isInteger(input.seq) || input.seq < 0) {
    throw new Error("seq must be a non-negative integer.");
  }
  requests.set(requestKey(input.serverId, input.agentId), {
    seq: input.seq,
    expiresAt: Date.now() + REQUEST_TTL_MS,
  });
  for (const listener of listeners) listener();
}

export function takePromptJump(serverId: string, agentId: string): number | undefined {
  const key = requestKey(serverId, agentId);
  const request = requests.get(key);
  requests.delete(key);
  return request && request.expiresAt > Date.now() ? request.seq : undefined;
}

/**
 * Takes this chat's pending request once its timeline has loaded and its panel is active. A chat
 * that cannot jump still takes it, so a request does not wait for a later mount of the agent.
 */
export function usePromptJumpRequests(input: {
  serverId: string;
  agentId: string;
  timelineEpoch: string | null;
  historyReady: boolean;
  active: boolean;
  canJump: boolean;
  jump: (seq: number) => void;
}): void {
  const { serverId, agentId } = input;
  const ready = input.timelineEpoch !== null && input.historyReady && input.active;
  const take = useStableEvent(() => {
    const seq = takePromptJump(serverId, agentId);
    if (seq !== undefined && input.canJump) input.jump(seq);
  });
  useEffect(() => {
    if (!ready) return;
    take();
    listeners.add(take);
    return () => {
      listeners.delete(take);
    };
  }, [agentId, ready, serverId, take]);
}
