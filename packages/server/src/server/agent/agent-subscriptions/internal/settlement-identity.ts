import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

export interface SettlementIdentity {
  /** Authoritative deduplication and persistence key, or `null` when no turn has settled. */
  readonly notificationKey: string | null;
  /** Real provider turn ID for report-tracker attribution and turn-scoped reply lookup, or `null` when absent/legacy. */
  readonly replyTurnId: string | null;
}

export const INITIAL_IDLE_BASELINE = "settled:initial";
const LEGACY_REMOTE_PREFIX = "remote:";

// COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once persisted
// remote:<updatedAt> subscription rows have aged out.
export function isLegacyRemoteToken(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith(LEGACY_REMOTE_PREFIX);
}

// COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once connected-host
// floor projects `lastSettledTurnId` on snapshots.
export function legacyRemoteNotificationKey(
  snapshot: Pick<AgentSnapshotPayload, "updatedAt"> | null,
): string | null {
  return snapshot?.updatedAt ? `${LEGACY_REMOTE_PREFIX}${snapshot.updatedAt}` : null;
}

/**
 * Resolves the baseline `lastNotifiedTurnId` when subscribing to an already-idle target or
 * rebaselining a persisted legacy row onto a modern snapshot.
 */
export function resolveInitialIdleBaseline(
  snapshot: Pick<AgentSnapshotPayload, "lastSettledTurnId" | "updatedAt">,
): string {
  if (snapshot.lastSettledTurnId !== undefined) {
    return snapshot.lastSettledTurnId ?? INITIAL_IDLE_BASELINE;
  }
  return legacyRemoteNotificationKey(snapshot) ?? INITIAL_IDLE_BASELINE;
}

/**
 * Resolves one canonical `{ notificationKey, replyTurnId }` pair for an outcome across buffering,
 * report suppression, reply enrichment, and durable persistence.
 */
export function resolveOutcomeIdentity(input: {
  notificationKey?: string | null;
  turnId?: string | null;
  snapshot?: Pick<AgentSnapshotPayload, "lastSettledTurnId"> | null;
}): SettlementIdentity {
  const replyTurnId = input.turnId ?? input.snapshot?.lastSettledTurnId ?? null;
  const notificationKey = input.notificationKey ?? replyTurnId ?? null;
  return { notificationKey, replyTurnId };
}
