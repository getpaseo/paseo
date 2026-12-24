import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import pino from "pino";

import { findExecutable } from "../../executable-resolution/executable-resolution.js";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { getRealProviderConfig } from "./real-provider-test-config.js";

type TimelineItem = Awaited<
  ReturnType<DaemonClient["fetchAgentTimeline"]>
>["entries"][number]["item"];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSlowClaudeHarness(realClaudePath: string) {
  const dir = createTempDirSync("daemon-real-claude-slow-start-", { cleanup: "manual" });
  const delayFile = path.join(dir, "delay.txt");
  const wrapperPath = path.join(dir, "slow-claude.sh");
  writeFileSync(delayFile, "0\n", "utf8");
  writeFileSync(
    wrapperPath,
    [
      "#!/bin/sh",
      'case "$*" in',
      "  *stream-json*)",
      `    delay=$(cat "${delayFile}" 2>/dev/null || echo 0)`,
      '    if [ -n "$delay" ] && [ "$delay" != "0" ]; then sleep "$delay"; fi',
      "    ;;",
      "esac",
      `exec "${realClaudePath}" "$@"`,
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(wrapperPath, 0o755);
  return {
    dir,
    wrapperPath,
    setDelaySeconds(seconds: number) {
      writeFileSync(delayFile, `${seconds}\n`, "utf8");
    },
    cleanup() {
      removeTempDirSync(dir);
    },
  };
}

async function timelineItems(client: DaemonClient, agentId: string): Promise<TimelineItem[]> {
  const timeline = await client.fetchAgentTimeline(agentId, {
    direction: "tail",
    limit: 200,
  });
  return timeline.entries.map((entry) => entry.item);
}

function hasAssistantText(items: TimelineItem[], text: string): boolean {
  return items.some((item) => item.type === "assistant_message" && item.text.includes(text));
}

function hasCompletedCompaction(items: TimelineItem[]): boolean {
  return items.some((item) => item.type === "compaction" && item.status === "completed");
}

function hasErrorText(items: TimelineItem[], pattern: RegExp): boolean {
  return items.some((item) => item.type === "error" && pattern.test(item.message));
}

async function waitForTimeline(
  client: DaemonClient,
  agentId: string,
  check: (items: TimelineItem[]) => boolean,
  timeoutMs: number,
  label: string,
): Promise<TimelineItem[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const items = await timelineItems(client, agentId);
    if (check(items)) return items;
    if (Date.now() > deadline) {
      throw new Error(`Timed out: ${label}: ${JSON.stringify(items.slice(-8)).slice(0, 2000)}`);
    }
    await sleep(150);
  }
}

async function createWarmClosedAgent(
  client: DaemonClient,
  daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>>,
  cwd: string,
  title: string,
): Promise<string> {
  const agent = await client.createAgent({
    cwd,
    title,
    ...getRealProviderConfig("claude"),
  });
  await client.sendAgentMessage(agent.id, "Reply with exactly: WARM_OK");
  const warmFinish = await client.waitForFinish(agent.id, 120_000);
  expect(warmFinish.status, warmFinish.error).toBe("idle");
  await daemon.daemon.agentManager.closeAgent(agent.id);
  return agent.id;
}

describe("daemon E2E (real claude) - slow startup turn lifecycle (#14636)", () => {
  let realClaudePath: string | null = null;

  beforeAll(async () => {
    realClaudePath = await findExecutable("claude");
  });

  beforeEach((context) => {
    if (!realClaudePath) context.skip();
  });

  test("slow startup + second message with queue delivers both messages", async () => {
    const logger = pino({ level: "silent" });
    const harness = createSlowClaudeHarness(realClaudePath!);
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [harness.wrapperPath] } },
        }),
      },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agentId = await createWarmClosedAgent(client, daemon, harness.dir, "slow-queue");

      harness.setDelaySeconds(6);
      const firstSend = client.sendAgentMessage(agentId, "Reply with exactly: ALPHA_Q");
      await sleep(1_500);
      await client.sendAgentMessage(agentId, "Reply with exactly: BETA_Q", {
        activeTurnBehavior: "queue",
      });
      await firstSend;

      const items = await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_Q") && hasAssistantText(rows, "BETA_Q"),
        180_000,
        "both ALPHA_Q and BETA_Q answered",
      );
      await client.waitForFinish(agentId, 120_000);
      expect(hasErrorText(items, /prompt_check/i)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 300_000);

  test("slow startup + plain follow-up with steer waits through startup and delivers both", async () => {
    const logger = pino({ level: "silent" });
    const harness = createSlowClaudeHarness(realClaudePath!);
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [harness.wrapperPath] } },
        }),
      },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agentId = await createWarmClosedAgent(client, daemon, harness.dir, "slow-steer-plain");

      harness.setDelaySeconds(6);
      let firstSettledAt: number | null = null;
      const startedAt = Date.now();
      const firstSend = client
        .sendAgentMessage(agentId, "Reply with exactly: ALPHA_STEER")
        .then((res) => {
          firstSettledAt = Date.now() - startedAt;
          return res;
        });

      await sleep(1_500);
      // Before the fix, firstSend already resolved in ~10ms while Claude was still sleeping.
      expect(firstSettledAt).toBeNull();

      const secondSend = client.sendAgentMessage(agentId, "Reply with exactly: BETA_STEER", {
        activeTurnBehavior: "steer",
      });
      await Promise.all([firstSend, secondSend]);
      expect(firstSettledAt).not.toBeNull();
      expect(firstSettledAt!).toBeGreaterThanOrEqual(5_000);

      const items = await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_STEER") && hasAssistantText(rows, "BETA_STEER"),
        180_000,
        "both ALPHA_STEER and BETA_STEER answered",
      );
      await client.waitForFinish(agentId, 120_000);
      expect(hasErrorText(items, /prompt_check/i)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 300_000);

  test("slow startup + /compact with agent steer waits through startup and queues behind first turn", async () => {
    const logger = pino({ level: "silent" });
    const harness = createSlowClaudeHarness(realClaudePath!);
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [harness.wrapperPath] } },
        }),
      },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agentId = await createWarmClosedAgent(
        client,
        daemon,
        harness.dir,
        "slow-agent-steer-compact",
      );
      const sender = await client.createAgent({
        cwd: harness.dir,
        title: "sender-agent",
        ...getRealProviderConfig("claude"),
      });

      harness.setDelaySeconds(6);
      const firstSend = client.sendAgentMessage(agentId, "Reply with exactly: ALPHA_AGENT_COMPACT");
      await sleep(1_500);
      await client.sendAgentMessage(agentId, "/compact", {
        sourceAgentId: sender.id,
        activeTurnBehavior: "steer",
      });
      await firstSend;

      const items = await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_AGENT_COMPACT") && hasCompletedCompaction(rows),
        240_000,
        "ALPHA_AGENT_COMPACT answered and /compact completed",
      );
      await client.waitForFinish(agentId, 120_000);
      expect(hasErrorText(items, /prompt_check/i)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 360_000);

  test("slow startup + explicit Stop during boot cancels immediately without sending first prompt", async () => {
    const logger = pino({ level: "silent" });
    const harness = createSlowClaudeHarness(realClaudePath!);
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [harness.wrapperPath] } },
        }),
      },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agentId = await createWarmClosedAgent(client, daemon, harness.dir, "slow-stop-boot");

      harness.setDelaySeconds(8);
      const firstSend = client.sendAgentMessage(
        agentId,
        "Remember the secret token STOP_SECRET_9876 and reply: STOP_SECRET_9876",
      );
      // Capture rejection immediately so Vitest does not flag an unhandled rejection.
      const firstResult = firstSend.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error: String(error) }),
      );

      await sleep(1_500);
      const stopStartedAt = Date.now();
      await client.cancelAgent(agentId);
      const stopElapsedMs = Date.now() - stopStartedAt;
      expect(stopElapsedMs).toBeLessThan(2_500);

      const outcome = await firstResult;
      expect(outcome.ok).toBe(false);

      // Next message succeeds cleanly and Claude never received STOP_SECRET_9876.
      harness.setDelaySeconds(0);
      await client.sendAgentMessage(
        agentId,
        "Did I send you a secret token in this chat? Reply ONLY YES or NO.",
      );
      const finish = await client.waitForFinish(agentId, 120_000);
      expect(finish.status, finish.error).toBe("idle");
      const items = await timelineItems(client, agentId);
      expect(hasAssistantText(items, "STOP_SECRET_9876")).toBe(false);
      expect(hasAssistantText(items, "NO")).toBe(true);
      expect(hasErrorText(items, /prompt_check/i)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 300_000);

  test("slow startup + interrupting send rejects first sender cleanly and completes second turn with no prompt_check error", async () => {
    const logger = pino({ level: "silent" });
    const harness = createSlowClaudeHarness(realClaudePath!);
    const daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: new ClaudeAgentClient({
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [harness.wrapperPath] } },
        }),
      },
      logger,
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agentId = await createWarmClosedAgent(client, daemon, harness.dir, "slow-interrupt");

      harness.setDelaySeconds(8);
      const firstResult = client
        .sendAgentMessage(agentId, "Reply with exactly: SHOULD_NOT_ACCEPT_14636")
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error: String(error) }),
        );

      await sleep(1_500);
      // Direct send with omitted activeTurnBehavior defaults to interrupt; after 2s rescue window
      // it cancels the starting first prompt cleanly and runs the replacement.
      await client.sendAgentMessage(agentId, "Reply with exactly: SECOND_TURN_OK");
      const secondFinish = await client.waitForFinish(agentId, 120_000);
      expect(secondFinish.status, secondFinish.error).toBe("idle");

      const firstOutcome = await firstResult;
      expect(firstOutcome.ok).toBe(false);

      const items = await timelineItems(client, agentId);
      expect(hasAssistantText(items, "SECOND_TURN_OK")).toBe(true);
      expect(hasAssistantText(items, "SHOULD_NOT_ACCEPT_14636")).toBe(false);
      expect(hasErrorText(items, /prompt_check/i)).toBe(false);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 300_000);
});
