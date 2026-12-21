import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  isTerminalTurnStreamEvent,
  isWorkToolCallEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import {
  isRemoteSnapshotActive,
  type AgentObservation,
  type HostObservation,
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

function extractTurnError(
  snapshot: AgentSnapshotPayload,
  event: AgentStreamEvent | undefined,
): string | null {
  if (event?.type === "turn_failed" && event.error.trim().length > 0) {
    return event.error;
  }
  return snapshot.lastError ?? null;
}

function isSnapshotActive(snapshot: AgentSnapshotPayload, isRemote: boolean): boolean {
  if (isRemote) return isRemoteSnapshotActive(snapshot);
  return (
    snapshot.status === "running" ||
    snapshot.status === "initializing" ||
    (snapshot.waitingOn ?? 0) > 0 ||
    snapshot.pendingPermissions.length > 0
  );
}

function initialEvent(
  current: AgentSnapshotPayload | null,
  isRemote: boolean,
): SubscriptionObservationEvent {
  if (current && !current.archivedAt) {
    if (current.pendingPermissions.length > 0) return { kind: "permission", snapshot: current };
    if (isSnapshotActive(current, isRemote)) return { kind: "activity", snapshot: current };
  }
  return {
    kind: "outcome",
    status: current?.status === "error" ? "error" : "idle",
    final: current,
    error: current?.lastError ?? null,
    turnId: current?.lastSettledTurnId ?? undefined,
    fromInitial: true,
  };
}

interface FrameContext {
  buffer: ReturnType<typeof createObservationBuffer>;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
}

function observeTurnEnd(
  { buffer, reportTracker }: FrameContext,
  snapshot: AgentSnapshotPayload,
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_canceled" | "turn_failed" }>,
): void {
  const eventTurnId = getAgentStreamEventTurnId(event);
  const handingOffToNextTurn =
    event.type !== "turn_failed" &&
    (event.nextTurnPending || snapshot.status === "running" || snapshot.status === "initializing");
  if (handingOffToNextTurn) {
    reportTracker?.onActivity({ type: "turn_ended", turnId: eventTurnId });
    buffer.push({ kind: "activity", snapshot });
    return;
  }
  const turnId = eventTurnId ?? snapshot.lastSettledTurnId ?? undefined;
  reportTracker?.onActivity({ type: "turn_ended", turnId });
  buffer.push({
    kind: "outcome",
    status: event.type === "turn_failed" || snapshot.status === "error" ? "error" : "idle",
    final: snapshot,
    error: extractTurnError(snapshot, event),
    ...(event.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    turnId,
  });
}

function observeSnapshot(
  { buffer, isRemote }: FrameContext,
  snapshot: AgentSnapshotPayload | null,
): void {
  if (!snapshot || snapshot.archivedAt) {
    buffer.push({ kind: "state_change", snapshot });
  } else if (snapshot.status === "error") {
    buffer.push({
      kind: "outcome",
      status: "error",
      final: snapshot,
      error: snapshot.lastError ?? null,
      turnId: snapshot.lastSettledTurnId ?? undefined,
    });
  } else if (isSnapshotActive(snapshot, isRemote)) {
    buffer.push({ kind: "activity", snapshot });
  } else if (isRemote || snapshot.status === "idle") {
    buffer.push({ kind: "state_change", snapshot });
  }
}

function observeFrame(
  context: FrameContext,
  snapshot: AgentSnapshotPayload | null,
  event?: AgentStreamEvent,
): void {
  const { buffer, reportTracker } = context;
  if (event && isWorkToolCallEvent(event)) {
    const { callId, name, status } = event.item;
    const turnId = getAgentStreamEventTurnId(event);
    reportTracker?.onActivity({ type: "tool_call", turnId, callId, name, status });
  } else if (event?.type === "turn_started") {
    reportTracker?.onActivity({ type: "turn_started", turnId: getAgentStreamEventTurnId(event) });
    buffer.push({ kind: "activity", snapshot });
  } else if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
  } else if (snapshot && event?.type === "permission_requested") {
    buffer.push({
      kind: "permission",
      snapshot: { ...snapshot, pendingPermissions: [event.request] },
    });
  } else if (snapshot && event?.type === "background_work") {
    buffer.push({ kind: "state_change", snapshot });
  } else if (snapshot && event && isTerminalTurnStreamEvent(event)) {
    observeTurnEnd(context, snapshot, event);
  } else {
    observeSnapshot(context, snapshot);
  }
}

/** Opens one continuous observation session feeding an ordered buffer. */
export async function openSubscriptionObservation(input: {
  resolver: ObservationScope;
  record: AgentSubscription;
  signal: AbortSignal;
  reportTracker?: ObservationReportTracker;
  holdPermissionNotices?: () => boolean;
}): Promise<SubscriptionObservationSession> {
  const { resolver, record, signal, reportTracker, holdPermissionNotices } = input;
  signal.throwIfAborted();
  const isRemote = record.targetServerId !== null;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = createObservationBuffer(lifetime, holdPermissionNotices);

  const context: FrameContext = { buffer, reportTracker, isRemote };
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
        const observed = await host.observe(
          record.targetAgentId,
          (snapshot, event) => observeFrame(context, snapshot, event),
          lifetime,
          (error) => buffer.fail(error),
        );
        const initial = initialEvent(observed.current, isRemote);
        if (initial.kind === "outcome" && initial.turnId) {
          reportTracker?.onActivity({ type: "turn_ended", turnId: initial.turnId });
        }
        buffer.pushInitial(initial);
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
