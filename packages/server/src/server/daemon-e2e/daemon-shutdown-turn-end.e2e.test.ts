import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

test("a client watching a running turn is told the turn ended when the daemon stops", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-shutdown-turn-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const daemon = await createTestPaseoDaemon({
    logger: pino({ level: "silent" }),
    pluginsEnabled: false,
    mcpEnabled: false,
    providerOverrides: {
      "acp-hang": {
        extends: "acp",
        label: "ACP Hang",
        command: [process.execPath, path.resolve(import.meta.dirname, "acp-hang-fixture.cjs")],
      },
    },
  });
  let daemonClosed = false;
  cleanups.push(async () => {
    if (!daemonClosed) await daemon.close();
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => client.close());
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const agent = await client.createAgent({ provider: "acp-hang", cwd: root });
  const streamEventTypes: string[] = [];
  const unsubscribe = client.subscribeAgentTimeline(agent.id, (message) => {
    if (message.type === "agent_stream") streamEventTypes.push(message.payload.event.type);
  });
  cleanups.push(async () => unsubscribe());

  await client.sendMessage(agent.id, "work");
  await expect.poll(() => streamEventTypes).toContain("turn_started");
  streamEventTypes.length = 0;
  await daemon.close();
  daemonClosed = true;

  expect(streamEventTypes).toContain("turn_canceled");
}, 60_000);
