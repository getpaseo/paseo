import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { getAgentStreamEventTurnId, type AgentStreamEvent } from "../../agent-sdk-types.js";
import type { HostObservation } from "../../host-operations/index.js";
import type { FinishSubscription, FinishObservationSession } from "../index.js";
import { createObservationBuffer, type FinishObservationResult } from "./observation-buffer.js";

interface ObservationScope {
  use<T>(
    serverId: string | undefined,
    action: (host: HostObservation) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
}
function isTerminal(snapshot: AgentSnapshotPayload, event?: AgentStreamEvent): boolean {
  if (snapshot.status === "closed" || snapshot.status === "error") return true;
  return (
    snapshot.status === "idle" &&
    (event?.type === "turn_completed" || event?.type === "turn_canceled")
  );
}
function observeState(
  buffer: ReturnType<typeof createObservationBuffer>,
  snapshot: AgentSnapshotPayload | null,
  event?: AgentStreamEvent,
  lastMessage: string | null = null,
  sessionId?: string,
  remember?: (outcome: FinishObservationResult) => Promise<void>,
): void | Promise<void> {
  if (!snapshot) {
    buffer.push({ status: "idle", final: null, lastMessage: null, error: null });
    return;
  }
  if (event?.type === "permission_resolved") {
    buffer.resolved(event.requestId);
    return;
  }
  if (event?.type === "turn_started") return;
  const turnId = event && getAgentStreamEventTurnId(event);
  if (event?.type === "background_work") {
    // An idle child's work can settle without another turn.
    if (snapshot.status === "idle")
      buffer.push({ status: "idle", final: snapshot, lastMessage, error: null, workChanged: true });
    return;
  }
  if (event?.type === "permission_requested") {
    buffer.push({
      status: "permission",
      final: { ...snapshot, pendingPermissions: [event.request] },
      lastMessage,
      sessionId,
      turnId,
      error: null,
    });
  } else if (isTerminal(snapshot, event)) {
    const result: FinishObservationResult = {
      status: snapshot.status === "error" ? "error" : "idle",
      final: snapshot,
      lastMessage,
      sessionId,
      turnId,
      error: snapshot.lastError ?? null,
      ...(event?.type === "turn_canceled" ? { reason: "was canceled" as const } : {}),
    };
    if (remember && turnId) return remember(result).then(() => buffer.push(result));
    buffer.push(result);
  }
}

/** One continuous source feeds a bounded buffer while the caller awaits dispatch. */
export async function openFinishObservation(
  resolver: ObservationScope,
  record: FinishSubscription,
  signal: AbortSignal,
  local?: {
    reconcile(result: FinishObservationResult): FinishObservationResult;
    remember?: (outcome: FinishObservationResult) => Promise<void>;
  },
): Promise<FinishObservationSession> {
  signal.throwIfAborted();
  const controller = new AbortController();
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const buffer = createObservationBuffer(lifetime);
  let opened!: () => void;
  let failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    opened = resolve;
    failed = reject;
  });
  const route = resolver
    .use(
      record.serverId,
      async (host) => {
        const release = await host.observe(
          record.childAgentId,
          (snapshot, event, lastMessage, sessionId) =>
            observeState(buffer, snapshot, event, lastMessage, sessionId, local?.remember),
          lifetime,
          (error) => buffer.fail(error),
        );
        opened();
        // The ordinary wait supplies the initial settled snapshot and covers queued admission.
        // Continuous observation buffers checkpoints and terminal events throughout delivery.
        void host
          .wait(record.childAgentId, lifetime)
          .then((result) => {
            buffer.pushInitial(local ? local.reconcile(result) : result);
            return undefined;
          })
          .catch((error) => buffer.fail(error));
        try {
          if (!lifetime.aborted)
            await new Promise<void>((resolve) =>
              lifetime.addEventListener("abort", () => resolve(), { once: true }),
            );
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
