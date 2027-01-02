import path from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { withHomeAgentStorage } from "../test-utils/agent-storage.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

test("a client watching a running turn is told the turn ended when the daemon stops", async () => {
  const root = await createTempDir("paseo-shutdown-turn-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(root));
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
  const streamEvents: Array<{ type: string; turnId?: string }> = [];
  const unsubscribe = client.subscribeAgentTimeline(agent.id, (message) => {
    if (message.type === "agent_stream") {
      const event = message.payload.event;
      streamEvents.push({
        type: event.type,
        turnId: "turnId" in event && typeof event.turnId === "string" ? event.turnId : undefined,
      });
    }
  });
  cleanups.push(async () => unsubscribe());

  await client.sendMessage(agent.id, "work");
  await expect
    .poll(() => streamEvents.map((event) => event.type), { timeout: 10_000 })
    .toContain("turn_started");
  const startedTurnId = streamEvents.find((event) => event.type === "turn_started")?.turnId;
  streamEvents.length = 0;
  await daemon.close();
  daemonClosed = true;

  const canceled = streamEvents.filter((event) => event.type === "turn_canceled");
  expect(canceled).toHaveLength(1);
  expect(canceled[0]?.turnId).toBe(startedTurnId);
}, 60_000);

test("a running turn interrupted by daemon shutdown keeps its startup resume intent", async () => {
  const root = await createTempDir("paseo-shutdown-resume-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(root));
  const daemon = await createTestPaseoDaemon({
    logger: pino({ level: "silent" }),
    pluginsEnabled: false,
    mcpEnabled: false,
    paseoHomeRoot: root,
    workDir: root,
    cleanup: false,
    resumeOnStartup: true,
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
  await client.sendMessage(agent.id, "work");
  const stored = () => withHomeAgentStorage(daemon.paseoHome, (storage) => storage.get(agent.id));
  await expect.poll(async () => (await stored())?.lastStatus, { timeout: 10_000 }).toBe("running");
  await daemon.close();
  daemonClosed = true;

  const after = await stored();
  expect(after?.lastStatus).toBe("closed");
  expect(after?.resumeOnStartup).toBe(true);
}, 60_000);
