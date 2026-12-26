import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AgentStreamEventPayload } from "@getpaseo/protocol/messages";
import type { TimelineProjectionModule } from "../../../server/src/server/test-utils/timeline-projection-contract";
import {
  createSetAgentInitializing,
  fetchWithAgentInitialization,
} from "@/hooks/use-agent-initialization";
import type { CachedTimeline } from "@/runtime/replica-cache";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import { createTestTimelineOwner } from "@/test/timeline-owner";
import type { StreamItem } from "@/types/stream";
import { type AgentStreamReducerEvent, MAX_WAITING_STREAM_EVENTS } from "./session-stream-reducers";
import {
  planTimelineTailFetch,
  type ProjectedTimelineForwardFetchPlan,
} from "./timeline-sync-plan";
import type {
  TimelinePageResult,
  TimelineResponseApplyOptions,
  TimelineResponsePayload,
  ViewedTimelineOwner,
} from "./viewed-timeline-sync";

const SERVER_ID = "arrival-order-host";
const AGENT_ID = "agent-1";
const EPOCH = "epoch-1";
const START = Date.parse("2026-12-24T10:00:00.000Z");

const at = (seq: number) => new Date(START + seq * 1000);
const prompt = (text: string): AgentTimelineItem => ({
  type: "user_message",
  text,
  messageId: `prompt-${text}`,
  clientMessageId: `sent-${text}`,
});
const thought = (text: string): AgentTimelineItem => ({ type: "reasoning", text });
const reply = (text: string, messageId?: string): AgentTimelineItem => ({
  type: "assistant_message",
  text,
  ...(messageId ? { messageId } : {}),
});
const tool = (callId: string): AgentTimelineItem => ({
  type: "tool_call",
  callId,
  name: "Read",
  status: "completed",
  error: null,
  detail: { type: "read", filePath: "/tmp/file.ts" },
});

// The daemon's own rules decide which rows a page holds and how they merge. A plain import would
// typecheck most of the server under the app's settings, which it does not pass.
const { createTestTimelineProjection } = await vi.importActual<TimelineProjectionModule>(
  "../../../server/src/server/test-utils/timeline-projection",
);

/** The daemon's side: every row it stored, and the page it answers a read with at that moment. */
class DaemonHistory {
  private readonly projection = createTestTimelineProjection("claude");
  private readonly events: AgentStreamReducerEvent[] = [];
  turnId = "turn-1";

  private store(event: AgentStreamReducerEvent["event"]): number {
    const seq = this.events.length + 1;
    this.events.push({ event, seq, epoch: EPOCH, timestamp: at(seq) });
    return seq;
  }

  startTurn(turnId: string): void {
    this.turnId = turnId;
  }

  record(...items: AgentTimelineItem[]): void {
    const { turnId } = this;
    for (const item of items) {
      const seq = this.store({ type: "timeline", provider: "claude", turnId, item });
      const timestamp = at(seq).toISOString();
      this.projection.append({ seq, item, turnId, timestamp });
    }
  }

  rewind(retireFromSeq: number): void {
    const seq = this.store({ type: "rewind", retireFromSeq });
    this.projection.retire({ seq, retireFromSeq });
  }

  /** The stored rows as the daemon streams them. */
  live(...seqs: number[]): AgentStreamReducerEvent[] {
    return seqs.map((seq) => this.events[seq - 1]!);
  }

  page(request: ProjectedTimelineForwardFetchPlan, limit = request.limit): TimelineResponsePayload {
    const maxSeq = this.events.length;
    const minSeq = Math.min(1, maxSeq);
    const cursorSeq = request.direction === "after" ? request.cursor.seq : undefined;
    const { startSeq, endSeq, ...page } = this.projection.selectPage({
      ...request,
      limit,
      cursorSeq,
      bounds: { minSeq, maxSeq },
    });
    return {
      ...page,
      requestId: "read",
      agentId: AGENT_ID,
      agent: null,
      direction: request.direction,
      projection: "projected",
      reset: false,
      epoch: EPOCH,
      window: { minSeq, maxSeq, nextSeq: maxSeq + 1 },
      startCursor: startSeq === null ? null : { epoch: EPOCH, seq: startSeq },
      endCursor: endSeq === null ? null : { epoch: EPOCH, seq: endSeq },
      error: null,
      staleCursor: false,
      gap: false,
    };
  }
}

