import { describe, test, expect, beforeEach, afterEach } from "vitest";

import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import type { SessionOutboundMessage } from "../messages.js";

function tmpCwd(): string {
  return createTempDirSync("daemon-e2e-");
}

describe("daemon E2E - persistence", () => {
  let ctx: DaemonTestContext;
  let messages: SessionOutboundMessage[] = [];
  let unsubscribe: (() => void) | null = null;
  let cleaned = false;

  beforeEach(async () => {
    cleaned = false;
    ctx = await createDaemonTestContext();
    messages = [];
    unsubscribe = ctx.client.subscribeRawMessages((message) => {
      messages.push(message);
    });
  });

  afterEach(async () => {
    unsubscribe?.();
    if (!cleaned) {
      await ctx.cleanup();
    }
  }, 60_000);

  test("persists and resumes Codex agent with conversation context", async () => {
    const cwd = tmpCwd();
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Persistence Test Agent",
      modeId: "full-access",
    });

    messages.length = 0;
    await ctx.client.sendMessage(agent.id, "Say 'state saved' and nothing else");
    const afterMessage = await ctx.client.waitForFinish(agent.id, 5_000);
    expect(afterMessage.status).toBe("idle");
    expect(afterMessage.final?.persistence).toBeTruthy();
    expect(afterMessage.final?.persistence?.provider).toBe("codex");
    expect(afterMessage.final?.persistence?.sessionId).toBeTruthy();
    expect(
      (afterMessage.final?.persistence?.metadata as { conversationId?: string } | undefined)
        ?.conversationId,
    ).toBeTruthy();

    const handle = afterMessage.final!.persistence!;

    await ctx.client.deleteAgent(agent.id);

    const resumed = await ctx.client.resumeAgent(handle);
    expect(resumed.provider).toBe("codex");
    expect(resumed.cwd).toBe(cwd);
    await ctx.client.subscribeAgentTimeline(resumed.id, () => {}).ready;

    messages.length = 0;
    await ctx.client.sendMessage(resumed.id, "What did I ask you to say earlier?");
    const afterResume = await ctx.client.waitForFinish(resumed.id, 5_000);
    expect(afterResume.status).toBe("idle");

    const assistantText = extractAssistantText(messages, resumed.id);
    expect(assistantText.toLowerCase()).toContain("state saved");

    await ctx.client.deleteAgent(resumed.id);
  }, 30_000);

  test("timeline survives daemon restart", async () => {
    const cwd = tmpCwd();
    const paseoHomeRoot = createTempDirSync("paseo-home-root-");
    const workDir = createTempDirSync("paseo-home-work-");
    try {
      // Start daemon with a stable on-disk home so "restart" can observe persisted timeline.
      await ctx.cleanup();
      ctx = await createDaemonTestContext({ paseoHomeRoot, workDir, cleanup: false });
      unsubscribe?.();
      messages = [];
      unsubscribe = ctx.client.subscribeRawMessages((message) => {
        messages.push(message);
      });

      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd,
        title: "Restart Timeline Test Agent",
        modeId: "full-access",
      });
      const agentId = agent.id;

      messages.length = 0;
      await ctx.client.sendMessage(agentId, "Say 'timeline test' and nothing else");
      const afterMessage = await ctx.client.waitForFinish(agentId, 5_000);
      expect(afterMessage.status).toBe("idle");
      expect(afterMessage.final?.persistence).toBeTruthy();

      await ctx.cleanup();
      ctx = await createDaemonTestContext({ paseoHomeRoot, workDir, cleanup: false });
      unsubscribe?.();
      messages = [];
      unsubscribe = ctx.client.subscribeRawMessages((message) => {
        messages.push(message);
      });

      const timeline = await ctx.client.fetchAgentTimeline(agentId, {
        direction: "tail",
        limit: 0,
      });
      const timelineItems = timeline.entries.map((entry) => entry.item);
      expect(timelineItems.length).toBeGreaterThan(0);
      const assistantMessages = timelineItems.filter(
        (item): item is Extract<(typeof timelineItems)[number], { type: "assistant_message" }> =>
          item.type === "assistant_message",
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
      expect(assistantMessages.map((item) => item.text).join("")).toBe("timeline test");
    } finally {
      await ctx.cleanup();
      cleaned = true;
    }
  }, 30_000);

  test("last usage survives daemon restart and reopening the agent", async () => {
    const cwd = tmpCwd();
    const paseoHomeRoot = createTempDirSync("paseo-home-root-");
    const workDir = createTempDirSync("paseo-home-work-");
    try {
      await ctx.cleanup();
      ctx = await createDaemonTestContext({ paseoHomeRoot, workDir, cleanup: false });

      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd,
        title: "Restart Usage Test Agent",
        modeId: "full-access",
      });
      await ctx.client.sendMessage(agent.id, "Say 'usage test' and nothing else");
      const finished = await ctx.client.waitForFinish(agent.id, 5_000);
      const usage = finished.final?.lastUsage;
      expect(usage).toEqual({ inputTokens: 1, outputTokens: 1 });

      await ctx.cleanup();
      ctx = await createDaemonTestContext({ paseoHomeRoot, workDir, cleanup: false });

      const stored = await ctx.client.fetchAgent({ agentId: agent.id });
      expect(stored?.agent.status).toBe("closed");
      expect(stored?.agent.lastUsage).toEqual(usage);

      await ctx.client.refreshAgent(agent.id);
      const reopened = await ctx.client.fetchAgent({ agentId: agent.id });
      expect(reopened?.agent.status).toBe("idle");
      expect(reopened?.agent.lastUsage).toEqual(usage);
    } finally {
      await ctx.cleanup();
      cleaned = true;
    }
  }, 30_000);
});

function extractAssistantText(queue: SessionOutboundMessage[], agentId: string): string {
  const parts: string[] = [];
  for (const m of queue) {
    if (m.type !== "agent_stream") continue;
    if (m.payload.agentId !== agentId) continue;
    if (m.payload.event.type !== "timeline") continue;
    const item = m.payload.event.item;
    if (item.type === "assistant_message") {
      parts.push(item.text);
    }
  }
  return parts.join("");
}
