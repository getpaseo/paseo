import { randomUUID } from "node:crypto";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createIdleRuntimeCleanup } from "../agent/idle-runtime-cleanup/index.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { fetchTimelineItems, userMessageIdForToken } from "./test-utils/rewind-helpers.js";

const REWIND_CAPABILITIES = {
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: true,
};

describe("daemon E2E - rewind after idle runtime collection", () => {
  let daemon: TestPaseoDaemon;
  let client: DaemonClient;

  beforeAll(async () => {
    // The fake provider echoes each prompt back as its own user_message, as real
    // providers do, so the submitted prompt gains a provider message id for rewind.
    let activeSession: { emit: (event: unknown) => void } | undefined;
    daemon = await createTestPaseoDaemon({
      agentClients: {
        claude: createTestAgentClient("claude", {
          capabilities: REWIND_CAPABILITIES,
          onSession: (session) => {
            activeSession = session;
          },
          onStartTurn: (prompt) => {
            const text = typeof prompt === "string" ? prompt : "";
            const clientMessageId = text.startsWith("A.") ? "qa-A" : "qa-B";
            activeSession?.emit({
              type: "timeline",
              provider: "claude",
              item: {
                type: "user_message",
                text,
                messageId: `provider-${clientMessageId}`,
                clientMessageId,
              },
            });
          },
        }),
      },
      logger: pino({ level: "silent" }),
    });
    client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.1.70" });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
  }, 30_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
  });

  /** The daemon's own idle sweep with the idle clock advanced past the collection hour. */
  async function collectIdleRuntime(): Promise<void> {
    const cleanup = createIdleRuntimeCleanup({
      enabled: true,
      runtimes: () => daemon.daemon.agentManager.getRuntimeCleanupCandidates(),
      logger: pino({ level: "silent" }),
      now: () => Date.now() + 61 * 60_000,
      schedule: () => () => {},
    });
    const swept = await cleanup.sweep();
    await cleanup.close();
    expect(swept.failures).toEqual([]);
  }

  test("rewinds an idle-collected agent over the wire and history reads stay asleep", async () => {
    const cwd = await createTempDir("paseo-rewind-idle-qa-", { cleanup: "manual" });
    const agent = await client.createAgent({ cwd, title: "rewind-idle-qa", provider: "claude" });
    try {
      await client.sendMessage(agent.id, "A. Respond with exactly: A_DONE", {
        messageId: "qa-A",
      });
      const first = await client.waitForFinish(agent.id, 30_000);
      expect(first.status).toBe("idle");
      await client.sendMessage(agent.id, "B. Respond with exactly: B_DONE", {
        messageId: "qa-B",
      });
      const second = await client.waitForFinish(agent.id, 30_000);
      expect(second.status).toBe("idle");

      const before = await fetchTimelineItems(client, agent.id);
      const messageIdB = userMessageIdForToken(before, "B. Respond with exactly");

      await collectIdleRuntime();
      expect(daemon.daemon.agentManager.getAgent(agent.id)).toBeNull();

      // Reading the stored history alone does not wake the runtime.
      expect(await fetchTimelineItems(client, agent.id)).toEqual(before);
      expect(daemon.daemon.agentManager.getAgent(agent.id)).toBeNull();

      const rewind = await client.rewindAgent(agent.id, messageIdB, "conversation");
      expect(rewind.ok).toBe(true);

      const after = await fetchTimelineItems(client, agent.id);
      expect(after.filter((item) => item.type === "user_message").map((item) => item.text)).toEqual(
        ["A. Respond with exactly: A_DONE"],
      );
      expect(daemon.daemon.agentManager.getAgent(agent.id)).not.toBeNull();
    } finally {
      await removeTempDir(cwd);
    }
  }, 120_000);

  test("rewinding an agent that does not exist reports Unknown agent over the wire", async () => {
    const missing = randomUUID();
    await expect(client.rewindAgent(missing, "message-1", "conversation")).rejects.toThrow(
      `Unknown agent '${missing}'`,
    );
  }, 30_000);
});