const turnEnd = (turnId = "turn-1"): AgentStreamReducerEvent => ({
  event: { type: "turn_completed", provider: "claude", turnId } as AgentStreamEventPayload,
  seq: undefined,
  epoch: undefined,
  timestamp: new Date(START + 10_000_000),
});

interface PendingRead {
  request: ProjectedTimelineForwardFetchPlan;
  deliver(page: TimelineResponsePayload): void;
  fail(error: Error): void;
}

function describeItem(item: StreamItem): string {
  if (item.kind === "assistant_message") return `reply(${item.messageId ?? "-"}): ${item.text}`;
  if (item.kind === "thought") return `thought: ${item.text}`;
  if (item.kind === "user_message") return `prompt: ${item.text}`;
  if (item.kind === "tool_call") {
    return `tool: ${item.payload.source === "agent" ? `${item.payload.data.callId} ${item.payload.data.status}` : ""}`;
  }
  return item.kind;
}

/** One device: its saved cache outlives the page, which can be reloaded. */
class Device {
  saved: CachedTimeline | undefined;
  readonly reads: PendingRead[] = [];
  /** Every read asked for, also over connections and pages that are gone. */
  readCount = 0;
  owner!: ViewedTimelineOwner;

  open(): void {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    const setAgentInitializing = createSetAgentInitializing(
      SERVER_ID,
      useSessionStore.getState().setInitializingAgents,
    );
    const read = (
      request: ProjectedTimelineForwardFetchPlan,
      options?: TimelineResponseApplyOptions,
    ): Promise<TimelinePageResult> => {
      const owner = this.owner;
      return new Promise<TimelinePageResult>((resolve, reject) => {
        this.readCount += 1;
        this.reads.push({
          request,
          deliver: (page) => {
            const outcome = owner.applyTimelineResponse(page, options);
            if (outcome === "stale") throw new Error("Unexpected stale page");
            resolve({ hasNewer: page.hasNewer, endCursor: page.endCursor, outcome });
          },
          fail: reject,
        });
      });
    };
    this.owner = createTestTimelineOwner({
      serverId: SERVER_ID,
      storage: {
        readTimeline: async () => this.saved,
        readTimelineSync: () => this.saved ?? null,
        commitTimeline: (_serverId, _agentId, timeline) => (this.saved = timeline),
      },
      canCheckFreshness: () => true,
      fetchPage: (_agentId, request, options) =>
        fetchWithAgentInitialization({
          serverId: SERVER_ID,
          agentId: AGENT_ID,
          direction: request.direction,
          setAgentInitializing,
          fetch: () => read(request, options),
        }),
      fetchLatestTail: async () => {
        await read(planTimelineTailFetch());
      },
    });
    this.owner.setConnected(true);
    this.owner.replaceVisibleAgentIds("test", [AGENT_ID]);
  }

  reload(): void {
    this.owner.dispose();
    this.reads.length = 0;
    useSessionStore.getState().clearSession(SERVER_ID);
    this.open();
  }

  reconnect(): void {
    this.owner.setConnected(false);
    this.reads.length = 0;
    this.owner.setConnected(true);
  }

  /** Live events in the order they arrived, before the app's next scheduled update applies them. */
  receive(...events: AgentStreamReducerEvent[]): void {
    for (const event of events) this.owner.applyStreamEvent(AGENT_ID, event);
  }

  live(...events: AgentStreamReducerEvent[]): void {
    for (const event of events) {
      this.receive(event);
      this.owner.flushStreamAgent(AGENT_ID);
    }
  }

  async nextRead(): Promise<PendingRead> {
    await expect.poll(() => this.reads.length, { interval: 1 }).toBeGreaterThan(0);
    return this.reads.shift()!;
  }

  async becomes(status: "ready" | "error"): Promise<void> {
    await expect
      .poll(() => this.owner.getAgentTimelineStatus(AGENT_ID), { interval: 1 })
      .toBe(status);
  }

  /** Answers every read the chat still asks for, until it reports itself current. */
  async settle(daemon: DaemonHistory): Promise<void> {
    for (;;) {
      await expect
        .poll(
          () => this.reads.length > 0 || this.owner.getAgentTimelineStatus(AGENT_ID) === "ready",
          { interval: 1 },
        )
        .toBe(true);
      const read = this.reads.shift();
      if (!read) return;
      read.deliver(daemon.page(read.request));
    }
  }

