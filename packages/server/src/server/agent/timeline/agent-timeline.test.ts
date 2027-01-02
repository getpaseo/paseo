import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { AgentTimelineItem, ConversationRewindCut } from "../agent-sdk-types.js";
import type { ProviderSubagentDescriptor } from "../provider-subagents/store.js";
import { limitAgentTimelineItemContent } from "../agent-timeline-content.js";
import type { AgentTimelineFetchResult, AgentTimelineRow } from "../agent-timeline-store-types.js";
import {
  DeferredTimelineBackend,
  readAllBackendRows,
  readAllTimelineRows,
  switchProvider,
  TIMELINE_CONTRACT_BACKENDS,
} from "./testing.js";
import {
  AgentTimeline,
  TimelineHistoryChangedError,
  TimelineRewindBoundaryError,
  TimelineRewindPendingError,
  TimelineRewindTargetError,
  type TimelineCommit,
  type TimelineEntry,
  type TimelineRetirementCommit,
  type TimelineRewindCompletion,
  type TimelineScope,
} from "./index.js";
import { MemoryTimelineBackend } from "./internal/memory-backend.js";
import { UnknownTimelineError, type PromptRowsPage } from "./internal/backend.js";

const root = (agentId: string): TimelineScope => ({ agentId });

async function append(
  timeline: AgentTimeline,
  agentId: string,
  item: AgentTimelineItem,
  options?: { turnId?: string },
): Promise<AgentTimelineRow> {
  const { commits } = await timeline.append(root(agentId), [{ item, ...options }]);
  const [commit] = commits;
  return commit.row;
}

