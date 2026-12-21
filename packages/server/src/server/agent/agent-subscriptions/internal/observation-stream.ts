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

function isToolCallStreamEvent(event: AgentStreamEvent | undefined): event is Extract<
  AgentStreamEvent,
  { type: "timeline" }
> & {
  item: Extract<Extract<AgentStreamEvent, { type: "timeline" }>["item"], { type: "tool_call" }>;
} {
  return event?.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage;
}

function isTerminalTurnStreamEvent(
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

function recordToolActivity(
  event: AgentStreamEvent | undefined,
  reportTracker?: ObservationReportTracker,
): boolean {
  if (isToolCallStreamEvent(event)) {
    reportTracker?.onActivity({
      type: "tool_call",
      callId: event.item.callId,
      name: event.item.name,
      status: event.item.status,
      turnId: getAgentStreamEventTurnId(event),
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
  reportTracker?: ObservationReportTracker;
}): void {
  const { buffer, snapshot, event, reportTracker } = input;
  const turnId = getAgentStreamEventTurnId(event) ?? snapshot.lastSettledTurnId ?? undefined;
  const handingOffToNextTurn =
    (event.type === "turn_completed" || event.type === "turn_canceled") &&
    (event.nextTurnPending || snapshot.status === "running" || snapshot.status === "initializing");
  if (handingOffToNextTurn) {
    reportTracker?.onActivity({ type: "turn_completed", turnId });
    buffer.push({ kind: "activity", snapshot, turnId });
    return;
  }
  reportTracker?.onActivity({ type: "turn_completed", turnId });
  const cleanCompletion = snapshot.status === "idle" && event.type === "turn_completed";
  const reportedToCaller =
    reportTracker && cleanCompletion ? reportTracker.isReported(turnId) : undefined;
  const status = event.type === "turn_failed" || snapshot.status === "error" ? "error" : "idle";
  buffer.push({
    kind: "outcome",
    status,
    final: snapshot,
    lastMessage: null,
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
    buffer.push({ kind: "state_change", snapshot, lastMessage: null });
    return;
  }
  if (snapshot.status === "error") {
    buffer.push({
      kind: "outcome",
      status: "error",
      final: snapshot,
      lastMessage: null,
      error: snapshot.lastError ?? null,
      turnId: snapshot.lastSettledTurnId ?? undefined,
    });
    return;
  }
  if (isSnapshotActive(snapshot, isRemote)) {
    buffer.push({ kind: "activity", snapshot });
    return;
  }
  if (snapshot.lastSettledTurnId) {
    reportTracker?.onActivity({ type: "turn_completed", turnId: snapshot.lastSettledTurnId });
    const reportedToCaller = reportTracker
      ? reportTracker.isReported(snapshot.lastSettledTurnId)
      : undefined;
    buffer.push({
      kind: "outcome",
      status: "idle",
      final: snapshot,
      lastMessage: null,
      error: null,
      turnId: snapshot.lastSettledTurnId,
      ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
    });
    return;
  }
  if (isRemote || snapshot.status === "idle") {
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage: null,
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
  skipAlreadyRecordedActivity?: boolean;
}): void {
  const { buffer, snapshot, event, reportTracker, isRemote, skipAlreadyRecordedActivity } = input;
  if (isToolCallStreamEvent(event)) {
    if (!skipAlreadyRecordedActivity) recordToolActivity(event, reportTracker);
    return;
  }

  if (event?.type === "turn_started") {
    const turnId = getAgentStreamEventTurnId(event);
    if (!skipAlreadyRecordedActivity) {
      reportTracker?.onActivity({ type: "turn_started", turnId });
    }
    buffer.push({ kind: "activity", snapshot, turnId });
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
      lastMessage: null,
    });
    return;
  }
  if (event?.type === "background_work") {
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage: null,
      ...(reportTracker
        ? { reportedToCaller: reportTracker.isReported(snapshot.lastSettledTurnId ?? undefined) }
        : {}),
    });
    return;
  }
  if (isTerminalTurnStreamEvent(event)) {
    observeTurnTerminalFrame({ buffer, snapshot, event, reportTracker });
    return;
  }
  observeSnapshotFrame({ buffer, snapshot, reportTracker, isRemote });
}

