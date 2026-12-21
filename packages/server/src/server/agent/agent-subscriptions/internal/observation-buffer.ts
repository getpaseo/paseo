import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { resolveOutcomeIdentity } from "./settlement-identity.js";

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
      /** Deduplication/persistence key for this settlement (`null` when no turn has settled). */
      notificationKey?: string | null;
      /** Real provider turn ID for report-tracker attribution and turn-scoped reply lookup. */
      turnId?: string | null;
      reportedToCaller?: boolean;
      fromInitial?: true;
    };

/** How long a target's permission request is held back while a plugin may answer it. */
export const PERMISSION_NOTICE_GRACE_MS = 20_000;

const MAX_TRACKED_KEYS = 64;

function addBounded(set: Set<string>, key: string): void {
  set.add(key);
  if (set.size > MAX_TRACKED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

function outcomeKey(
  event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
): string | null {
  return resolveOutcomeIdentity({
    notificationKey: event.notificationKey,
    turnId: event.turnId,
    snapshot: event.final,
  }).notificationKey;
}

/**
 * Buffers live observation events and permission checkpoints while a durable subscription watch
 * delivers notifications. Preserves ordered turn transitions (`activity` / `outcome`), coalesces
 * redundant consecutive `state_change` frames, upgrades a queued idle outcome when its matching
 * cancellation arrives right behind it, tracks resolved permissions across in-flight enrichment,
 * and applies the plugin permission grace window.
 */
export function createObservationBuffer(
  signal: AbortSignal,
  holdPermissionNotices?: () => boolean,
) {
  const holdUntil = new Map<string, number>();
  const deliveredPermissions = new Set<string>();
  const resolvedPermissions = new Set<string>();
  const permissions = new Map<
    string,
    Extract<SubscriptionObservationEvent, { kind: "permission" }>
  >();
  const canceledKeys = new Set<string>();
  const queue: SubscriptionObservationEvent[] = [];
  let failure: unknown;
  let wake: (() => void) | undefined;

  const abort = () => {
    failure = signal.reason;
    wake?.();
  };
  signal.addEventListener("abort", abort, { once: true });

  function tryUpgradeQueuedIdleOutcome(
    event: Extract<SubscriptionObservationEvent, { kind: "outcome" }>,
  ): boolean {
    if (event.reason !== "was canceled" && event.status !== "error") return false;
    const key = outcomeKey(event);
    if (!key) return false;
    for (let i = queue.length - 1; i >= 0; i--) {
      const existing = queue[i]!;
      if (
        existing.kind === "outcome" &&
        existing.status === "idle" &&
        existing.reason === undefined &&
        outcomeKey(existing) === key
      ) {
        queue[i] = event;
        return true;
      }
    }
    return false;
  }

  function enqueueEvent(event: SubscriptionObservationEvent): void {
    if (event.kind === "permission") {
      for (const request of event.snapshot.pendingPermissions) {
        if (deliveredPermissions.has(request.id)) continue;
        resolvedPermissions.delete(request.id);
        permissions.set(request.id, event);
        if (!holdUntil.has(request.id)) {
          holdUntil.set(request.id, Date.now() + PERMISSION_NOTICE_GRACE_MS);
        }
      }
      wake?.();
      return;
    }

    if (event.kind === "outcome") {
      if (event.reason === "was canceled") {
        const key = outcomeKey(event);
        if (key) addBounded(canceledKeys, key);
      }
      if (tryUpgradeQueuedIdleOutcome(event)) {
        wake?.();
        return;
      }
    }

    const last = queue[queue.length - 1];
    if (event.kind === "state_change" && last?.kind === "state_change") {
      queue[queue.length - 1] = event;
    } else {
      queue.push(event);
    }
    wake?.();
  }

  return {
    push(event: SubscriptionObservationEvent) {
      enqueueEvent(event);
    },

    resolved(requestId: string) {
      addBounded(resolvedPermissions, requestId);
      deliveredPermissions.delete(requestId);
      permissions.delete(requestId);
      holdUntil.delete(requestId);
      wake?.();
    },

    isPermissionResolved(requestId: string): boolean {
      return resolvedPermissions.has(requestId);
    },

    isCanceled(key: string): boolean {
      return canceledKeys.has(key);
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
            if (queue.length > 0) {
              return queue.shift()!;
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
        if (queue.length > 0) {
          return queue.shift()!;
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