describe.each(
  TIMELINE_CONTRACT_BACKENDS.flatMap(({ name, create }) => [
    { name, create, createTimeline: () => new AgentTimeline(create()) },
    {
      name: `deferred ${name}`,
      create,
      createTimeline: () => new AgentTimeline(new DeferredTimelineBackend(create())),
    },
  ]),
)("AgentTimeline over a $name backend", ({ create, createTimeline }) => {
  it("checks delivery after a queued retirement and before committing the next row", async () => {
    const timeline = createTimeline();
    const scope = root("ordered");
    await timeline.create(scope);
    await append(timeline, scope.agentId, { type: "user_message", messageId: "u", text: "prompt" });
    const intent = await timeline.beginRewind(scope, "u");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    const steps: string[] = [];
    const retirement = timeline.completeRewind(scope, intent.id, {
      publish: () => {
        steps.push("retire");
      },
    });
    const write = timeline.ingest(
      scope,
      { item: { type: "notification", level: "info", message: "ready" } },
      {
        delivery: () => {
          steps.push("check");
          return () => {
            steps.push("record");
          };
        },
        publish: () => {
          steps.push("publish");
        },
      },
    );
    await Promise.all([retirement, write]);
    expect(steps).toEqual(["retire", "check", "record", "publish"]);
  });

  it("lets a read observe writes called before it without awaiting them", async () => {
    const timeline = createTimeline();
    void timeline.create(root("a"), { epoch: "e" });
    const published: number[] = [];
    for (const text of ["one", "two", "three"]) {
      void timeline.ingest(
        root("a"),
        { item: { type: "user_message", text } },
        { publish: ({ row }) => published.push(row.seq) },
      );
    }
    const rows = await readAllTimelineRows(timeline, root("a"));
    expect(rows.map((row) => row.item)).toEqual([
      { type: "user_message", text: "one" },
      { type: "user_message", text: "two" },
      { type: "user_message", text: "three" },
    ]);
    expect(published).toEqual([1, 2, 3]);
  });

  it("keeps the provider that wrote each row, and a merged row the one it started with", async () => {
    const timeline = createTimeline();
    await timeline.create(root("a"), { epoch: "e" });
    await timeline.append(root("a"), [
      { item: { type: "user_message", text: "prompt" }, provider: "codex" },
      { item: { type: "assistant_message", text: "A" }, provider: "claude" },
      { item: { type: "assistant_message", text: "B" }, provider: "claude" },
      { item: { type: "user_message", text: "unattributed" } },
    ]);

    const page = await timeline.fetch(root("a"), { direction: "tail", limit: 0 });
    expect(page.rows.map((row) => [row.item.type, row.provider])).toEqual([
      ["user_message", "codex"],
      ["assistant_message", "claude"],
      ["user_message", undefined],
    ]);
  });

  it("publishes each commit before the next operation starts", async () => {
    const timeline = createTimeline();
    await timeline.create(root("a"), { epoch: "e" });
    const order: string[] = [];
    const first = timeline.ingest(
      root("a"),
      { item: { type: "assistant_message", text: "A" } },
      { publish: () => order.push("publish A") },
    );
    const settled = timeline.settled(root("a")).then(() => order.push("settled"));
    const second = timeline.ingest(
      root("a"),
      { item: { type: "assistant_message", text: "B" } },
      { publish: () => order.push("publish B") },
    );
    await Promise.all([first, settled, second]);
    expect(order).toEqual(["publish A", "settled", "publish B"]);
  });

  it("rejects a failed write without publishing it or consuming a sequence number", async () => {
    const backend = new DeferredTimelineBackend(create());
    const timeline = new AgentTimeline(backend);
    await timeline.create(root("a"), { epoch: "e" });
    const published: TimelineCommit[] = [];
    backend.failNextAppend = true;
    const failed = timeline.ingest(
      root("a"),
      { item: { type: "user_message", text: "lost" } },
      { publish: (commit) => published.push(commit) },
    );
    const next = timeline.ingest(
      root("a"),
      { item: { type: "user_message", text: "kept" } },
      { publish: (commit) => published.push(commit) },
    );
    await expect(failed).rejects.toThrow("disk full");
    await expect(next).resolves.toMatchObject({ kind: "recorded", row: { seq: 1 } });
    expect(published.map(({ row }) => row.item)).toEqual([{ type: "user_message", text: "kept" }]);
    expect((await timeline.fetch(root("a"))).rows.map((row) => row.seq)).toEqual([1]);
  });

  it("records a submitted prompt once per client message id", async () => {
    const timeline = createTimeline();
    await timeline.create(root("a"), { epoch: "e" });
    const prompt: AgentTimelineItem = { type: "user_message", text: "Hi", clientMessageId: "c1" };
    const published: number[] = [];
    const publish = ({ row }: TimelineCommit) => published.push(row.seq);
    const first = await timeline.ingest(root("a"), { item: prompt, turnId: "t1" }, { publish });
    const echo = await timeline.ingest(root("a"), { item: prompt }, { publish });
    expect(first).toMatchObject({ kind: "recorded", epoch: "e", row: { seq: 1, turnId: "t1" } });
    expect(echo).toMatchObject({ kind: "duplicate", epoch: "e", row: { seq: 1 } });
    expect(published).toEqual([1]);
    await timeline.attachProviderMessageId(root("a"), "c1", "provider-1");
    expect(await timeline.findSubmittedPrompt(root("a"), "c1")).toMatchObject({
      seq: 1,
      providerMessageId: "provider-1",
    });
  });

  it("keeps a commit whose publication throws and lets later writes proceed", async () => {
    const timeline = createTimeline();
    await timeline.create(root("a"), { epoch: "e" });
    const prompt: AgentTimelineItem = { type: "user_message", text: "Hi", clientMessageId: "c1" };
    const failure = new Error("subscriber failed");
    const throwing = () => {
      throw failure;
    };
    const published: number[] = [];
    const unpublished = timeline.ingest(root("a"), { item: prompt }, { publish: throwing });
    const next = timeline.ingest(
      root("a"),
      { item: { type: "assistant_message", text: "reply" } },
      { publish: ({ row }) => published.push(row.seq) },
    );
    const batch = timeline.append(root("a"), [{ item: { type: "user_message", text: "batch" } }], {
      publish: throwing,
    });
    await expect(unpublished).resolves.toMatchObject({
      kind: "unpublished",
      epoch: "e",
      row: { seq: 1, item: prompt },
      error: failure,
    });
    await expect(next).resolves.toMatchObject({ kind: "recorded", row: { seq: 2 } });
    await expect(batch).resolves.toMatchObject({
      kind: "unpublished",
      commits: [{ row: { seq: 3 } }],
      error: failure,
    });
    expect(published).toEqual([2]);
    // The committed prompt is not recorded twice when ingested again.
    await expect(timeline.ingest(root("a"), { item: prompt })).resolves.toMatchObject({
      kind: "duplicate",
      row: { seq: 1 },
    });
    expect((await readAllTimelineRows(timeline, root("a"))).map((row) => row.seq)).toEqual([
      1, 2, 3,
    ]);
  });

  it("reads only the newest assistant message and joins its chunks", async () => {
    const tool = (callId: string): AgentTimelineItem => ({
      type: "tool_call",
      callId,
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    });
    const timeline = createTimeline();
    await timeline.create(root("a"));
    expect(await timeline.lastAssistantMessage(root("a"))).toBeNull();
    await timeline.append(root("a"), [{ item: tool("only") }]);
    expect(await timeline.lastAssistantMessage(root("a"))).toBeNull();
    await timeline.append(root("a"), [
      { item: { type: "assistant_message", text: "Earlier reply" } },
      { item: { type: "user_message", text: "Next" } },
      { item: { type: "assistant_message", text: "Before the tool. " } },
      { item: tool("call-1") },
      { item: { type: "assistant_message", text: "Previous message", messageId: "m1" } },
      { item: { type: "assistant_message", text: "Hello", messageId: "m2" } },
      { item: { type: "assistant_message", text: " world", messageId: "m2" } },
      { item: tool("call-2") },
    ]);
    expect(await timeline.lastAssistantMessage(root("a"))).toBe("Hello world");
    await timeline.append(root("a"), [
      { item: { type: "user_message", text: "Again" } },
      { item: { type: "assistant_message", text: "Bye" } },
    ]);
    expect(await timeline.lastAssistantMessage(root("a"))).toBe("Bye");
  });

  it("reads assistant text only from the requested turn", async () => {
    const timeline = createTimeline();
    const scope = root("a");
    await timeline.create(scope);
    await timeline.append(scope, [
      { turnId: "first", item: { type: "assistant_message", text: "Earlier reply" } },
      { turnId: "silent", item: { type: "user_message", text: "Run without replying" } },
      { turnId: "latest", item: { type: "assistant_message", text: "New reply" } },
    ]);

    expect(await timeline.lastAssistantMessage(scope, "first")).toBe("Earlier reply");
    expect(await timeline.lastAssistantMessage(scope, "silent")).toBeNull();
    expect(await timeline.lastAssistantMessage(scope, "latest")).toBe("New reply");
  });

  it.each([
    {
      scenario: "the same reply",
      firstTurnId: "turn",
      firstMessageId: "m1",
      lastMessageId: "m1",
      expected: "First half and second half",
      merges: true,
    },
    {
      scenario: "different message IDs",
      firstTurnId: "turn",
      firstMessageId: "m0",
      lastMessageId: "m1",
      expected: " and second half",
      merges: false,
    },
    {
      scenario: "different turns",
      firstTurnId: "earlier-turn",
      firstMessageId: "m1",
      lastMessageId: "m1",
      expected: " and second half",
      merges: false,
    },
    {
      scenario: "missing message IDs",
      firstTurnId: "turn",
      firstMessageId: undefined,
      lastMessageId: undefined,
      expected: " and second half",
      merges: false,
    },
  ])(
    "reads the newest assistant message across notifications for $scenario",
    async ({ firstTurnId, firstMessageId, lastMessageId, expected, merges }) => {
      const timeline = createTimeline();
      const scope = root("a");
      await timeline.create(scope);
      const entries: TimelineEntry[] = [
        {
          turnId: firstTurnId,
          item: { type: "assistant_message", text: "First half", messageId: firstMessageId },
        },
        { turnId: "turn", item: { type: "notification", level: "info", message: "Working" } },
        { item: { type: "notification", level: "info", message: "Still working" } },
        {
          turnId: "turn",
          item: { type: "assistant_message", text: " and second half", messageId: lastMessageId },
        },
      ];
      await timeline.append(scope, entries);

      expect(await timeline.lastAssistantMessage(scope)).toBe(expected);
      expect((await readAllTimelineRows(timeline, scope)).map(({ item }) => item)).toEqual(
        merges
          ? [
              {
                type: "assistant_message",
                text: "First half and second half",
                messageId: "m1",
              },
              ...entries.slice(1, 3).map(({ item }) => item),
            ]
          : entries.map(({ item }) => item),
      );
      if (merges) {
        const page = await timeline.fetch(scope, {
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        expect(
          page.rows
            .filter(({ item }) => item.type === "assistant_message")
            .map(({ item }) => (item.type === "assistant_message" ? item.text : "")),
        ).toEqual(["First half and second half"]);
      }
    },
  );

  it("keeps an assistant message whole across a plugin row between chunks", async () => {
    const timeline = createTimeline();
    const scope = root("a");
    await timeline.create(scope);
    await timeline.append(scope, [
      { turnId: "turn", item: { type: "assistant_message", text: "First", messageId: "m1" } },
      {
        item: {
          type: "plugin",
          id: "notice",
          pluginId: "demo",
          kind: "notice",
          version: 1,
          data: { text: "working" },
        },
      },
      { turnId: "turn", item: { type: "assistant_message", text: " second", messageId: "m1" } },
    ]);

    expect((await readAllTimelineRows(timeline, scope)).map(({ item }) => item)).toEqual([
      { type: "assistant_message", text: "First second", messageId: "m1" },
      {
        type: "plugin",
        id: "notice",
        pluginId: "demo",
        kind: "notice",
        version: 1,
        data: { text: "working" },
      },
    ]);
  });

  it("does not join assistant chunks across a reasoning row", async () => {
    const timeline = createTimeline();
    const scope = root("a");
    await timeline.create(scope);
    await timeline.append(scope, [
      { turnId: "turn", item: { type: "assistant_message", text: "A", messageId: "m1" } },
      { turnId: "turn", item: { type: "reasoning", text: "thinking" } },
      { turnId: "turn", item: { type: "assistant_message", text: "B", messageId: "m1" } },
    ]);

    expect((await readAllTimelineRows(timeline, scope)).map(({ item }) => item)).toEqual([
      { type: "assistant_message", text: "A", messageId: "m1" },
      { type: "reasoning", text: "thinking" },
      { type: "assistant_message", text: "B", messageId: "m1" },
    ]);
  });

  it("keeps provider child history apart from its parent's", async () => {
    const timeline = createTimeline();
    const child = { agentId: "a", subagentId: "child" };
    await timeline.create(root("a"), { epoch: "parent" });
    await timeline.open(child);
    await append(timeline, "a", { type: "assistant_message", text: "parent" });
    await timeline.append(child, [{ item: { type: "assistant_message", text: "child" } }]);
    expect((await readAllTimelineRows(timeline, child)).map((row) => [row.seq, row.item])).toEqual([
      [1, { type: "assistant_message", text: "child" }],
    ]);
    await timeline.delete(child);
    expect(await timeline.describe(child)).toBeNull();
    expect(await timeline.describe(root("a"))).toEqual({
      epoch: "parent",
      seq: 1,
      size: 1,
      retirementCount: 0,
      activeSegmentStartSeq: 0,
      rewind: null,
      providerSwitch: null,
    });
    await expect(readAllTimelineRows(timeline, child)).rejects.toBeInstanceOf(UnknownTimelineError);
  });

  it("gives a recreated history a new identity", async () => {
    const timeline = createTimeline();
    const before = await timeline.create(root("a"));
    await append(timeline, "a", { type: "user_message", text: "old" });
    const after = await timeline.create(root("a"));
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.size).toBe(0);
    expect(timeline.residentSize(root("a"))).toBe(0);
    expect(await timeline.open(root("a"))).toEqual(after);
  });

  it("forgets an agent's resident sizes and keeps its history", async () => {
    const timeline = createTimeline();
    const child = { agentId: "a", subagentId: "child" };
    await timeline.create(root("a"));
    await timeline.open(child);
    await timeline.create(root("b"));
    await append(timeline, "a", { type: "assistant_message", text: "parent" });
    await timeline.append(child, [{ item: { type: "assistant_message", text: "child" } }]);
    await append(timeline, "b", { type: "assistant_message", text: "other" });

    timeline.forgetResidentSizes("a");

    expect(timeline.residentSize(root("a"))).toBeNull();
    expect(timeline.residentSize(child)).toBeNull();
    expect(timeline.residentSize(root("b"))).toBe(1);
    expect((await timeline.describe(root("a")))?.size).toBe(1);
    expect((await timeline.describe(child))?.size).toBe(1);
  });

  it("bounds ingested content", async () => {
    const timeline = createTimeline();
    await timeline.create(root("a"));
    const text = "a".repeat(400 * 1024);
    const { row } = await timeline.ingest(root("a"), {
      item: { type: "assistant_message", text },
    });
    expect(Buffer.byteLength(JSON.stringify(row.item))).toBeLessThanOrEqual(256 * 1024);
  });
});

describe.each(TIMELINE_CONTRACT_BACKENDS)("history paging over a $name backend", ({ create }) => {
  const child: AgentTimelineItem = {
    type: "tool_call",
    callId: "child",
    name: "Sub-agent",
    status: "running",
    error: null,
    detail: { type: "sub_agent", subAgentType: "Sub-agent", log: "", actions: [] },
  };

  it("keeps one streamed reply when an earlier subagent completes between chunks", async () => {
    const timeline = new AgentTimeline(create());
    const scope = root("parent");
    await timeline.create(scope, { epoch: "e" });
    const reply = { type: "assistant_message", messageId: "m" } as const;
    const turn = { provider: "codex", turnId: "t" } as const;
    const entries: TimelineEntry[] = [
      { ...turn, item: child },
      { ...turn, item: { ...reply, text: "Hel" } },
      { ...turn, item: { ...child, status: "completed" } },
      { ...turn, item: { ...reply, text: "lo" } },
    ];
    const { commits } = await timeline.append(scope, entries);

    expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 2]);
    const tail = await timeline.fetch(scope, { direction: "tail" });
    expect(tail.rows.map((row) => row.item)).toEqual([
      { ...child, status: "completed" },
      { ...reply, text: "Hello" },
    ]);
    const page = await timeline.fetch(scope, {
      direction: "after",
      cursor: { epoch: "e", seq: 3 },
    });
    expect(page.rows).toEqual([tail.rows[1]]);

    await timeline.create(root("replay"), { entries });
    const replay = await timeline.fetch(root("replay"));
    expect(replay.rows.map((row) => row.item)).toEqual(tail.rows.map((row) => row.item));
  });

  it("keeps one streamed reply across repeated completion updates on live append and replay", async () => {
    const timeline = new AgentTimeline(create());
    const scope = root("parent");
    await timeline.create(scope);
    const reply = { type: "assistant_message", messageId: "m" } as const;
    const turn = { provider: "codex", turnId: "t" } as const;
    const entries: TimelineEntry[] = [
      { ...turn, item: child },
      { ...turn, item: { ...reply, text: "```ts\nconst x = " } },
      { ...turn, item: { ...child, status: "completed" } },
      { ...turn, item: { ...child, status: "completed" } },
      { ...turn, item: { ...reply, text: "1;\n```" } },
    ];
    const { commits } = await timeline.append(scope, entries);

    expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 1, 2]);
    const tail = await timeline.fetch(scope, { direction: "tail" });
    expect(tail.rows.map((row) => row.item)).toEqual([
      { ...child, status: "completed" },
      { ...reply, text: "```ts\nconst x = 1;\n```" },
    ]);

    await timeline.create(root("replay-repeated"), { entries });
    const replay = await timeline.fetch(root("replay-repeated"));
    expect(replay.rows.map((row) => row.item)).toEqual(tail.rows.map((row) => row.item));
  });

  it.each(["failed", "canceled", "running"] as const)(
    "keeps one streamed reply when an earlier subagent emits a %s update mid-stream",
    async (status) => {
      const timeline = new AgentTimeline(create());
      const scope = root(`parent-${status}`);
      await timeline.create(scope, { epoch: "e" });
      const reply = { type: "assistant_message", messageId: "m" } as const;
      const turn = { provider: "codex", turnId: "t" } as const;
      let updatedChild: AgentTimelineItem = { ...child, status };
      if (status === "failed") {
        updatedChild = { ...child, status, error: { message: "boom" } };
      } else if (status === "running") {
        updatedChild = {
          ...child,
          status,
          detail: { ...child.detail, type: "sub_agent", subAgentType: "Explorer" },
        };
      }
      const entries: TimelineEntry[] = [
        { ...turn, item: child },
        { ...turn, item: { ...reply, text: "Hel" } },
        { ...turn, item: updatedChild },
        { ...turn, item: { ...reply, text: "lo" } },
      ];
      const { commits } = await timeline.append(scope, entries);

      expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 2]);
      const tail = await timeline.fetch(scope, { direction: "tail" });
      expect(tail.rows.map((row) => row.item)).toEqual([updatedChild, { ...reply, text: "Hello" }]);

      await timeline.create(root(`replay-${status}`), { entries });
      const replay = await timeline.fetch(root(`replay-${status}`));
      expect(replay.rows.map((row) => row.item)).toEqual(tail.rows.map((row) => row.item));
    },
  );

  it("keeps one streamed reply across a subagent completion followed by a notice", async () => {
    const timeline = new AgentTimeline(create());
    const scope = root("subagent-plus-notice");
    await timeline.create(scope);
    const reply = { type: "assistant_message", messageId: "m" } as const;
    const turn = { provider: "codex", turnId: "t" } as const;
    const entries: TimelineEntry[] = [
      { ...turn, item: child },
      { ...turn, item: { ...reply, text: "Hel" } },
      { ...turn, item: { ...child, status: "completed" } },
      { ...turn, item: { type: "notification", level: "info", message: "Note" } },
      { ...turn, item: { ...reply, text: "lo" } },
    ];
    const { commits } = await timeline.append(scope, entries);
    expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 4, 2]);

    await timeline.create(root("replay-subagent-plus-notice"), { entries });
    const replay = await timeline.fetch(root("replay-subagent-plus-notice"));
    expect(replay.rows.map((row) => row.item)).toEqual([
      { ...child, status: "completed" },
      { ...reply, text: "Hello" },
      { type: "notification", level: "info", message: "Note" },
    ]);
  });

  it("keeps replies separate across a regular tool completion even when followed by a notice", async () => {
    const timeline = new AgentTimeline(create());
    const scope = root("regular-tool-notice");
    await timeline.create(scope);
    const readTool: AgentTimelineItem = {
      type: "tool_call",
      callId: "read-1",
      name: "Read",
      status: "running",
      error: null,
      detail: { type: "read", filePath: "/tmp/file.ts" },
    };
    const reply = { type: "assistant_message", messageId: "m" } as const;
    const turn = { provider: "codex", turnId: "t" } as const;
    const entries: TimelineEntry[] = [
      { ...turn, item: readTool },
      { ...turn, item: { ...reply, text: "First" } },
      { ...turn, item: { ...readTool, status: "completed" } },
      { ...turn, item: { type: "notification", level: "info", message: "Note" } },
      { ...turn, item: { ...reply, text: "Second" } },
    ];
    const { commits } = await timeline.append(scope, entries);
    expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 4, 5]);

    await timeline.create(root("replay-regular-tool-notice"), { entries });
    const replay = await timeline.fetch(root("replay-regular-tool-notice"));
    expect(replay.rows.map((row) => row.seqStart)).toEqual([1, 2, 4, 5]);
  });

  it("keeps replies separate across a newly started subagent or a rewind", async () => {
    const timeline = new AgentTimeline(create());
    const reply = { type: "assistant_message", messageId: "m" } as const;
    const turn = { provider: "codex", turnId: "t" } as const;

    const newSubagentScope = root("new-subagent");
    await timeline.create(newSubagentScope);
    const newSubagent: AgentTimelineItem = { ...child, callId: "child-2" };
    const { commits: newSubagentCommits } = await timeline.append(newSubagentScope, [
      { ...turn, item: { ...reply, text: "First" } },
      { ...turn, item: newSubagent },
      { ...turn, item: { ...reply, text: "Second" } },
    ]);
    expect(newSubagentCommits.map((commit) => commit.seqStart)).toEqual([1, 2, 3]);

    const rewindScope = root("rewind-gap");
    await timeline.create(rewindScope);
    await timeline.append(rewindScope, [
      { ...turn, item: child },
      { ...turn, item: { ...reply, text: "First" } },
      { ...turn, item: { ...child, status: "completed" } },
      {
        turnId: "t2",
        item: { type: "user_message", text: "undo me", messageId: "undo-me" },
      },
    ]);
    const intent = await timeline.beginRewind(rewindScope, "undo-me");
    await timeline.recordRewindCut(rewindScope, intent.id, { kind: "at_target" });
    await timeline.completeRewind(rewindScope, intent.id, { publish: () => {} });
    const { commits: afterRewind } = await timeline.append(rewindScope, [
      { ...turn, item: { ...reply, text: "Second" } },
    ]);
    expect(afterRewind.map((commit) => commit.seqStart)).toEqual([6]);
  });

  it.each([
    { scenario: "missing message IDs", id: undefined, nextId: undefined, turn: "t" },
    { scenario: "empty message IDs", id: "", nextId: "", turn: "t" },
    { scenario: "different message IDs", id: "m", nextId: "other", turn: "t" },
    { scenario: "a different turn", id: "m", nextId: "m", turn: "next" },
  ])(
    "keeps replies separate across a subagent completion with $scenario",
    async ({ id, nextId, turn }) => {
      const timeline = new AgentTimeline(create());
      const scope = root("parent");
      await timeline.create(scope);
      const { commits } = await timeline.append(scope, [
        { turnId: "t", item: child },
        { turnId: "t", item: { type: "assistant_message", messageId: id, text: "First" } },
        { turnId: "t", item: { ...child, status: "completed" } },
        { turnId: turn, item: { type: "assistant_message", messageId: nextId, text: "Second" } },
      ]);
      expect(commits.map((commit) => commit.seqStart)).toEqual([1, 2, 1, 4]);
    },
  );

  it("resets stale forward cursors to complete available turns", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(root("agent"), { epoch: "current" });
    for (let index = 0; index < 60; index++)
      await append(
        timeline,
        "agent",
        {
          type: "tool_call",
          callId: `call-${index}`,
          name: "shell",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
        { turnId: "run" },
      );
    const page = await timeline.fetch(root("agent"), {
      direction: "after",
      cursor: { epoch: "old", seq: 10 },
      limit: 40,
      wholeTurns: true,
    });
    expect(page.rows).toHaveLength(60);
    expect(page).toMatchObject({
      reset: true,
      staleCursor: true,
      startSeq: 1,
      endSeq: 60,
      hasOlder: false,
      hasNewer: false,
    });
  });

  const seededRows: AgentTimelineRow[] = [
    {
      seq: 5,
      timestamp: "2026-01-01T00:00:00.000Z",
      item: { type: "assistant_message", text: "five", messageId: "five" },
    },
    {
      seq: 6,
      timestamp: "2026-01-01T00:00:01.000Z",
      item: { type: "assistant_message", text: "six", messageId: "six" },
    },
    {
      seq: 7,
      timestamp: "2026-01-01T00:00:02.000Z",
      item: { type: "assistant_message", text: "seven", messageId: "seven" },
    },
  ];

  it("clamps an overshooting before cursor into the bounded tail window", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(root("agent-1"), { epoch: "epoch-1", nextSeq: 8, rows: seededRows });

    const result = await timeline.fetch(root("agent-1"), {
      direction: "before",
      cursor: { epoch: "epoch-1", seq: 100 },
      limit: 2,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "before",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 6,
          timestamp: "2026-01-01T00:00:01.000Z",
          item: { type: "assistant_message", text: "six", messageId: "six" },
        },
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  it("returns a bounded reset window when an after cursor is behind retained history", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(root("agent-1"), { epoch: "epoch-1", nextSeq: 8, rows: seededRows });

    const result = await timeline.fetch(root("agent-1"), {
      direction: "after",
      cursor: { epoch: "epoch-1", seq: 1 },
      limit: 1,
    });

    expect(result).toMatchObject({
      epoch: "epoch-1",
      direction: "after",
      reset: true,
      staleCursor: false,
      gap: true,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      hasOlder: true,
      hasNewer: false,
      rows: [
        {
          seq: 7,
          timestamp: "2026-01-01T00:00:02.000Z",
          item: { type: "assistant_message", text: "seven", messageId: "seven" },
        },
      ],
    });
  });

  it("resets an after cursor ahead of the history, as after a restored database", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(root("agent-1"), { epoch: "epoch-1", nextSeq: 8, rows: seededRows });

    const result = await timeline.fetch(root("agent-1"), {
      direction: "after",
      cursor: { epoch: "epoch-1", seq: 20 },
      limit: 1,
    });

    // Without the reset the client keeps its cursor and drops seqs 8 to 20 when they arrive.
    expect(result).toMatchObject({
      direction: "after",
      reset: true,
      staleCursor: false,
      gap: true,
      window: { minSeq: 5, maxSeq: 7, nextSeq: 8 },
      rows: [{ seq: 7 }],
    });
  });
});

describe("projected timeline retention", () => {
  it("retains one full tool state while streaming every source update", async () => {
    const timeline = new AgentTimeline();
    await timeline.create(root("agent"));
    for (let seq = 1; seq <= 2000; seq++) {
      const item = {
        type: "tool_call" as const,
        callId: "child",
        name: "task",
        status: "running" as const,
        error: null,
        detail: { type: "plain_text" as const, label: "Child", text: "x".repeat(seq * 128) },
      };
      expect(await append(timeline, "agent", item)).toMatchObject({
        seq,
        item: limitAgentTimelineItemContent(item),
      });
    }
    const result = await timeline.fetch(root("agent"), { limit: 0 });
    expect(result.rows).toHaveLength(1);
    expect(JSON.stringify(result.rows).length).toBeLessThan(260_000);
    expect(result.window.maxSeq).toBe(2000);
  });

  it("catches up a mid-message cursor with the complete projected message", async () => {
    const timeline = new AgentTimeline();
    await timeline.create(root("agent"), { epoch: "e" });
    await append(timeline, "agent", { type: "assistant_message", messageId: "m", text: "A" });
    await append(timeline, "agent", { type: "assistant_message", messageId: "m", text: "B" });
    expect(
      (await timeline.fetch(root("agent"), { direction: "after", cursor: { epoch: "e", seq: 1 } }))
        .rows,
    ).toMatchObject([
      {
        item: { text: "AB" },
        seqStart: 1,
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      },
    ]);
  });

  it("serves a merged assistant message within the item budget", async () => {
    const backend = new MemoryTimelineBackend();
    const timeline = new AgentTimeline(backend);
    await timeline.create(root("agent"), { epoch: "e" });
    const chunk = "a".repeat(200 * 1024);
    for (let index = 0; index < 10; index++) {
      await append(timeline, "agent", { type: "assistant_message", messageId: "m", text: chunk });
    }
    const [row] = (await timeline.fetch(root("agent"), { limit: 1 })).rows;
    expect(row).toMatchObject({ seqStart: 1, seqEnd: 10 });
    expect(row.item).toMatchObject({ type: "assistant_message", messageId: "m" });
    expect(Buffer.byteLength(JSON.stringify(row.item))).toBeLessThanOrEqual(256 * 1024);
    // The resident projection bounds the merged message at write time as well as on fetch.
    const [resident] = readAllBackendRows(backend, root("agent"));
    expect(Buffer.byteLength(JSON.stringify(resident.item), "utf8")).toBeLessThanOrEqual(
      256 * 1024,
    );
    expect(resident.item).toEqual(row.item);
  });
});