function snapshotToInitialEvent(
  snapshot: AgentSnapshotPayload | null,
  isRemote: boolean,
  isInitialActive?: () => boolean,
): SubscriptionObservationEvent {
  if (!snapshot) {
    return {
      kind: "outcome",
      status: "idle",
      final: null,
      lastMessage: null,
      error: null,
      fromInitial: true,
    };
  }
  if (snapshot.archivedAt) {
    return { kind: "state_change", snapshot, lastMessage: null };
  }
  if (snapshot.pendingPermissions.length > 0) {
    return { kind: "permission", snapshot, lastMessage: null };
  }
  if (isSnapshotActive(snapshot, isRemote) || isInitialActive?.()) {
    return { kind: "activity", snapshot };
  }
  if (snapshot.status === "error") {
    return {
      kind: "outcome",
      status: "error",
      final: snapshot,
      lastMessage: null,
      error: snapshot.lastError ?? null,
      turnId: snapshot.lastSettledTurnId ?? undefined,
      fromInitial: true,
    };
  }
  return {
    kind: "outcome",
    status: "idle",
    final: snapshot,
    lastMessage: null,
    error: null,
    turnId: snapshot.lastSettledTurnId ?? undefined,
    fromInitial: true,
  };
}

/**
 * COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once connected-host
 * floor projects `lastSettledTurnId` on snapshots.
 *
 * Isolated legacy adapter for older remote daemons whose snapshots omit `lastSettledTurnId`
 * (`undefined`). Synthesizes `remote:<updatedAt>` tokens and uses the legacy blocking initial wait
 * so mixed-version hosts continue working without leaking legacy branches into the unified path.
 */
