import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getAgentStreamEventTurnId, type AgentStreamEvent } from "../../agent-sdk-types.js";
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

function recordToolActivity(
  event: AgentStreamEvent | undefined,
  reportTracker?: ObservationReportTracker,
): boolean {
  if (event?.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage) {
    reportTracker?.onActivity({
      type: "tool_call",
      callId: event.item.callId,
      name: event.item.name,
      status: event.item.status,
    });
    return true;
  }
  return false;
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
  snapshot: AgentSnapshotPayload;
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_canceled" | "turn_failed" }>;
  lastMessage: string | null;
  reportTracker?: ObservationReportTracker;
  consumeSnapshottedReport?: () => boolean | undefined;
}): void {
  const { buffer, snapshot, event, lastMessage, reportTracker, consumeSnapshottedReport } = input;
  const snapshottedReport = consumeSnapshottedReport?.();
  const handingOffToNextTurn =
    (event.type === "turn_completed" || event.type === "turn_canceled") &&
    (event.nextTurnPending || snapshot.status === "running" || snapshot.status === "initializing");
  if (handingOffToNextTurn) {
    if (snapshottedReport === undefined) reportTracker?.onActivity({ type: "turn_completed" });
    buffer.push({ kind: "activity", snapshot, turnId: getAgentStreamEventTurnId(event) });
    return;
  }
  const cleanCompletion = snapshot.status === "idle" && event.type === "turn_completed";
  const reportedToCaller =
    reportTracker && cleanCompletion
      ? (snapshottedReport ?? reportTracker.isReported())
      : undefined;
  if (snapshottedReport === undefined) reportTracker?.onActivity({ type: "turn_completed" });
  const status = event.type === "turn_failed" || snapshot.status === "error" ? "error" : "idle";
  buffer.push({
    kind: "outcome",
    status,
    final: snapshot,
    lastMessage,
    error: extractTurnError(snapshot, event),
    ...(event.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    turnId: getAgentStreamEventTurnId(event),
    ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
  });
}

function observeSnapshotFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload;
  lastMessage: string | null;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
}): void {
  const { buffer, snapshot, lastMessage, reportTracker, isRemote } = input;
  if (snapshot.archivedAt) {
    buffer.push({ kind: "state_change", snapshot, lastMessage });
    return;
  }
  if (snapshot.status === "error") {
    buffer.push({
      kind: "outcome",
      status: "error",
      final: snapshot,
      lastMessage,
      error: snapshot.lastError ?? null,
    });
    return;
  }
  if (isSnapshotActive(snapshot, isRemote)) {
    buffer.push({ kind: "activity", snapshot });
    return;
  }
  if (isRemote || snapshot.status === "idle") {
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage,
      ...(reportTracker ? { reportedToCaller: reportTracker.isReported() } : {}),
    });
  }
}

function isTerminalTurnEvent(
  event: AgentStreamEvent | undefined,
): event is Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_canceled" | "turn_failed" }
> {
  return (
    event?.type === "turn_completed" ||
    event?.type === "turn_canceled" ||
    event?.type === "turn_failed"
  );
}

function observeFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload | null;
  event?: AgentStreamEvent;
  lastMessage: string | null;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
  preTrackedStreamEvents?: boolean;
  consumeSnapshottedReport?: () => boolean | undefined;
}): void {
  const {
    buffer,
    snapshot,
    event,
    lastMessage,
    reportTracker,
    isRemote,
    preTrackedStreamEvents,
    consumeSnapshottedReport,
  } = input;
  if (recordToolActivity(event, preTrackedStreamEvents ? undefined : reportTracker)) return;

  if (event?.type === "turn_started") {
    if (!preTrackedStreamEvents) reportTracker?.onActivity({ type: "turn_started" });
    buffer.push({ kind: "activity", snapshot, turnId: getAgentStreamEventTurnId(event) });
    return;
  }
  if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
    return;
  }
  if (!snapshot) {
    buffer.push({ kind: "state_change", snapshot: null, lastMessage: null });
    return;
  }
  if (event?.type === "permission_requested") {
    buffer.push({
      kind: "permission",
      snapshot: { ...snapshot, pendingPermissions: [event.request] },
      lastMessage,
    });
    return;
  }
  if (event?.type === "background_work") {
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage,
      ...(reportTracker ? { reportedToCaller: reportTracker.isReported() } : {}),
    });
    return;
  }
  if (isTerminalTurnEvent(event)) {
    observeTurnTerminalFrame({
      buffer,
      snapshot,
      event,
      lastMessage,
      reportTracker,
      consumeSnapshottedReport,
    });
    return;
  }
  observeSnapshotFrame({ buffer, snapshot, lastMessage, reportTracker, isRemote });
}