describe.each(TIMELINE_CONTRACT_BACKENDS)(
  "projected sequence ownership over a $name backend",
  ({ create }) => {
    it("preserves fetched coverage when another source chunk arrives", async () => {
      const timeline = new AgentTimeline(create());
      await timeline.create(root("a"));
      await append(timeline, "a", { type: "assistant_message", text: "A" });
      const before = await timeline.fetch(root("a"));
      await append(timeline, "a", { type: "assistant_message", text: "B" });
      expect(before.rows[0]).toMatchObject({
        item: { text: "A" },
        seqEnd: 1,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
      });
      expect((await timeline.fetch(root("a"))).rows[0]).toMatchObject({
        item: { text: "AB" },
        seqEnd: 2,
        sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      });
    });

    it("preserves source positions when seeding a projected history whose last update is an earlier tool", async () => {
      const timeline = new AgentTimeline(create());
      await timeline.create(root("a"));
      const tool = {
        type: "tool_call" as const,
        callId: "t",
        name: "shell",
        error: null,
        detail: { type: "plain_text" as const, label: "work" },
      };
      await append(timeline, "a", { ...tool, status: "running" });
      await append(timeline, "a", { type: "assistant_message", text: "Answer" });
      await append(timeline, "a", { ...tool, status: "completed" });
      await timeline.create(root("b"), { rows: await readAllTimelineRows(timeline, root("a")) });
      expect(await timeline.lastItem(root("b"))).toMatchObject({
        type: "tool_call",
        status: "completed",
      });
      expect((await readAllTimelineRows(timeline, root("b")))[1]?.item).toEqual({
        type: "assistant_message",
        text: "Answer",
      });
      expect((await append(timeline, "b", { type: "user_message", text: "next" })).seq).toBe(4);
      expect(await timeline.lastItem(root("b"))).toEqual({ type: "user_message", text: "next" });
      expect((await timeline.fetch(root("b"))).rows.map((row) => row.seqStart)).toEqual([1, 2, 4]);
    });

    it("keeps differently identified assistant messages as separate rows", async () => {
      const timeline = new AgentTimeline(create());
      await timeline.create(root("a"));
      await append(timeline, "a", { type: "assistant_message", messageId: "first", text: "First" });
      await append(timeline, "a", { type: "assistant_message", messageId: "second", text: "Sec" });
      await append(timeline, "a", { type: "assistant_message", messageId: "second", text: "ond" });
      expect((await readAllTimelineRows(timeline, root("a"))).map((row) => row.item)).toEqual([
        { type: "assistant_message", messageId: "first", text: "First" },
        { type: "assistant_message", messageId: "second", text: "Second" },
      ]);
    });
  },
);

it("partitions projected tails by row start instead of chasing transitive tool updates", async () => {
  const timeline = new AgentTimeline();
  await timeline.create(root("a"));
  const tool = (callId: string, status: "running" | "completed") => ({
    type: "tool_call" as const,
    callId,
    name: "shell",
    status,
    error: null,
    detail: { type: "plain_text" as const, label: "work" },
  });
  await append(timeline, "a", tool("first", "running"));
  await append(timeline, "a", tool("second", "running"));
  await append(timeline, "a", { type: "user_message", text: "Continue" });
  await append(timeline, "a", tool("first", "completed"));
  await append(timeline, "a", { type: "assistant_message", text: "Answer" });
  await append(timeline, "a", tool("second", "completed"));
  const tail = await timeline.fetch(root("a"), { limit: 1 });
  expect(tail.rows.map((row) => row.seqStart)).toEqual([5]);
  expect(tail).toMatchObject({ startSeq: 5, endSeq: 6, hasOlder: true });
  const after = await timeline.fetch(root("a"), {
    direction: "after",
    cursor: { epoch: tail.epoch, seq: 5 },
    limit: 10,
  });
  expect(after.rows.map((row) => row.seqStart)).toEqual([2]);
  expect(after).toMatchObject({ startSeq: 6, endSeq: 6, hasNewer: false });
});

async function measureTimelineTail(wholeTurns: boolean) {
  const fixture = fileURLToPath(
    new URL("../test-utils/timeline-responsiveness.ts", import.meta.url),
  );
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ["--expose-gc", "--import", "tsx", fixture, String(wholeTurns)],
    { timeout: 15_000 },
  );
  process.stderr.write(stderr);
  return JSON.parse(stdout) as {
    result: AgentTimelineFetchResult;
    blockingMs: number;
  };
}

it("excludes unrelated test-runner CPU from the timeline fetch budget", async () => {
  let unrelatedWork: ReturnType<typeof setImmediate>;
  const burnCpu = () => {
    const threadCpuUsage: (previous?: NodeJS.CpuUsage) => NodeJS.CpuUsage = Reflect.get(
      process,
      "threadCpuUsage",
    );
    const start = threadCpuUsage();
    let elapsed: NodeJS.CpuUsage;
    do {
      elapsed = threadCpuUsage(start);
    } while (elapsed.user + elapsed.system < 80_000);
    unrelatedWork = setImmediate(burnCpu);
  };
  unrelatedWork = setImmediate(burnCpu);
  try {
    const { result: tail, blockingMs } = await measureTimelineTail(false);
    expect(tail.rows).toHaveLength(200);
    expect(tail.startSeq).toBe(99_801);
    expect(tail.endSeq).toBe(100_000);
    expect(blockingMs).toBeLessThan(50);
  } finally {
    clearImmediate(unrelatedWork);
  }
});

it.each([false, true])(
  "serves tail 200 from 100,000 retained rows without stalling the loop (wholeTurns=%s)",
  async (wholeTurns) => {
    const { result: tail, blockingMs } = await measureTimelineTail(wholeTurns);
    expect(tail.rows).toHaveLength(200);
    expect(tail.startSeq).toBe(99_801);
    expect(tail.endSeq).toBe(100_000);
    expect(blockingMs).toBeLessThan(50);
  },
);

it("continues a scroll across appends and lifecycle collapse without losing source coverage", async () => {
  const timeline = new AgentTimeline();
  await timeline.create(root("a"), { epoch: "e" });
  const tool: AgentTimelineItem = {
    type: "tool_call",
    callId: "t",
    name: "shell",
    status: "running",
    error: null,
    detail: { type: "plain_text", label: "work" },
  };
  await append(timeline, "a", tool);
  for (let seq = 2; seq <= 5; seq++)
    await append(timeline, "a", { type: "user_message", text: String(seq) });
  const first = await timeline.fetch(root("a"), {
    direction: "after",
    cursor: { epoch: "e", seq: 0 },
    limit: 2,
  });
  expect(first.endSeq).toBe(2);
  await append(timeline, "a", { ...tool, status: "completed" });
  await append(timeline, "a", { type: "assistant_message", text: "Done" });
  expect(first.rows[0].item).toMatchObject({ status: "running" });
  const second = await timeline.fetch(root("a"), {
    direction: "after",
    cursor: { epoch: "e", seq: first.endSeq! },
    limit: 2,
  });
  expect(second.rows.map((row) => row.seqStart)).toEqual([3, 4]);
  expect(second.endSeq).toBe(4);
  const third = await timeline.fetch(root("a"), {
    direction: "after",
    cursor: { epoch: "e", seq: second.endSeq! },
    limit: 2,
  });
  expect(third.rows.map((row) => row.seqStart)).toEqual([1, 5]);
  expect(third.rows[0].item).toMatchObject({ status: "completed" });
  expect(third.endSeq).toBe(6);
  const last = await timeline.fetch(root("a"), {
    direction: "after",
    cursor: { epoch: "e", seq: third.endSeq! },
    limit: 2,
  });
  expect(last.rows.map((row) => row.item)).toEqual([{ type: "assistant_message", text: "Done" }]);
  expect(last.endSeq).toBe(7);
  expect(last.hasNewer).toBe(false);
});

