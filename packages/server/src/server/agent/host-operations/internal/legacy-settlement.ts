import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  isTerminalTurnStreamEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";

// COMPAT(remoteSettledTurnId): hosts before v0.23.0 omit `lastSettledTurnId`. Remove this file after
// 2027-02-01, once the connected-host floor sends it.

const TOKEN_PREFIX = "remote:";
const QUEUED_PROMPT_WAIT_MS = 100;
const MAX_REMEMBERED_TURNS = 32;

export function isLegacySettledToken(token: string | null): boolean {
  return token?.startsWith(TOKEN_PREFIX) ?? false;
}

/** The turn an idle remote agent settled on, or a stand-in when its host does not name one. */
export function remoteSettledToken(snapshot: AgentSnapshotPayload): string | null {
  if (snapshot.lastSettledTurnId !== undefined) return snapshot.lastSettledTurnId;
  return `${TOKEN_PREFIX}${snapshot.updatedAt}`;
}

/**
 * Gives an older host's agent a `lastSettledTurnId`. The stand-in is fixed when the agent goes
 * quiet, so changes to an idle agent, such as a rename, do not look like another settled turn.
 */
export function createLegacySettlement(isActive: (snapshot: AgentSnapshotPayload) => boolean) {
  let token: string | null = null;
  let endedTurnId: string | undefined;
  const turnIds = new Map<string, string>();

  function rememberTurn(): void {
    if (!token || !endedTurnId) return;
    turnIds.set(token, endedTurnId);
    if (turnIds.size > MAX_REMEMBERED_TURNS) turnIds.delete(turnIds.keys().next().value!);
  }

  function beginWork(): void {
    token = null;
    endedTurnId = undefined;
  }

  return {
    /** An older host reports an agent as idle while a prompt is queued for it. */
    async confirmIdle(
      client: DaemonClient,
      snapshot: AgentSnapshotPayload,
    ): Promise<AgentSnapshotPayload | null> {
      if (snapshot.archivedAt || isActive(snapshot)) return snapshot;
      const outcome = await client.waitForFinish(snapshot.id, QUEUED_PROMPT_WAIT_MS);
      if (outcome.status === "timeout") return { ...snapshot, status: "running" };
      if (!outcome.final && outcome.error && outcome.error !== `Agent not found: ${snapshot.id}`) {
        throw new Error(outcome.error);
      }
      return outcome.final;
    },

    snapshot(snapshot: AgentSnapshotPayload): AgentSnapshotPayload {
      if (isActive(snapshot)) {
        token = null;
        return snapshot;
      }
      if (!token) {
        token = remoteSettledToken(snapshot);
        rememberTurn();
      }
      return { ...snapshot, lastSettledTurnId: token };
    },

    /** Events use the same stand-in as snapshots, or no turn ID while the agent is active. */
    event(event: AgentStreamEvent): AgentStreamEvent {
      if (event.type === "turn_started") {
        beginWork();
        return { ...event, turnId: undefined };
      }
      if (event.type === "timeline") return { ...event, turnId: undefined };
      if (!isTerminalTurnStreamEvent(event)) return event;
      if ("nextTurnPending" in event && event.nextTurnPending) {
        beginWork();
      } else {
        endedTurnId = getAgentStreamEventTurnId(event);
        rememberTurn();
      }
      return { ...event, turnId: token ?? undefined };
    },

    /** The host's own turn ID, which its timeline rows carry. */
    turnId: (settledToken: string) => turnIds.get(settledToken),
  };
}
