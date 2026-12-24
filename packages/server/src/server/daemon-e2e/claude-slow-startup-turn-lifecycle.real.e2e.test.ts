import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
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
  const gateFile = path.join(dir, "boot-gate.txt");
  const enteredFile = path.join(dir, "boot-entered.txt");
  const wrapperPath = path.join(dir, "slow-claude.sh");
  let barrierEpoch = 0;
  writeFileSync(gateFile, "open\n", "utf8");
  writeFileSync(enteredFile, "0\n", "utf8");
  writeFileSync(
    wrapperPath,
    [
      "#!/bin/sh",
      'case "$*" in',
      "  *stream-json*)",
      `    gate=$(cat "${gateFile}" 2>/dev/null || echo open)`,
      '    if [ "$gate" != "open" ]; then',
      `      printf '%s\\n' "$gate" > "${enteredFile}"`,
      "      i=0",
      `      while [ "$(cat "${gateFile}" 2>/dev/null || echo open)" = "$gate" ] && [ "$i" -lt 600 ]; do`,
      "        sleep 0.05",
      "        i=$((i + 1))",
      "      done",
      "    fi",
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
    armBootBarrier() {
      barrierEpoch += 1;
      writeFileSync(gateFile, `hold-${barrierEpoch}\n`, "utf8");
    },
    async waitForBootEntered(timeoutMs = 30_000) {
      const expected = `hold-${barrierEpoch}`;
      const deadline = Date.now() + timeoutMs;
      while (readFileSync(enteredFile, "utf8").trim() !== expected) {
        if (Date.now() > deadline) {
          throw new Error("Timed out waiting for slow Claude wrapper to enter startup");
        }
        await sleep(25);
      }
    },
    releaseBoot() {
      writeFileSync(gateFile, "open\n", "utf8");
    },
    disarmBootBarrier() {
      writeFileSync(gateFile, "open\n", "utf8");
    },
    cleanup() {
      writeFileSync(gateFile, "open\n", "utf8");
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

function timelineErrors(items: TimelineItem[]): string[] {
  return items.flatMap((item) => (item.type === "error" ? [item.message] : []));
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

      harness.armBootBarrier();
      const firstSend = client.sendAgentMessage(agentId, "Reply with exactly: ALPHA_Q");
      await harness.waitForBootEntered();
      const secondSend = client.sendAgentMessage(agentId, "Reply with exactly: BETA_Q", {
        activeTurnBehavior: "queue",
      });
      harness.releaseBoot();
      await Promise.all([firstSend, secondSend]);

      await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_Q") && hasAssistantText(rows, "BETA_Q"),
        180_000,
        "both ALPHA_Q and BETA_Q answered",
      );
      const finish = await client.waitForFinish(agentId, 120_000);
      expect(finish.status, finish.error).toBe("idle");
      const finalItems = await timelineItems(client, agentId);
      expect(hasAssistantText(finalItems, "ALPHA_Q")).toBe(true);
      expect(hasAssistantText(finalItems, "BETA_Q")).toBe(true);
      expect(timelineErrors(finalItems)).toEqual([]);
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

      harness.armBootBarrier();
      let firstSettled = false;
      const firstSend = client
        .sendAgentMessage(agentId, "Reply with exactly: ALPHA_STEER")
        .then((res) => {
          firstSettled = true;
          return res;
        });

      await harness.waitForBootEntered();
      // Before the fix, firstSend already resolved while Claude was still booting.
      expect(firstSettled).toBe(false);

      const secondSend = client.sendAgentMessage(agentId, "Reply with exactly: BETA_STEER", {
        activeTurnBehavior: "steer",
      });
      await sleep(300);
      expect(firstSettled).toBe(false);

      harness.releaseBoot();
      await Promise.all([firstSend, secondSend]);
      expect(firstSettled).toBe(true);

      await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_STEER") && hasAssistantText(rows, "BETA_STEER"),
        180_000,
        "both ALPHA_STEER and BETA_STEER answered",
      );
      const finish = await client.waitForFinish(agentId, 120_000);
      expect(finish.status, finish.error).toBe("idle");
      const finalItems = await timelineItems(client, agentId);
      expect(hasAssistantText(finalItems, "ALPHA_STEER")).toBe(true);
      expect(hasAssistantText(finalItems, "BETA_STEER")).toBe(true);
      expect(timelineErrors(finalItems)).toEqual([]);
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

      harness.armBootBarrier();
      const firstSend = client.sendAgentMessage(agentId, "Reply with exactly: ALPHA_AGENT_COMPACT");
      await harness.waitForBootEntered();
      const secondSend = client.sendAgentMessage(agentId, "/compact", {
        sourceAgentId: sender.id,
        activeTurnBehavior: "steer",
      });
      harness.releaseBoot();
      await Promise.all([firstSend, secondSend]);

      await waitForTimeline(
        client,
        agentId,
        (rows) => hasAssistantText(rows, "ALPHA_AGENT_COMPACT") && hasCompletedCompaction(rows),
        240_000,
        "ALPHA_AGENT_COMPACT answered and /compact completed",
      );
      const finish = await client.waitForFinish(agentId, 120_000);
      expect(finish.status, finish.error).toBe("idle");
      const finalItems = await timelineItems(client, agentId);
      expect(hasAssistantText(finalItems, "ALPHA_AGENT_COMPACT")).toBe(true);
      expect(hasCompletedCompaction(finalItems)).toBe(true);
      expect(timelineErrors(finalItems)).toEqual([]);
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

      harness.armBootBarrier();
      const firstResult = client
        .sendAgentMessage(
          agentId,
          "Remember the secret token STOP_SECRET_9876 and reply: STOP_SECRET_9876",
        )
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({
            ok: false as const,
            error: error instanceof Error ? error.message : String(error),
          }),
        );

      await harness.waitForBootEntered();
      // Cancel while the boot barrier is still held — Stop must settle without waiting for release.
      const stopStartedAt = Date.now();
      await client.cancelAgent(agentId);
      const stopElapsedMs = Date.now() - stopStartedAt;
      expect(stopElapsedMs).toBeLessThan(2_500);

      const outcome = await firstResult;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toMatch(
          /run was canceled before its turn started; its prompt was not delivered/i,
        );
      }

      // Release boot and confirm the next message succeeds cleanly and Claude never saw STOP_SECRET_9876.
      harness.disarmBootBarrier();
      await client.sendAgentMessage(
        agentId,
        "Did I send you a secret token in this chat? Reply ONLY YES or NO.",
      );
      const finish = await client.waitForFinish(agentId, 120_000);
      expect(finish.status, finish.error).toBe("idle");
      const finalItems = await timelineItems(client, agentId);
      expect(hasAssistantText(finalItems, "STOP_SECRET_9876")).toBe(false);
      expect(hasAssistantText(finalItems, "NO")).toBe(true);
      expect(timelineErrors(finalItems)).toEqual([]);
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

      harness.armBootBarrier();
      const firstResult = client
        .sendAgentMessage(agentId, "Reply with exactly: SHOULD_NOT_ACCEPT_14636")
        .then(
          () => ({ ok: true as const }),
          (error: unknown) => ({
            ok: false as const,
            error: error instanceof Error ? error.message : String(error),
          }),
        );

      await harness.waitForBootEntered();
      // Direct send with omitted activeTurnBehavior defaults to interrupt; after the 2s rescue
      // window it cancels the starting first prompt cleanly and starts the replacement once boot releases.
      const secondSend = client.sendAgentMessage(agentId, "Reply with exactly: SECOND_TURN_OK");
      const firstOutcome = await firstResult;
      expect(firstOutcome.ok).toBe(false);
      if (!firstOutcome.ok) {
        expect(firstOutcome.error).toMatch(
          /run was canceled before its turn started; its prompt was not delivered/i,
        );
      }

      harness.disarmBootBarrier();
      await secondSend;
      const secondFinish = await client.waitForFinish(agentId, 120_000);
      expect(secondFinish.status, secondFinish.error).toBe("idle");

      const finalItems = await timelineItems(client, agentId);
      expect(hasAssistantText(finalItems, "SECOND_TURN_OK")).toBe(true);
      expect(hasAssistantText(finalItems, "SHOULD_NOT_ACCEPT_14636")).toBe(false);
      expect(timelineErrors(finalItems)).toEqual([]);
    } finally {
      await client.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      harness.cleanup();
    }
  }, 300_000);
});