describe.each(TIMELINE_CONTRACT_BACKENDS)(
  "conversation rewind over a $name backend",
  ({ create }) => {
    const scope = root("agent");
    const createBackend = () => new DeferredTimelineBackend(create());

    function prompt(messageId: string, turnId: string): TimelineEntry {
      return { item: { type: "user_message", text: messageId, messageId }, turnId };
    }

    function reply(text: string, turnId: string): TimelineEntry {
      return { item: { type: "assistant_message", text, messageId: `reply-${text}` }, turnId };
    }

    function tool(callId: string, turnId: string, status: "running" | "completed"): TimelineEntry {
      return {
        item: {
          type: "tool_call",
          callId,
          name: "shell",
          status,
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
        turnId,
      };
    }

    async function conversation(): Promise<{
      backend: DeferredTimelineBackend;
      timeline: AgentTimeline;
    }> {
      const backend = createBackend();
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [
        prompt("a", "t1"),
        reply("A", "t1"),
        prompt("b", "t2"),
        tool("call-b", "t2", "running"),
        reply("B", "t2"),
      ]);
      return { backend, timeline };
    }

    async function rewind(
      timeline: AgentTimeline,
      messageId: string,
      cut: ConversationRewindCut = { kind: "at_target" },
    ): Promise<TimelineRewindCompletion> {
      const intent = await timeline.beginRewind(scope, messageId);
      await timeline.recordRewindCut(scope, intent.id, cut);
      return timeline.completeRewind(scope, intent.id);
    }

    function texts(rows: readonly { item: AgentTimelineItem }[]): string[] {
      return rows.map((row) => ("text" in row.item ? row.item.text : row.item.type));
    }

    it("retires the rewound turn from active history and keeps it stored", async () => {
      const { backend, timeline } = await conversation();
      const published: TimelineRetirementCommit[] = [];
      const intent = await timeline.beginRewind(scope, "b");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      const completion = await timeline.completeRewind(scope, intent.id, {
        publish: (commit) => published.push(commit),
      });
      await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);

      expect(completion).toMatchObject({
        kind: "retired",
        retirement: { seq: 6, retireFromSeq: 3 },
        epoch: "e",
        retirementCount: 1,
      });
      expect(published.map((commit) => texts(commit.retiredRows))).toEqual([
        ["b", "tool_call", "B"],
      ]);
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "c", "C"]);
      expect(texts(backend.retiredRows(scope))).toEqual(["b", "tool_call", "B"]);
      expect(await timeline.describe(scope)).toEqual({
        epoch: "e",
        seq: 8,
        size: 4,
        retirementCount: 1,
        activeSegmentStartSeq: 0,
        rewind: null,
        providerSwitch: null,
      });
      const tail = await timeline.fetch(scope);
      expect(texts(tail.rows)).toEqual(["a", "A", "c", "C"]);
      expect(tail).toMatchObject({
        epoch: "e",
        startSeq: 1,
        endSeq: 8,
        retirements: [{ seq: 6, retireFromSeq: 3 }],
      });
    });

    it("advances a caught-up cursor through the retirement to the next turn", async () => {
      const { timeline } = await conversation();
      await rewind(timeline, "b");
      await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);

      const catchUp = await timeline.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 5 },
      });
      expect(texts(catchUp.rows)).toEqual(["c", "C"]);
      expect(catchUp).toMatchObject({
        reset: false,
        startSeq: 6,
        endSeq: 8,
        hasNewer: false,
        retirements: [{ seq: 6, retireFromSeq: 3 }],
      });

      const retirementOnly = await timeline.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 5 },
        limit: 1,
      });
      expect(retirementOnly).toMatchObject({
        rows: [],
        startSeq: 6,
        endSeq: 6,
        hasNewer: true,
        retirements: [{ seq: 6, retireFromSeq: 3 }],
      });
      const next = await timeline.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 6 },
      });
      expect(texts(next.rows)).toEqual(["c", "C"]);
      expect(next.retirements).toEqual([]);
    });

    it.each([false, true])(
      "serves an empty older page before a cursor in a retired first turn (whole turns: %s)",
      async (wholeTurns) => {
        const { timeline } = await conversation();
        await rewind(timeline, "a");
        await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);

        const older = await timeline.fetch(scope, {
          direction: "before",
          cursor: { epoch: "e", seq: 3 },
          limit: 5,
          wholeTurns,
        });
        expect(older).toMatchObject({
          rows: [],
          startSeq: null,
          endSeq: null,
          hasOlder: false,
          hasNewer: true,
          retirements: [],
        });
      },
    );

    it("pages a tail whose last turn was rewound with nothing after it", async () => {
      const { timeline } = await conversation();
      await rewind(timeline, "b");

      const tail = await timeline.fetch(scope);
      expect(texts(tail.rows)).toEqual(["a", "A"]);
      expect(tail).toMatchObject({ endSeq: 6, retirements: [{ seq: 6, retireFromSeq: 3 }] });
      const caughtUp = await timeline.fetch(scope, {
        direction: "after",
        cursor: { epoch: "e", seq: 2 },
      });
      expect(caughtUp).toMatchObject({
        rows: [],
        endSeq: 6,
        hasNewer: false,
        retirements: [{ seq: 6, retireFromSeq: 3 }],
      });
    });

    it("cannot retire a later turn by completing the same rewind again", async () => {
      const { timeline } = await conversation();
      const intent = await timeline.beginRewind(scope, "b");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent.id);
      await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);

      expect(await timeline.completeRewind(scope, intent.id)).toEqual({ kind: "absent" });
      expect(await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" })).toBeNull();
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "c", "C"]);
      expect((await timeline.describe(scope))?.retirementCount).toBe(1);
    });

    it("drops late output of a retired turn and still accepts updates to active items", async () => {
      const timeline = new AgentTimeline(createBackend());
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [
        prompt("a", "t1"),
        tool("call-a", "t1", "running"),
        prompt("b", "t2"),
        tool("call-b", "t2", "running"),
      ]);
      await rewind(timeline, "b");

      const late = await timeline.ingest(scope, tool("call-b", "t2", "completed"));
      const lateText = await timeline.ingest(scope, reply("B again", "t2"));
      const reusedCallId = await timeline.ingest(scope, tool("call-a", "t2", "completed"));
      const active = await timeline.ingest(scope, tool("call-a", "t1", "completed"));

      expect([late, lateText, reusedCallId].map((result) => result.kind)).toEqual([
        "dropped",
        "dropped",
        "dropped",
      ]);
      expect(active.kind).toBe("recorded");
      const rows = await readAllTimelineRows(timeline, scope);
      expect(rows.map((row) => row.item)).toEqual([
        { type: "user_message", text: "a", messageId: "a" },
        expect.objectContaining({ type: "tool_call", callId: "call-a", status: "completed" }),
      ]);
    });

    it("allows a plugin item to reuse its id after an earlier copy was retired", async () => {
      const timeline = new AgentTimeline(createBackend());
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [prompt("a", "t1"), prompt("b", "t2")]);
      const pluginItem = (step: number): AgentTimelineItem => ({
        type: "plugin",
        pluginId: "reviewer",
        id: "review",
        surface: "card",
        payload: { step },
      });
      await timeline.ingest(scope, { item: pluginItem(1) });
      await rewind(timeline, "b");

      const lateTurn = await timeline.ingest(scope, { item: pluginItem(99), turnId: "t2" });
      expect(lateTurn.kind).toBe("dropped");

      const reused = await timeline.ingest(scope, { item: pluginItem(2) });
      expect(reused.kind).toBe("recorded");
      const replaced = await timeline.ingest(scope, { item: pluginItem(3) });
      expect(replaced.kind).toBe("recorded");

      expect((await readAllTimelineRows(timeline, scope)).map((row) => row.item)).toEqual([
        { type: "user_message", text: "a", messageId: "a" },
        pluginItem(3),
      ]);
    });

    it("allows one open rewind at a time and leaves history alone when abandoned", async () => {
      const { timeline } = await conversation();
      const intent = await timeline.beginRewind(scope, "b");

      await expect(timeline.beginRewind(scope, "a")).rejects.toBeInstanceOf(
        TimelineRewindPendingError,
      );
      await expect(timeline.completeRewind(scope, intent.id)).rejects.toThrow(
        "Cannot complete a rewind before its provider outcome",
      );
      await timeline.abandonRewind(scope, intent.id);
      expect((await timeline.describe(scope))?.rewind).toBeNull();
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
        "a",
        "A",
        "b",
        "tool_call",
        "B",
      ]);
      await expect(timeline.beginRewind(scope, "missing")).rejects.toBeInstanceOf(
        TimelineRewindTargetError,
      );
      expect((await timeline.beginRewind(scope, "a")).targetSeq).toBe(1);
    });

    it("retires from the boundary the provider actually kept", async () => {
      const { timeline } = await conversation();
      await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);

      const completion = await rewind(timeline, "c", { kind: "after", retainedMessageId: "a" });

      expect(completion).toMatchObject({ kind: "retired", retirement: { retireFromSeq: 3 } });
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A"]);
    });

    it("keeps all rows and the reply of a retained provider batch and judges it once", async () => {
      const timeline = new AgentTimeline(createBackend());
      await timeline.create(scope, {
        entries: [
          prompt("before", "t0"),
          { ...prompt("a", "t1"), providerMessageId: "batch" },
          { ...prompt("b", "t1"), providerMessageId: "batch" },
          reply("AB", "t1"),
          prompt("after", "t2"),
          prompt("later", "t3"),
        ],
      });
      const intent = await timeline.beginRewind(scope, "after");
      const cut = { kind: "after", retainedMessageId: "batch" } as const;
      expect(await timeline.judgeRewind(scope, intent.id, ["before", "batch"])).toEqual({
        kind: "applied",
        cut,
      });
      const partial = await timeline.judgeRewind(scope, intent.id, ["before", "batch", "after"]);
      expect(partial.kind).toBe("unknown");
      const intact = ["before", "batch", "after", "later"];
      expect(await timeline.judgeRewind(scope, intent.id, intact)).toEqual({
        kind: "unchanged",
      });
      await timeline.recordRewindCut(scope, intent.id, cut);
      await timeline.completeRewind(scope, intent.id);
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["before", "a", "b", "AB"]);
      const inside = await timeline.beginRewind(scope, "b");
      expect(await timeline.judgeRewind(scope, inside.id, ["before"])).toEqual({
        kind: "applied",
        cut: { kind: "after", retainedMessageId: "before" },
      });
    });

    it("matches the retained boundary by the provider's message id", async () => {
      const backend = createBackend();
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.ingest(scope, {
        item: { type: "user_message", text: "a", messageId: "a", clientMessageId: "client-a" },
      });
      await timeline.attachProviderMessageId(scope, "client-a", "provider-a");
      await timeline.append(scope, [reply("A", "t1"), prompt("b", "t2"), prompt("c", "t3")]);

      await rewind(timeline, "c", { kind: "after", retainedMessageId: "provider-a" });
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A"]);

      await rewind(timeline, "a", { kind: "after", retainedMessageId: null });
      expect(await readAllTimelineRows(timeline, scope)).toEqual([]);
    });

    it("keeps the rewind open when the provider's boundary is after the target", async () => {
      const { timeline } = await conversation();
      const intent = await timeline.beginRewind(scope, "a");
      await timeline.recordRewindCut(scope, intent.id, { kind: "after", retainedMessageId: "a" });

      await expect(timeline.completeRewind(scope, intent.id)).rejects.toBeInstanceOf(
        TimelineRewindBoundaryError,
      );
      expect((await timeline.describe(scope))?.rewind).toMatchObject({ id: intent.id });
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
        "a",
        "A",
        "b",
        "tool_call",
        "B",
      ]);
    });

    it("keeps active history and the open rewind when the retirement fails to commit", async () => {
      const { backend, timeline } = await conversation();
      const intent = await timeline.beginRewind(scope, "b");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      backend.failNextRetire = true;

      await expect(timeline.completeRewind(scope, intent.id)).rejects.toThrow("disk full");
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
        "a",
        "A",
        "b",
        "tool_call",
        "B",
      ]);
      expect(await timeline.describe(scope)).toMatchObject({ retirementCount: 0 });

      expect(await timeline.completeRewind(scope, intent.id)).toMatchObject({
        kind: "retired",
        retirement: { seq: 6, retireFromSeq: 3 },
      });
    });

    it("judges an unsettled rewind from the provider's own history", async () => {
      const { timeline } = await conversation();
      await timeline.append(scope, [prompt("c", "t3"), reply("C", "t3")]);
      const intent = await timeline.beginRewind(scope, "b");

      expect(await timeline.judgeRewind(scope, intent.id, ["a", "b", "c"])).toEqual({
        kind: "unchanged",
      });
      expect(await timeline.judgeRewind(scope, intent.id, ["a"])).toEqual({
        kind: "applied",
        cut: { kind: "after", retainedMessageId: "a" },
      });
      expect(await timeline.judgeRewind(scope, intent.id, ["a", "b"])).toMatchObject({
        kind: "unknown",
        reason: "The provider history ends after the rewind target",
      });
      expect(await timeline.judgeRewind(scope, intent.id, ["a", "x"])).toMatchObject({
        kind: "unknown",
        reason: "The provider history differs from Paseo's",
      });
      expect(await timeline.judgeRewind(scope, intent.id, [])).toMatchObject({
        kind: "unknown",
        reason: "The provider history has no prompts",
      });
      expect(await timeline.judgeRewind(scope, "other", ["a"])).toEqual({ kind: "absent" });
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
        "a",
        "A",
        "b",
        "tool_call",
        "B",
        "c",
        "C",
      ]);
      expect((await timeline.describe(scope))?.rewind).toMatchObject({ id: intent.id });
    });

    it("judges against provider ids and skips prompts the provider never acknowledged", async () => {
      const timeline = new AgentTimeline(createBackend());
      await timeline.create(scope, { epoch: "e" });
      for (const id of ["a", "b", "c"]) {
        await timeline.ingest(scope, {
          item: { type: "user_message", text: id, messageId: id, clientMessageId: id },
        });
        if (id !== "b") await timeline.attachProviderMessageId(scope, id, `provider-${id}`);
      }
      const intent = await timeline.beginRewind(scope, "c");

      expect(await timeline.judgeRewind(scope, intent.id, ["provider-a", "provider-c"])).toEqual({
        kind: "unchanged",
      });
      const verdict = await timeline.judgeRewind(scope, intent.id, ["provider-a"]);
      expect(verdict).toEqual({
        kind: "applied",
        cut: { kind: "after", retainedMessageId: "provider-a" },
      });
      if (verdict.kind !== "applied") throw new Error("expected an applied verdict");
      await timeline.recordRewindCut(scope, intent.id, verdict.cut);
      await timeline.completeRewind(scope, intent.id);
      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a"]);
    });

    it("bounds pages across a thousand rewinds", async () => {
      const backend = createBackend();
      const timeline = new AgentTimeline(backend);
      await timeline.create(scope, { epoch: "e" });
      await timeline.append(scope, [prompt("kept", "t0"), reply("kept", "t0")]);
      for (let index = 0; index < 1000; index++) {
        await timeline.append(scope, [prompt(`p${index}`, `t${index + 1}`)]);
        await rewind(timeline, `p${index}`);
      }

      const tail = await timeline.fetch(scope, { limit: 50 });
      expect(texts(tail.rows)).toEqual(["kept", "kept"]);
      expect(tail.retirements).toEqual([{ seq: 2002, retireFromSeq: 3 }]);

      let cursor = 2;
      let pages = 0;
      for (;;) {
        const page = await timeline.fetch(scope, {
          direction: "after",
          cursor: { epoch: "e", seq: cursor },
          limit: 50,
        });
        pages += 1;
        expect(page.rows).toEqual([]);
        expect(page.retirements.length).toBe(1);
        if (page.endSeq === null) throw new Error("after-page lost its cursor");
        cursor = page.endSeq;
        if (!page.hasNewer) break;
      }
      expect(cursor).toBe(2002);
      // Each page covers 50 prompts and their 50 retirements.
      expect(pages).toBe(20);
    });

    const child = (subagentId: string): TimelineScope => ({ agentId: "agent", subagentId });

    function descriptor(
      id: string,
      fields: { toolCallId?: string; parentSubagentId?: string },
    ): ProviderSubagentDescriptor {
      return {
        id,
        parentAgentId: "agent",
        parentSubagentId: fields.parentSubagentId ?? null,
        provider: "claude",
        title: null,
        description: null,
        status: "running",
        createdAt: "2026-07-12T10:00:00.000Z",
        updatedAt: "2026-07-12T10:00:00.000Z",
        toolCallId: fields.toolCallId ?? null,
        cwd: null,
        subtitle: null,
      };
    }

    async function conversationWithChildren(): Promise<{
      backend: DeferredTimelineBackend;
      timeline: AgentTimeline;
    }> {
      const { backend, timeline } = await conversation();
      await timeline.recordChild(child("kept"), () => descriptor("kept", {}));
      await timeline.recordChild(child("rewound"), () =>
        descriptor("rewound", { toolCallId: "call-b" }),
      );
      await timeline.recordChild(child("grandchild"), () =>
        descriptor("grandchild", { parentSubagentId: "rewound" }),
      );
      await timeline.recordChildEntries(child("rewound"), [reply("working", "t2")]);
      return { backend, timeline };
    }

    async function children(timeline: AgentTimeline): Promise<[string, boolean][]> {
      return (await timeline.listChildren("agent"))
        .map((stored): [string, boolean] => [stored.subagentId, stored.retired])
        .sort(([left], [right]) => left.localeCompare(right));
    }

    it("retires the children the rewound turn spawned, and their descendants, with the turn", async () => {
      const { backend, timeline } = await conversationWithChildren();

      expect(await rewind(timeline, "b")).toMatchObject({
        kind: "retired",
        retiredChildIds: ["rewound", "grandchild"],
      });

      const stored: [string, boolean][] = [
        ["grandchild", true],
        ["kept", false],
        ["rewound", true],
      ];
      expect(await children(timeline)).toEqual(stored);
      // A retired child keeps its history, and a late provider event changes nothing.
      expect(texts((await timeline.fetch(child("rewound"))).rows)).toEqual(["working"]);
      expect(
        await timeline.recordChild(child("rewound"), () => descriptor("rewound", {})),
      ).toBeNull();
      expect(await timeline.recordChildEntries(child("rewound"), [reply("late", "t2")])).toBeNull();
      expect(await timeline.removeChild(child("rewound"))).toBe(false);
      expect(texts((await timeline.fetch(child("rewound"))).rows)).toEqual(["working"]);
      // The next owner over the same backend reads the same children.
      expect(await children(new AgentTimeline(backend))).toEqual(stored);
    });

    it("leaves the conversation and its children as they were when the retirement fails", async () => {
      const { backend, timeline } = await conversationWithChildren();
      const intent = await timeline.beginRewind(scope, "b");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      backend.failNextRetire = true;

      await expect(timeline.completeRewind(scope, intent.id)).rejects.toThrow("disk full");

      expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
        "a",
        "A",
        "b",
        "tool_call",
        "B",
      ]);
      expect(await children(timeline)).toEqual([
        ["grandchild", false],
        ["kept", false],
        ["rewound", false],
      ]);
      expect((await timeline.describe(scope))?.rewind?.id).toBe(intent.id);
      expect(await timeline.completeRewind(scope, intent.id)).toMatchObject({
        kind: "retired",
        retiredChildIds: ["rewound", "grandchild"],
      });
    });

    it("deletes every child history with the agent's, retired ones included", async () => {
      const { backend, timeline } = await conversationWithChildren();
      await rewind(timeline, "b");

      await timeline.delete(scope);

      const next = new AgentTimeline(backend);
      expect(await next.listChildren("agent")).toEqual([]);
      for (const subagentId of ["kept", "rewound", "grandchild"]) {
        expect(await next.describe(child(subagentId))).toBeNull();
      }
    });
  },
);

