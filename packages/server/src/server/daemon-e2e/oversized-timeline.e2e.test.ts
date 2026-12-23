import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { createDaemonTestContext } from "../test-utils/index.js";

test("opens a large turn and reaches the preceding prompt over the same connection", async () => {
  const ctx = await createDaemonTestContext();
  const cwd = mkdtempSync(path.join(tmpdir(), "long-turn-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    const manager = ctx.daemon.daemon.agentManager;
    const first = await manager.appendTimelineItem(agent.id, {
      type: "user_message",
      text: "earlier",
    });
    await manager.appendTimelineItem(agent.id, { type: "user_message", text: "latest" });
    const label = "界".repeat(20_000);
    const calls = 1800;
    for (let i = 0; i < calls; i++) {
      await manager.appendTimelineItem(agent.id, {
        type: "tool_call",
        name: "shell",
        callId: String(i),
        status: "completed",
        error: null,
        detail: { type: "plain_text", label },
      });
    }
    const options = { limit: 40, wholeTurns: true };
    let page = await ctx.client.fetchAgentTimeline(agent.id, { ...options, direction: "tail" });
    expect(page.hasOlder).toBe(true);
    const latest = page.endCursor!;
    const anchors: number[] = [];
    for (;;) {
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(8 * 1024 * 1024);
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
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "done" });
    const update = await ctx.client.fetchAgentTimeline(agent.id, {
      ...options,
      direction: "after",
      cursor: latest,
    });
    expect(update.entries.map((row) => row.item.type)).toEqual(["assistant_message"]);
  } finally {
    await ctx.cleanup();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);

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
