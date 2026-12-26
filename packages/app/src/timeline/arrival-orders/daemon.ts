import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { vi } from "vitest";
import type {
  TestTimelineProjection,
  TimelineProjectionModule,
} from "../../../../server/src/server/test-utils/timeline-projection-contract";
import type { ProjectedTimelineForwardFetchPlan } from "../timeline-sync-plan";
import type { TimelineResponsePayload } from "../viewed-timeline-sync";
import type { DaemonEvent, Exchange, ReadableRow } from "./exchanges";

// The daemon's own rules decide which rows a page holds and how they merge. A plain import would
// typecheck most of the server under the app's settings, which it does not pass.
const { createTestTimelineProjection } = await vi.importActual<TimelineProjectionModule>(
  "../../../../server/src/server/test-utils/timeline-projection",
);

export const AGENT_ID = "agent-1";
const EPOCH = "epoch-1";
const PROVIDER = "claude";
const FIRST_EVENT_AT = Date.UTC(2026, 11, 24, 10);

export type LiveMessage = Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"];

export interface TimelinePosition {
  epoch: string;
  seq: number;
}

export interface RecordedEvent {
  event: DaemonEvent;
  live: LiveMessage;
}

/** A row of the finished history and the position it starts at. */
export interface StoredRow extends ReadableRow {
  seqStart: number;
}

function timestampOf(eventIndex: number): string {
  return new Date(FIRST_EVENT_AT + eventIndex * 1000).toISOString();
}

function readItem(item: AgentTimelineItem): ReadableRow {
  switch (item.type) {
    case "user_message":
      return { kind: "prompt", text: item.text };
    case "reasoning":
      return { kind: "thought", text: item.text };
    case "assistant_message":
      return { kind: "reply", text: item.text };
    case "tool_call":
      if (item.agentMessage) return { kind: "agent message", text: item.agentMessage.text };
      return { kind: "tool", text: `${item.callId} ${item.status}` };
    default:
      throw new Error(`No exchange stores a ${item.type} row`);
  }
}

/** One stored row or turn boundary, as the daemon streams it. */
function liveMessage(event: DaemonEvent, index: number, seq: number): LiveMessage {
  const timestamp = timestampOf(index);
  const { turnId } = event;
  if (event.kind !== "row") {
    return {
      agentId: AGENT_ID,
      timestamp,
      event: { type: event.kind, provider: PROVIDER, turnId },
    };
  }
  return {
    agentId: AGENT_ID,
    timestamp,
    seq,
    epoch: EPOCH,
    event: { type: "timeline", item: event.item, provider: PROVIDER, turnId },
  };
}

function storedHistory(events: readonly RecordedEvent[]): TestTimelineProjection {
  const history = createTestTimelineProjection(PROVIDER);
  for (const { event, live } of events) {
    if (event.kind !== "row" || live.seq === undefined) continue;
    const { turnId, item } = event;
    history.append({ seq: live.seq, timestamp: live.timestamp, turnId, item });
  }
  return history;
}

/**
 * One exchange as the daemon stores and serves it. Pages come from the daemon's own projection
 * and page selection. "After n events" names a moment of the exchange.
 */
export class RecordedDaemon {
  readonly events: readonly RecordedEvent[];
  /** The last row's position after each number of events. */
  private readonly heads: readonly number[];
  private readonly histories: readonly TestTimelineProjection[];

  constructor(exchange: Exchange) {
    const heads = [0];
    this.events = exchange.events.map((event, index) => {
      const seq = heads[index] + (event.kind === "row" ? 1 : 0);
      heads.push(seq);
      return { event, live: liveMessage(event, index, seq) };
    });
    this.heads = heads;
    this.histories = heads.map((_, count) => storedHistory(this.events.slice(0, count)));
  }

  headAfter(eventCount: number): number {
    return this.heads[eventCount];
  }

  isAtHead(position: TimelinePosition, eventCount: number): boolean {
    return position.epoch === EPOCH && position.seq === this.headAfter(eventCount);
  }

  agentAfter(eventCount: number): AgentSnapshotPayload {
    const lastTurn = this.events.slice(0, eventCount).findLast(({ event }) => event.kind !== "row");
    const running = lastTurn?.event.kind === "turn_started" ? lastTurn : undefined;
    return {
      id: AGENT_ID,
      workspaceId: "workspace",
      provider: PROVIDER,
      cwd: "/repo",
      model: null,
      createdAt: timestampOf(-1),
      updatedAt: timestampOf(eventCount),
      lastUserMessageAt: null,
      status: running ? "running" : "idle",
      activeTurn: running
        ? { turnId: running.event.turnId, startedAt: running.live.timestamp }
        : null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: AGENT_ID,
      labels: {},
    };
  }

  /** The answer to a page request read after `eventCount` events, with at most `limit` rows. */
  page(
    request: ProjectedTimelineForwardFetchPlan,
    eventCount: number,
    limit: number,
  ): TimelineResponsePayload {
    const window = this.windowAfter(eventCount);
    const { startSeq, endSeq, ...page } = this.histories[eventCount].selectPage({
      ...request,
      limit,
      cursorSeq: request.direction === "after" ? request.cursor.seq : undefined,
      bounds: window,
    });
    return {
      ...page,
      requestId: "page",
      agentId: AGENT_ID,
      agent: this.agentAfter(eventCount),
      direction: request.direction,
      projection: "projected",
      epoch: EPOCH,
      reset: false,
      staleCursor: false,
      gap: false,
      window: { ...window, nextSeq: window.maxSeq + 1 },
      startCursor: startSeq === null ? null : { epoch: EPOCH, seq: startSeq },
      endCursor: endSeq === null ? null : { epoch: EPOCH, seq: endSeq },
      error: null,
    };
  }

  /** The finished history, read in one page. */
  finishedRows(): StoredRow[] {
    const eventCount = this.events.length;
    const { entries } = this.histories[eventCount].selectPage({
      direction: "tail",
      limit: 0,
      bounds: this.windowAfter(eventCount),
    });
    return entries.map(({ item, seqStart }) => {
      const { kind, text } = readItem(item);
      return { kind, text, seqStart };
    });
  }

  private windowAfter(eventCount: number): { minSeq: number; maxSeq: number } {
    const maxSeq = this.headAfter(eventCount);
    return { minSeq: Math.min(1, maxSeq), maxSeq };
  }
}