describe.each(TIMELINE_CONTRACT_BACKENDS)("provider history over a $name backend", ({ create }) => {
  const scope = root("agent");

  function prompt(messageId: string): TimelineEntry {
    return { item: { type: "user_message", text: messageId, messageId } };
  }

  function submitted(clientMessageId: string): TimelineEntry {
    return {
      item: {
        type: "user_message",
        text: clientMessageId,
        messageId: clientMessageId,
        clientMessageId,
      },
    };
  }

  function reply(text: string): TimelineEntry {
    return { item: { type: "assistant_message", text } };
  }

  function texts(rows: readonly { item: AgentTimelineItem }[]): string[] {
    return rows.map((row) => ("text" in row.item ? row.item.text : row.item.type));
  }

  function committedTexts(commits: readonly { row: { item: AgentTimelineItem } }[]): string[] {
    return texts(commits.map((commit) => commit.row));
  }

  async function owned(entries: TimelineEntry[]): Promise<{
    backend: DeferredTimelineBackend;
    timeline: AgentTimeline;
  }> {
    const backend = new DeferredTimelineBackend(create());
    const timeline = new AgentTimeline(backend);
    await timeline.create(scope, { epoch: "e" });
    for (const entry of entries) await timeline.ingest(scope, entry);
    return { backend, timeline };
  }

  it("imports history into a scope that has none, once", async () => {
    const timeline = new AgentTimeline(new DeferredTimelineBackend(create()));
    const history = [prompt("a"), reply("A"), prompt("b"), reply("B")];

    const first = await timeline.importHistory(scope, history);
    const repeat = await timeline.importHistory(scope, history);

    expect(first).toMatchObject({ kind: "imported", head: { size: 4, retirementCount: 0 } });
    expect(repeat).toEqual({ kind: "present", head: first.head });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "b", "B"]);
    const tail = await timeline.fetch(scope);
    expect(tail).toMatchObject({ epoch: first.head.epoch, startSeq: 1, endSeq: 4 });
  });

  it("acknowledges provider prompts that replay with a client ID", async () => {
    const timeline = new AgentTimeline(new DeferredTimelineBackend(create()));
    const steer = (id: string): TimelineEntry => ({
      item: { type: "user_message", messageId: id, clientMessageId: `client-${id}`, text: id },
    });
    const history = [prompt("a"), reply("A"), steer("b"), reply("B")];
    await timeline.importHistory(scope, history);

    expect(await timeline.reconcileProviderHistory(scope, history)).toEqual({ kind: "unchanged" });
    const continued = [...history, steer("c"), reply("C")];
    expect(await timeline.reconcileProviderHistory(scope, continued)).toMatchObject({
      kind: "appended",
    });
    expect(await timeline.reconcileProviderHistory(scope, continued)).toEqual({
      kind: "unchanged",
    });
    expect((await readAllTimelineRows(timeline, scope))[4]).toMatchObject({
      item: { messageId: "c", clientMessageId: "client-c" },
      providerMessageId: "c",
    });

    const appended = await timeline.append(scope, [steer("d"), reply("D")]);
    expect(appended.kind).toBe("recorded");
    expect((await readAllTimelineRows(timeline, scope))[6]).toMatchObject({
      item: { messageId: "d", clientMessageId: "client-d" },
      providerMessageId: "d",
    });
  });

  it("reconciles from the prompts alone, without reading the whole history", async () => {
    const history = [prompt("a"), reply("A"), prompt("b"), reply("B")];
    const { backend, timeline } = await owned(history);
    const continued = [...history, prompt("c"), reply("C")];

    expect(await timeline.reconcileProviderHistory(scope, history)).toEqual({ kind: "unchanged" });
    expect(await timeline.reconcileProviderHistory(scope, continued)).toMatchObject({
      kind: "appended",
      commits: [{ row: { item: { text: "c" } } }, { row: { item: { text: "C" } } }],
    });
    expect(await timeline.reconcileProviderHistory(scope, [prompt("x")])).toEqual({
      kind: "diverged",
      reason: "The provider history is missing turns Paseo shows",
    });
    expect(backend.fullHistoryReads).toBe(0);
  });

  const codexReply: TimelineEntry = {
    provider: "codex",
    item: { type: "assistant_message", text: "B", messageId: "answer-b" },
  };
  const notice: TimelineEntry = {
    item: { type: "notification", level: "warning", message: "Disconnected" },
  };
  const answerB = { messageId: "answer-b", status: "completed" } as const;
  const answerC = { messageId: "answer-c", status: "completed" } as const;
  const completed = { replies: [answerB] };

  const codexContinuation = [
    prompt("b"),
    codexReply,
    { ...prompt("c"), provider: "codex" },
    { provider: "codex", item: { type: "assistant_message", text: "C", messageId: "answer-c" } },
  ] satisfies TimelineEntry[];

  const promptB: TimelineEntry = { ...prompt("b"), provider: "codex" };
  const [, , promptC, replyC] = codexContinuation;
  const codexTail = [promptB, codexReply, promptC, replyC];

  it.each([
    { label: "adjacent prompts", between: [], after: [] },
    { label: "disconnect notices", between: [notice], after: [notice] },
  ])(
    "reports a missing penultimate Codex reply without changing history ($label)",
    async ({ between, after }) => {
      const prefix = [prompt("a"), reply("A")];
      const { backend, timeline } = await owned([
        ...prefix,
        { ...submitted("b"), provider: "codex" },
        ...between,
        { ...submitted("c"), provider: "codex" },
        ...after,
        replyC,
      ]);
      await timeline.attachProviderMessageId(scope, "b", "provider-b");
      await timeline.attachProviderMessageId(scope, "c", "provider-c");
      const replay = [
        ...prefix,
        { ...promptText("provider-b", "b"), provider: "codex" },
        codexReply,
        { ...promptText("provider-c", "c"), provider: "codex" },
        replyC,
      ] satisfies TimelineEntry[];
      const before = await timeline.fetch(scope);
      const published: TimelineCommit[][] = [];
      const reload = () =>
        timeline.reconcileProviderHistory(scope, replay, {
          replies: [answerB, answerC],
          publish: (commits) => published.push(commits),
        });
      expect(await Promise.all([reload(), reload()])).toMatchObject([
        { kind: "diverged" },
        { kind: "diverged" },
      ]);
      expect(published).toEqual([]);
      expect(await timeline.fetch(scope)).toEqual(before);
      expect(backend.fullHistoryReads).toBe(0);
    },
  );

  it("checks a contiguous streamed final reply without looking past four projected rows", async () => {
    const chunk = (text: string): TimelineEntry => ({
      provider: "codex",
      item: { type: "assistant_message", text, messageId: "answer-c" },
    });
    const replay = [promptB, codexReply, promptC, chunk("cd")];
    for (const { tail, kind } of [
      { tail: [chunk("cd")], kind: "diverged" },
      { tail: [chunk("c"), chunk("d")], kind: "diverged" },
      { tail: [notice, chunk("c"), chunk("d")], kind: "diverged" },
      // The interruption lands beyond the four-row read, inside the merged source range.
      { tail: [notice, chunk("c"), notice, chunk("d")], kind: "unchanged" },
      { tail: [notice, chunk("c"), chunk("d"), notice], kind: "unchanged" },
    ]) {
      const { backend, timeline } = await owned([promptB, notice, promptC, ...tail]);
      const before = await timeline.fetch(scope);
      const rowsAfter = vi.spyOn(backend, "rowsAfter");
      expect(
        await timeline.reconcileProviderHistory(scope, replay, { replies: [answerB, answerC] }),
      ).toMatchObject({ kind });
      expect(rowsAfter.mock.calls).toEqual([[scope, { afterSeq: 1, limit: 4 }]]);
      expect(await timeline.fetch(scope)).toEqual(before);
    }
  });

  it("requires unique completed evidence for both replies and an idle Codex session", async () => {
    const { timeline } = await owned([promptB, promptC, replyC]);
    for (const replies of [
      [answerB],
      [answerC],
      [answerB, answerB, answerC],
      [answerB, { ...answerC, status: "unsuccessful" } as const],
      [{ ...answerB, status: "non_final" } as const, answerC],
    ]) {
      expect(await timeline.reconcileProviderHistory(scope, codexTail, { replies })).toEqual({
        kind: "unchanged",
      });
    }
    expect(
      await timeline.reconcileProviderHistory(scope, codexTail, {
        replies: [answerB, answerC],
        canRecoverReply: () => false,
      }),
    ).toEqual({ kind: "unchanged" });
  });

  it("leaves ambiguous or already answered penultimate turns alone", async () => {
    const options = { replies: [answerB, answerC] };
    const otherId: TimelineEntry = {
      provider: "codex",
      item: { type: "assistant_message", text: "C", messageId: "different" },
    };
    const otherText: TimelineEntry = {
      provider: "codex",
      item: { type: "assistant_message", text: "partial C", messageId: "answer-c" },
    };
    const otherNotice: TimelineEntry = {
      item: { type: "notification", level: "info", message: "second notice" },
    };
    for (const entries of [
      codexTail,
      [promptB, reply("partial"), promptC, replyC],
      [promptB, notice, otherNotice, promptC, replyC],
      [promptB, promptC, notice, otherNotice, replyC],
      [promptB, promptC, otherId],
      [promptB, promptC, otherText],
      [promptB, { ...promptC, turnId: "c" }, { ...replyC, turnId: "b" }],
      [promptB, { ...promptC, rejected: true }, replyC],
      [{ ...promptB, rejected: true }, promptC, replyC],
      [{ ...promptB, provider: "claude" } as const, promptC, replyC],
    ]) {
      const { timeline } = await owned(entries);
      expect(await timeline.reconcileProviderHistory(scope, codexTail, options)).toEqual({
        kind: "unchanged",
      });
    }
    const { timeline } = await owned([prompt("a"), promptB, promptC, replyC]);
    for (const replay of [
      [prompt("a"), codexReply, ...codexTail],
      [prompt("a"), replyC, ...codexTail],
      [prompt("a"), promptB, ...codexTail],
      [prompt("a"), promptB, reply("extra"), codexReply, promptC, replyC],
    ]) {
      expect(await timeline.reconcileProviderHistory(scope, replay, options)).toEqual({
        kind: "unchanged",
      });
    }
  });

  it("commits a verified missing answer with the next turn once, including after failure", async () => {
    const { backend, timeline } = await owned([prompt("b"), notice]);
    const published: TimelineCommit[][] = [];
    const reload = () =>
      timeline.reconcileProviderHistory(scope, structuredClone(codexContinuation), {
        replies: [answerB, answerC],
        publish: (commits) => published.push(commits),
      });
    backend.failNextAppend = true;
    await expect(reload()).rejects.toThrow("disk full");
    expect(published).toEqual([]);
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b", "notification"]);
    expect(await Promise.all([reload(), reload()])).toMatchObject([
      { kind: "appended" },
      { kind: "unchanged" },
    ]);
    expect(published.map(committedTexts)).toEqual([["B", "c", "C"]]);
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "b",
      "notification",
      "B",
      "c",
      "C",
    ]);
  });

  it("keeps a pending next prompt retryable only while the previous reply is missing", async () => {
    const { timeline } = await owned([prompt("b")]);
    const pending = codexContinuation.slice(0, 3);
    const missingId = {
      provider: "codex",
      item: { type: "assistant_message", text: "C" },
    } satisfies TimelineEntry;
    expect(await timeline.reconcileProviderHistory(scope, pending)).toMatchObject({
      kind: "diverged",
    });
    for (const rows of [
      [...pending, missingId],
      [prompt("b"), missingId, ...codexContinuation.slice(2)],
      [...pending, codexReply],
    ]) {
      expect(
        await timeline.reconcileProviderHistory(scope, rows, { replies: [answerB, answerC] }),
      ).toMatchObject({ kind: "diverged" });
    }
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b"]);
    expect(
      await timeline.reconcileProviderHistory(scope, codexContinuation, {
        replies: [answerB, answerC],
      }),
    ).toMatchObject({ kind: "appended" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b", "B", "c", "C"]);
    const other = await owned([prompt("b"), codexReply]);
    expect(await other.timeline.reconcileProviderHistory(scope, pending)).toMatchObject({
      kind: "appended",
    });
  });

  it("does not use the newer turn's completion to certify the previous reply", async () => {
    const { timeline } = await owned([prompt("b")]);
    for (const replies of [
      [answerC],
      [answerB],
      [answerC, { ...answerB, messageId: "wrong" }],
      [answerB, answerB, answerC],
    ]) {
      expect(
        await timeline.reconcileProviderHistory(scope, codexContinuation, { replies }),
      ).toMatchObject({ kind: "diverged" });
    }
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b"]);
    await timeline.append(scope, [reply("existing B")]);
    expect(await timeline.reconcileProviderHistory(scope, codexContinuation)).toMatchObject({
      kind: "appended",
    });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "b",
      "existing B",
      "c",
      "C",
    ]);
  });

  it("rejects ambiguous reply IDs even when the duplicate was in an earlier turn", async () => {
    const { timeline } = await owned([prompt("a"), reply("A"), prompt("b")]);
    for (const messageId of ["answer-b", "answer-c"]) {
      const duplicate = { ...codexReply, item: { ...codexReply.item, messageId } };
      const replay = [prompt("a"), duplicate, ...codexContinuation];
      expect(
        await timeline.reconcileProviderHistory(scope, replay, { replies: [answerB, answerC] }),
      ).toMatchObject({ kind: "diverged" });
    }
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "b"]);
  });

  it("recovers only the missing final reply once across concurrent reloads", async () => {
    const { backend, timeline } = await owned([prompt("a"), reply("A"), submitted("b"), notice]);
    await timeline.attachProviderMessageId(scope, "b", "provider-b");
    const replay = [prompt("a"), reply("Different A"), promptText("provider-b", "b"), codexReply];
    const published: TimelineCommit[][] = [];
    const reload = () =>
      timeline.reconcileProviderHistory(scope, replay, {
        ...completed,
        publish: (commits) => published.push(commits),
      });

    expect(await Promise.all([reload(), reload()])).toMatchObject([
      { kind: "appended" },
      { kind: "unchanged" },
    ]);
    expect(published.map(committedTexts)).toEqual([["B"]]);
    expect(backend.fullHistoryReads).toBe(0);
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "a",
      "A",
      "b",
      "notification",
      "B",
    ]);
  });

  it("does not attach a Codex reply to a different provider's prompt", async () => {
    const { timeline } = await owned([{ ...prompt("b"), provider: "claude" }]);
    expect(
      await timeline.reconcileProviderHistory(scope, [prompt("b"), codexReply], completed),
    ).toEqual({ kind: "unchanged" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b"]);
  });

  it("reports a missing Codex reply without proof of completion", async () => {
    const { timeline } = await owned([prompt("b")]);
    expect(await timeline.reconcileProviderHistory(scope, [prompt("b"), codexReply])).toMatchObject(
      {
        kind: "diverged",
      },
    );
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b"]);
  });

  it.each([
    { label: "partial reply", tail: [reply("partial"), notice] },
    { label: "different reply", tail: [reply("different")] },
    {
      label: "compaction",
      tail: [{ item: { type: "compaction", status: "completed" } } as TimelineEntry],
    },
    { label: "unacknowledged prompt", tail: [submitted("pending")] },
  ])("does not repair a final prompt followed by a $label", async ({ tail }) => {
    const { timeline } = await owned([prompt("b"), ...tail]);
    const before = await readAllTimelineRows(timeline, scope);
    expect(
      await timeline.reconcileProviderHistory(scope, [prompt("b"), codexReply], completed),
    ).toEqual({ kind: "unchanged" });
    expect(await readAllTimelineRows(timeline, scope)).toEqual(before);
  });

  it("does not choose between multiple provider replies or cross a retirement", async () => {
    const { timeline } = await owned([prompt("b")]);
    expect(
      await timeline.reconcileProviderHistory(
        scope,
        [prompt("b"), reply("other"), codexReply],
        completed,
      ),
    ).toEqual({ kind: "unchanged" });
    await timeline.append(scope, [prompt("c"), reply("C")]);
    const intent = await timeline.beginRewind(scope, "c");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await timeline.completeRewind(scope, intent.id);
    expect(
      await timeline.reconcileProviderHistory(scope, [prompt("b"), codexReply], completed),
    ).toEqual({ kind: "unchanged" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["b"]);
  });

  it("leaves existing history alone when asked to import", async () => {
    const { timeline } = await owned([prompt("a"), reply("A")]);

    const result = await timeline.importHistory(scope, [prompt("x"), reply("X")]);

    expect(result).toMatchObject({ kind: "present", head: { epoch: "e", size: 2 } });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A"]);
  });

  it("syncs whole new turns despite different output under matching prompts", async () => {
    const initial = [
      prompt("a"),
      reply("A"),
      reply("\n\n---\n\nSecond message"),
      prompt("b"),
      reply("The answer is"),
    ];
    const { timeline } = await owned(initial);
    const before = await readAllTimelineRows(timeline, scope);
    const replay = [
      prompt("a"),
      reply("A"),
      reply("Second message"),
      prompt("b"),
      reply("The answer is 42."),
    ];
    expect(await timeline.reconcileProviderHistory(scope, replay)).toEqual({ kind: "unchanged" });

    const result = await timeline.reconcileProviderHistory(scope, [
      ...replay,
      prompt("c"),
      reply("C"),
    ]);

    expect(result).toMatchObject({ kind: "appended" });
    const after = await readAllTimelineRows(timeline, scope);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(texts(after.slice(before.length))).toEqual(["c", "C"]);
  });

  it("appends the turns the provider has after the owned conversation", async () => {
    const { timeline } = await owned([prompt("a"), reply("A")]);
    const published: TimelineCommit[][] = [];

    const result = await timeline.reconcileProviderHistory(
      scope,
      [prompt("a"), reply("A"), prompt("b"), reply("B")],
      { publish: (commits) => published.push(commits) },
    );

    expect(result).toMatchObject({ kind: "appended" });
    expect(published.map(committedTexts)).toEqual([["b", "B"]]);
    expect(published[0].map((commit) => commit.row.seq)).toEqual([3, 4]);
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "b", "B"]);
    expect(await timeline.describe(scope)).toMatchObject({ epoch: "e", retirementCount: 0 });
  });

  it.each([
    {
      case: "the prompts differ",
      provider: [prompt("a"), reply("A"), prompt("x"), reply("B"), prompt("c")],
      reason: "The provider history has different prompts",
    },
    {
      case: "the provider dropped a turn Paseo shows",
      provider: [prompt("a"), reply("A")],
      reason: "The provider history is missing turns Paseo shows",
    },
  ])("keeps the owned history when $case", async (example) => {
    const { backend, timeline } = await owned([prompt("a"), reply("A"), prompt("b"), reply("B")]);
    const before = await readAllTimelineRows(timeline, scope);
    const appendsBefore = backend.appends.length;

    const result = await timeline.reconcileProviderHistory(scope, example.provider);

    expect(result).toEqual({ kind: "diverged", reason: example.reason });
    expect(await readAllTimelineRows(timeline, scope)).toEqual(before);
    expect(backend.appends.length).toBe(appendsBefore);
    expect(await timeline.describe(scope)).toMatchObject({ epoch: "e", retirementCount: 0 });
  });

  function promptText(messageId: string, text: string): TimelineEntry {
    return { item: { type: "user_message", text, messageId } };
  }

  it.each([
    {
      case: "an earlier prompt was edited under the same id",
      provider: [promptText("a", "a, edited"), reply("A"), prompt("b"), reply("B"), prompt("c")],
    },
    {
      case: "the last prompt was edited under the same id",
      provider: [prompt("a"), reply("A"), promptText("b", "b, edited"), reply("B"), prompt("c")],
    },
    {
      case: "only the spacing inside a prompt differs",
      owned: [promptText("a", "fix  it"), reply("A"), prompt("b"), reply("B")],
      provider: [promptText("a", "fix it"), reply("A"), prompt("b"), reply("B")],
    },
    {
      case: "only a prompt's trailing whitespace differs",
      provider: [promptText("a", "a "), reply("A"), prompt("b"), reply("B")],
    },
  ])("keeps the owned history when $case", async (example) => {
    const { backend, timeline } = await owned(
      example.owned ?? [prompt("a"), reply("A"), prompt("b"), reply("B")],
    );
    const before = await readAllTimelineRows(timeline, scope);
    const appendsBefore = backend.appends.length;

    const result = await timeline.reconcileProviderHistory(scope, example.provider);

    expect(result).toEqual({
      kind: "diverged",
      reason: "The provider history has different prompts",
    });
    expect(await readAllTimelineRows(timeline, scope)).toEqual(before);
    expect(backend.appends.length).toBe(appendsBefore);
  });

  it("matches an ACP prompt whose stored provider id equals clientMessageId by exact text and appends later turns", async () => {
    const { timeline } = await owned([
      {
        item: {
          type: "user_message",
          text: "First in Paseo",
          messageId: "client-1",
          clientMessageId: "client-1",
        },
        providerMessageId: "client-1",
      },
      reply("Done."),
    ]);

    const appended = await timeline.reconcileProviderHistory(scope, [
      {
        item: {
          type: "user_message",
          text: "First in Paseo",
          messageId: "harness-1",
        },
        providerMessageId: "harness-1",
      },
      reply("Done."),
      {
        item: {
          type: "user_message",
          text: "Sent outside Paseo",
          messageId: "harness-2",
        },
        providerMessageId: "harness-2",
      },
      reply("External answer."),
    ]);
    expect(appended).toEqual({ kind: "appended" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "First in Paseo",
      "Done.",
      "Sent outside Paseo",
      "External answer.",
    ]);

    const diverged = await timeline.reconcileProviderHistory(scope, [
      {
        item: {
          type: "user_message",
          text: "Different text",
          messageId: "harness-1",
        },
        providerMessageId: "harness-1",
      },
      reply("Done."),
    ]);
    expect(diverged).toEqual({
      kind: "diverged",
      reason: "The provider history has different prompts",
    });
  });

  it("matches a prompt Paseo submitted to the provider's stored copy of it", async () => {
    const typed = "Fix the login bug.\n\n  Keep the API as it is.";
    const { timeline } = await owned([
      { item: { type: "user_message", text: typed, messageId: "c-1", clientMessageId: "c-1" } },
    ]);
    await timeline.attachProviderMessageId(scope, "c-1", "p-1");
    await timeline.append(scope, [reply("Done.")]);

    const result = await timeline.reconcileProviderHistory(scope, [
      promptText("p-1", typed),
      reply("Done."),
      prompt("b"),
      reply("B"),
    ]);

    expect(result).toMatchObject({ kind: "appended" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([typed, "Done.", "b", "B"]);
  });

  it("reads a prompt the provider repeats unchanged as one turn", async () => {
    const { timeline } = await owned([prompt("a"), reply("A")]);

    const result = await timeline.reconcileProviderHistory(scope, [
      prompt("a"),
      prompt("a"),
      reply("A"),
    ]);

    expect(result).toEqual({ kind: "unchanged" });
  });

  it("reconciles split bundled user rows sharing one providerMessageId and appends new turns", async () => {
    const bundledRow = (id: string, text: string): TimelineEntry => ({
      providerMessageId: "provider-bundle-1",
      providerPromptText: text,
      item: { type: "user_message", text, messageId: id, clientMessageId: id },
    });
    const { timeline } = await owned([
      bundledRow("u-1", "ping"),
      bundledRow("u-2", "ping"),
      reply("Bundled reply"),
    ]);

    expect(
      await timeline.reconcileProviderHistory(scope, [
        bundledRow("u-1", "ping"),
        bundledRow("u-2", "ping"),
        reply("Bundled reply"),
      ]),
    ).toEqual({ kind: "unchanged" });

    const appended = await timeline.reconcileProviderHistory(scope, [
      bundledRow("u-1", "ping"),
      bundledRow("u-2", "ping"),
      reply("Bundled reply"),
      prompt("p-2"),
      reply("Next reply"),
    ]);

    expect(appended).toMatchObject({ kind: "appended" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "ping",
      "ping",
      "Bundled reply",
      "p-2",
      "Next reply",
    ]);
  });

  it("keeps the owned history when the provider repeats a prompt id with other text", async () => {
    const { backend, timeline } = await owned([prompt("a")]);
    const appendsBefore = backend.appends.length;

    const result = await timeline.reconcileProviderHistory(scope, [
      prompt("a"),
      promptText("a", "something else"),
      reply("A"),
    ]);

    expect(result).toEqual({
      kind: "diverged",
      reason: "The provider history has two prompts with one id",
    });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a"]);
    expect(backend.appends.length).toBe(appendsBefore);
  });

  it("does not append provider turns after a prompt the provider never received", async () => {
    const { timeline } = await owned([prompt("a"), reply("A"), submitted("refused")]);

    const result = await timeline.reconcileProviderHistory(scope, [
      prompt("a"),
      reply("A"),
      prompt("b"),
      reply("B"),
    ]);

    expect(result).toEqual({
      kind: "diverged",
      reason: "A prompt the provider did not receive is last",
    });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "refused"]);
  });

  it("keeps a rewound turn retired while appending what the provider added after it", async () => {
    const { timeline } = await owned([prompt("a"), reply("A"), prompt("b"), reply("B")]);
    const intent = await timeline.beginRewind(scope, "b");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await timeline.completeRewind(scope, intent.id);
    await timeline.append(scope, [prompt("c"), reply("C")]);

    const stale = await timeline.reconcileProviderHistory(scope, [
      prompt("a"),
      reply("A"),
      prompt("b"),
      reply("B"),
      prompt("c"),
      reply("C"),
    ]);
    const continued = await timeline.reconcileProviderHistory(scope, [
      prompt("a"),
      reply("A"),
      prompt("c"),
      reply("C"),
      prompt("d"),
      reply("D"),
    ]);

    expect(stale).toEqual({
      kind: "diverged",
      reason: "The provider history has different prompts",
    });
    expect(continued).toMatchObject({ kind: "appended" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual([
      "a",
      "A",
      "c",
      "C",
      "d",
      "D",
    ]);
    expect(await timeline.describe(scope)).toMatchObject({ epoch: "e", retirementCount: 1 });
  });

  it("leaves history alone while a rewind is open", async () => {
    const { timeline } = await owned([prompt("a"), reply("A"), prompt("b"), reply("B")]);
    await timeline.beginRewind(scope, "b");

    const result = await timeline.reconcileProviderHistory(scope, [prompt("a"), reply("A")]);

    expect(result).toEqual({ kind: "rewind_open" });
    expect(texts(await readAllTimelineRows(timeline, scope))).toEqual(["a", "A", "b", "B"]);
  });
});

describe.each(TIMELINE_CONTRACT_BACKENDS)("turn metrics over a '$name' backend", ({ create }) => {
  const scope = { agentId: "a" };
  const metrics = [
    { label: "Model", value: "opus" },
    { label: "Time", value: "2s" },
  ];
  const tool = {
    type: "tool_call" as const,
    callId: "call-1",
    name: "shell",
    error: null,
    detail: { type: "shell" as const, command: "ls" },
  };

  async function turnMetricsByRow(timeline: AgentTimeline) {
    return (await timeline.fetch(scope)).rows.map((row) => row.turnMetrics ?? null);
  }

  it("stamps the turn's last assistant message even when reasoning follows", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "go" }, turnId: "turn-1" },
      { item: { type: "assistant_message", text: "First" }, turnId: "turn-1" },
      { item: { ...tool, status: "completed" }, turnId: "turn-1" },
      { item: { type: "assistant_message", text: "Done" }, turnId: "turn-1" },
      { item: { type: "reasoning", text: "wrap up" }, turnId: "turn-1" },
    ]);

    const stamped = await timeline.stampTurnMetrics(scope, metrics, { turnId: "turn-1" });

    expect(stamped).toMatchObject({ seqEnd: 4, item: { text: "Done" }, turnMetrics: metrics });
    expect(await turnMetricsByRow(timeline)).toEqual([null, null, null, metrics, null]);
  });

  it("falls back to the turn's last row when it is a tool call and no message was written", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "go" } },
      { item: { type: "reasoning", text: "thinking" } },
      { item: { ...tool, status: "completed" } },
    ]);

    await timeline.stampTurnMetrics(scope, metrics);

    expect(await turnMetricsByRow(timeline)).toEqual([null, null, metrics]);
  });

  it("stamps trailing reasoning before a newer prompt", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "go" }, turnId: "one" },
      { item: { type: "reasoning", text: "before" }, turnId: "one" },
      { item: { ...tool, status: "completed" }, turnId: "one" },
      { item: { type: "reasoning", text: "after" }, turnId: "one" },
      { item: { type: "user_message", text: "next" }, turnId: "two" },
    ]);
    await timeline.stampTurnMetrics(scope, metrics, { turnId: "one" });
    expect(await turnMetricsByRow(timeline)).toEqual([null, null, null, metrics, null]);
  });

  it("leaves the previous turn alone when the completed turn has no footer row", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "one" } },
      { item: { type: "assistant_message", text: "Answer one" } },
      { item: { type: "user_message", text: "two" } },
    ]);

    expect(await timeline.stampTurnMetrics(scope, metrics)).toBeNull();
    expect(await turnMetricsByRow(timeline)).toEqual([null, null, null]);
  });

  it("finds the completed turn by id when a newer turn already has rows", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "one" }, turnId: "turn-1" },
      { item: { type: "assistant_message", text: "Answer one" }, turnId: "turn-1" },
      { item: { type: "user_message", text: "two" }, turnId: "turn-2" },
      { item: { type: "assistant_message", text: "Answer two" }, turnId: "turn-2" },
    ]);

    await timeline.stampTurnMetrics(scope, metrics, { turnId: "turn-1" });

    expect(await turnMetricsByRow(timeline)).toEqual([null, metrics, null, null]);
  });

  it("stamps nothing for a turn that wrote no rows instead of the turn before it", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "one" }, turnId: "turn-1" },
      { item: { type: "assistant_message", text: "Answer one" }, turnId: "turn-1" },
    ]);

    expect(await timeline.stampTurnMetrics(scope, metrics, { turnId: "turn-2" })).toBeNull();
    expect(await turnMetricsByRow(timeline)).toEqual([null, null]);
  });

  it("does not bridge distinct runtime IDs through an untagged card", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "reasoning", text: "first" }, turnId: "one" },
      {
        item: {
          type: "plugin",
          id: "status",
          pluginId: "test",
          kind: "status",
          version: 1,
          data: {},
        },
      },
      { item: { type: "assistant_message", text: "next" }, turnId: "two" },
    ]);
    await timeline.stampTurnMetrics(scope, metrics, { turnId: "one" });
    expect(await turnMetricsByRow(timeline)).toEqual([null, metrics, null]);
  });

  it("includes an untagged card after a tagged prompt but stops at the next trigger", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    const item = {
      type: "plugin",
      id: "status",
      pluginId: "test",
      kind: "status",
      version: 1,
      data: {},
    } as const;
    await timeline.append(scope, [
      { item: { type: "user_message", text: "first" }, turnId: "one" },
      { item },
      { item: { type: "user_message", text: "next" }, turnId: "two" },
      { item: { ...item, id: "next" } },
    ]);
    await timeline.stampTurnMetrics(scope, metrics, { turnId: "one" });
    expect(await turnMetricsByRow(timeline)).toEqual([null, metrics, null, null]);
  });

  it.each([
    { name: "untagged update", turnId: undefined, expected: metrics },
    { name: "new turn", turnId: "another", expected: null },
  ])("preserves updated card metrics only within a turn ($name)", async ({ turnId, expected }) => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    const item = {
      type: "plugin",
      id: "status",
      pluginId: "test",
      kind: "status",
      version: 1,
      data: { status: "running" },
    } as const;
    await timeline.append(scope, [{ item }]);
    await timeline.stampTurnMetrics(scope, metrics);
    await timeline.ingest(scope, { item: { ...item, data: { status: "complete" } }, turnId });
    expect(await turnMetricsByRow(timeline)).toEqual([expected]);
  });

  it("keeps the metrics when a late update lands on the stamped row", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "go" }, turnId: "turn-1" },
      { item: { ...tool, status: "running" }, turnId: "turn-1" },
    ]);
    await timeline.stampTurnMetrics(scope, metrics, { turnId: "turn-1" });

    await timeline.ingest(scope, { item: { ...tool, status: "completed" }, turnId: "turn-1" });

    expect((await timeline.fetch(scope)).rows[1]).toMatchObject({
      item: { status: "completed" },
      turnMetrics: metrics,
    });
  });

  it.each(["assistant_message", "reasoning"] as const)(
    "keeps the stats when the projection merges %s chunks",
    async (type) => {
      const timeline = new AgentTimeline(create());
      const at = "2026-11-22T00:00:00.000Z";
      await timeline.create(scope, {
        epoch: "e",
        entries: [
          { timestamp: at, item: { type: "user_message", text: "go" } },
          { timestamp: at, item: { type, text: "Do" } },
          { timestamp: at, item: { type, text: "ne" }, turnMetrics: metrics },
        ],
      });

      const rows = (await timeline.fetch(scope)).rows;

      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ item: { text: "Done" }, turnMetrics: metrics });
    },
  );

  it("keeps the stats on a tool card whose updates the projection merges", async () => {
    const timeline = new AgentTimeline(create());
    const at = "2026-11-22T00:00:00.000Z";
    await timeline.create(scope, {
      epoch: "e",
      entries: [
        { timestamp: at, item: { type: "user_message", text: "go" } },
        { timestamp: at, item: { ...tool, status: "running" } },
        { timestamp: at, item: { ...tool, status: "completed" }, turnMetrics: metrics },
      ],
    });

    const rows = (await timeline.fetch(scope)).rows;

    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ item: { status: "completed" }, turnMetrics: metrics });
  });

  it("keeps streaming assistant chunks separate when a steering prompt is recorded mid-stream", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
    });
    await timeline.ingest(scope, { item: { type: "user_message", text: "keep going" } });
    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
    });

    expect((await readAllTimelineRows(timeline, scope)).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      { type: "user_message", text: "keep going" },
      { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
    ]);
  });

  it("keeps text written after a tool call below it when both share a message id", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "Let me check.", messageId: "m1" },
    });
    await timeline.ingest(scope, {
      item: {
        type: "tool_call",
        callId: "c1",
        name: "shell",
        status: "completed",
        detail: { type: "unknown", input: null, output: null },
        error: null,
      },
    });
    await timeline.ingest(scope, {
      item: { type: "assistant_message", text: "Found it.", messageId: "m1" },
    });

    expect((await readAllTimelineRows(timeline, scope)).map((row) => row.item.type)).toEqual([
      "assistant_message",
      "tool_call",
      "assistant_message",
    ]);
  });

  it("keeps chunks without a message id apart when a user message is recorded between them", async () => {
    const timeline = new AgentTimeline(create());
    await timeline.create(scope, { epoch: "e" });
    await timeline.ingest(scope, { item: { type: "assistant_message", text: "First." } });
    await timeline.ingest(scope, { item: { type: "user_message", text: "keep going" } });
    await timeline.ingest(scope, { item: { type: "assistant_message", text: "Second." } });

    expect((await readAllTimelineRows(timeline, scope)).map((row) => row.item)).toEqual([
      { type: "assistant_message", text: "First." },
      { type: "user_message", text: "keep going" },
      { type: "assistant_message", text: "Second." },
    ]);
  });
});

