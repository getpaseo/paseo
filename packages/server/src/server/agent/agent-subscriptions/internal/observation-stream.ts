import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getAgentStreamEventTurnId, type TurnTerminalEvent } from "../../agent-sdk-types.js";
import type {
  AgentFrame,
  AgentObservation,
  HostObservation,
  ObservedAgent,
} from "../../host-operations/index.js";
import type { SubscriptionObservationSession } from "../index.js";
import type { AgentSubscription } from "../store.js";
import {
  createObservationBuffer,
  type SubscriptionObservationEvent,
} from "./observation-buffer.js";
import type { ReportTracker } from "./report-tracker.js";

type ObservationReportTracker = Pick<ReportTracker, "onActivity">;

interface ObservationScope {
  use<T>(
    serverId: string | undefined,
    action: (host: HostObservation) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

/** The outcome a settled agent's own state describes. */
function settledOutcome(snapshot: AgentSnapshotPayload | null) {
  return {
    kind: "outcome" as const,
    status: snapshot?.status === "error" ? ("error" as const) : ("idle" as const),
    final: snapshot,
    error: snapshot?.lastError ?? null,
    turnId: snapshot?.lastSettledTurnId ?? undefined,
  };
}

function initialEvent(current: ObservedAgent | null): SubscriptionObservationEvent {
  const snapshot = current?.snapshot ?? null;
  if (current && snapshot && !snapshot.archivedAt) {
    if (snapshot.pendingPermissions.length > 0) return { kind: "permission", snapshot };
    if (current.active) return { kind: "activity", snapshot };
  }
  return { ...settledOutcome(snapshot), fromInitial: true };
}

function turnEndEvent(
  { snapshot }: ObservedAgent,
  event: TurnTerminalEvent,
  managedCompletion: boolean,
): SubscriptionObservationEvent {
  const settled = settledOutcome(snapshot);
  const outcome = { ...settled, turnId: getAgentStreamEventTurnId(event) ?? settled.turnId };
  if (event.type === "turn_failed") {
    return { ...outcome, status: "error", error: event.error.trim() || outcome.error };
  }
  // A claimed follow-up projects as running before admission. Managed watches need the
  // terminal identity in case that claim is released without another turn starting.
  const claimed = managedCompletion && event.nextTurnPending && snapshot.nextTurnPending;
  if (
    !claimed &&
    (event.nextTurnPending || snapshot.status === "running" || snapshot.status === "initializing")
  ) {
    return { kind: "activity", snapshot };
  }
  return event.type === "turn_canceled" ? { ...outcome, reason: "was canceled" } : outcome;
}

function stateEvent(agent: ObservedAgent | null): SubscriptionObservationEvent {
  const snapshot = agent?.snapshot ?? null;
  if (!agent || !snapshot || snapshot.archivedAt) return { kind: "state_change", snapshot };
  if (snapshot.status === "error") return settledOutcome(snapshot);
  return { kind: agent.active ? "activity" : "state_change", snapshot };
}

function observeFrame(
  buffer: ReturnType<typeof createObservationBuffer>,
  reportTracker: ObservationReportTracker | undefined,
  frame: AgentFrame,
  managedCompletion: boolean,
): void {
  switch (frame.kind) {
    case "state": {
      const event = stateEvent(frame.agent);
      if (event.kind === "outcome") {
        reportTracker?.onActivity({ type: "turn_ended", turnId: event.turnId });
      }
      buffer.push(event);
      return;
    }
    case "out_of_band_completed":
      buffer.push({ kind: frame.kind, snapshot: frame.agent.snapshot, commandId: frame.commandId });
      return;
    case "waits_changed":
      buffer.push({ kind: "state_change", snapshot: frame.agent.snapshot });
      return;
    case "turn_started":
      reportTracker?.onActivity({ type: "turn_started", turnId: frame.turnId });
      buffer.push({ kind: "activity", snapshot: null }, frame.turnId);
      return;
    case "tool_call": {
      const { callId, name, status } = frame.item;
      reportTracker?.onActivity({ type: "tool_call", turnId: frame.turnId, callId, name, status });
      return;
    }
    case "permission_requested": {
      const snapshot = { ...frame.agent.snapshot, pendingPermissions: [frame.request] };
      buffer.push({ kind: "permission", snapshot });
      return;
    }
    case "permission_resolved":
      buffer.resolved(frame.requestId);
      return;
    case "turn_ended": {
      const event = turnEndEvent(frame.agent, frame.event, managedCompletion);
      const turnId =
        event.kind === "outcome" ? event.turnId : getAgentStreamEventTurnId(frame.event);
      reportTracker?.onActivity({ type: "turn_ended", turnId });
      buffer.push(event, getAgentStreamEventTurnId(frame.event));
    }
  }
}

/** Opens one continuous observation session feeding an ordered buffer. */
export async function openSubscriptionObservation(input: {
  resolver: ObservationScope;
  record: AgentSubscription;
  signal: AbortSignal;
  reportTracker?: ObservationReportTracker;
  holdPermissionNotices?: () => boolean;
  buffer?: ReturnType<typeof createObservationBuffer>;
}): Promise<SubscriptionObservationSession> {
  const { resolver, record, signal, reportTracker, holdPermissionNotices } = input;
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = input.buffer ?? createObservationBuffer(lifetime, holdPermissionNotices);

  let resolveOpened: (observed: AgentObservation) => void = () => {};
  let rejectOpened: (error: unknown) => void = () => {};
  const opened = new Promise<AgentObservation>((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });

  const route = resolver
    .use(
      record.targetServerId ?? undefined,
      async (host) => {
        // Frames that arrive while the agent is read are newer than what the read returns.
        let newerFrames: AgentFrame[] | null = [];
        const observe = (frame: AgentFrame) =>
          observeFrame(buffer, reportTracker, frame, record.managedCompletion === true);
        const observed = await host.observe(
          record.targetAgentId,
          (frame) => {
            if (newerFrames) newerFrames.push(frame);
            else observe(frame);
          },
          lifetime,
          (error) => buffer.fail(error),
        );
        const initial = initialEvent(observed.current);
        if (initial.kind === "outcome" && initial.turnId) {
          const hasNewerTurn = newerFrames.some(
            ({ kind }) => kind === "turn_started" || kind === "turn_ended",
          );
          reportTracker?.onActivity({ type: "turn_ended", turnId: initial.turnId, hasNewerTurn });
        }
        buffer.push(initial);
        const replayed = newerFrames;
        newerFrames = null;
        for (const frame of replayed) observe(frame);
        resolveOpened(observed);

        try {
          if (!lifetime.aborted) {
            await new Promise<void>((resolve) =>
              lifetime.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
        } finally {
          await observed.release();
        }
      },
      lifetime,
    )
    .catch((error) => {
      rejectOpened(error);
      buffer.fail(error);
    });

  let observed: AgentObservation;
  try {
    observed = await opened;
  } catch (error) {
    controller.abort();
    buffer.dispose();
    await route;
    throw error;
  }

  return {
    next: () => buffer.next(),
    readTurnReply: (turnId) => observed.readTurnReply(turnId),
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
