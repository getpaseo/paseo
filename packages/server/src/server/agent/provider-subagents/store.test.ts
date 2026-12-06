import { describe, expect, test } from "vitest";
import type { AgentTimelineItem } from "../agent-sdk-types.js";
import { AgentTimeline } from "../timeline/index.js";
import { ProviderSubagentStore } from "./store.js";

function spawningCall(callId: string): AgentTimelineItem {
  return {
    type: "tool_call",
    callId,
    name: "Task",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: null, output: null },
  };
}

async function childItems(subagents: ProviderSubagentStore, subagentId: string) {
  return (await subagents.fetchTimeline("parent-a", subagentId)).rows.map((row) => row.item);
}

async function childStatuses(subagents: ProviderSubagentStore) {
  return (await subagents.list("parent-a")).map((child) => [child.id, child.status]);
}

function ownsChildOne(subagentId: string): boolean {
  return subagentId === "child-1";
}

describe("ProviderSubagentStore", () => {
  test("keeps provider children and their timelines scoped to the parent agent", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());

    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      title: "Explore",
      cwd: "/workspace/child",
      status: "running",
      timestamp: "2026-07-12T10:00:00.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "timeline",
      id: "child-1",
      item: { type: "assistant_message", text: "Found it." },
      timestamp: "2026-07-12T10:00:01.000Z",
    });
    await subagents.apply("parent-a", "codex", {
      type: "upsert",
      id: "child-1",
      status: "completed",
      timestamp: "2026-07-12T10:00:02.000Z",
    });
    await subagents.apply("parent-b", "claude", {
      type: "upsert",
      id: "child-1",
      title: "Review",
      status: "running",
      timestamp: "2026-07-12T10:00:03.000Z",
    });

    expect(await subagents.list("parent-a")).toEqual([
      expect.objectContaining({
        id: "child-1",
        parentAgentId: "parent-a",
        provider: "codex",
        title: "Explore",
        cwd: "/workspace/child",
        status: "completed",
        createdAt: "2026-07-12T10:00:00.000Z",
        updatedAt: "2026-07-12T10:00:02.000Z",
      }),
    ]);
    expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toMatchObject([
      {
        seq: 1,
        timestamp: "2026-07-12T10:00:01.000Z",
        item: { type: "assistant_message", text: "Found it." },
      },
    ]);
    expect((await subagents.list("parent-b"))[0]).toMatchObject({
      provider: "claude",
      title: "Review",
    });
    expect(await subagents.deleteParent("parent-a")).toEqual([
      { type: "remove", parentAgentId: "parent-a", subagentId: "child-1" },
    ]);
    expect(await subagents.list("parent-a")).toEqual([]);
    expect(await subagents.list("parent-b")).toHaveLength(1);
  });

  test("limits oversized provider child tool output before storage", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    const output = "x".repeat(70 * 1024);
    const update = await subagents.apply("parent-a", "opencode", {
      type: "timeline",
      id: "child-1",
      item: {
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "print", output },
      },
    });

    expect(update?.type).toBe("timeline");
    const [row] = (await subagents.fetchTimeline("parent-a", "child-1")).rows;
    expect(row?.item).toMatchObject({
      type: "tool_call",
      detail: { type: "shell", output: expect.stringMatching(/^x+…\[truncated \d+\.\d KB\]$/) },
    });
  });

  test("retires the children of rewound tool calls and drops their late events", async () => {
    const timeline = new AgentTimeline();
    const subagents = new ProviderSubagentStore(timeline);
    const parent = { agentId: "parent-a" };
    await timeline.create(parent, {});
    await timeline.append(parent, [
      { item: { type: "user_message", text: "A", messageId: "a" }, turnId: "t1" },
      { item: spawningCall("call-a"), turnId: "t1" },
      { item: { type: "user_message", text: "B", messageId: "b" }, turnId: "t2" },
      { item: spawningCall("call-b"), turnId: "t2" },
    ]);
    const upsert = (id: string, fields: { toolCallId?: string; parentSubagentId?: string }) =>
      subagents.apply("parent-a", "claude", {
        type: "upsert",
        id,
        status: "running",
        timestamp: "2026-07-12T10:00:00.000Z",
        ...fields,
      });
    await upsert("kept", { toolCallId: "call-a" });
    await upsert("rewound", { toolCallId: "call-b" });
    await upsert("grandchild", { parentSubagentId: "rewound" });
    await subagents.apply("parent-a", "claude", {
      type: "timeline",
      id: "rewound",
      item: { type: "assistant_message", text: "Working on B." },
    });

    const intent = await timeline.beginRewind(parent, "b");
    await timeline.recordRewindCut(parent, intent.id, { kind: "at_target" });
    expect(await timeline.completeRewind(parent, intent.id)).toMatchObject({
      kind: "retired",
      retiredChildIds: ["rewound", "grandchild"],
    });
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);

    // The retired child's history stays stored; a late event neither revives nor extends it.
    expect(
      await subagents.apply("parent-a", "claude", {
        type: "timeline",
        id: "rewound",
        item: { type: "assistant_message", text: "Late output." },
      }),
    ).toBeNull();
    expect(await upsert("rewound", { toolCallId: "call-b" })).toBeNull();
    expect(
      await subagents.apply("parent-a", "claude", { type: "remove", id: "rewound" }),
    ).toBeNull();
    expect((await subagents.list("parent-a")).map((subagent) => subagent.id)).toEqual(["kept"]);
    expect(
      (await subagents.fetchTimeline("parent-a", "rewound")).rows.map((row) => row.item),
    ).toEqual([{ type: "assistant_message", text: "Working on B." }]);
  });

  describe("provider history for children the parent already holds", () => {
    const notOwned = () => false;
    const running = (id: string, timestamp: string) => ({
      provider: "claude" as const,
      event: {
        type: "upsert" as const,
        id,
        title: "Explore",
        status: "running" as const,
        timestamp,
      },
    });
    const ended = (id: string, status: "completed" | "failed" | "canceled", timestamp: string) => ({
      provider: "claude" as const,
      event: { type: "upsert" as const, id, status, timestamp },
    });
    const line = (id: string, text: string) => ({
      provider: "claude" as const,
      event: {
        type: "timeline" as const,
        id,
        item: { type: "assistant_message" as const, text },
      },
    });

    async function holdRunningChild(subagents: ProviderSubagentStore): Promise<void> {
      await subagents.applyHistory(
        "parent-a",
        [running("child-1", "2026-12-03T15:04:26.000Z"), line("child-1", "Looking.")],
        { ownedLive: notOwned },
      );
    }

    test("settles a running child that the provider history shows ended, leaving its rows", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);

      const updates = await subagents.applyHistory(
        "parent-a",
        [
          running("child-1", "2026-12-03T15:04:26.000Z"),
          line("child-1", "Looking."),
          ended("child-1", "failed", "2026-12-03T15:11:04.509Z"),
        ],
        { ownedLive: notOwned },
      );

      expect(updates).toEqual([
        {
          type: "upsert",
          subagent: expect.objectContaining({
            id: "child-1",
            title: "Explore",
            status: "failed",
            createdAt: "2026-12-03T15:04:26.000Z",
            updatedAt: "2026-12-03T15:11:04.509Z",
          }),
        },
      ]);
      expect((await subagents.get("parent-a", "child-1"))?.status).toBe("failed");
      expect(await childItems(subagents, "child-1")).toEqual([
        { type: "assistant_message", text: "Looking." },
      ]);
    });

    test("keeps a running child when the provider history has no ending for it", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);

      expect(
        await subagents.applyHistory(
          "parent-a",
          [running("child-1", "2026-12-03T15:20:00.000Z"), line("child-1", "More.")],
          { ownedLive: notOwned },
        ),
      ).toEqual([]);
      expect(await subagents.get("parent-a", "child-1")).toMatchObject({
        status: "running",
        updatedAt: "2026-12-03T15:04:26.000Z",
      });
      expect((await subagents.fetchTimeline("parent-a", "child-1")).rows).toHaveLength(1);
    });

    test("keeps a running child the live runtime owns", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);

      expect(
        await subagents.applyHistory(
          "parent-a",
          [ended("child-1", "failed", "2026-12-03T15:11:04.509Z")],
          { ownedLive: ownsChildOne },
        ),
      ).toEqual([]);
      expect((await subagents.get("parent-a", "child-1"))?.status).toBe("running");
    });

    test("keeps the status of a child that already ended", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);
      await subagents.apply("parent-a", "claude", {
        type: "upsert",
        id: "child-1",
        status: "completed",
        timestamp: "2026-12-03T15:10:00.000Z",
      });

      expect(
        await subagents.applyHistory(
          "parent-a",
          [ended("child-1", "failed", "2026-12-03T15:11:04.509Z")],
          { ownedLive: notOwned },
        ),
      ).toEqual([]);
      expect(
        await subagents.applyHistory("parent-a", [running("child-1", "2026-12-03T15:20:00.000Z")], {
          ownedLive: notOwned,
        }),
      ).toEqual([]);
      expect(await subagents.get("parent-a", "child-1")).toMatchObject({
        status: "completed",
        updatedAt: "2026-12-03T15:10:00.000Z",
      });
    });

    test("keeps a running child whose last reported status in the history is running", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);

      expect(
        await subagents.applyHistory(
          "parent-a",
          [
            ended("child-1", "completed", "2026-12-03T15:05:00.000Z"),
            running("child-1", "2026-12-03T15:06:00.000Z"),
          ],
          { ownedLive: notOwned },
        ),
      ).toEqual([]);
      expect((await subagents.get("parent-a", "child-1"))?.status).toBe("running");
    });

    test("imports a child the parent does not hold as the history describes it", async () => {
      const subagents = new ProviderSubagentStore(new AgentTimeline());
      await holdRunningChild(subagents);

      await subagents.applyHistory(
        "parent-a",
        [
          running("child-2", "2026-12-03T15:30:00.000Z"),
          line("child-2", "Second."),
          ended("child-2", "completed", "2026-12-03T15:31:00.000Z"),
          running("child-3", "2026-12-03T15:32:00.000Z"),
        ],
        { ownedLive: notOwned },
      );

      expect(await childStatuses(subagents)).toEqual([
        ["child-1", "running"],
        ["child-2", "completed"],
        ["child-3", "running"],
      ]);
      expect((await subagents.fetchTimeline("parent-a", "child-2")).rows).toHaveLength(1);
    });
  });

  test("pages provider history on projected item boundaries", async () => {
    const subagents = new ProviderSubagentStore(new AgentTimeline());
    for (let index = 0; index < 101; index += 1) {
      await subagents.apply("parent-a", "opencode", {
        type: "timeline",
        id: "child-1",
        item: { type: "assistant_message", text: String(index) },
      });
    }

    const page = await subagents.fetchTimeline("parent-a", "child-1", {
      direction: "tail",
      limit: 1,
    });
    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]?.seqStart).toBe(1);
    expect(page.rows[0]?.item).toMatchObject({
      text: Array.from({ length: 101 }, (_, i) => String(i)).join(""),
    });
    expect(page.rows.at(-1)?.seq).toBe(101);
    expect(page.hasOlder).toBe(false);
  });
});