describe.each(TIMELINE_CONTRACT_BACKENDS)(
  "delivery evidence over a $name backend",
  ({ create }) => {
    const scope = root("recipient");

    function prompt(text: string, ids: { messageId?: string; clientMessageId?: string } = {}) {
      return { type: "user_message", text, ...ids } as const;
    }

    function delivered(callId: string): AgentTimelineItem {
      return {
        type: "tool_call",
        callId,
        name: "agent_message",
        status: "completed",
        error: null,
        detail: { type: "plain_text", text: callId },
      };
    }

    async function record(timeline: AgentTimeline, items: readonly AgentTimelineItem[]) {
      await timeline.append(
        scope,
        items.map((item) => ({ item })),
      );
    }

    async function open(): Promise<AgentTimeline> {
      const timeline = new AgentTimeline(create());
      await timeline.create(scope);
      return timeline;
    }

    it("returns the rows standing for the requested messages and the newest prompt", async () => {
      const timeline = await open();
      const bySubmittedId = prompt("first", { messageId: "native-1", clientMessageId: "sent-1" });
      const byProviderId = prompt("second", { messageId: "sent-2" });
      const agentMessage = delivered("paseo-agent-message:sent-3");
      const changeRequest = delivered("paseo-change-request:sent-4");
      const last = prompt("last", { messageId: "native-2" });
      await record(timeline, [
        bySubmittedId,
        byProviderId,
        agentMessage,
        // A message id is not a tool call's key.
        delivered("sent-1"),
        changeRequest,
        delivered("paseo-agent-message:unrequested"),
        last,
        { type: "assistant_message", text: "answer" },
      ]);

      expect(
        await timeline.findDeliveryEvidence(scope, {
          messageIds: ["sent-1", "sent-2", "missing"],
          callIds: ["paseo-agent-message:sent-3", "paseo-change-request:sent-4"],
        }),
      ).toEqual({
        matches: [bySubmittedId, byProviderId, agentMessage, changeRequest],
        lastPrompt: last,
      });
    });

    it("finds messages delivered before a provider switch", async () => {
      const timeline = await open();
      const sent = prompt("before", { clientMessageId: "sent-1" });
      const agentMessage = delivered("paseo-agent-message:sent-2");
      await record(timeline, [sent, agentMessage]);
      await switchProvider(timeline, scope);

      const keys = { messageIds: ["sent-1"], callIds: ["paseo-agent-message:sent-2"] };
      expect(await timeline.findDeliveryEvidence(scope, keys)).toEqual({
        matches: [sent, agentMessage],
        lastPrompt: sent,
      });
    });

    it("ignores messages a rewind removed from the conversation", async () => {
      const timeline = await open();
      const kept = prompt("kept", { messageId: "kept" });
      await record(timeline, [
        kept,
        prompt("removed", { messageId: "removed" }),
        delivered("paseo-agent-message:sent-1"),
      ]);
      const intent = await timeline.beginRewind(scope, "removed");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent.id);

      const keys = { messageIds: ["removed"], callIds: ["paseo-agent-message:sent-1"] };
      expect(await timeline.findDeliveryEvidence(scope, keys)).toEqual({
        matches: [],
        lastPrompt: kept,
      });
    });

    it("has no evidence in an empty history", async () => {
      const timeline = await open();

      const keys = { messageIds: ["sent-1"], callIds: [] };
      expect(await timeline.findDeliveryEvidence(scope, keys)).toEqual({
        matches: [],
        lastPrompt: null,
      });
    });
  },
);

