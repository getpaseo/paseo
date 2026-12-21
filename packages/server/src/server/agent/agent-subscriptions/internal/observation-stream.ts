import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  hasNextTurnPending,
  isTerminalTurnStreamEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { isRemoteSnapshotActive, type HostObservation } from "../../host-operations/index.js";
import type { SubscriptionObservationSession } from "../index.js";
import type { AgentSubscription } from "../store.js";
import {
  createObservationBuffer,
  type SubscriptionObservationEvent,
} from "./observation-buffer.js";
import type { ReportTracker } from "./report-tracker.js";

type ObservationReportTracker = Pick<ReportTracker, "onActivity" | "isReported">;

interface ObservationScope {
  use<T>(
    serverId: string | undefined,
    action: (host: HostObservation) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}

function isToolCallStreamEvent(event: AgentStreamEvent | undefined): event is Extract<
  AgentStreamEvent,
  { type: "timeline" }
> & {
  item: Extract<Extract<AgentStreamEvent, { type: "timeline" }>["item"], { type: "tool_call" }>;
} {
  return event?.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage;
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

function observeTurnTerminalFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload | null;
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_canceled" | "turn_failed" }>;
  reportTracker?: ObservationReportTracker;
}): void {
  const { buffer, snapshot, event, reportTracker } = input;
  const eventTurnId = getAgentStreamEventTurnId(event);
  if (hasNextTurnPending(event)) {
    reportTracker?.onActivity({ type: "turn_completed", turnId: eventTurnId });
    buffer.push({ kind: "activity", snapshot, turnId: eventTurnId ?? null });
    return;
  }
  if (!snapshot) {
    buffer.push({ kind: "state_change", snapshot: null });
    return;
  }
  const turnId = eventTurnId ?? snapshot.lastSettledTurnId ?? null;
  reportTracker?.onActivity({ type: "turn_completed", turnId: turnId ?? undefined });
  const isFailed = event.type === "turn_failed";
  if (!isFailed && (snapshot.status === "running" || snapshot.status === "initializing")) {
    buffer.push({ kind: "activity", snapshot, turnId });
    return;
  }
  const cleanCompletion = snapshot.status === "idle" && event.type === "turn_completed";
  const reportedToCaller =
    reportTracker && cleanCompletion ? reportTracker.isReported(turnId ?? undefined) : undefined;
  buffer.push({
    kind: "outcome",
    status: isFailed || snapshot.status === "error" ? "error" : "idle",
    final: snapshot,
    error: extractTurnError(snapshot, event),
    ...(event.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    turnId,
    ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
  });
}

function observeSnapshotFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
}): void {
  const { buffer, snapshot, reportTracker, isRemote } = input;
  if (snapshot.archivedAt) {
    buffer.push({ kind: "state_change", snapshot });
    return;
  }
  const turnId = snapshot.lastSettledTurnId ?? null;
  if (snapshot.status === "error") {
    buffer.push({
      kind: "outcome",
      status: "error",
      final: snapshot,
      error: snapshot.lastError ?? null,
      turnId,
    });
    return;
  }
  if (isSnapshotActive(snapshot, isRemote)) {
    buffer.push({ kind: "activity", snapshot, turnId: null });
    return;
  }
  if (turnId) {
    reportTracker?.onActivity({ type: "turn_completed", turnId });
    const reportedToCaller = reportTracker ? reportTracker.isReported(turnId) : undefined;
    buffer.push({
      kind: "outcome",
      status: "idle",
      final: snapshot,
      error: null,
      turnId,
      ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
    });
    return;
  }
  if (isRemote || snapshot.status === "idle") {
    buffer.push({
      kind: "state_change",
      snapshot,
      ...(reportTracker ? { reportedToCaller: reportTracker.isReported() } : {}),
    });
  }
}

function observeFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload | null;
  event?: AgentStreamEvent;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
}): void {
  const { buffer, snapshot, event, reportTracker, isRemote } = input;
  if (isToolCallStreamEvent(event)) {
    reportTracker?.onActivity({
      type: "tool_call",
      callId: event.item.callId,
      name: event.item.name,
      status: event.item.status,
      turnId: getAgentStreamEventTurnId(event),
    });
    return;
  }
  if (event?.type === "turn_started") {
    const turnId = getAgentStreamEventTurnId(event) ?? null;
    reportTracker?.onActivity({ type: "turn_started", turnId: turnId ?? undefined });
    buffer.push({ kind: "activity", snapshot, turnId });
    return;
  }
  if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
    return;
  }
  if (isTerminalTurnStreamEvent(event)) {
    observeTurnTerminalFrame({ buffer, snapshot, event, reportTracker });
    return;
  }
  if (!snapshot) {
    buffer.push({ kind: "state_change", snapshot: null });
    return;
  }
  if (event?.type === "permission_requested") {
    buffer.push({
      kind: "permission",
      snapshot: { ...snapshot, pendingPermissions: [event.request] },
    });
    return;
  }
  if (event?.type === "background_work") {
    buffer.push({
      kind: "state_change",
      snapshot,
      ...(reportTracker
        ? { reportedToCaller: reportTracker.isReported(snapshot.lastSettledTurnId ?? undefined) }
        : {}),
    });
    return;
  }
  observeSnapshotFrame({ buffer, snapshot, reportTracker, isRemote });
}

function initialEvent(
  snapshot: AgentSnapshotPayload | null,
  buffer: ReturnType<typeof createObservationBuffer>,
  isRemote: boolean,
  isInitialActive?: () => boolean,
): SubscriptionObservationEvent {
  if (!snapshot) {
    return {
      kind: "outcome",
      status: "idle",
      final: null,
      error: null,
      turnId: null,
      fromInitial: true,
    };
  }
  if (snapshot.archivedAt) {
    return { kind: "state_change", snapshot };
  }
  // Drop permissions already resolved by live frames delivered during host.observe().
  const pendingPermissions = snapshot.pendingPermissions.filter(
    (request) => !buffer.isPermissionResolved(request.id),
  );
  const current =
    pendingPermissions.length === snapshot.pendingPermissions.length
      ? snapshot
      : { ...snapshot, pendingPermissions };

  if (current.pendingPermissions.length > 0) {
    return { kind: "permission", snapshot: current };
  }
  if (isSnapshotActive(current, isRemote) || isInitialActive?.()) {
    return { kind: "activity", snapshot: current, turnId: null };
  }
  const turnId = current.lastSettledTurnId ?? null;
  if (current.status === "error") {
    return {
      kind: "outcome",
      status: "error",
      final: current,
      error: current.lastError ?? null,
      turnId,
      fromInitial: true,
    };
  }
  return {
    kind: "outcome",
    status: "idle",
    final: current,
    error: null,
    turnId,
    fromInitial: true,
  };
}

/** Opens one continuous observation session feeding an ordered buffer. */
export async function openSubscriptionObservation(input: {
  resolver: ObservationScope;
  record: AgentSubscription;
  signal: AbortSignal;
  reportTracker?: ObservationReportTracker;
  holdPermissionNotices?: () => boolean;
  isInitialActive?: () => boolean;
}): Promise<SubscriptionObservationSession> {
  const { resolver, record, signal, reportTracker, holdPermissionNotices, isInitialActive } = input;
  signal.throwIfAborted();
  const isRemote = record.targetServerId !== null;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = createObservationBuffer(lifetime, holdPermissionNotices);

  let opened!: (host: HostObservation) => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<HostObservation>((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });

  const route = resolver
    .use(
      record.targetServerId ?? undefined,
      async (host) => {
        const { current, release } = await host.observe(
          record.targetAgentId,
          (snapshot, event) => observeFrame({ buffer, snapshot, event, reportTracker, isRemote }),
          lifetime,
          (error) => buffer.fail(error),
        );

        try {
          lifetime.throwIfAborted();
          buffer.push(initialEvent(current, buffer, isRemote, isInitialActive));
          opened(host);

          if (!lifetime.aborted) {
            await new Promise<void>((resolve) =>
              lifetime.addEventListener("abort", () => resolve(), { once: true }),
            );
          }
        } finally {
          await release();
        }
      },
      lifetime,
    )
    .catch((error) => {
      failed(error);
      buffer.fail(error);
    });

  let activeHost: HostObservation;
  try {
    activeHost = await ready;
  } catch (error) {
    controller.abort();
    buffer.dispose();
    await route;
    throw error;
  }

  return {
    next: () => buffer.next(),
    readTurnReply: (turnId, readSignal) =>
      activeHost.readTurnReply(
        record.targetAgentId,
        turnId,
        AbortSignal.any([lifetime, readSignal]),
      ),
    isCanceled: (turnId) => buffer.isCanceled(turnId),
    isPermissionResolved: (requestId) => buffer.isPermissionResolved(requestId),
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
