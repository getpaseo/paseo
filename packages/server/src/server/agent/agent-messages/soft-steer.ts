import type {
  AgentMessageDeliveryClass,
  AgentMessageOriginTransport,
  AgentQueueReadiness,
} from "@getpaseo/protocol/messages";

export const DEFAULT_MAX_QUEUE_WAIT_MS: Readonly<Record<AgentMessageDeliveryClass, number>> = {
  0: 0,
  1: 120_000,
  2: 240_000,
  3: 600_000,
};

export const ADE_NOSTEER_UNTIL_LABEL = "ade.nosteer_until";
export const ADE_KIND_LABEL = "ade.kind";
export const ADE_EXTERNAL_REVIEW_KIND = "external-review";

/** Strict ISO-8601 timestamp with explicit timezone offset (`Z` or `±HH:MM`). */
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export interface SoftSteerPolicyConfig {
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
  originTransport?: AgentMessageOriginTransport;
}

/**
 * Resolve effective soft-steer wait threshold in ms (`null` means strictly queue-only).
 * Explicit `maxQueueWaitMs` overrides any class default (including Class 3, or `null` to disable
 * soft steer). Class 0 (immediate steer) is local-only: paired cross-host peer messages
 * (`hasRemoteServerId: true`) are floored at `DEFAULT_MAX_QUEUE_WAIT_MS[1]` (`120_000` ms).
 * When both `deliveryClass` and `maxQueueWaitMs` are omitted, returns `undefined` so callers can
 * distinguish explicit policy from the default Class 3 threshold (`600_000` ms).
 */
export function resolveMaxQueueWaitMs(config: {
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
  hasRemoteServerId?: boolean;
}): number | null | undefined {
  let waitMs: number | null | undefined;
  if (config.maxQueueWaitMs !== undefined) {
    waitMs = config.maxQueueWaitMs;
  } else if (config.deliveryClass !== undefined) {
    waitMs = DEFAULT_MAX_QUEUE_WAIT_MS[config.deliveryClass];
  } else {
    return undefined;
  }
  if (waitMs === null || !Number.isFinite(waitMs) || waitMs < 0) {
    return waitMs;
  }
  if (config.hasRemoteServerId) {
    return Math.max(waitMs, DEFAULT_MAX_QUEUE_WAIT_MS[1]);
  }
  return waitMs;
}

/**
 * Compute when (in epoch ms) a queued message becomes eligible for cooperative tool-boundary soft
 * steer. Local and paired-daemon cross-host peer/system messages use their class default
 * (defaulting to Class 3 / 600s when omitted) unless overridden by `maxQueueWaitMs` (`null`
 * disables soft steer). Class 0 (immediate steer) stays local-only: cross-host paired messages
 * (`hasRemoteServerId: true`) are capped at Class 1 timing (`120_000` ms minimum).
 * Returns `null` for human prompts, change-request updates, held/switch/mode items, non-local
 * origin transports (`cloud`, `nats`, `holepunch`, `github`), explicit `maxQueueWaitMs: null`,
 * or unparseable timestamps.
 */
export function computeSteerEligibleAtMs(input: {
  enqueuedAt: string | number;
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
  originTransport?: AgentMessageOriginTransport;
  hasSource: boolean;
  hasRemoteServerId?: boolean;
  isChangeRequestUpdate?: boolean;
  isHeld?: boolean;
  hasProviderSwitch?: boolean;
  hasSessionMode?: boolean;
}): number | null {
  if (!input.hasSource || input.isChangeRequestUpdate) return null;
  if (input.isHeld || input.hasProviderSwitch || input.hasSessionMode) return null;
  if ((input.originTransport ?? "local") !== "local") return null;
  const resolvedWaitMs = resolveMaxQueueWaitMs({
    deliveryClass: input.deliveryClass,
    maxQueueWaitMs: input.maxQueueWaitMs,
    hasRemoteServerId: input.hasRemoteServerId,
  });
  let waitMs = resolvedWaitMs === undefined ? DEFAULT_MAX_QUEUE_WAIT_MS[3] : resolvedWaitMs;
  if (waitMs === null || !Number.isFinite(waitMs) || waitMs < 0) return null;
  if (input.hasRemoteServerId) {
    waitMs = Math.max(waitMs, DEFAULT_MAX_QUEUE_WAIT_MS[1]);
  }
  const enqueuedMs =
    typeof input.enqueuedAt === "number" ? input.enqueuedAt : Date.parse(input.enqueuedAt);
  if (!Number.isFinite(enqueuedMs)) return null;
  return enqueuedMs + waitMs;
}

