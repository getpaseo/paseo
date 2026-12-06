import { create } from "zustand";

/**
 * A request to open an agent's chat on one message, such as a Command Center message result.
 * The position is the one chat find addresses: the timeline epoch and the displayed message's
 * `seq`. The query is what found it, so the chat can mark the match it lands on.
 */
export interface MessageJumpRequest {
  id: number;
  serverId: string;
  agentId: string;
  epoch: string;
  seq: number;
  role: "user" | "assistant";
  query: string;
  requestedAt: number;
}

export type MessageJumpInput = Omit<MessageJumpRequest, "id" | "requestedAt">;

/**
 * A chat that has not opened by then never will for this request: its route failed or the
 * user went elsewhere. Opening that chat later must not jump on its own.
 */
export const MESSAGE_JUMP_TTL_MS = 30_000;

interface MessageJumpState {
  request: MessageJumpRequest | null;
}

let nextRequestId = 0;

const useMessageJumpStore = create<MessageJumpState>(() => ({ request: null }));

/** Asks the chat of `input.agentId` to land on a message the next time it is shown. */
export function requestMessageJump(input: MessageJumpInput): void {
  nextRequestId += 1;
  useMessageJumpStore.setState({
    request: { ...input, id: nextRequestId, requestedAt: Date.now() },
  });
}

/** The pending request for this agent's chat, if any. */
export function useMessageJumpRequest(
  serverId: string,
  agentId: string,
): MessageJumpRequest | null {
  return useMessageJumpStore((state) =>
    state.request?.serverId === serverId && state.request.agentId === agentId
      ? state.request
      : null,
  );
}

/**
 * Takes the request so exactly one chat acts on it. Returns false when another chat already
 * took it, or when it has expired.
 */
export function takeMessageJump(request: MessageJumpRequest, now = Date.now()): boolean {
  if (useMessageJumpStore.getState().request?.id !== request.id) return false;
  useMessageJumpStore.setState({ request: null });
  return now - request.requestedAt <= MESSAGE_JUMP_TTL_MS;
}
