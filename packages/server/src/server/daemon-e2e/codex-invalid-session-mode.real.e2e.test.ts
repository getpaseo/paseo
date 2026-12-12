import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import {
  canRunRealProvider,
  createRealProviderClient,
  getRealProviderConfig,
} from "./real-provider-test-config.js";

test("a real Codex agent still receives a message sent after one with an invalid session mode", async (context) => {
  if (!(await canRunRealProvider("codex"))) {
    context.skip();
    return;
  }
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-invalid-mode-"));
  const logger = pino({ level: "silent" });
  const daemon = await createTestPaseoDaemon({
    agentClients: { codex: createRealProviderClient("codex", logger) },
    logger,
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  try {
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const config = getRealProviderConfig("codex");
    const agent = await client.createAgent({ cwd, ...config });
    const sender = await client.createAgent({ cwd, ...config });
    await client.sendAgentMessage(agent.id, "Reply exactly: READY");
    await client.waitForFinish(agent.id, 90_000);

    await client.sendAgentMessage(agent.id, "Reply exactly: BAD", {
      sessionMode: "code",
      sourceAgentId: sender.id,
    });
    await client.sendAgentMessage(agent.id, "Reply exactly: GOOD", {
      sourceAgentId: sender.id,
    });

    await expect
      .poll(
        async () => {
          const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
          return JSON.stringify(timeline.entries.map((entry) => entry.item));
        },
        { timeout: 90_000, interval: 2_000 },
      )
      .toContain("Reply exactly: GOOD");
    const timeline = await client.fetchAgentTimeline(agent.id, { limit: 100 });
    expect(JSON.stringify(timeline.entries.map((entry) => entry.item))).not.toContain(
      "Reply exactly: BAD",
    );
  } finally {
    await client.close();
    await daemon.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 240_000);
