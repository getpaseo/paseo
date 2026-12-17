import type {
  AgentMessageDeliveryClass,
  AgentMessageOriginTransport,
  AgentQueueReadiness,
} from "@getpaseo/protocol/messages";

export const DEFAULT_MAX_QUEUE_WAIT_MS: Readonly<Record<AgentMessageDeliveryClass, number | null>> =
  {
    0: 0,
    1: 120_000,
    2: 240_000,
    3: null,
  };

export const NOSTEER_UNTIL_LABEL = "paseo.nosteer_until";
export const AGENT_ROLE_LABEL = "paseo.role";
export const EXTERNAL_REVIEW_ROLE = "external-review";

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
 * Class 3 always resolves to `null`. When `deliveryClass` is omitted, no soft-steer
 * aging threshold is attached unless `maxQueueWaitMs` is explicitly supplied.
 */
export function resolveMaxQueueWaitMs(config: {
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
}): number | null | undefined {
  if (config.deliveryClass === 3) {
    return null;
  }
  if (config.maxQueueWaitMs !== undefined) {
    return config.maxQueueWaitMs;
  }
  if (config.deliveryClass !== undefined) {
    return DEFAULT_MAX_QUEUE_WAIT_MS[config.deliveryClass];
  }
  return undefined;
}

/**
 * Compute when a queued message becomes eligible for cooperative tool-boundary soft steer.
 * Returns `null` when the message cannot soft-steer (Class 3, omitted wait, non-local origin,
 * human prompt, cross-host message, or unparseable timestamp).
 */
export function computeSteerEligibleAt(input: {
  enqueuedAt: string;
  deliveryClass?: AgentMessageDeliveryClass;
  maxQueueWaitMs?: number | null;
  originTransport?: AgentMessageOriginTransport;
  hasSource: boolean;
  hasRemoteServerId?: boolean;
  isHeld?: boolean;
  hasProviderSwitch?: boolean;
  hasSessionMode?: boolean;
}): string | null {
  if (!input.hasSource || input.hasRemoteServerId) return null;
  if (input.isHeld || input.hasProviderSwitch || input.hasSessionMode) return null;
  if ((input.originTransport ?? "local") !== "local") return null;
  if (input.deliveryClass === 3) return null;
  const waitMs = resolveMaxQueueWaitMs({
    deliveryClass: input.deliveryClass,
    maxQueueWaitMs: input.maxQueueWaitMs,
  });
  if (waitMs === undefined || waitMs === null || waitMs < 0) return null;
  const enqueuedMs = Date.parse(input.enqueuedAt);
  if (Number.isNaN(enqueuedMs)) return null;
  return new Date(enqueuedMs + waitMs).toISOString();
}

export function isExternalReviewLabels(
  labels: Readonly<Record<string, string>> | undefined,
): boolean {
  return labels?.[AGENT_ROLE_LABEL]?.trim() === EXTERNAL_REVIEW_ROLE;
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
  const rawValue = labels?.[NOSTEER_UNTIL_LABEL];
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
  labels?: Readonly<Record<string, string>>;
  nowMs?: number;
}

export interface EvaluatedAgentQueueReadiness {
  readiness: AgentQueueReadiness;
  nosteerExpiresAtMs: number | null;
}

/**
 * Evaluate live cooperative tool-boundary soft-steer readiness for a recipient.
 * Fail-closed: invalid `paseo.nosteer_until`, active lease, pending permissions, active compaction,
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
      nosteerUntil: lease.raw,
      steerBlockedReason,
    },
    nosteerExpiresAtMs: lease.state === "active" ? lease.expiresAtMs : null,
  };
}
