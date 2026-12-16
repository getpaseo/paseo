import { mkdtemp, readFile, rm } from "node:fs/promises";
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

// A second daemon started on the same `root` reads the agents the first one stored.
async function startAcpEchoDaemon(fixtureArgs: string[] = [], existingRoot?: string) {
  const root = existingRoot ?? (await mkdtemp(path.join(os.tmpdir(), "paseo-acp-child-exit-")));
  if (!existingRoot) cleanups.push(() => rm(root, { recursive: true, force: true }));
  const pidFile = path.join(root, "acp-pids");
  const logLines: string[] = [];
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "home"),
    cleanup: false,
    logger: pino({ level: "warn" }, { write: (line: string) => logLines.push(line) }),
    pluginsEnabled: false,
    mcpEnabled: false,
    providerOverrides: {
      "acp-echo": {
        extends: "acp",
        label: "ACP Echo",
        command: [
          process.execPath,
          path.resolve(import.meta.dirname, "acp-echo-fixture.cjs"),
          pidFile,
          ...fixtureArgs,
        ],
      },
    },
  });
  let closing: Promise<void> | undefined;
  const closeDaemon = () => (closing ??= daemon.close());
  cleanups.push(closeDaemon);
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => client.close());
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const latestPid = async () => Number((await readFile(pidFile, "utf8")).trim().split("\n").at(-1));
  // The test sees the process gone before the daemon reads the closed pipes, so it waits for
  // the daemon. A user sends the next message long after the exit.
  const killAcpProcess = async () => {
    const pid = await latestPid();
    process.kill(pid, "SIGKILL");
    await expect
      .poll(() => logLines.some((line) => line.includes("ACP agent process exited unexpectedly")))
      .toBe(true);
    return pid;
  };
  return { client, cwd: root, latestPid, killAcpProcess, closeDaemon };
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function assistantReplies(client: DaemonClient, agentId: string): Promise<string[]> {
  const timeline = await client.fetchAgentTimeline(agentId, { limit: 100 });
  return timeline.entries.flatMap(({ item }) =>
    item.type === "assistant_message" ? [item.text] : [],
  );
}

test("an idle ACP agent whose process was killed answers the next message", async () => {
  const { client, cwd, latestPid, killAcpProcess } = await startAcpEchoDaemon();
  const agent = await client.createAgent({ provider: "acp-echo", cwd });
  await client.sendMessage(agent.id, "first");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");

  const pid = await killAcpProcess();

  await client.sendMessage(agent.id, "second");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
  expect(await assistantReplies(client, agent.id)).toEqual([
    expect.stringContaining("first"),
    expect.stringContaining("second"),
  ]);
  expect(await latestPid()).not.toBe(pid);
}, 60_000);

test("an ACP agent that cannot reopen its session keeps its history after its process was killed", async () => {
  const { client, cwd, killAcpProcess } = await startAcpEchoDaemon(["no-load"]);
  const agent = await client.createAgent({ provider: "acp-echo", cwd });
  await client.sendMessage(agent.id, "first");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");

  await killAcpProcess();

  await expect(client.sendMessage(agent.id, "second")).rejects.toThrow("ACP agent disconnected");
  expect((await client.fetchAgent(agent.id))?.agent.status).toBe("error");
  expect(await assistantReplies(client, agent.id)).toEqual([
    "echo: first",
    expect.stringContaining("[System Error] ACP agent disconnected"),
  ]);
}, 60_000);

test("an ACP agent whose unsaved session cannot be reopened says so, then starts a new session", async () => {
  const { client, cwd, latestPid } = await startAcpEchoDaemon(["saves-after-turn"]);
  const agent = await client.createAgent({ provider: "acp-echo", cwd });
  const firstPid = await latestPid();

  // The first turn never completes and the provider ignores session/cancel, so the provider
  // saves nothing and Paseo stops its process once the cancel grace runs out.
  await client.sendMessage(agent.id, "hang on the first turn");
  await client.cancelAgent(agent.id);
  await expect.poll(() => processIsRunning(firstPid), { timeout: 30_000 }).toBe(false);

  await expect(client.sendMessage(agent.id, "second")).rejects.toThrow(
    `Session acp-echo-session-${firstPid} could not be reopened: the provider has no saved copy (Invalid params: Session "acp-echo-session-${firstPid}" not found).`,
  );

  await client.sendMessage(agent.id, "third");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
  const newPid = await latestPid();
  expect(newPid).not.toBe(firstPid);
  expect((await client.fetchAgent(agent.id))?.agent.persistence?.sessionId).toBe(
    `acp-echo-session-${newPid}`,
  );
  expect(await assistantReplies(client, agent.id)).toContain("echo: third");
}, 60_000);

test("after a daemon restart, an ACP agent whose unsaved session cannot be reopened says so, then starts a new session", async () => {
  const first = await startAcpEchoDaemon(["saves-after-turn"]);
  const agent = await first.client.createAgent({ provider: "acp-echo", cwd: first.cwd });
  const firstPid = await first.latestPid();
  await first.client.sendMessage(agent.id, "hang on the first turn");
  await first.closeDaemon();
  await expect.poll(() => processIsRunning(firstPid), { timeout: 30_000 }).toBe(false);

  const { client, latestPid } = await startAcpEchoDaemon(["saves-after-turn"], first.cwd);
  await expect(client.sendMessage(agent.id, "second")).rejects.toThrow(
    `Session acp-echo-session-${firstPid} could not be reopened: the provider has no saved copy (Invalid params: Session "acp-echo-session-${firstPid}" not found).`,
  );

  await client.sendMessage(agent.id, "third");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
  const newPid = await latestPid();
  expect(newPid).not.toBe(firstPid);
  expect((await client.fetchAgent(agent.id))?.agent.persistence?.sessionId).toBe(
    `acp-echo-session-${newPid}`,
  );
  expect(await assistantReplies(client, agent.id)).toContain("echo: third");
}, 60_000);

test("after a daemon restart, an ACP agent whose session was saved resumes it", async () => {
  const first = await startAcpEchoDaemon(["saves-after-turn"]);
  const agent = await first.client.createAgent({ provider: "acp-echo", cwd: first.cwd });
  const firstPid = await first.latestPid();
  await first.client.sendMessage(agent.id, "first");
  expect((await first.client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
  await first.closeDaemon();

  const { client } = await startAcpEchoDaemon(["saves-after-turn"], first.cwd);
  await client.sendMessage(agent.id, "second");
  expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
  expect((await client.fetchAgent(agent.id))?.agent.persistence?.sessionId).toBe(
    `acp-echo-session-${firstPid}`,
  );
  expect(await assistantReplies(client, agent.id)).toContain("echo: second");
}, 60_000);