describe.each(
  TIMELINE_CONTRACT_BACKENDS.flatMap(({ name, create }) => [
    { name, createTimeline: () => new AgentTimeline(create()) },
    {
      name: `deferred ${name}`,
      createTimeline: () => new AgentTimeline(new DeferredTimelineBackend(create())),
    },
  ]),
)("AgentTimeline bounded walk and search over a $name backend", ({ createTimeline }) => {
  it("walks active projected rows backward across batches in descending seqStart order", async () => {
    const timeline = createTimeline();
    const scope = root("walk-order");
    await timeline.create(scope, { epoch: "e1" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "p1", messageId: "m1" } },
      { item: { type: "assistant_message", text: "a1-" } },
      { item: { type: "assistant_message", text: "part2" } },
      { item: { type: "user_message", text: "p2", messageId: "m2" } },
      { item: { type: "assistant_message", text: "a2" } },
      { item: { type: "user_message", text: "p3", messageId: "m3" } },
    ]);
    // Retire p3 so retired rows are skipped by walkBack.
    const intent = await timeline.beginRewind(scope, "m3");
    await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
    await timeline.completeRewind(scope, intent.id);

    const all: number[] = [];
    for await (const row of timeline.walkBack(scope, { batchSize: 2 })) {
      all.push(row.seqStart);
    }
    expect(all).toEqual([5, 4, 2, 1]);

    const beforeFive: number[] = [];
    for await (const row of timeline.walkBack(scope, { beforeSeq: 5, batchSize: 2 })) {
      beforeFive.push(row.seqStart);
    }
    expect(beforeFive).toEqual([4, 2, 1]);
  });

  it("rejects walkBack cleanly when a rewind or epoch replacement occurs mid-walk", async () => {
    const timeline = createTimeline();
    const scope = root("walk-rewind");
    await timeline.create(scope, { epoch: "e1" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "p1", messageId: "m1" } },
      { item: { type: "assistant_message", text: "a1" } },
      { item: { type: "user_message", text: "p2", messageId: "m2" } },
      { item: { type: "assistant_message", text: "a2" } },
    ]);

    await expect(
      (async () => {
        let seen = 0;
        for await (const _row of timeline.walkBack(scope, { batchSize: 2 })) {
          seen += 1;
          if (seen === 2) {
            const intent = await timeline.beginRewind(scope, "m2");
            await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
            await timeline.completeRewind(scope, intent.id);
          }
        }
      })(),
    ).rejects.toThrow(TimelineHistoryChangedError);

    await timeline.append(scope, [
      { item: { type: "user_message", text: "p3", messageId: "m3" } },
      { item: { type: "assistant_message", text: "a3" } },
    ]);

    await expect(
      (async () => {
        let seen = 0;
        for await (const _row of timeline.walkBack(scope, { batchSize: 2 })) {
          seen += 1;
          if (seen === 2) {
            await timeline.create(scope, { epoch: "e2" });
          }
        }
      })(),
    ).rejects.toThrow(TimelineHistoryChangedError);
  });

  it("applies read-time item size limiting inside walkBack and search for oversized stored rows", async () => {
    const timeline = createTimeline();
    const scope = root("walk-oversized");
    const hugeUserText = `${"u".repeat(300_000)} tail-needle`;
    const hugeToolOutput = "o".repeat(120_000);
    await timeline.create(scope, {
      epoch: "e-huge",
      rows: [
        {
          seq: 1,
          timestamp: "2026-11-25T10:00:00.000Z",
          item: { type: "user_message", text: hugeUserText },
        },
        {
          seq: 2,
          timestamp: "2026-11-25T10:00:01.000Z",
          item: {
            type: "tool_call",
            callId: "c1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "shell", command: "cat big", output: hugeToolOutput },
          },
        },
      ],
    });

    const walked = [];
    for await (const row of timeline.walkBack(scope, { batchSize: 1 })) {
      walked.push(row);
    }
    expect(walked).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(walked[0]!.item), "utf8")).toBeLessThanOrEqual(
      64 * 1024,
    );
    expect(Buffer.byteLength(JSON.stringify(walked[1]!.item), "utf8")).toBeLessThanOrEqual(
      256 * 1024,
    );
    expect(walked[1]!.item).toEqual(
      limitAgentTimelineItemContent({ type: "user_message", text: hugeUserText }),
    );

    const searchRes = await timeline.search(scope, { query: "tail-needle" });
    expect(searchRes.locations).toEqual([]);
  });

  it("searches formatted assistant text, literal user text, code, and block boundaries", async () => {
    const timeline = createTimeline();
    const scope = root("search-basic");
    await timeline.create(scope, { epoch: "e-search" });
    await timeline.append(scope, [
      { item: { type: "user_message", text: "hello **world**" } },
      { item: { type: "assistant_message", text: "İ😀hello **world** and " } },
      { item: { type: "assistant_message", text: "hello *world*" } },
      {
        item: {
          type: "assistant_message",
          text: "[hello &amp; world](https://example.com)",
          messageId: "separate",
        },
      },
      {
        item: {
          type: "assistant_message",
          text: "```ts\nconst value = 'a.b';\n```",
          messageId: "code",
        },
      },
      { item: { type: "reasoning", text: "a.b" } },
      { item: { type: "todo", items: [{ text: "a.b", completed: false }] } },
      { item: { type: "user_message", text: "axb" } },
      { item: { type: "user_message", text: "a.b" } },
      {
        item: {
          type: "assistant_message",
          text: "target one\n\ntarget two\n\n- target three\n- end target",
          messageId: "blocks",
        },
      },
      { item: { type: "user_message", text: "TARGET target" } },
      {
        item: {
          type: "assistant_message",
          text: "hello &amp; **world**\nnext line",
          messageId: "entities",
        },
      },
    ]);

    expect(await timeline.search(scope, { query: "hello world" })).toEqual({
      epoch: "e-search",
      retirementCount: 0,
      locations: [{ seq: 3, role: "assistant", count: 2 }],
      nextCursor: null,
    });
    expect((await timeline.search(scope, { query: "a.b" })).locations).toEqual([
      { seq: 5, role: "assistant", count: 1 },
      { seq: 9, role: "user", count: 1 },
    ]);
    expect((await timeline.search(scope, { query: "hello & world" })).locations).toEqual([
      { seq: 4, role: "assistant", count: 1 },
      { seq: 12, role: "assistant", count: 1 },
    ]);
    expect((await timeline.search(scope, { query: "world next" })).locations).toEqual([
      { seq: 12, role: "assistant", count: 1 },
    ]);
    expect((await timeline.search(scope, { query: "target" })).locations).toEqual([
      { seq: 10, role: "assistant", count: 4 },
      { seq: 11, role: "user", count: 2 },
    ]);
    expect((await timeline.search(scope, { query: "end target" })).locations).toEqual([
      { seq: 10, role: "assistant", count: 1 },
    ]);
    expect((await timeline.search(scope, { query: "two target" })).locations).toEqual([]);
    expect((await timeline.search(scope, { query: "one target" })).locations).toEqual([]);
    expect(await timeline.search(scope, { query: "   " })).toEqual({
      epoch: "e-search",
      retirementCount: 0,
      locations: [],
      nextCursor: null,
    });
  });

  it("paginates search results across bounded batches without losing locations", async () => {
    const timeline = createTimeline();
    const scope = root("search-page");
    await timeline.create(scope, { epoch: "e-page" });
    await timeline.append(
      scope,
      Array.from({ length: 202 }, (_, index) => ({
        item: {
          type: "user_message" as const,
          text: "target",
          messageId: `u-${index + 1}`,
        },
      })),
    );

    const first = await timeline.search(scope, { query: "target", batchSize: 50 });
    expect(first.epoch).toBe("e-page");
    expect(first.retirementCount).toBe(0);
    expect(first.locations).toHaveLength(200);
    expect(first.nextCursor).toBe(200);

    const second = await timeline.search(scope, {
      query: "target",
      cursor: first.nextCursor!,
      batchSize: 50,
    });
    expect(second).toEqual({
      epoch: "e-page",
      retirementCount: 0,
      locations: [
        { seq: 201, role: "user", count: 1 },
        { seq: 202, role: "user", count: 1 },
      ],
      nextCursor: null,
    });
  });
});

