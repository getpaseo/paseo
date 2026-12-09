import pino from "pino";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  canRunRealProvider,
  createRealProviderClients,
  getRealProviderConfig,
} from "./real-provider-test-config.js";
import {
  closeRewindSession,
  fetchTimelineItems,
  tmpRewindCwd,
  userMessageIdForToken,
} from "./test-utils/rewind-helpers.js";

const TURN_TIMEOUT_MS = 180_000;

describe("daemon E2E (real claude) - second rewind", () => {
  let client: DaemonClient;
  let daemon: TestPaseoDaemon;

  beforeAll(async () => {
    expect(await canRunRealProvider("claude")).toBe(true);
    const logger = pino({ level: "silent" });
    daemon = await createTestPaseoDaemon({
      agentClients: createRealProviderClients(["claude"], logger),
      logger,
    });
    client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.1.70",
    });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
  }, 30_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
  });

  test("rewinds to a message the first rewind's fork copied", async () => {
    const cwd = tmpRewindCwd("daemon-real-claude-rewind-twice-");
    const agent = await client.createAgent({
      cwd,
      title: "rewind twice",
      ...getRealProviderConfig("claude"),
    });
    try {
      for (const token of ["TWICE_A", "TWICE_B", "TWICE_C"]) {
        await client.sendMessage(agent.id, `${token}. Reply exactly: ${token}_DONE`);
        const finish = await client.waitForFinish(agent.id, TURN_TIMEOUT_MS);
        expect(finish.status).toBe("idle");
      }
      const timeline = await fetchTimelineItems(client, agent.id);
      await client.rewindAgent(
        agent.id,
        userMessageIdForToken(timeline, "TWICE_C"),
        "conversation",
      );
      const afterFirst = await fetchTimelineItems(client, agent.id);
      await client.rewindAgent(
        agent.id,
        userMessageIdForToken(afterFirst, "TWICE_B"),
        "conversation",
      );
      const afterSecond = await fetchTimelineItems(client, agent.id);
      expect(
        afterSecond.filter((item) => item.type === "user_message").map((item) => item.text),
      ).toEqual(["TWICE_A. Reply exactly: TWICE_A_DONE"]);
    } finally {
      closeRewindSession({ agentId: agent.id, cwd });
    }
  }, 600_000);
});
