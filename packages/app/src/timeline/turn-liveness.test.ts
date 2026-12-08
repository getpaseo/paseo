import { describe, expect, it } from "vitest";
import { reduceTurnLiveness, resolveTurnPresentation, TURN_LIVENESS_IDLE } from "./turn-liveness";

describe("turn activity", () => {
  const startedAt = new Date("2026-07-31T10:00:00.000Z");

  it("ignores a terminal event for another turn", () => {
    const open = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "stream_open",
      turn: { turnId: "turn-2", startedAt },
    });

    expect(reduceTurnLiveness(open, { type: "stream_close", turnId: "turn-1" })).toBe(open);
  });

  it("replaces activity from an authoritative snapshot", () => {
    const open = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt },
    });

    expect(reduceTurnLiveness(open, { type: "snapshot", activeTurn: null })).toEqual(
      TURN_LIVENESS_IDLE,
    );
  });

  it("opens an autonomous turn from an authoritative snapshot", () => {
    expect(
      reduceTurnLiveness(TURN_LIVENESS_IDLE, {
        type: "snapshot",
        activeTurn: { turnId: "autonomous-turn-1", startedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: "autonomous-turn-1",
      startedAt,
      cancellationRequestId: null,
    });
  });

  it("does not let an old cancel completion clear the current request", () => {
    const first = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "cancellation_started",
      requestId: 1,
    });
    const second = reduceTurnLiveness(first, { type: "cancellation_started", requestId: 2 });

    expect(reduceTurnLiveness(second, { type: "cancellation_settled", requestId: 1 })).toBe(second);
  });

  it("keeps cancellation pending across submission-to-turn handoff", () => {
    const canceling = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "cancellation_started",
      requestId: 1,
    });

    expect(
      reduceTurnLiveness(canceling, {
        type: "stream_open",
        turn: { turnId: "turn-1", startedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: "turn-1",
      startedAt,
      cancellationRequestId: 1,
    });
  });

  it("keeps submission-only activity untimed", () => {
    expect(resolveTurnPresentation(TURN_LIVENESS_IDLE, true)).toEqual({
      isActive: true,
      isCancelling: false,
      startedAt: null,
      turnId: null,
    });
  });

  it("does not re-open a turn from a lagging snapshot after stream_close ended it", () => {
    const open = reduceTurnLiveness(TURN_LIVENESS_IDLE, {
      type: "stream_open",
      turn: { turnId: "turn-1", startedAt },
    });
    const closed = reduceTurnLiveness(open, { type: "stream_close", turnId: "turn-1" });
    expect(closed.phase).toBe("idle");

    // A stale running snapshot for the just-closed turn must not flash it back to open.
    const afterStaleSnapshot = reduceTurnLiveness(closed, {
      type: "snapshot",
      activeTurn: { turnId: "turn-1", startedAt },
    });
    expect(afterStaleSnapshot).toBe(closed);
    expect(resolveTurnPresentation(afterStaleSnapshot, false).isActive).toBe(false);

    // An idle snapshot (including an empty directory catch-up) preserves the closed turn marker
    // so a delayed running snapshot for the same turn still cannot re-open it.
    const afterIdleSnapshot = reduceTurnLiveness(afterStaleSnapshot, {
      type: "snapshot",
      activeTurn: null,
    });
    expect(afterIdleSnapshot).toBe(closed);
    expect(
      reduceTurnLiveness(afterIdleSnapshot, {
        type: "snapshot",
        activeTurn: { turnId: "turn-1", startedAt },
      }),
    ).toBe(closed);

    // A stale stream_open (such as a late steered user_message) for the closed turn must not re-open it.
    expect(
      reduceTurnLiveness(closed, {
        type: "stream_open",
        turn: { turnId: "turn-1", startedAt },
      }),
    ).toBe(closed);

    // A snapshot for a different turn still opens immediately.
    const nextStartedAt = new Date("2026-07-31T10:01:00.000Z");
    expect(
      reduceTurnLiveness(closed, {
        type: "snapshot",
        activeTurn: { turnId: "turn-2", startedAt: nextStartedAt },
      }),
    ).toEqual({
      phase: "open",
      turnId: "turn-2",
      startedAt: nextStartedAt,
      cancellationRequestId: null,
    });
  });
});
