import {
  type DaemonClient,
  DaemonConnectionError,
  type FetchAgentTimelinePayload,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  getAgentStreamEventTurnId,
  isTurnTerminalEvent,
  type AgentStreamEvent,
} from "../../agent-sdk-types.js";
import { lastAssistantMessageText } from "../../assistant-message.js";
import type { HostObservation } from "../index.js";
import { type ObservedAgent, observeAgent, streamEventFrame } from "./agent-frame.js";
import { createLegacySettlement } from "./legacy-settlement.js";

const REPLY_PAGE_SIZE = 50;
const MAX_REPLY_PAGES = 5;
/** Later notices wait for a reply read, so a stalled one gives up well before other requests do. */
const REPLY_READ_TIMEOUT_MS = 5_000;

type RemoteFrame = { snapshot: AgentSnapshotPayload | null } | { event: AgentStreamEvent };

function remoteWaitingOn(snapshot: AgentSnapshotPayload): number {
  // COMPAT(localWaitingOn): added in v0.22.0, remove after 2027-06-14 once connected-host floor >= v0.22.0.
  return snapshot.localWaitingOn ?? snapshot.waitingOn ?? 0;
}

function observeRemoteAgent(snapshot: AgentSnapshotPayload): ObservedAgent {
  return observeAgent(snapshot, remoteWaitingOn(snapshot));
}

export function isRemoteSnapshotActive(snapshot: AgentSnapshotPayload): boolean {
  return observeRemoteAgent(snapshot).active;
}

/** A running turn reports its outcome separately. A session can initialize without a turn. */
function reportsMoreThanIdle(
  previous: AgentSnapshotPayload | null,
  next: AgentSnapshotPayload | null,
): boolean {
  if (!next || next.archivedAt || next.status === "error" || isRemoteSnapshotActive(next)) {
    return true;
  }
  if (!previous) return false;
  const waitsCleared = previous.status === "idle" && remoteWaitingOn(previous) > 0;
  return (
    previous.status === "initializing" ||
    waitsCleared ||
    previous.labels["paseo.parent-agent-id"] !== next.labels["paseo.parent-agent-id"] ||
    previous.labels["paseo.parent-server-id"] !== next.labels["paseo.parent-server-id"]
  );
}

/** Whether `current` already includes the state in `snapshot`. */
function isIncludedIn(current: AgentSnapshotPayload, snapshot: AgentSnapshotPayload): boolean {
  if (snapshot.updatedAt !== current.updatedAt) return snapshot.updatedAt < current.updatedAt;
  return (
    snapshot.status === current.status && snapshot.lastSettledTurnId === current.lastSettledTurnId
  );
}

/**
 * Drops the frames that `current` already includes. The host builds a fetched agent before it sends
 * it, so a frame that arrived ahead of the response can still be newer than the agent in it.
 * Resolved permissions and tool calls stay, because `current` does not show them.
 */
function framesAfter(current: AgentSnapshotPayload | null, frames: RemoteFrame[]): RemoteFrame[] {
  if (!current) return [];
  const settledTurnIds = new Set([current.lastSettledTurnId]);
  let included = -1;
  for (const [index, frame] of frames.entries()) {
    if ("snapshot" in frame) {
      if (!frame.snapshot || !isIncludedIn(current, frame.snapshot)) continue;
      settledTurnIds.add(frame.snapshot.lastSettledTurnId);
      included = index;
    } else if (isTurnTerminalEvent(frame.event)) {
      const turnId = getAgentStreamEventTurnId(frame.event);
      if (turnId && settledTurnIds.has(turnId)) included = index;
    }
  }
  return frames.filter(
    (frame, index) =>
      index > included ||
      ("event" in frame &&
        (frame.event.type === "permission_resolved" || frame.event.type === "timeline")),
  );
}

/** A null `turnId` is the latest turn of an older host that ended while disconnected, unnamed. */
async function readTurnReply(
  client: DaemonClient,
  agentId: string,
  turnId: string | null | undefined,
): Promise<string | null> {
  const rows: FetchAgentTimelinePayload["entries"] = [];
  let before: FetchAgentTimelinePayload["startCursor"] = null;
  for (let page = 0; page < MAX_REPLY_PAGES; page++) {
    const result: FetchAgentTimelinePayload = await client.fetchAgentTimeline(agentId, {
      limit: REPLY_PAGE_SIZE,
      ...(before ? { direction: "before", cursor: before } : { direction: "tail" }),
      timeout: REPLY_READ_TIMEOUT_MS,
    });
    rows.unshift(...result.entries);
    if (turnId === null) {
      // Prompts are recorded too, so an older turn's reply is never the newest row.
      const isNewest = rows.at(-1)?.item.type === "assistant_message";
      return isNewest ? lastAssistantMessageText(rows) : null;
    }
    const reply = lastAssistantMessageText(rows, turnId);
    if (reply !== null) return reply;
    before = result.startCursor;
    if (!result.hasOlder || !before) break;
  }
  // Older hosts send rows without turn IDs. A row that names another turn never answers for this one.
  const isRecordedTurn = rows.some((row) => row.turnId === turnId);
  return isRecordedTurn ? null : lastAssistantMessageText(rows.filter((row) => !row.turnId));
}

