/**
 * The app's own chat sync, reducer and store against a real daemon, whose pages hold at most 200
 * rows and whose live updates name the row they change.
 */
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { selectAgentTimelineState, useSessionStore } from "@/stores/session-store";
import { createTestTimelineOwner } from "@/test/timeline-owner";
import { type DaemonProcess, startDaemonProcess } from "@/test-utils/daemon-process";
import type { StreamItem } from "@/types/stream";
import {
  planTimelineOlderFetch,
  planTimelineTailFetch,
  type ProjectedTimelineFetchPlan,
} from "./timeline-sync-plan";
import type { TimelineResponseApplyOptions, TimelineResponsePayload } from "./viewed-timeline-sync";

const SERVER_ID = "daemon-pages-host";
const TIMEOUT_MS = 120_000;
const PAGE_ROWS = 200;

const prompt = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const reply = (text: string): AgentTimelineItem => ({
  type: "assistant_message",
  text,
  messageId: "reply",
});
const tool = (callId: string, status: "running" | "completed"): AgentTimelineItem => ({
  type: "tool_call",
  callId,
  name: "Read",
  status,
  error: null,
  detail: { type: "read", filePath: "/tmp/file.ts" },
});
const notice = (message: string): AgentTimelineItem => ({
  type: "notification",
  level: "info",
  message,
});
const finishedTools = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => tool(`${name}-${index + 1}`, "completed"));

function describeItem(item: StreamItem): string {
  if (item.kind === "tool_call" && item.payload.source === "agent") {
    return `${item.payload.data.callId} ${item.payload.data.status}`;
  }
  if (item.kind === "user_message" || item.kind === "assistant_message") return item.text;
  if (item.kind === "notification") return item.message;
  throw new Error(`Unexpected ${item.kind} row`);
}

/** One chat on screen, wired to the daemon as `session-context.tsx` wires it. */
class OpenChat {
  /** Every page the daemon sent, in order. */
  readonly pages: TimelineResponsePayload[] = [];
  private client!: DaemonClient;
  private readonly owner = createTestTimelineOwner({
    serverId: SERVER_ID,
    storage: { readTimeline: async () => undefined, commitTimeline: () => undefined },
    canCheckFreshness: () =>
      this.client.getLastServerInfoMessage()?.features?.timelineFreshnessCheck === true,
    observe: (agentIds, cursors) => {
      const observation = this.client.observeTimeline(agentIds, { cursors });
      observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type !== "agent_stream") return;
          const { agentId, event, seq, seqStart, epoch } = message.payload;
          const timestamp = new Date(message.payload.timestamp);
          this.owner.applyStreamEvent(agentId, { event, seq, seqStart, epoch, timestamp });
        },
      });
      return observation;
    },
    fetchPage: (_agentId, request, options) => this.read(request, options),
    fetchLatestTail: async () => {
      await this.read(planTimelineTailFetch());
    },
  });

  constructor(readonly agentId: string) {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    this.owner.replaceVisibleAgentIds("test", [agentId]);
  }

  async connect(): Promise<void> {
    this.client = await connectClient();
    this.owner.setConnected(true);
    await expect.poll(() => this.owner.getAgentTimelineStatus(this.agentId)).toBe("ready");
  }

  async disconnect(): Promise<void> {
    this.owner.setConnected(false);
    await this.client.close();
  }

  async close(): Promise<void> {
    this.owner.dispose();
    await this.client.close();
    useSessionStore.getState().clearSession(SERVER_ID);
  }

  /** Scrolls up past the loaded history. */
  async loadOlder(): Promise<void> {
    const { range } = this;
    if (!range) throw new Error("The chat has no history to scroll up from");
    await this.read(planTimelineOlderFetch({ epoch: range.epoch, seq: range.startSeq }));
  }

  get range() {
    return selectAgentTimelineState(this.session, this.agentId).range;
  }

  shown(): string[] {
    const { session, agentId } = this;
    return [
      ...(session?.agentStreamTail.get(agentId) ?? []),
      ...(session?.agentStreamHead.get(agentId) ?? []),
    ].map(describeItem);
  }

  private get session() {
    return useSessionStore.getState().sessions[SERVER_ID];
  }

  private async read(request: ProjectedTimelineFetchPlan, options?: TimelineResponseApplyOptions) {
    const page = await this.client.fetchAgentTimeline(this.agentId, request);
    this.pages.push(page);
    const outcome = this.owner.applyTimelineResponse(page, options);
    if (outcome === "stale") throw new Error("No test rewinds, so no page can be stale");
    return { hasNewer: page.hasNewer, endCursor: page.endCursor, outcome };
  }
}

let host: DaemonProcess;
let chat: OpenChat | undefined;

beforeAll(async () => {
  host = await startDaemonProcess();
}, TIMEOUT_MS);

afterEach(async () => {
  await chat?.close();
  chat = undefined;
});

afterAll(() => host?.close(), TIMEOUT_MS);

