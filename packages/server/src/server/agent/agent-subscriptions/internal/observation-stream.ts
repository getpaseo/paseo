import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  isNextTurnPendingStreamEvent,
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
import {
  legacyRemoteNotificationKey,
  resolveOutcomeIdentity,
  type SettlementIdentity,
} from "./settlement-identity.js";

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

/** Records live stream activity once on ingress so report attribution never reorders behind initial snapshot reads. */
function recordIngressActivity(
  event: AgentStreamEvent | undefined,
  reportTracker?: ObservationReportTracker,
): void {
  if (!reportTracker || !event) return;
  if (isToolCallStreamEvent(event)) {
    reportTracker.onActivity({
      type: "tool_call",
      callId: event.item.callId,
      name: event.item.name,
      status: event.item.status,
      turnId: getAgentStreamEventTurnId(event),
    });
    return;
  }
  if (event.type === "turn_started") {
    reportTracker.onActivity({
      type: "turn_started",
      turnId: getAgentStreamEventTurnId(event),
    });
  }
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

function isHandingOffSnapshot(
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_canceled" | "turn_failed" }>,
  snapshot: AgentSnapshotPayload,
): boolean {
  if (event.type === "turn_failed") return false;
  return Boolean(
    isNextTurnPendingStreamEvent(event) ||
    snapshot.status === "running" ||
    snapshot.status === "initializing",
  );
}

function observeTurnTerminalFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload;
  event: Extract<AgentStreamEvent, { type: "turn_completed" | "turn_canceled" | "turn_failed" }>;
  reportTracker?: ObservationReportTracker;
  identity?: SettlementIdentity;
}): void {
  const { buffer, snapshot, event, reportTracker } = input;
  const identity =
    input.identity ??
    resolveOutcomeIdentity({
      turnId: getAgentStreamEventTurnId(event),
      snapshot,
    });
  const replyTurnId = identity.replyTurnId ?? undefined;
  reportTracker?.onActivity({ type: "turn_completed", turnId: replyTurnId });
  if (isHandingOffSnapshot(event, snapshot)) {
    buffer.push({ kind: "activity", snapshot, turnId: replyTurnId });
    return;
  }
  const cleanCompletion = snapshot.status === "idle" && event.type === "turn_completed";
  const reportedToCaller =
    reportTracker && cleanCompletion ? reportTracker.isReported(replyTurnId) : undefined;
  const status = event.type === "turn_failed" || snapshot.status === "error" ? "error" : "idle";
  buffer.push({
    kind: "outcome",
    status,
    final: snapshot,
    lastMessage: null,
    error: extractTurnError(snapshot, event),
    ...(event.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    notificationKey: identity.notificationKey,
    turnId: identity.replyTurnId,
    ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
  });
}

function observeSnapshotFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
  identity?: SettlementIdentity;
}): void {
  const { buffer, snapshot, reportTracker, isRemote } = input;
  if (snapshot.archivedAt) {
    buffer.push({ kind: "state_change", snapshot, lastMessage: null });
    return;
  }
  const identity = input.identity ?? resolveOutcomeIdentity({ snapshot });
  const replyTurnId = identity.replyTurnId ?? undefined;
  if (snapshot.status === "error") {
    buffer.push({
      kind: "outcome",
      status: "error",
      final: snapshot,
      lastMessage: null,
      error: snapshot.lastError ?? null,
      notificationKey: identity.notificationKey,
      turnId: identity.replyTurnId,
    });
    return;
  }
  if (isSnapshotActive(snapshot, isRemote)) {
    buffer.push({ kind: "activity", snapshot });
    return;
  }
  if (identity.notificationKey) {
    reportTracker?.onActivity({ type: "turn_completed", turnId: replyTurnId });
    const reportedToCaller = reportTracker ? reportTracker.isReported(replyTurnId) : undefined;
    buffer.push({
      kind: "outcome",
      status: "idle",
      final: snapshot,
      lastMessage: null,
      error: null,
      notificationKey: identity.notificationKey,
      turnId: identity.replyTurnId,
      ...(reportedToCaller !== undefined ? { reportedToCaller } : {}),
    });
    return;
  }
  if (isRemote || snapshot.status === "idle") {
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage: null,
      ...(reportTracker ? { reportedToCaller: reportTracker.isReported(replyTurnId) } : {}),
    });
  }
}