/** ISO-8601 wrapper around `computeSteerEligibleAtMs` for wire/snapshot payloads. */
export function computeSteerEligibleAt(input: {
  enqueuedAt: string;
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
  originTransport?: AgentMessageOriginTransport;
  hasSource: boolean;
  hasRemoteServerId?: boolean;
  isChangeRequestUpdate?: boolean;
  isHeld?: boolean;
  hasProviderSwitch?: boolean;
  hasSessionMode?: boolean;
}): string | null {
  const eligibleAtMs = computeSteerEligibleAtMs(input);
  return eligibleAtMs === null ? null : new Date(eligibleAtMs).toISOString();
}

export function isExternalReviewLabels(
  labels: Readonly<Record<string, string>> | undefined,
): boolean {
  return labels?.[ADE_KIND_LABEL]?.trim() === ADE_EXTERNAL_REVIEW_KIND;
}

export type ParsedNosteerLease =
  | { state: "none"; raw: null; expiresAtMs: null }
  | { state: "active"; raw: string; expiresAtMs: number }
  | { state: "expired"; raw: string; expiresAtMs: number }
  | { state: "invalid"; raw: string; expiresAtMs: null };

export function parseNosteerUntil(
  labels: Readonly<Record<string, string>> | undefined,
  nowMs: number,
): ParsedNosteerLease {
  const rawValue = labels?.[ADE_NOSTEER_UNTIL_LABEL];
  if (rawValue === undefined) {
    return { state: "none", raw: null, expiresAtMs: null };
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { state: "none", raw: null, expiresAtMs: null };
  }
  if (!ISO_TIMESTAMP_PATTERN.test(trimmed)) {
    return { state: "invalid", raw: trimmed, expiresAtMs: null };
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    return { state: "invalid", raw: trimmed, expiresAtMs: null };
  }
  if (parsedMs > nowMs) {
    return { state: "active", raw: trimmed, expiresAtMs: parsedMs };
  }
  return { state: "expired", raw: trimmed, expiresAtMs: parsedMs };
}

export interface EvaluateAgentQueueReadinessInput {
  isRunning: boolean;
  isCompacting: boolean;
  canSteer: boolean;
  pendingPermissionsCount: number;
  turnStartedAt?: string | null;
  labels?: Readonly<Record<string, string>>;
  nowMs?: number;
}

export interface EvaluatedAgentQueueReadiness {
  readiness: AgentQueueReadiness;
  nosteerExpiresAtMs: number | null;
}

/**
 * Evaluate live cooperative tool-boundary soft-steer readiness for a recipient.
 * Fail-closed: invalid `ade.nosteer_until`, active lease, pending permissions, active compaction,
 * external-review role, or missing native steer capability all block soft steer.
 */
export function evaluateAgentQueueReadiness(
  input: EvaluateAgentQueueReadinessInput,
): EvaluatedAgentQueueReadiness {
  const nowMs = input.nowMs ?? Date.now();
  const lease = parseNosteerUntil(input.labels, nowMs);
  const externalReview = isExternalReviewLabels(input.labels);

  let steerBlockedReason: string | null = null;
  if (!input.isRunning) {
    steerBlockedReason = "idle";
  } else if (!input.canSteer) {
    steerBlockedReason = "no_native_steer";
  } else if (input.isCompacting) {
    steerBlockedReason = "compacting";
  } else if (input.pendingPermissionsCount > 0) {
    steerBlockedReason = "pending_permission";
  } else if (externalReview) {
    steerBlockedReason = "external_review";
  } else if (lease.state === "invalid") {
    steerBlockedReason = "invalid_nosteer_until";
  } else if (lease.state === "active") {
    steerBlockedReason = "nosteer_until";
  }

  return {
    readiness: {
      isRunning: input.isRunning,
      isCompacting: input.isCompacting,
      canSteer: input.canSteer,
      pendingPermissionsCount: Math.max(0, input.pendingPermissionsCount),
      turnStartedAt: input.isRunning ? (input.turnStartedAt ?? null) : null,
      nosteerUntil: lease.raw,
      steerBlockedReason,
    },
    nosteerExpiresAtMs: lease.state === "active" ? lease.expiresAtMs : null,
  };
}
