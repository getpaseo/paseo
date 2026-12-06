import { useCallback, useEffect, useRef, useState } from "react";
import { takeMessageJump, useMessageJumpRequest } from "../message-jump";
import type { ChatFindModel } from "./model";

/** How long the message a jump landed on stays marked. */
export const LANDED_MARK_MS = 2400;

interface LandingSnapshot {
  open: boolean;
  phase: ReturnType<ChatFindModel["getSnapshot"]>["phase"];
  selectedItemId: string | null;
}

/**
 * Lands this chat on a message another surface found (a Command Center message result). The
 * chat find model does the work, so the jump resolves and loads the message exactly as find
 * would, but no find widget opens: the chat scrolls to the message, marks it briefly, and the
 * model closes. `landing` is true while that runs, so web can keep its widget hidden.
 */
export function useMessageJumpLanding(input: {
  model: ChatFindModel;
  state: LandingSnapshot;
  serverId: string;
  agentId: string;
  /** Null until the daemon has served this chat's timeline; nothing can be found before. */
  epoch: string | null;
  active: boolean;
  onJumpError?: () => void;
}): { landing: boolean; stopLanding(): void } {
  const { model, state, serverId, agentId, epoch, active } = input;
  const [landing, setLanding] = useState(false);
  const reportJumpError = useRef(input.onJumpError);
  reportJumpError.current = input.onJumpError;

  const jump = useMessageJumpRequest(serverId, agentId);
  useEffect(() => {
    if (!jump || !active || epoch === null || !takeMessageJump(jump)) return;
    setLanding(true);
    model.openAt(jump.query, jump);
  }, [active, epoch, jump, model]);

  useEffect(() => {
    if (!landing) return;
    // Read the model, not the render: a close from anywhere ends the landing.
    if (!model.getSnapshot().open) {
      setLanding(false);
      return;
    }
    if (state.phase === "error" || (state.phase === "ready" && !state.selectedItemId)) {
      model.close();
      reportJumpError.current?.();
      return;
    }
    if (state.phase !== "ready") return;
    const timer = setTimeout(model.close, LANDED_MARK_MS);
    return () => clearTimeout(timer);
  }, [landing, model, state.open, state.phase, state.selectedItemId]);

  const stopLanding = useCallback(() => setLanding(false), []);
  return { landing, stopLanding };
}