function observeFrame(input: {
  buffer: ReturnType<typeof createObservationBuffer>;
  snapshot: AgentSnapshotPayload | null;
  event?: AgentStreamEvent;
  reportTracker?: ObservationReportTracker;
  isRemote: boolean;
  identity?: SettlementIdentity;
}): void {
  const { buffer, snapshot, event, reportTracker, isRemote, identity } = input;
  if (isToolCallStreamEvent(event)) return;

  if (event?.type === "turn_started") {
    buffer.push({ kind: "activity", snapshot, turnId: getAgentStreamEventTurnId(event) });
    return;
  }
  if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
    return;
  }
  // A queued follow-up handoff can arrive before any snapshot upsert is cached; never let a
  // missing snapshot look like target removal.
  if (isNextTurnPendingStreamEvent(event)) {
    const turnId = identity?.replyTurnId ?? getAgentStreamEventTurnId(event);
    reportTracker?.onActivity({ type: "turn_completed", turnId });
    buffer.push({ kind: "activity", snapshot, turnId });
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
    const replyTurnId = identity?.replyTurnId ?? snapshot.lastSettledTurnId ?? undefined;
    buffer.push({
      kind: "state_change",
      snapshot,
      lastMessage: null,
      ...(reportTracker ? { reportedToCaller: reportTracker.isReported(replyTurnId) } : {}),
    });
    return;
  }
  if (isTerminalTurnStreamEvent(event)) {
    observeTurnTerminalFrame({ buffer, snapshot, event, reportTracker, identity });
    return;
  }
  observeSnapshotFrame({ buffer, snapshot, reportTracker, isRemote, identity });
}

