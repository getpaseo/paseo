export interface ActiveTurnIdentity {
  turnId: string | null;
  startedAt: Date | null;
}

export type TurnLiveness =
  | { phase: "idle"; cancellationRequestId: number | null; closedTurnId?: string }
  | { phase: "pending_next"; cancellationRequestId: number | null; closedTurnId?: string }
  | {
      phase: "open";
      turnId: string | null;
      startedAt: Date | null;
      cancellationRequestId: number | null;
    };

export type TurnLivenessTransition =
  | { type: "snapshot"; activeTurn: ActiveTurnIdentity | null; nextTurnPending?: boolean }
  | { type: "stream_open"; turn: ActiveTurnIdentity; fromPrompt?: boolean }
  | { type: "stream_close"; turnId: string | null; nextTurnPending?: boolean }
  | { type: "cancellation_started"; requestId: number }
  | { type: "cancellation_settled"; requestId: number }
  | { type: "destructive_close" };

export const TURN_LIVENESS_IDLE: TurnLiveness = {
  phase: "idle",
  cancellationRequestId: null,
};

export function readTurnLiveness(
  turns: ReadonlyMap<string, TurnLiveness>,
  agentId: string,
): TurnLiveness {
  return turns.get(agentId) ?? TURN_LIVENESS_IDLE;
}

export function applyTurnLivenessTransition(
  turns: ReadonlyMap<string, TurnLiveness>,
  agentId: string,
  transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
): Map<string, TurnLiveness> {
  const current = readTurnLiveness(turns, agentId);
  const transitions = Array.isArray(transition) ? transition : [transition];
  const next = transitions.reduce(reduceTurnLiveness, current);
  if (next === current) return turns as Map<string, TurnLiveness>;
  const updated = new Map(turns);
  if (
    next.phase === "idle" &&
    next.cancellationRequestId === null &&
    next.closedTurnId === undefined
  ) {
    updated.delete(agentId);
  } else {
    updated.set(agentId, next);
  }
  return updated;
}

export interface TurnPresentation {
  isActive: boolean;
  isCancelling: boolean;
  startedAt: Date | null;
  turnId: string | null;
}

/**
 * The turn a chat's messages were captured during, kept until the chat has caught up past it.
 * While it is held and the agent reads idle, the messages on screen may be older than the turn's
 * end, so the chat cannot claim the turn is finished yet.
 */
export interface UnsettledTurn {
  turnId: string | null;
  startedAt: Date | null;
}

export function resolveTurnPresentation(
  liveness: TurnLiveness,
  hasActiveSubmission: boolean,
): TurnPresentation {
  if (liveness.phase === "open") {
    return {
      isActive: true,
      isCancelling: liveness.cancellationRequestId !== null,
      startedAt: liveness.startedAt,
      turnId: liveness.turnId,
    };
  }
  if (liveness.phase === "pending_next") {
    return {
      isActive: true,
      isCancelling: liveness.cancellationRequestId !== null,
      startedAt: null,
      turnId: null,
    };
  }
  return {
    isActive: hasActiveSubmission,
    isCancelling: liveness.cancellationRequestId !== null,
    startedAt: null,
    turnId: null,
  };
}

/**
 * What a chat shows for its turn. It differs from the true status only while the agent has
 * finished and the chat's messages have not caught up: the chat keeps showing the running turn, so
 * the completed footer can land with the messages it belongs to.
 */
export function resolveTimelineTurnPresentation(
  turn: TurnPresentation,
  unsettledTurn: UnsettledTurn | undefined,
): TurnPresentation {
  if (turn.isActive || !unsettledTurn) return turn;
  return {
    isActive: true,
    isCancelling: false,
    startedAt: unsettledTurn.startedAt,
    turnId: unsettledTurn.turnId,
  };
}

