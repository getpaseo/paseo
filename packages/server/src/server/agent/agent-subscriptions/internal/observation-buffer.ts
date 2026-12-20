import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

export type SubscriptionObservationEvent =
  | {
      kind: "activity";
      snapshot: AgentSnapshotPayload | null;
      turnId?: string;
    }
  | {
      kind: "state_change";
      snapshot: AgentSnapshotPayload | null;
      lastMessage: string | null;
      reportedToCaller?: boolean;
    }
  | {
      kind: "permission";
      snapshot: AgentSnapshotPayload;
      lastMessage: string | null;
    }
  | {
      kind: "outcome";
      status: "idle" | "error";
      final: AgentSnapshotPayload | null;
      lastMessage: string | null;
      error: string | null;
      reason?: "was canceled";
      turnId?: string;
      reportedToCaller?: boolean;
      fromInitial?: true;
    };

/** How long a target's permission request is held back while a plugin may answer it. */
export const PERMISSION_NOTICE_GRACE_MS = 20_000;

/**
 * Buffers live observation events and permission checkpoints while a durable subscription watch
 * delivers notifications. Preserves ordered turn transitions (`activity` / `outcome`), coalesces
 * redundant consecutive `state_change` frames, and applies the plugin permission grace window.
 */
export function createObservationBuffer(
  signal: AbortSignal,
  holdPermissionNotices?: () => boolean,
) {
  const holdUntil = new Map<string, number>();
  const deliveredPermissions = new Set<string>();
  const permissions = new Map<
    string,
    Extract<SubscriptionObservationEvent, { kind: "permission" }>
  >();
  const resolvedBeforeInitial = new Set<string>();
  let initialPending = true;
  let liveOutcomeSeen = false;
  const queue: Array<SubscriptionObservationEvent | undefined> = [];
  let queueHead = 0;
  let failure: unknown;
  let wake: (() => void) | undefined;

  function shiftEvent(): SubscriptionObservationEvent {
    const event = queue[queueHead]!;
    queue[queueHead] = undefined;
    queueHead += 1;
    if (queueHead === queue.length) {
      queue.length = 0;
      queueHead = 0;
    } else if (queueHead >= 64 && queueHead * 2 >= queue.length) {
      const remaining = queue.length - queueHead;
      queue.copyWithin(0, queueHead);
      queue.length = remaining;
      queueHead = 0;
    }
    return event;
  }

  const abort = () => {
    failure = signal.reason;
    wake?.();
  };
  signal.addEventListener("abort", abort, { once: true });

  function enqueueEvent(event: SubscriptionObservationEvent): void {
    if (event.kind === "permission") {
      for (const request of event.snapshot.pendingPermissions) {
        if (deliveredPermissions.has(request.id)) continue;
        permissions.set(request.id, event);
        if (!holdUntil.has(request.id)) {
          holdUntil.set(request.id, Date.now() + PERMISSION_NOTICE_GRACE_MS);
        }
      }
      wake?.();
      return;
    }

    if (event.kind === "outcome" && !event.fromInitial) {
      liveOutcomeSeen = true;
    }

    const last = queue.length > queueHead ? queue[queue.length - 1] : undefined;
    if (event.kind === "state_change" && last?.kind === "state_change") {
      queue[queue.length - 1] = event;
    } else {
      queue.push(event);
    }
    wake?.();
  }

  return {
    pushInitial(event: SubscriptionObservationEvent) {
      initialPending = false;
      if (event.kind === "permission") {
        const pendingPermissions = event.snapshot.pendingPermissions.filter(
          (request) => !resolvedBeforeInitial.has(request.id),
        );
        if (pendingPermissions.length > 0) {
          enqueueEvent({
            kind: "permission",
            snapshot: { ...event.snapshot, pendingPermissions },
            lastMessage: event.lastMessage,
          });
        }
      } else if (event.kind === "activity") {
        enqueueEvent(event);
      } else if (!liveOutcomeSeen) {
        enqueueEvent(event);
      }
      resolvedBeforeInitial.clear();
    },

    push(event: SubscriptionObservationEvent) {
      enqueueEvent(event);
    },

    resolved(requestId: string) {
      if (initialPending) resolvedBeforeInitial.add(requestId);
      deliveredPermissions.delete(requestId);
      permissions.delete(requestId);
      holdUntil.delete(requestId);
      wake?.();
    },

    fail(error: unknown) {
      failure = error;
      wake?.();
    },

    async next(): Promise<SubscriptionObservationEvent> {
      while (true) {
        signal.throwIfAborted();
        const firstPermission = permissions.entries().next().value;
        if (firstPermission && holdPermissionNotices?.()) {
          const remaining = (holdUntil.get(firstPermission[0]) ?? 0) - Date.now();
          if (remaining > 0) {
            // Do not block non-permission events behind the permission grace timer; if an
            // outcome/activity arrives while holding a permission, return it immediately.
            if (queue.length > queueHead) {
              return shiftEvent();
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, remaining);
            });
            clearTimeout(timer);
            wake = undefined;
            continue;
          }
        }
        if (firstPermission) {
          for (const request of firstPermission[1].snapshot.pendingPermissions) {
            deliveredPermissions.add(request.id);
            permissions.delete(request.id);
            holdUntil.delete(request.id);
          }
          return firstPermission[1];
        }
        if (queue.length > queueHead) {
          return shiftEvent();
        }
        if (failure) {
          throw failure;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },

    dispose() {
      signal.removeEventListener("abort", abort);
    },
  };
}