describe.each(TIMELINE_CONTRACT_BACKENDS)(
  "AgentTimeline bounded walk and search read bounds ($name)",
  ({ create }) => {
    it("reads walkBack and search without full-history reads", async () => {
      const backend = new DeferredTimelineBackend(create());
      const timeline = new AgentTimeline(backend);
      const scope = root("bounded-reads");
      await timeline.create(scope, { epoch: "e-bounds" });
      await timeline.append(
        scope,
        Array.from({ length: 12 }, (_, index) => ({
          item: { type: "user_message" as const, text: `target-${index + 1}` },
        })),
      );

      const walked: number[] = [];
      for await (const row of timeline.walkBack(scope, { batchSize: 4 })) {
        walked.push(row.seqStart);
      }
      expect(walked).toHaveLength(12);
      const found = await timeline.search(scope, { query: "target", batchSize: 4 });
      expect(found.locations).toHaveLength(12);
      expect(backend.fullHistoryReads).toBe(0);
    });

    it("fails search cleanly when a rewind completes after the first batch is read", async () => {
      let batchesRead = 0;
      let triggerRewind: (() => void) | null = null;
      class MidSearchRewindBackend extends DeferredTimelineBackend {
        override async rowsAfter(
          scope: TimelineScope,
          options: { afterSeq?: number; limit: number },
        ) {
          const rows = await super.rowsAfter(scope, options);
          batchesRead += 1;
          if (batchesRead === 1) {
            triggerRewind?.();
          }
          return rows;
        }
      }
      const backend = new MidSearchRewindBackend(create());
      const timeline = new AgentTimeline(backend);
      const scope = root("search-rewind");
      await timeline.create(scope, { epoch: "e-rw" });
      await timeline.append(
        scope,
        Array.from({ length: 20 }, (_, index) => ({
          item: {
            type: "user_message" as const,
            text: "target",
            messageId: `u-${index + 1}`,
          },
        })),
      );
      const intent = await timeline.beginRewind(scope, "u-15");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });

      // Queue completeRewind while batch 1 is still inside `this.run`, so the per-agent queue
      // guarantees completeRewind runs strictly after batch 1 and strictly before batch 2.
      let rewindCompletion: Promise<TimelineRewindCompletion> | null = null;
      triggerRewind = () => {
        rewindCompletion = timeline.completeRewind(scope, intent.id);
      };

      const searchPromise = timeline.search(scope, { query: "target", batchSize: 5 });
      await expect(searchPromise).rejects.toThrow(TimelineHistoryChangedError);
      await expect(searchPromise).rejects.toThrow("History changed; search again");

      expect(batchesRead).toBe(1);
      expect(rewindCompletion).not.toBeNull();
      expect((await rewindCompletion!).kind).toBe("retired");
    });

    it("lists a prompt that a seed placed at sequence 0", async () => {
      const backend = create();
      const timeline = new AgentTimeline(backend);
      const scope = root("seeded-at-zero");
      await timeline.create(scope, {
        epoch: "e-zero",
        nextSeq: 0,
        entries: [
          { item: { type: "user_message", text: "first" } },
          { item: { type: "user_message", text: "second" } },
        ],
      });

      const prompts = [
        [0, "first"],
        [1, "second"],
      ];
      const { rows } = await timeline.readPrompts(scope);
      expect(rows.map((row) => [row.seqStart, row.item.text])).toEqual(prompts);
      const unpaged = await backend.promptRows(scope);
      expect(unpaged.map((row) => [row.seqStart, row.item.text])).toEqual(prompts);
    });

    it("lists the same prompts when one is added and others are retired after the first batch", async () => {
      let afterFirstBatch: (() => void) | null = null;
      class ChangeMidListBackend extends DeferredTimelineBackend {
        override async promptRows(scope: TimelineScope, page?: PromptRowsPage) {
          const rows = await super.promptRows(scope, page);
          afterFirstBatch?.();
          afterFirstBatch = null;
          return rows;
        }
      }
      const timeline = new AgentTimeline(new ChangeMidListBackend(create()));
      const scope = root("list-prompts");
      await timeline.create(scope, { epoch: "e-list" });
      const ids = Array.from({ length: 150 }, (_, index) => `u-${index + 1}`);
      await timeline.append(
        scope,
        ids.map((messageId) => ({
          item: { type: "user_message" as const, text: "prompt", messageId },
        })),
      );
      const intent = await timeline.beginRewind(scope, "u-100");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });

      let changes: Promise<unknown> | null = null;
      afterFirstBatch = () => {
        changes = Promise.all([
          timeline.completeRewind(scope, intent.id),
          append(timeline, scope.agentId, {
            type: "user_message",
            text: "prompt",
            messageId: "added",
          }),
        ]);
      };
      const listed = await timeline.readPrompts(scope);
      await changes;
      const listedAfter = await timeline.readPrompts(scope);

      expect(listed.head.retirementCount).toBe(0);
      expect(listed.rows.map((row) => row.item.messageId)).toEqual(ids);
      expect(listedAfter.head.retirementCount).toBe(1);
      expect(listedAfter.rows.map((row) => row.item.messageId)).toEqual([
        ...ids.slice(0, 99),
        "added",
      ]);
    });

    it("reports the canonical stored row seqStart on every commit across folds and updates", async () => {
      const timeline = new AgentTimeline(create());
      const scope = root("seq-start-commits");
      await timeline.create(scope, { epoch: "e-seq" });
      const toolCall = (callId: string, status: "running" | "completed"): AgentTimelineItem => ({
        type: "tool_call",
        callId,
        name: "shell",
        status,
        error: null,
        detail: { type: "plain_text", label: callId },
      });

      const published: Array<{ seq: number; seqStart: number }> = [];
      const ingestOne = async (
        item: AgentTimelineItem,
        turnId?: string,
      ): Promise<{ seq: number; seqStart: number }> => {
        const res = await timeline.ingest(
          scope,
          { item, ...(turnId ? { turnId } : {}) },
          {
            publish: (commit) => {
              published.push({ seq: commit.row.seq, seqStart: commit.seqStart });
            },
          },
        );
        if (res.kind !== "recorded") throw new Error(`unexpected ingest result ${res.kind}`);
        return { seq: res.row.seq, seqStart: res.seqStart };
      };

      // seq 1: prompt (new row -> anchor 1)
      expect(await ingestOne({ type: "user_message", text: "hi" }, "t1")).toEqual({
        seq: 1,
        seqStart: 1,
      });
      // seq 2: tool running (new row -> anchor 2)
      expect(await ingestOne(toolCall("c1", "running"), "t1")).toEqual({ seq: 2, seqStart: 2 });
      // seq 3: assistant chunk 1 (new row -> anchor 3)
      expect(
        await ingestOne({ type: "assistant_message", text: "Hel", messageId: "m1" }, "t1"),
      ).toEqual({ seq: 3, seqStart: 3 });
      // seq 4: assistant chunk 2 (adjacent merge -> anchor 3)
      expect(
        await ingestOne({ type: "assistant_message", text: "lo", messageId: "m1" }, "t1"),
      ).toEqual({ seq: 4, seqStart: 3 });
      // seq 5: notification interrupts stream (new row -> anchor 5)
      expect(
        await ingestOne({ type: "notification", level: "info", message: "note" }, "t1"),
      ).toEqual({
        seq: 5,
        seqStart: 5,
      });
      // seq 6: assistant chunk 3 with same messageId continues across notification (-> anchor 3)
      expect(
        await ingestOne({ type: "assistant_message", text: "!", messageId: "m1" }, "t1"),
      ).toEqual({ seq: 6, seqStart: 3 });
      // seq 7: reasoning chunk 1 (new row -> anchor 7)
      expect(await ingestOne({ type: "reasoning", text: "step 1" }, "t1")).toEqual({
        seq: 7,
        seqStart: 7,
      });
      // seq 8: reasoning chunk 2 (adjacent merge -> anchor 7)
      expect(await ingestOne({ type: "reasoning", text: " step 2" }, "t1")).toEqual({
        seq: 8,
        seqStart: 7,
      });
      // seq 9: tool completed (identity fold -> anchor 2)
      expect(await ingestOne(toolCall("c1", "completed"), "t1")).toEqual({ seq: 9, seqStart: 2 });
      // seq 10: plugin card (new row -> anchor 10)
      expect(
        await ingestOne(
          {
            type: "plugin",
            id: "card-1",
            pluginId: "demo",
            kind: "status",
            version: 1,
            data: { step: 1 },
          },
          "t1",
        ),
      ).toEqual({ seq: 10, seqStart: 10 });
      // seq 11: plugin replacement in a later turn (identity fold -> anchor 10)
      expect(
        await ingestOne(
          {
            type: "plugin",
            id: "card-1",
            pluginId: "demo",
            kind: "status",
            version: 1,
            data: { step: 2 },
          },
          "t2",
        ),
      ).toEqual({ seq: 11, seqStart: 10 });

      expect(published).toEqual([
        { seq: 1, seqStart: 1 },
        { seq: 2, seqStart: 2 },
        { seq: 3, seqStart: 3 },
        { seq: 4, seqStart: 3 },
        { seq: 5, seqStart: 5 },
        { seq: 6, seqStart: 3 },
        { seq: 7, seqStart: 7 },
        { seq: 8, seqStart: 7 },
        { seq: 9, seqStart: 2 },
        { seq: 10, seqStart: 10 },
        { seq: 11, seqStart: 10 },
      ]);
    });

    it("suppresses repeated idle notification and error items until conversation activity resumes", async () => {
      const timeline = new AgentTimeline(create());
      const scope = root("idle-notice-dedup");
      await timeline.create(scope);
      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "user_message", messageId: "u1", text: "Check status" },
      });
      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "assistant_message", text: "All good." },
      });

      const results: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        const res = await timeline.ingest(scope, {
          provider: "claude",
          item: {
            type: "notification",
            level: "warning",
            message: 'MCP server "github" disconnected',
          },
        });
        results.push(res.kind);
      }
      expect(results[0]).toBe("recorded");
      expect(results.slice(1).every((kind) => kind === "dropped")).toBe(true);

      // A second distinct notice (or different level / error) still records once,
      // and round-robin repeats stay suppressed while idle.
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: {
              type: "notification",
              level: "warning",
              message: 'MCP server "linear" disconnected',
            },
          })
        ).kind,
      ).toBe("recorded");
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: {
              type: "notification",
              level: "warning",
              message: 'MCP server "github" disconnected',
            },
          })
        ).kind,
      ).toBe("dropped");
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: { type: "error", message: "MCP transport unreachable" },
          })
        ).kind,
      ).toBe("recorded");
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: { type: "error", message: "MCP transport unreachable" },
          })
        ).kind,
      ).toBe("dropped");

      // Intervening user_message, assistant_message, or tool_call allows a fresh recurrence.
      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "user_message", messageId: "u2", text: "Retry" },
      });
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: {
              type: "notification",
              level: "warning",
              message: 'MCP server "github" disconnected',
            },
          })
        ).kind,
      ).toBe("recorded");

      await timeline.ingest(scope, {
        provider: "claude",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: {
              type: "notification",
              level: "warning",
              message: 'MCP server "github" disconnected',
            },
          })
        ).kind,
      ).toBe("recorded");

      const rows = await readAllTimelineRows(timeline, scope);
      const githubNotices = rows.filter(
        (row) =>
          row.item.type === "notification" &&
          row.item.message === 'MCP server "github" disconnected',
      );
      expect(githubNotices).toHaveLength(3);
    });

    it("clears notice deduplication past the rewind cut while preserving earlier dedup state", async () => {
      const timeline = new AgentTimeline(create());
      const scope = root("rewind-notice-dedup");
      await timeline.create(scope);

      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "user_message", messageId: "u1", text: "turn 1" },
      });
      const firstNotice = await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "notification", level: "warning", message: "MCP offline" },
      });
      expect(firstNotice.kind).toBe("recorded");

      await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "user_message", messageId: "u2", text: "turn 2" },
      });
      const secondNotice = await timeline.ingest(scope, {
        provider: "claude",
        item: { type: "notification", level: "warning", message: "MCP offline" },
      });
      expect(secondNotice.kind).toBe("recorded");

      // Rewind to before u2 (retires u2 + secondNotice, leaves u1 + firstNotice).
      const intent2 = await timeline.beginRewind(scope, "u2");
      await timeline.recordRewindCut(scope, intent2.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent2.id);

      // firstNotice is still the latest active notice after u1, so a duplicate stays dropped.
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: { type: "notification", level: "warning", message: "MCP offline" },
          })
        ).kind,
      ).toBe("dropped");

      // Now rewind to before u1 (retires u1 + firstNotice).
      const intent1 = await timeline.beginRewind(scope, "u1");
      await timeline.recordRewindCut(scope, intent1.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent1.id);

      // With firstNotice retired, the same notice records again cleanly.
      expect(
        (
          await timeline.ingest(scope, {
            provider: "claude",
            item: { type: "notification", level: "warning", message: "MCP offline" },
          })
        ).kind,
      ).toBe("recorded");
    });

    it("seeds idle notice deduplication across reopen without altering history replay", async () => {
      const backend = create();
      const first = new AgentTimeline(backend);
      const scope = root("reopen-notice-dedup");
      await first.create(scope);

      // History replay (append) preserves duplicate historical rows verbatim.
      await first.append(scope, [
        { item: { type: "user_message", messageId: "u1", text: "turn 1" } },
        { item: { type: "notification", level: "warning", message: "MCP offline" } },
        { item: { type: "notification", level: "warning", message: "MCP offline" } },
      ]);
      expect((await readAllTimelineRows(first, scope)).length).toBe(3);

      // A reopened AgentTimeline over the same backend suppresses new live duplicates
      // against the persisted trailing notice.
      const reopened = new AgentTimeline(backend);
      expect(
        (
          await reopened.ingest(scope, {
            item: { type: "notification", level: "warning", message: "MCP offline" },
          })
        ).kind,
      ).toBe("dropped");

      // A tool completion after a notice updates the tool row at a later seq even though the row
      // stays anchored at its original seqStart; reopening must treat the completion as newer
      // activity and allow a fresh notice.
      const toolScope = root("reopen-after-tool-completion");
      await first.create(toolScope);
      await first.ingest(toolScope, {
        item: {
          type: "tool_call",
          callId: "c-reopen",
          name: "read",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      await first.ingest(toolScope, {
        item: { type: "notification", level: "warning", message: "MCP offline" },
      });
      await first.ingest(toolScope, {
        item: {
          type: "tool_call",
          callId: "c-reopen",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      const reopenedAfterTool = new AgentTimeline(backend);
      expect(
        (
          await reopenedAfterTool.ingest(toolScope, {
            item: { type: "notification", level: "warning", message: "MCP offline" },
          })
        ).kind,
      ).toBe("recorded");

      // Parallel tools: start A (seq 1) and B (seq 2), emit notice (seq 3), complete A (seq 4).
      // Even though B is anchored after A by seqStart, A's completion is the latest event by seq,
      // so reopening must allow a fresh notice.
      const parallelScope = root("reopen-after-parallel-tool-completion");
      await first.create(parallelScope);
      await first.ingest(parallelScope, {
        item: {
          type: "tool_call",
          callId: "c-parallel-a",
          name: "read",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      await first.ingest(parallelScope, {
        item: {
          type: "tool_call",
          callId: "c-parallel-b",
          name: "read",
          status: "running",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      await first.ingest(parallelScope, {
        item: { type: "notification", level: "warning", message: "MCP offline" },
      });
      await first.ingest(parallelScope, {
        item: {
          type: "tool_call",
          callId: "c-parallel-a",
          name: "read",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
        },
      });
      const reopenedAfterParallelTool = new AgentTimeline(backend);
      expect(
        (
          await reopenedAfterParallelTool.ingest(parallelScope, {
            item: { type: "notification", level: "warning", message: "MCP offline" },
          })
        ).kind,
      ).toBe("recorded");
    });
  },
);