  timeline() {
    return selectAgentTimelineState(useSessionStore.getState().sessions[SERVER_ID], AGENT_ID);
  }

  items(): StreamItem[] {
    const session = useSessionStore.getState().sessions[SERVER_ID];
    return [
      ...(session?.agentStreamTail.get(AGENT_ID) ?? []),
      ...(session?.agentStreamHead.get(AGENT_ID) ?? []),
    ];
  }

  shown(): string[] {
    return this.items().map(describeItem);
  }
}

let device: Device;

afterEach(() => {
  device.owner.dispose();
  useSessionStore.getState().clearSession(SERVER_ID);
});

/** Screen and saved copy both hold exactly these rows, each once under its own ID. */
function expectChat(rows: string[], endSeq: number): void {
  expect(device.shown()).toEqual(rows);
  const ids = device.items().map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(device.saved?.items.map(describeItem)).toEqual(rows);
  expect(device.saved?.range).toMatchObject({ epoch: EPOCH, endSeq });
}

/** The chat was open and current up to the daemon's present history. */
async function openCurrentChat(daemon: DaemonHistory): Promise<void> {
  device = new Device();
  device.open();
  (await device.nextRead()).deliver(daemon.page(planTimelineTailFetch()));
  await device.settle(daemon);
}

/** Reloads, lets live rows in before the page that holds them, then streams the rest of the turn. */
async function reloadWithLiveRowsFirst(
  daemon: DaemonHistory,
  liveSeqs: number[],
  rest?: { item: AgentTimelineItem; seq: number },
): Promise<void> {
  device.reload();
  const catchUp = await device.nextRead();
  device.live(...daemon.live(...liveSeqs));
  catchUp.deliver(daemon.page(catchUp.request));
  if (rest) {
    daemon.record(rest.item);
    device.live(...daemon.live(rest.seq));
  }
  device.live(turnEnd(daemon.turnId));
  await device.settle(daemon);
}

describe("reload while a turn streams", () => {
  it("keeps the thought and the whole reply when its last chunks arrive before the page (2026-12-24)", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"));
    await openCurrentChat(daemon);
    daemon.record(thought("step 1 "), thought("step 2 "));
    daemon.record(...["one ", "two ", "three ", "four "].map((text) => reply(text, "reply-1")));

    await reloadWithLiveRowsFirst(daemon, [5, 6, 7], { item: reply("five", "reply-1"), seq: 8 });

    expectChat(
      ["prompt: ask", "thought: step 1 step 2 ", "reply(reply-1): one two three four five"],
      8,
    );
  });

  it.each([
    ["with", "reply-1", "reply-2", ["reply(reply-1): Done.", "reply(reply-2): Done."]],
    ["without", undefined, undefined, ["reply(-): Done.", "reply(-): Done."]],
  ])("shows an identical reply once per turn, %s message IDs (#7917)", async (...row) => {
    const [, one, two, replies] = row;
    const daemon = new DaemonHistory();
    daemon.record(prompt("first"), reply("Done.", one));
    daemon.startTurn("turn-2");
    daemon.record(prompt("second"));
    await openCurrentChat(daemon);
    daemon.record(reply("Do", two), reply("ne.", two));

    await reloadWithLiveRowsFirst(daemon, [5]);

    expectChat(["prompt: first", replies[0]!, "prompt: second", replies[1]!], 5);
  });

  it("keeps a long reply whole after the turn ends (#7917)", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"));
    await openCurrentChat(daemon);
    daemon.record(thought("thin"), thought("king"));
    daemon.record(reply("beginning ", "reply-1"), reply("middle ", "reply-1"));

    await reloadWithLiveRowsFirst(daemon, [5], { item: reply("end", "reply-1"), seq: 6 });

    expectChat(["prompt: ask", "thought: thinking", "reply(reply-1): beginning middle end"], 6);
  });

  it("keeps the whole reply when the page lands before the chunks that arrived with it are applied", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"), reply("one ", "reply-1"));
    await openCurrentChat(daemon);
    device.reload();
    const catchUp = await device.nextRead();
    daemon.record(reply("two ", "reply-1"), reply("three ", "reply-1"));
    const page = daemon.page(catchUp.request);
    daemon.record(reply("four", "reply-1"));

    device.receive(...daemon.live(3, 4, 5));
    catchUp.deliver(page);
    device.live(turnEnd());
    await device.settle(daemon);

    expectChat(["prompt: ask", "reply(reply-1): one two three four"], 5);
  });

  it("extends a cached partial reply once (#7089)", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"), reply("one ", "reply-1"), reply("two ", "reply-1"));
    await openCurrentChat(daemon);
    daemon.record(reply("three ", "reply-1"), reply("four ", "reply-1"));

    await reloadWithLiveRowsFirst(daemon, [4, 5]);

    expectChat(["prompt: ask", "reply(reply-1): one two three four "], 5);
  });

  it.each([
    ["with", "step-77", "reply(step-77)"],
    ["without", undefined, "reply(-)"],
  ])("keeps both halves of a reply a tool call split, %s message IDs", async (_name, id, shown) => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"));
    await openCurrentChat(daemon);
    daemon.record(reply("First audit (sync", id), tool("call-1"));
    daemon.record(reply(") is back", id), reply(" with catches.", id));

    await reloadWithLiveRowsFirst(daemon, [4, 5], { item: thought("next"), seq: 6 });

    expectChat(
      [
        "prompt: ask",
        `${shown}: First audit (sync`,
        "tool: call-1 completed",
        `${shown}: ) is back with catches.`,
        "thought: next",
      ],
      6,
    );
  });

  it("matches the split reply's live rows when its last reply is blank", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"));
    await openCurrentChat(daemon);
    daemon.record(reply("first half", "step-77"), tool("call-1"));
    daemon.record(reply(" second half", "step-77"), thought("long"), reply("\n\n\n", "step-84"));

    await reloadWithLiveRowsFirst(daemon, [4, 5, 6]);

    // A reply with no visible text draws no row, live or on a page.
    expectChat(
      [
        "prompt: ask",
        "reply(step-77): first half",
        "tool: call-1 completed",
        "reply(step-77):  second half",
        "thought: long",
      ],
      6,
    );
  });
});