/** Opens one continuous observation session feeding an ordered buffer. */
export async function openSubscriptionObservation(input: {
  resolver: ObservationScope;
  record: AgentSubscription;
  signal: AbortSignal;
  reportTracker?: ObservationReportTracker;
  holdPermissionNotices?: () => boolean;
  readInitial?: (signal: AbortSignal) => Promise<SubscriptionObservationEvent | null>;
}): Promise<SubscriptionObservationSession> {
  const { resolver, record, signal, reportTracker, holdPermissionNotices, readInitial } = input;
  signal.throwIfAborted();
  const isRemote = record.targetServerId !== null;
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = createObservationBuffer(lifetime, holdPermissionNotices);

  let opened!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });

  const route = resolver
    .use(
      record.targetServerId ?? undefined,
      async (host) => {
        const pendingTurnReports: boolean[] = [];
        let preTrackedStreamEvents = false;
        const onStreamEvent = (event: AgentStreamEvent) => {
          preTrackedStreamEvents = true;
          if (recordToolActivity(event, reportTracker)) return;
          if (event.type === "turn_started") {
            reportTracker?.onActivity({ type: "turn_started" });
            return;
          }
          if (isTerminalTurnEvent(event) && reportTracker) {
            pendingTurnReports.push(reportTracker.isReported());
            reportTracker.onActivity({ type: "turn_completed" });
          }
        };
        const release = await host.observe(
          record.targetAgentId,
          (snapshot, event, lastMessage = null) =>
            observeFrame({
              buffer,
              snapshot,
              event,
              lastMessage,
              reportTracker,
              isRemote,
              preTrackedStreamEvents,
              consumeSnapshottedReport: () =>
                pendingTurnReports.length > 0 ? pendingTurnReports.shift() : undefined,
            }),
          lifetime,
          (error) => buffer.fail(error),
          onStreamEvent,
        );
        opened();

        if (readInitial && !isRemote) {
          void readInitial(lifetime)
            .then((initial) => {
              if (initial) buffer.pushInitial(initial);
              return undefined;
            })
            .catch((error) => {
              if (!lifetime.aborted) buffer.fail(error);
            });
        } else if (isRemote) {
          void host
            .wait(record.targetAgentId, lifetime)
            .then((result) => {
              if (result.status === "permission" && result.final) {
                buffer.pushInitial({
                  kind: "permission",
                  snapshot: result.final,
                  lastMessage: result.lastMessage,
                });
                return undefined;
              }
              if (result.final && isSnapshotActive(result.final, true)) {
                buffer.pushInitial({
                  kind: "activity",
                  snapshot: result.final,
                });
                return undefined;
              }
              const reportedToCaller =
                reportTracker && result.status === "idle" && result.final?.status === "idle"
                  ? reportTracker.isReported()
                  : undefined;
              const pushed = buffer.pushInitial({
                kind: "outcome",
                status: result.status === "error" ? "error" : "idle",
                final: result.final,
                lastMessage: result.lastMessage,
                error: result.error ?? result.final?.lastError ?? null,
                fromInitial: true,
                ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
              });
              if (pushed && reportedToCaller) {
                reportTracker?.onActivity({ type: "turn_completed" });
              }
              return undefined;
            })
            .catch((error) => {
              if (!lifetime.aborted) buffer.fail(error);
            });
        }

        try {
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

  try {
    await ready;
  } catch (error) {
    controller.abort();
    buffer.dispose();
    await route;
    throw error;
  }

  return {
    next: () => buffer.next(),
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