function attachLegacyRemoteCompat(input: {
  host: HostObservation;
  agentId: string;
  initialSnapshot: AgentSnapshotPayload;
  buffer: ReturnType<typeof createObservationBuffer>;
  lifetime: AbortSignal;
  reportTracker?: ObservationReportTracker;
  pendingLive: Array<{ snapshot: AgentSnapshotPayload | null; event?: AgentStreamEvent }>;
}): (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) => void {
  const { host, agentId, initialSnapshot, buffer, lifetime, reportTracker, pendingLive } = input;
  const resolvedPermissions = new Set<string>();
  let liveOutcomeSeen = false;

  const stampLegacySnapshot = (
    snapshot: AgentSnapshotPayload | null,
  ): AgentSnapshotPayload | null => {
    if (!snapshot || snapshot.lastSettledTurnId !== undefined) return snapshot;
    if (isRemoteSnapshotActive(snapshot) || snapshot.archivedAt) return snapshot;
    return {
      ...snapshot,
      lastSettledTurnId: snapshot.updatedAt ? `remote:${snapshot.updatedAt}` : null,
    };
  };

  const forward = (
    snapshot: AgentSnapshotPayload | null,
    event?: AgentStreamEvent,
    skipAlreadyRecordedActivity = false,
  ) => {
    if (event?.type === "permission_resolved") {
      resolvedPermissions.add(event.requestId);
    }
    const adapted = stampLegacySnapshot(snapshot);
    const isTerminal =
      event?.type === "turn_completed" ||
      event?.type === "turn_canceled" ||
      event?.type === "turn_failed";
    if (
      isTerminal ||
      (adapted !== null && !adapted.archivedAt && !isRemoteSnapshotActive(adapted))
    ) {
      liveOutcomeSeen = true;
    }
    // Older remote daemons use remote:<updatedAt> tokens on both initial and live frames so
    // restart recovery matches live completions identically.
    const legacyEvent =
      isTerminal && adapted?.lastSettledTurnId
        ? { ...event, turnId: adapted.lastSettledTurnId }
        : event;
    observeFrame({
      buffer,
      snapshot: adapted,
      event: legacyEvent,
      reportTracker,
      isRemote: true,
      skipAlreadyRecordedActivity,
    });
  };

  for (const frame of pendingLive) {
    forward(frame.snapshot, frame.event, true);
  }

  if (host.legacyWaitForFinish) {
    void host
      .legacyWaitForFinish(agentId, lifetime)
      .then((result) => {
        if (lifetime.aborted) return undefined;
        const adaptedFinal = stampLegacySnapshot(result.final);
        if (result.status === "permission" && adaptedFinal) {
          const pending = adaptedFinal.pendingPermissions.filter(
            (request) => !resolvedPermissions.has(request.id),
          );
          if (pending.length > 0) {
            buffer.push({
              kind: "permission",
              snapshot: { ...adaptedFinal, pendingPermissions: pending },
              lastMessage: result.lastMessage,
            });
          }
          return undefined;
        }
        if (adaptedFinal && isRemoteSnapshotActive(adaptedFinal)) {
          buffer.push({ kind: "activity", snapshot: adaptedFinal });
          return undefined;
        }
        if (liveOutcomeSeen) return undefined;
        buffer.push({
          kind: "outcome",
          status: result.status === "error" ? "error" : "idle",
          final: adaptedFinal,
          lastMessage: result.lastMessage,
          error: result.error ?? adaptedFinal?.lastError ?? null,
          turnId: adaptedFinal?.lastSettledTurnId ?? undefined,
          fromInitial: true,
          ...(reportTracker && result.status === "idle" && adaptedFinal?.status === "idle"
            ? { reportedToCaller: reportTracker.isReported() }
            : {}),
        });
        return undefined;
      })
      .catch((error) => {
        if (!lifetime.aborted) buffer.fail(error);
      });
  } else {
    buffer.push(snapshotToInitialEvent(stampLegacySnapshot(initialSnapshot), true));
  }

  return (snapshot, event) => forward(snapshot, event, false);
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
        let initializing = true;
        const pendingLive: Array<{
          snapshot: AgentSnapshotPayload | null;
          event?: AgentStreamEvent;
        }> = [];
        let forwardLive: (
          snapshot: AgentSnapshotPayload | null,
          event?: AgentStreamEvent,
        ) => void = (snapshot, event) =>
          observeFrame({ buffer, snapshot, event, reportTracker, isRemote });

        const release = await host.observe(
          record.targetAgentId,
          (snapshot, event) => {
            if (initializing) {
              // Record tool and turn-start activity synchronously on arrival so report attribution
              // never reorders behind the initial snapshot read.
              if (event?.type === "turn_started") {
                reportTracker?.onActivity({
                  type: "turn_started",
                  turnId: getAgentStreamEventTurnId(event),
                });
              } else {
                recordToolActivity(event, reportTracker);
              }
              pendingLive.push({ snapshot, event });
              return;
            }
            forwardLive(snapshot, event);
          },
          lifetime,
          (error) => buffer.fail(error),
        );

        try {
          const aborted = new Promise<never>((_resolve, reject) => {
            if (lifetime.aborted) reject(lifetime.reason);
            else lifetime.addEventListener("abort", () => reject(lifetime.reason), { once: true });
          });
          void aborted.catch(() => undefined);
          const initialSnapshot = await Promise.race([
            host.readSnapshot(record.targetAgentId, lifetime),
            aborted,
          ]);
          lifetime.throwIfAborted();

          // COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once
          // connected-host floor projects `lastSettledTurnId` on snapshots.
          const isLegacyRemote =
            isRemote && initialSnapshot !== null && initialSnapshot.lastSettledTurnId === undefined;

          if (isLegacyRemote) {
            forwardLive = attachLegacyRemoteCompat({
              host,
              agentId: record.targetAgentId,
              initialSnapshot,
              buffer,
              lifetime,
              reportTracker,
              pendingLive,
            });
            initializing = false;
          } else {
            buffer.push(snapshotToInitialEvent(initialSnapshot, isRemote, isInitialActive));
            for (const frame of pendingLive) {
              observeFrame({
                buffer,
                snapshot: frame.snapshot,
                event: frame.event,
                reportTracker,
                isRemote,
                skipAlreadyRecordedActivity: true,
              });
            }
            initializing = false;
          }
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
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