describe("replies of two turns without message IDs", () => {
  /** The chat has the first prompt. The first turn's end and the second turn follow. */
  async function openBeforeSecondTurn(daemon: DaemonHistory): Promise<void> {
    daemon.record(prompt("first"));
    await openCurrentChat(daemon);
    daemon.record(reply("Done checking"));
    daemon.startTurn("turn-2");
    daemon.record(reply("Do"));
  }

  async function endSecondTurn(daemon: DaemonHistory): Promise<void> {
    device.live(turnEnd("turn-2"));
    await device.settle(daemon);
    expectChat(["prompt: first", "reply(-): Done checking", "reply(-): Done"], 4);
  }

  it("stay apart when a reload reads both", async () => {
    const daemon = new DaemonHistory();
    await openBeforeSecondTurn(daemon);
    device.reload();
    const catchUp = await device.nextRead();
    device.live(...daemon.live(3));
    catchUp.deliver(daemon.page(catchUp.request));
    daemon.record(reply("ne"));
    device.live(turnEnd("turn-1"), ...daemon.live(4));
    await endSecondTurn(daemon);
  });

  it("stay apart when a gap is read in two pages", async () => {
    const daemon = new DaemonHistory();
    await openBeforeSecondTurn(daemon);
    daemon.record(reply("ne"));
    device.live(...daemon.live(4));
    const firstPage = await device.nextRead();
    firstPage.deliver(daemon.page(firstPage.request, 1));
    const secondPage = await device.nextRead();
    expect(secondPage.request).toMatchObject({ direction: "after", cursor: { seq: 2 } });
    device.live(turnEnd("turn-1"));
    secondPage.deliver(daemon.page(secondPage.request));
    await endSecondTurn(daemon);
  });
});

