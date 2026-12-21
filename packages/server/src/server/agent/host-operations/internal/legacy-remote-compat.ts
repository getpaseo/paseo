import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  hasNextTurnPending,
  isTerminalTurnStreamEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";

// COMPAT(remoteSettledTurnId): added in v0.23.0, remove after 2027-02-01 once connected-host
// floor projects `lastSettledTurnId` on snapshots and persisted `remote:<updatedAt>` rows age out.

const LEGACY_REMOTE_TOKEN_PREFIX = "remote:";
const INITIAL_IDLE_BASELINE = "settled:initial";
const LEGACY_CONFIRM_WAIT_MS = 100;
const MAX_TRACKED_REAL_TURNS = 64;

export function isLegacyRemoteToken(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith(LEGACY_REMOTE_TOKEN_PREFIX);
}

export function formatLegacyRemoteToken(updatedAt: string): string {
  return `${LEGACY_REMOTE_TOKEN_PREFIX}${updatedAt}`;
}

/**
 * Resolves the initial `lastNotifiedTurnId` when subscribing to an already-idle remote agent.
 * Modern hosts project `lastSettledTurnId` (`string | null`); older hosts omit it (`undefined`)
 * and fall back to `remote:<updatedAt>`.
 */
export function resolveRemoteSubscribeBaseline(
  snapshot: Pick<AgentSnapshotPayload, "lastSettledTurnId" | "updatedAt">,
): string {
  if (snapshot.lastSettledTurnId !== undefined) {
    return snapshot.lastSettledTurnId ?? INITIAL_IDLE_BASELINE;
  }
  return snapshot.updatedAt ? formatLegacyRemoteToken(snapshot.updatedAt) : INITIAL_IDLE_BASELINE;
}

function isToolCallEvent(event: AgentStreamEvent): boolean {
  return event.type === "timeline" && event.item.type === "tool_call" && !event.item.agentMessage;
}

function stripEventTurnId(event: AgentStreamEvent): AgentStreamEvent {
  if (!("turnId" in event) || event.turnId === undefined) return event;
  const copy = { ...event };
  delete (copy as { turnId?: string }).turnId;
  return copy;
}

export interface LegacyRemoteAdapter {
  /** Stamps quiet snapshots once per quiet period; resets on active state or `turn_started`. */
  adaptSnapshot(
    snapshot: AgentSnapshotPayload | null,
    isActive: (snapshot: AgentSnapshotPayload) => boolean,
  ): AgentSnapshotPayload | null;
  /** Strips `turnId` from start/tool frames and rewrites terminal frames to the quiet stamp. */
  adaptEvent(
    event: AgentStreamEvent | undefined,
    adaptedSnapshot: AgentSnapshotPayload | null,
  ): AgentStreamEvent | undefined;
  /**
   * Confirms a quiet `current` snapshot on v0.22 hosts (which can look idle while a prompt is
   * queued) via a bounded `waitForFinish`, reporting `running` on timeout.
   */
  confirmQuietCurrent(
    client: DaemonClient,
    agentId: string,
    current: AgentSnapshotPayload,
    isActive: (snapshot: AgentSnapshotPayload) => boolean,
    signal: AbortSignal,
  ): Promise<AgentSnapshotPayload | null>;
  /** Translates a stamped `remote:<updatedAt>` token back to the real stream turn ID for reply reads. */
  resolveReplyTurnId(turnId: string | null): string | null;
}

/**
 * Translates an older remote daemon (whose snapshots omit `lastSettledTurnId`) into the unified
 * single-turn-ID contract inside `host-operations`, so subscriptions never see legacy shapes.
 */
export function createLegacyRemoteAdapter(): LegacyRemoteAdapter {
  let quietStamp: string | null = null;
  let activeStreamTurnId: string | null = null;
  const realTurnByStamp = new Map<string, string>();

  function rememberRealTurn(stamp: string, realTurnId: string): void {
    realTurnByStamp.set(stamp, realTurnId);
    if (realTurnByStamp.size > MAX_TRACKED_REAL_TURNS) {
      const oldest = realTurnByStamp.keys().next().value;
      if (oldest !== undefined) realTurnByStamp.delete(oldest);
    }
  }

  function adaptSnapshot(
    snapshot: AgentSnapshotPayload | null,
    isActive: (snapshot: AgentSnapshotPayload) => boolean,
  ): AgentSnapshotPayload | null {
    if (!snapshot || snapshot.archivedAt) return snapshot;
    if (isActive(snapshot)) {
      quietStamp = null;
      return { ...snapshot, lastSettledTurnId: null };
    }
    if (quietStamp === null && snapshot.updatedAt) {
      quietStamp = formatLegacyRemoteToken(snapshot.updatedAt);
    }
    if (quietStamp && activeStreamTurnId) {
      rememberRealTurn(quietStamp, activeStreamTurnId);
    }
    return { ...snapshot, lastSettledTurnId: quietStamp };
  }

  function adaptEvent(
    event: AgentStreamEvent | undefined,
    adaptedSnapshot: AgentSnapshotPayload | null,
  ): AgentStreamEvent | undefined {
    if (!event) return undefined;
    if (event.type === "turn_started") {
      quietStamp = null;
      activeStreamTurnId = getAgentStreamEventTurnId(event) ?? null;
      return stripEventTurnId(event);
    }
    if (isToolCallEvent(event)) {
      const streamTurnId = getAgentStreamEventTurnId(event);
      if (streamTurnId) activeStreamTurnId = streamTurnId;
      return stripEventTurnId(event);
    }
    if (isTerminalTurnStreamEvent(event)) {
      const streamTurnId = getAgentStreamEventTurnId(event);
      if (streamTurnId) activeStreamTurnId = streamTurnId;
      if (hasNextTurnPending(event)) {
        quietStamp = null;
        activeStreamTurnId = null;
        return stripEventTurnId(event);
      }
      const stamp = adaptedSnapshot?.lastSettledTurnId ?? quietStamp;
      if (stamp && activeStreamTurnId) {
        rememberRealTurn(stamp, activeStreamTurnId);
      }
      activeStreamTurnId = null;
      if (stamp) return { ...event, turnId: stamp };
      return stripEventTurnId(event);
    }
    return event;
  }

  async function confirmQuietCurrent(
    client: DaemonClient,
    agentId: string,
    current: AgentSnapshotPayload,
    isActive: (snapshot: AgentSnapshotPayload) => boolean,
    signal: AbortSignal,
  ): Promise<AgentSnapshotPayload | null> {
    signal.throwIfAborted();
    const confirmed = await client.waitForFinish(agentId, LEGACY_CONFIRM_WAIT_MS);
    signal.throwIfAborted();
    if (confirmed.status === "timeout") {
      quietStamp = null;
      return { ...current, status: "running", lastSettledTurnId: null };
    }
    if (!confirmed.final && confirmed.error && confirmed.error !== `Agent not found: ${agentId}`) {
      throw new Error(confirmed.error);
    }
    if (!confirmed.final) return null;
    // Reset quietStamp so the confirmed snapshot establishes the authoritative initial stamp.
    quietStamp = null;
    return adaptSnapshot(confirmed.final, isActive);
  }

  function resolveReplyTurnId(turnId: string | null): string | null {
    if (!turnId) return null;
    if (isLegacyRemoteToken(turnId)) {
      return realTurnByStamp.get(turnId) ?? null;
    }
    return turnId;
  }

  return {
    adaptSnapshot,
    adaptEvent,
    confirmQuietCurrent,
    resolveReplyTurnId,
  };
}