function closeTurn(
  current: TurnLiveness,
  turnId: string | null,
  nextTurnPending?: boolean,
): TurnLiveness {
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  const targetsDifferentIdentifiedTurn =
    current.phase === "open" &&
    turnId !== null &&
    current.turnId !== null &&
    turnId !== current.turnId;
  if (targetsDifferentIdentifiedTurn) return current;
  // Remember the closed turn id until a newer turn opens or destructive_close resets liveness,
  // so a lagging running snapshot (even after an empty directory catch-up) cannot re-open a turn
  // the stream already ended.
  const closedTurnId = turnId ?? (current.phase === "open" ? current.turnId : current.closedTurnId);
  if (nextTurnPending) {
    return closedTurnId
      ? { phase: "pending_next", cancellationRequestId: null, closedTurnId }
      : { phase: "pending_next", cancellationRequestId: null };
  }
  return closedTurnId
    ? { phase: "idle", cancellationRequestId: null, closedTurnId }
    : TURN_LIVENESS_IDLE;
}

function openTurn(current: TurnLiveness, activeTurn: ActiveTurnIdentity): TurnLiveness {
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  const sameTurn =
    current.phase === "open" &&
    ((activeTurn.turnId !== null && current.turnId === activeTurn.turnId) ||
      (activeTurn.turnId === null && current.turnId === null));
  return {
    phase: "open",
    turnId: activeTurn.turnId,
    startedAt: sameTurn ? (current.startedAt ?? activeTurn.startedAt) : activeTurn.startedAt,
    cancellationRequestId:
      sameTurn || current.phase !== "open" ? current.cancellationRequestId : null,
  };
}

function isClosedTurnId(current: TurnLiveness, turnId: string | null): boolean {
  return (
    current.phase !== "open" &&
    current.closedTurnId !== undefined &&
    turnId !== null &&
    turnId === current.closedTurnId
  );
}

function reduceSnapshotTurnLiveness(
  current: TurnLiveness,
  transition: Extract<TurnLivenessTransition, { type: "snapshot" }>,
): TurnLiveness {
  if (!transition.activeTurn) {
    if (transition.nextTurnPending) {
      if (current.phase === "pending_next") return current;
      return current.phase === "idle" && current.closedTurnId !== undefined
        ? {
            phase: "pending_next",
            cancellationRequestId: current.cancellationRequestId,
            closedTurnId: current.closedTurnId,
          }
        : { phase: "pending_next", cancellationRequestId: current.cancellationRequestId };
    }
    if (current.phase === "idle") {
      return current.cancellationRequestId === null
        ? current
        : { ...current, cancellationRequestId: null };
    }
    return TURN_LIVENESS_IDLE;
  }
  if (isClosedTurnId(current, transition.activeTurn.turnId)) {
    return current;
  }
  return openTurn(current, transition.activeTurn);
}

export function reduceTurnLiveness(
  current: TurnLiveness,
  transition: TurnLivenessTransition,
): TurnLiveness {
  if (transition.type === "destructive_close") return TURN_LIVENESS_IDLE;

  if (transition.type === "cancellation_started") {
    if (current.cancellationRequestId === transition.requestId) return current;
    return { ...current, cancellationRequestId: transition.requestId };
  }

  if (transition.type === "cancellation_settled") {
    if (current.cancellationRequestId !== transition.requestId) return current;
    return { ...current, cancellationRequestId: null };
  }

  if (transition.type === "stream_close") {
    return closeTurn(current, transition.turnId, transition.nextTurnPending);
  }

  if (transition.type === "snapshot") {
    return reduceSnapshotTurnLiveness(current, transition);
  }

  if (
    transition.fromPrompt &&
    current.phase === "open" &&
    current.turnId !== null &&
    transition.turn.turnId !== null &&
    current.turnId !== transition.turn.turnId
  ) {
    return current;
  }
  if (isClosedTurnId(current, transition.turn.turnId)) {
    return current;
  }
  return openTurn(current, transition.turn);
}