/**
 * Watches one agent over a routed connection. The host sends an agent's new state before the event
 * that ends its turn, so the latest snapshot is the state that event belongs to.
 */
export function remoteObservation(client: DaemonClient): HostObservation {
  return {
    async observe(agentId, handler, signal, onError) {
      let ready = false;
      let latest: AgentSnapshotPayload | null = null;
      let legacy: ReturnType<typeof createLegacySettlement> | null = null;
      let startupFrames: RemoteFrame[] | null = [];

      function deliver(received: RemoteFrame): void {
        if ("event" in received) {
          const event = legacy ? legacy.event(received.event) : received.event;
          const frame = streamEventFrame(event, () => latest && observeRemoteAgent(latest));
          if (frame) handler(frame);
          return;
        }
        const previous = latest;
        const { snapshot } = received;
        latest = legacy && snapshot ? legacy.snapshot(snapshot) : snapshot;
        if (reportsMoreThanIdle(previous, latest)) {
          handler({ kind: "state", agent: latest && observeRemoteAgent(latest) });
        }
      }
      function receive(frame: RemoteFrame): void {
        if (startupFrames) startupFrames.push(frame);
        else deliver(frame);
      }

      // Routed clients disable reconnect, so OwnedSubscriptions.disconnected() clears
      // remote IDs without calling observer.error() or rejecting pending ready promises.
      let disconnectError: DaemonConnectionError | null = null;
      let rejectDisconnected: (error: DaemonConnectionError) => void = () => {};
      const disconnected = new Promise<never>((_, reject) => {
        rejectDisconnected = reject;
      });
      void disconnected.catch(() => undefined);
      const unsubscribeConnectionStatus = client.subscribeConnectionStatus((state) => {
        if (signal.aborted || disconnectError) return;
        if (state.status !== "disconnected" && state.status !== "disposed") return;
        const reason =
          state.status === "disconnected"
            ? (state.reason ?? "Remote host observation connection closed")
            : "Remote host observation client disposed";
        disconnectError = new DaemonConnectionError(reason, "DAEMON_CONNECTION_LOST");
        rejectDisconnected(disconnectError);
        if (ready) onError(disconnectError);
      });
      async function whileConnected<T>(operation: Promise<T>): Promise<T> {
        const result = await Promise.race([operation, disconnected]);
        if (disconnectError) throw disconnectError;
        return result;
      }

      const timeline = client.observeTimeline([agentId], { signal });
      const directory = client.observeAgents({
        ...(client.supportsBackgroundWorkspaces() ? { includeBackground: true } : {}),
        signal,
      });
      const unsubscribeAgentUpdates = client.on("agent_update", ({ payload }) => {
        if (payload.kind === "remove") {
          if (payload.agentId === agentId) receive({ snapshot: null });
        } else if (payload.agent.id === agentId) {
          receive({ snapshot: payload.agent });
        }
      });
      timeline.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type !== "agent_stream" || message.payload.agentId !== agentId) return;
          receive({ event: message.payload.event });
        },
        error: onError,
      });
      const release = async () => {
        unsubscribeConnectionStatus();
        unsubscribeAgentUpdates();
        await Promise.allSettled([timeline.release(), directory.release()]);
      };

      try {
        await whileConnected(Promise.all([timeline.ready, directory.ready]));
        let current = (await whileConnected(client.fetchAgent(agentId)))?.agent ?? null;
        if (current && current.lastSettledTurnId === undefined) {
          legacy = createLegacySettlement(isRemoteSnapshotActive);
          current = await whileConnected(legacy.confirmIdle(client, current));
        }
        const newerFrames = framesAfter(current, startupFrames);
        if (current && legacy) current = legacy.snapshot(current);
        latest = current;
        startupFrames = null;
        ready = true;
        for (const frame of newerFrames) deliver(frame);
        return {
          current: current && observeRemoteAgent(current),
          async readTurnReply(turnId) {
            if (!legacy || !turnId) return readTurnReply(client, agentId, turnId);
            const hostTurnId = legacy.turnId(turnId);
            if (hostTurnId) return readTurnReply(client, agentId, hostTurnId);
            const reply = await readTurnReply(client, agentId, null);
            // The start of a later turn arrives before any history that includes its reply.
            return legacy.isStillSettledOn(turnId) ? reply : null;
          },
          release,
        };
      } catch (error) {
        await release();
        throw error;
      }
    },
  };
}