function snapshotToInitialEvent(
  snapshot: AgentSnapshotPayload | null,
  isRemote: boolean,
  isInitialActive?: () => boolean,
  identity?: SettlementIdentity,
): SubscriptionObservationEvent {
  if (!snapshot) {
    return {
      kind: "outcome",
      status: "idle",
      final: null,
      lastMessage: null,
      error: null,
      notificationKey: null,
      turnId: null,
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
  const resolved = identity ?? resolveOutcomeIdentity({ snapshot });
  if (snapshot.status === "error") {
    return {
      kind: "outcome",
      status: "error",
      final: snapshot,
      lastMessage: null,
      error: snapshot.lastError ?? null,
      notificationKey: resolved.notificationKey,
      turnId: resolved.replyTurnId,
      fromInitial: true,
    };
  }
  return {
    kind: "outcome",
    status: "idle",
    final: snapshot,
    lastMessage: null,
    error: null,
    notificationKey: resolved.notificationKey,
    turnId: resolved.replyTurnId,
    fromInitial: true,
  };
}

function legacyQuietNotificationKey(snapshot: AgentSnapshotPayload | null): string | null {
  if (!snapshot || snapshot.archivedAt || isRemoteSnapshotActive(snapshot)) return null;
  return legacyRemoteNotificationKey(snapshot);
}

/**
 * COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once connected-host
 * floor projects `lastSettledTurnId` on snapshots.
 *
 * Isolated legacy adapter for older remote daemons whose snapshots omit `lastSettledTurnId`
 * (`undefined`). Keeps `notificationKey` (`remote:<updatedAt>`) separate from the real stream
 * `turnId` so direct-report attribution and reply reads never see synthetic timestamp tokens.
 */
export function createLegacyRemoteCompat(input: {
  host: HostObservation;
  agentId: string;
  initialSnapshot: AgentSnapshotPayload;
  buffer: ReturnType<typeof createObservationBuffer>;
  lifetime: AbortSignal;
  reportTracker?: ObservationReportTracker;
}): {
  forward: (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) => void;
  applyInitialResult: (result: WaitForFinishResult) => void;
  startInitialWait: () => void;
} {
  const { host, agentId, initialSnapshot, buffer, lifetime, reportTracker } = input;
  const resolvedPermissions = new Set<string>();
  let liveOutcomeSeen = false;
  let lastActiveStreamTurnId: string | null = null;

  const forward = (snapshot: AgentSnapshotPayload | null, event?: AgentStreamEvent) => {
    const streamTurnId = event ? (getAgentStreamEventTurnId(event) ?? null) : null;
    if (event?.type === "turn_started" || isToolCallStreamEvent(event)) {
      if (streamTurnId) lastActiveStreamTurnId = streamTurnId;
    }
    if (event?.type === "permission_resolved") {
      resolvedPermissions.add(event.requestId);
    }
    const isTerminal = isTerminalTurnStreamEvent(event);
    const isQuietSnapshot =
      snapshot !== null && !snapshot.archivedAt && !isRemoteSnapshotActive(snapshot);
    if (isTerminal || isQuietSnapshot) {
      liveOutcomeSeen = true;
    }

    const replyTurnId =
      streamTurnId ?? (isTerminal || isQuietSnapshot ? lastActiveStreamTurnId : null);
    const notificationKey = legacyQuietNotificationKey(snapshot) ?? replyTurnId;
    if (isTerminal || isQuietSnapshot) {
      lastActiveStreamTurnId = null;
    }

    observeFrame({
      buffer,
      snapshot,
      event,
      reportTracker,
      isRemote: true,
      identity: { notificationKey, replyTurnId },
    });
  };

  const applyInitialResult = (result: WaitForFinishResult) => {
    if (lifetime.aborted) return;
    const final = result.final;
    if (result.status === "permission" && final) {
      const pending = final.pendingPermissions.filter(
        (request) => !resolvedPermissions.has(request.id),
      );
      if (pending.length > 0) {
        buffer.push({
          kind: "permission",
          snapshot: { ...final, pendingPermissions: pending },
          lastMessage: result.lastMessage,
        });
      }
      return;
    }
    if (final && isRemoteSnapshotActive(final)) {
      buffer.push({ kind: "activity", snapshot: final });
      return;
    }
    if (liveOutcomeSeen) return;
    buffer.push({
      kind: "outcome",
      status: result.status === "error" ? "error" : "idle",
      final,
      lastMessage: result.lastMessage,
      error: result.error ?? final?.lastError ?? null,
      notificationKey: legacyQuietNotificationKey(final),
      turnId: null,
      fromInitial: true,
      ...(reportTracker && result.status === "idle" && final?.status === "idle"
        ? { reportedToCaller: reportTracker.isReported(lastActiveStreamTurnId ?? undefined) }
        : {}),
    });
  };

  const startInitialWait = () => {
    if (!host.legacyWaitForFinish) {
      buffer.push(
        snapshotToInitialEvent(initialSnapshot, true, undefined, {
          notificationKey: legacyQuietNotificationKey(initialSnapshot),
          replyTurnId: null,
        }),
      );
      return;
    }
    void host
      .legacyWaitForFinish(agentId, lifetime)
      .then((result) => {
        applyInitialResult(result);
        return undefined;
      })
      .catch((error) => {
        if (!lifetime.aborted) buffer.fail(error);
      });
  };

  return { forward, applyInitialResult, startInitialWait };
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
            recordIngressActivity(event, reportTracker);
            if (initializing) {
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
            const legacy = createLegacyRemoteCompat({
              host,
              agentId: record.targetAgentId,
              initialSnapshot,
              buffer,
              lifetime,
              reportTracker,
            });
            forwardLive = legacy.forward;
            for (const frame of pendingLive) {
              forwardLive(frame.snapshot, frame.event);
            }
            initializing = false;
            legacy.startInitialWait();
          } else {
            buffer.push(snapshotToInitialEvent(initialSnapshot, isRemote, isInitialActive));
            for (const frame of pendingLive) {
              forwardLive(frame.snapshot, frame.event);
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
    isCanceled: (notificationKey) => buffer.isCanceled(notificationKey),
    isPermissionResolved: (requestId) => buffer.isPermissionResolved(requestId),
    async close() {
      controller.abort();
      buffer.dispose();
      await route;
    },
  };
}
