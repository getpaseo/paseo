import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createDaemonTestContext } from "../test-utils/index.js";

// #2220: a timeline page is one WebSocket message, so a few huge entries used to close the socket.
test.each([40, 0])(
  "fetching image-heavy history with limit %i keeps the direct connection usable",
  async (limit) => {
    const ctx = await createDaemonTestContext();
    const cwd = mkdtempSync(path.join(tmpdir(), "oversized-timeline-"));
    try {
      const agent = await ctx.client.createAgent({ provider: "codex", cwd });
      const imageUrl = `data:image/jpeg;base64,${"A".repeat(14 * 1024 * 1024)}`;
      for (let index = 0; index < 5; index += 1) {
        await ctx.daemon.daemon.agentManager.appendTimelineItem(agent.id, {
          type: "tool_call",
          callId: `screenshot-${index}`,
          name: "node_repl.js",
          status: "completed",
          error: null,
          detail: {
            type: "unknown",
            input: { index },
            output: { _meta: { "codex/toolSurface": { screenshot: { url: imageUrl } } } },
          },
        });
      }

      const page = await ctx.client.fetchAgentTimeline(agent.id, { direction: "tail", limit });
      const screenshots = page.entries.filter((entry) => entry.item.type === "tool_call");
      expect(screenshots).toHaveLength(5);
      for (const entry of screenshots) {
        expect(Buffer.byteLength(JSON.stringify(entry.item))).toBeLessThanOrEqual(64 * 1024);
      }

      const next = await ctx.client.fetchAgentTimeline(agent.id, { direction: "tail", limit: 1 });
      expect(next.entries).toHaveLength(1);
    } finally {
      await ctx.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  60_000,
);

test("bounds oversized turns and wire limit: 0 pages and emits live seqStart", async () => {
  const ctx = await createDaemonTestContext();
  const cwd = mkdtempSync(path.join(tmpdir(), "oversized-budget-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    const manager = ctx.daemon.daemon.agentManager;
    const first = await manager.appendTimelineItem(agent.id, {
      type: "user_message",
      text: "earlier",
    });
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "latest" });
    const label = "界".repeat(12_000);
    const calls = 60;
    for (let i = 0; i < calls; i += 1) {
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        name: "shell",
        callId: `call-${i}`,
        status: "completed",
        error: null,
        detail: { type: "plain_text", label },
      });
    }

    // 1. Oversized turn splits cleanly under the unified 512 KiB / 200 row budget
    const options = { limit: 40, wholeTurns: true };
    let page = await ctx.client.fetchAgentTimeline(agent.id, { ...options, direction: "tail" });
    expect(page.hasOlder).toBe(true);
    expect(page.totalCount).toBe(calls + 2);
    const latest = page.endCursor!;
    const anchors: number[] = [];
    for (;;) {
      expect(page.entries.length).toBeGreaterThan(0);
      expect(page.entries.length).toBeLessThanOrEqual(200);
      expect(Buffer.byteLength(JSON.stringify(page.entries), "utf8")).toBeLessThanOrEqual(
        512 * 1024 + 4096,
      );
      anchors.unshift(...page.entries.map((row) => row.seqStart));
      if (!page.hasOlder) break;
      const cursor = page.startCursor!;
      page = await ctx.client.fetchAgentTimeline(agent.id, {
        ...options,
        direction: "before",
        cursor,
      });
      expect(page.endCursor?.seq).toBe(cursor.seq - 1);
      expect(page.startCursor!.seq).toBeLessThan(cursor.seq);
    }
    expect(anchors).toEqual(Array.from({ length: calls + 2 }, (_, index) => first.seq + index));

    // 2. Wire limit: 0 is bounded (never returns all rows when budget is exceeded)
    const zeroLimitPage = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
    });
    expect(zeroLimitPage.hasOlder).toBe(true);
    expect(zeroLimitPage.entries.length).toBeLessThan(calls + 2);

    // 3. Live agent_stream emits canonical seqStart across streamed chunks and updates to older rows
    const liveEvents: Array<{ seq?: number; seqStart?: number; type: string }> = [];
    const unsubscribe = ctx.client.subscribeAgentTimeline(agent.id, (message) => {
      if (message.type === "agent_stream" && message.payload.event.type === "timeline") {
        liveEvents.push({
          seq: message.payload.seq,
          seqStart: message.payload.seqStart,
          type: message.payload.event.item.type,
        });
      }
    });
    await unsubscribe.ready;
    try {
      const chunk1 = await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "Hel",
        messageId: "live-msg-1",
      });
      const chunk2 = await manager.appendTimelineItem(agent.id, {
        type: "assistant_message",
        text: "lo",
        messageId: "live-msg-1",
      });
      // Update an older tool call whose anchor is call-0 (first.seq + 2)
      const toolUpdate = await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        name: "shell",
        callId: "call-0",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "updated" },
      });

      await expect.poll(() => liveEvents.length, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);

      expect(liveEvents.slice(0, 3)).toEqual([
        { seq: chunk1.seq, seqStart: chunk1.seq, type: "assistant_message" },
        { seq: chunk2.seq, seqStart: chunk1.seq, type: "assistant_message" },
        { seq: toolUpdate.seq, seqStart: first.seq + 2, type: "tool_call" },
      ]);
    } finally {
      unsubscribe();
    }

    // 4. Forward after catch-up from `latest` includes both the merged assistant row and updated tool
    const update = await ctx.client.fetchAgentTimeline(agent.id, {
      direction: "after",
      cursor: latest,
      limit: 40,
    });
    expect(update.entries.map((row) => row.seqStart)).toEqual([first.seq + 2, latest.seq + 1]);
    expect(update.hasNewer).toBe(false);
  } finally {
    await ctx.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);