describe("a rewind that arrives while live rows wait", () => {
  it.each([
    ["after", false],
    ["before", true],
  ])("drops the rewound turn when it happens %s the page is read", async (_name, readsRewind) => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("first"), reply("one", "m1"));
    daemon.startTurn("turn-2");
    daemon.record(prompt("second"));
    await openCurrentChat(daemon);
    daemon.record(reply("two ", "m2"), reply("more", "m2"));

    device.reload();
    const catchUp = await device.nextRead();
    device.live(...daemon.live(5));
    const beforeRewind = daemon.page(catchUp.request);
    daemon.rewind(3);
    const afterRewind = daemon.page(catchUp.request);
    daemon.startTurn("turn-3");
    daemon.record(prompt("instead"), reply("three", "m3"));
    device.live(...daemon.live(6, 7, 8));
    catchUp.deliver(readsRewind ? afterRewind : beforeRewind);
    await device.settle(daemon);

    expectChat(["prompt: first", "reply(m1): one", "prompt: instead", "reply(m3): three"], 8);
  });
});

describe("a long absence", () => {
  it("offers the older turns when the chat was empty before the connection dropped", async () => {
    const daemon = new DaemonHistory();
    await openCurrentChat(daemon);
    device.reconnect();
    daemon.record(prompt("go"), reply("one", "m1"));
    daemon.startTurn("turn-2");
    daemon.record(prompt("again"), reply("two", "m2"));

    const latest = await device.nextRead();
    latest.deliver(daemon.page(latest.request, 2));
    await device.settle(daemon);

    expectChat(["prompt: again", "reply(m2): two"], 4);
    expect(device.timeline()).toMatchObject({ status: "synced", older: "available" });
    expect(device.saved?.hasOlder).toBe(true);
  });
});

describe("a page that starts right after a row still queued", () => {
  it("keeps the queued row", async () => {
    const daemon = new DaemonHistory();
    await openCurrentChat(daemon);
    device.reconnect();
    const latest = await device.nextRead();
    daemon.record(prompt("first"), reply("one", "m1"));
    device.live(...daemon.live(1));
    device.receive(...daemon.live(2));
    daemon.startTurn("turn-2");
    daemon.record(prompt("second"));

    // The newest turn alone: the page starts at seq 3, and only the queued row leads up to it.
    latest.deliver(daemon.page(latest.request, 1));
    await device.settle(daemon);

    expectChat(["prompt: first", "reply(m1): one", "prompt: second"], 3);
  });
});

describe("a read that does not answer normally", () => {
  /** A current chat, then a gap in its live rows: row 3 never arrived, row 4 did. */
  async function openChatWithGap(daemon: DaemonHistory): Promise<PendingRead> {
    daemon.record(prompt("ask"), reply("one ", "m1"));
    await openCurrentChat(daemon);
    daemon.record(reply("two ", "m1"), reply("three ", "m1"));
    device.live(...daemon.live(4));
    return device.nextRead();
  }

  it("streams rows that follow the loaded ones while a read is unanswered and after it fails", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"), reply("one ", "m1"));
    await openCurrentChat(daemon);
    device.reconnect();
    const catchUp = await device.nextRead();
    daemon.record(reply("two ", "m1"));
    device.live(...daemon.live(3));
    expectChat(["prompt: ask", "reply(m1): one two "], 3);

    catchUp.fail(new Error("timed out"));
    await device.becomes("error");
    daemon.record(reply("three", "m1"));
    device.live(...daemon.live(4));
    expectChat(["prompt: ask", "reply(m1): one two three"], 4);
  });

  it("reads again once per failure streak, and a successful read ends the streak", async () => {
    const daemon = new DaemonHistory();
    const catchUp = await openChatWithGap(daemon);
    catchUp.fail(new Error("timed out"));
    const again = await device.nextRead();
    expect(again.request).toEqual(catchUp.request);
    again.deliver(daemon.page(again.request));
    await device.settle(daemon);
    expectChat(["prompt: ask", "reply(m1): one two three "], 4);

    daemon.record(reply("four ", "m1"), reply("five", "m1"));
    device.live(...daemon.live(6));
    (await device.nextRead()).fail(new Error("timed out"));
    await device.settle(daemon);
    expectChat(["prompt: ask", "reply(m1): one two three four five"], 6);
  });

  it("leaves a read that failed with the connection to the reconnect", async () => {
    const daemon = new DaemonHistory();
    const catchUp = await openChatWithGap(daemon);
    const readsBeforeLoss = device.readCount;
    // The request can fail before the chat hears that the connection is gone.
    catchUp.fail(new DaemonConnectionError("Transport closed", "DAEMON_CONNECTION_LOST"));
    await device.becomes("error");
    expect(device.readCount).toBe(readsBeforeLoss);

    device.reconnect();
    await device.settle(daemon);
    expect(device.readCount).toBe(readsBeforeLoss + 1);
    expectChat(["prompt: ask", "reply(m1): one two three "], 4);
  });
});