async function connectClient(): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://${host.daemon.endpoint}/ws`,
    clientId: "daemon-pages-app",
    reconnect: { enabled: false },
  });
  await client.connect();
  return client;
}

/** Opens a chat over an agent that already has these rows. */
async function openChat(...items: AgentTimelineItem[]): Promise<OpenChat> {
  const client = await connectClient();
  const { id } = await client.createAgent({ provider: "codex", cwd: tmpdir(), title: "Chat" });
  await client.close();
  await host.appendTimelineItems(id, items);
  chat = new OpenChat(id);
  await chat.connect();
  return chat;
}

it(
  "shows a tool that finished while disconnected, although the reconnect page leaves it out",
  async () => {
    const before = finishedTools("before", 20);
    const open = await openChat(prompt("Go"), tool("slow", "running"), ...before);
    expect(open.shown().slice(0, 2)).toEqual(["Go", "slow running"]);
    expect(open.range).toMatchObject({ startSeq: 1, endSeq: 22 });

    await open.disconnect();
    // The slow tool's row stays at 2. Its result is the last thing the daemon stored, at 223.
    const missed = finishedTools("missed", PAGE_ROWS);
    await host.appendTimelineItems(open.agentId, [...missed, tool("slow", "completed")]);
    await open.connect();

    const tail = open.pages.at(-1);
    expect(tail).toMatchObject({
      direction: "tail",
      hasOlder: true,
      startCursor: { seq: 23 },
      endCursor: { seq: 223 },
    });
    // The page starts right after the loaded rows, and still has to replace them.
    const missedRows = missed.map((_, index) => `missed-${index + 1} completed`);
    expect(open.shown()).toEqual(missedRows);

    await open.loadOlder();

    expect(open.pages.at(-1)).toMatchObject({ direction: "before", hasOlder: false });
    const beforeRows = before.map((_, index) => `before-${index + 1} completed`);
    expect(open.shown()).toEqual(["Go", "slow completed", ...beforeRows, ...missedRows]);
    expect(open.range).toMatchObject({ startSeq: 1, endSeq: 223 });
  },
  TIMEOUT_MS,
);

it(
  "keeps one reply live and after reconnect when a subagent completes between chunks",
  async () => {
    const child: AgentTimelineItem = {
      type: "tool_call",
      callId: "child",
      name: "Sub-agent",
      status: "running",
      error: null,
      detail: { type: "sub_agent", subAgentType: "Sub-agent", log: "", actions: [] },
    };
    const open = await openChat(prompt("Go"), child, reply("```ts\nconst x = "));
    expect(open.shown()).toEqual(["Go", "child running", "```ts\nconst x = "]);

    await host.appendTimelineItems(open.agentId, [
      { ...child, status: "completed" },
      reply("1;\n```"),
    ]);
    await expect.poll(() => open.range?.endSeq).toBe(5);
    expect(open.shown()).toEqual(["Go", "child completed", "```ts\nconst x = 1;\n```"]);

    await open.disconnect();
    await open.connect();
    expect(open.shown()).toEqual(["Go", "child completed", "```ts\nconst x = 1;\n```"]);
  },
  TIMEOUT_MS,
);

it(
  "puts live updates on the row the daemon names, and adds no row for one that is not loaded",
  async () => {
    const recent = finishedTools("recent", PAGE_ROWS - 2);
    const open = await openChat(
      prompt("Go"),
      tool("slow", "running"),
      ...recent,
      tool("loaded", "running"),
      reply("One "),
    );
    const recentRows = recent.map((_, index) => `recent-${index + 1} completed`);
    expect(open.shown()).toEqual([...recentRows, "loaded running", "One "]);
    expect(open.range).toMatchObject({ startSeq: 3, endSeq: 202 });

    // The slow tool's row was not loaded: the update moves the loaded end and shows nothing.
    await host.appendTimelineItems(open.agentId, [reply("two."), tool("slow", "completed")]);
    await expect.poll(() => open.range).toMatchObject({ startSeq: 3, endSeq: 204 });
    expect(open.shown()).toEqual([...recentRows, "loaded running", "One two."]);

    // The daemon starts a new reply row after a tool, and continues one across a notice.
    await host.appendTimelineItems(open.agentId, [
      tool("loaded", "completed"),
      reply("Three "),
      notice("Notice"),
      reply("four."),
    ]);
    await expect.poll(() => open.range).toMatchObject({ startSeq: 3, endSeq: 208 });
    const loadedRows = [...recentRows, "loaded completed", "One two.", "Three four.", "Notice"];
    expect(open.shown()).toEqual(loadedRows);

    await open.loadOlder();

    expect(open.shown()).toEqual(["Go", "slow completed", ...loadedRows]);
    // Nothing was read again on the way: one page to open the chat, one to scroll up.
    expect(open.pages.map(({ direction }) => direction)).toEqual(["tail", "before"]);
  },
  TIMEOUT_MS,
);