/** A new chat whose first live row follows rows only the first page has. */
async function openWithReplyUnderWay(daemon: DaemonHistory): Promise<PendingRead> {
  device = new Device();
  device.open();
  const first = await device.nextRead();
  daemon.record(prompt("ask"), reply("one ", "m1"), reply("two ", "m1"));
  device.live(...daemon.live(3));
  expect(device.shown()).toEqual([]);
  return first;
}

describe("a new chat", () => {
  it("shows the whole reply by itself when its first read fails once", async () => {
    const daemon = new DaemonHistory();
    const first = await openWithReplyUnderWay(daemon);
    first.fail(new Error("timed out"));
    const second = await device.nextRead();
    expect(device.owner.getAgentTimelineStatus(AGENT_ID)).not.toBe("error");

    // Leaving the app and the chat and coming back finds that read running and adds none.
    device.owner.setActive(false);
    device.owner.setActive(true);
    device.owner.replaceVisibleAgentIds("test", []);
    device.owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    second.deliver(daemon.page(second.request));
    await device.settle(daemon);
    expect(device.readCount).toBe(2);
    expectChat(["prompt: ask", "reply(m1): one two "], 3);
  });

  it("reports the error when the second read fails too, and shows the whole reply after Retry", async () => {
    const daemon = new DaemonHistory();
    (await openWithReplyUnderWay(daemon)).fail(new Error("timed out"));
    (await device.nextRead()).fail(new Error("timed out"));
    await device.becomes("error");
    expect(device.readCount).toBe(2);
    expect(device.shown()).toEqual([]);

    device.owner.retryVisibleAgentTimeline(AGENT_ID);
    await device.settle(daemon);
    expectChat(["prompt: ask", "reply(m1): one two "], 3);
  });
});

describe("an archived chat that was left before its first page", () => {
  it("forgets the live rows that were waiting for that page", async () => {
    const abandoned = await openWithReplyUnderWay(new DaemonHistory());
    // The active list is known and lacks this agent, which is how an archived one looks.
    useSessionStore.getState().setHasHydratedAgents(SERVER_ID, true);
    device.owner.replaceVisibleAgentIds("test", []);
    abandoned.fail(new Error("timed out"));

    // Only a chat with rows waiting reads again by itself.
    device.owner.replaceVisibleAgentIds("test", [AGENT_ID]);
    (await device.nextRead()).fail(new Error("timed out"));
    await device.becomes("error");
    expect(device.readCount).toBe(2);
  });
});

describe("a chat whose history cannot be read", () => {
  it("keeps a bounded number of live rows and reads the rest again after the retry", async () => {
    const daemon = new DaemonHistory();
    daemon.record(prompt("ask"));
    await openCurrentChat(daemon);
    device.reload();
    const catchUp = await device.nextRead();
    catchUp.fail(new Error("timed out"));
    await device.becomes("error");

    daemon.record(thought("missed"), reply("0 ", "m1"));
    // This page stops short of the live rows, so only the ones still held can follow it.
    const page = daemon.page(catchUp.request);
    device.live(...daemon.live(3));
    for (let count = 1; count <= MAX_WAITING_STREAM_EVENTS; count += 1) {
      daemon.record(reply(`${count} `, "m1"));
      device.owner.applyStreamEvent(AGENT_ID, daemon.live(count + 3)[0]!);
    }
    device.owner.retryVisibleAgentTimeline(AGENT_ID);
    const retry = await device.nextRead();
    expect(retry.request).toEqual(catchUp.request);
    retry.deliver(page);
    const rest = await device.nextRead();
    expect(rest.request).toMatchObject({ direction: "after", cursor: { epoch: EPOCH, seq: 3 } });
    expect(device.shown().at(-1)).toBe("reply(m1): 0 ");

    rest.deliver(daemon.page(rest.request));
    await device.settle(daemon);
    const counts = Array.from({ length: MAX_WAITING_STREAM_EVENTS + 1 }, (_, count) => `${count} `);
    expectChat(
      ["prompt: ask", "thought: missed", `reply(m1): ${counts.join("")}`],
      MAX_WAITING_STREAM_EVENTS + 3,
    );
  });
});
