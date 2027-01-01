import { withHomeAgentStorage } from "../test-utils/agent-storage.js";
import { createTempDir, createTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { existsSync } from "node:fs";
import path from "node:path";

import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import {
  agentSubscriptionsSchema,
  createSqliteAgentSubscriptionStore,
} from "../agent/agent-subscriptions/index.js";
import { openDaemonDatabase } from "../database/index.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import type { PersistenceHandle } from "@getpaseo/protocol/messages";

describe("daemon restart resume", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60_000);

  test("Codex agent survives daemon restart with persistence handle", async () => {
    const cwd = createTempDirSync("daemon-restart-resume-");
    const marker = `DAEMON_RESTART_MARKER_${Date.now()}`;
    const agent = await ctx.client.createAgent({
      provider: "codex",
      cwd,
      title: "Daemon Restart Test Agent",
      modeId: "full-access",
    });

    await ctx.client.sendMessage(agent.id, `Remember this marker string for a test: "${marker}".`);

    const afterRemember = await ctx.client.waitForFinish(agent.id, 5_000);
    expect(afterRemember.status).toBe("idle");
    expect(afterRemember.final?.persistence).toBeTruthy();
    expect(afterRemember.final!.persistence!.metadata).toMatchObject({ marker });

    const handle = afterRemember.final!.persistence as PersistenceHandle;

    await ctx.cleanup();
    ctx = await createDaemonTestContext();

    const resumed = await ctx.client.resumeAgent(handle);
    await ctx.client.sendMessage(
      resumed.id,
      "What was the marker string I asked you to remember earlier?",
    );

    const afterRecall = await ctx.client.waitForFinish(resumed.id, 5_000);
    expect(afterRecall.status).toBe("idle");
    expect(afterRecall.final?.persistence).toBeTruthy();
    expect(afterRecall.final!.persistence!.metadata).toMatchObject({ marker });

    await ctx.client.deleteAgent(resumed.id);
  }, 30_000);
});

// These run in separate OS processes so SIGKILL cannot invoke daemon shutdown hooks.
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { writeUploadedImage } from "../file-upload/index.js";

async function restartFixture(
  root: string,
  settings: { resumeOnStartup?: boolean; resumePrompt?: string } = {},
  fixture: { holdResume?: boolean } = {},
) {
  const child = fork(
    fileURLToPath(new URL("../test-utils/finish-subscription-daemon.ts", import.meta.url)),
    [root, JSON.stringify(settings), JSON.stringify(fixture)],
    {
      execArgv: ["--conditions=source", "--import", "tsx"],
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  onTestFinished(() => stopFixture(child, true));
  let output = "";
  child.stdout?.on("data", (data) => {
    output += data;
  });
  child.stderr?.on("data", (data) => {
    output += data;
  });
  const ready = await Promise.race([
    once(child, "message").then(
      ([message]) =>
        message as { port: number; paseoHome: string; cwd: string; ownerEndpoint?: string },
    ),
    once(child, "exit").then(([code]) => {
      throw new Error(`Fixture exited ${code}: ${output}`);
    }),
  ]);
  return { child, ...ready };
}
async function stopFixture(child: ChildProcess, abrupt: boolean) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (abrupt) child.kill("SIGKILL");
  else child.send("stop");
  await exited;
}
async function readPrompts(root: string): Promise<string[]> {
  try {
    return (await readFile(path.join(root, "parent-prompts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

test.each([false, true])(
  "durable finish subscriptions recover a running child after restart (abrupt=%s)",
  async (abrupt) => {
    const root = await createTempDir("durable-finish-process-");
    const processes: ChildProcess[] = [];
    let client: DaemonClient | undefined;
    let mcp: Client | undefined;
    try {
      const first = await restartFixture(root, { resumeOnStartup: true });
      processes.push(first.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const parent = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        title: "Durable parent",
        modeId: "full-access",
      });
      mcp = new Client({ name: "durable-parent", version: "1" });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${first.port}/_internal/mcp/agents?callerAgentId=${parent.id}`),
          {
            requestInit: ownerRequest(first.ownerEndpoint!),
          },
        ),
      );
      const result = await mcp.callTool({
        name: "create_agent",
        arguments: {
          provider: "claude/claude-test",
          title: "Held child",
          initialPrompt: "HOLD_CHILD",
        },
      });
      expect(result.isError).not.toBe(true);
      const childId = (result.structuredContent as { agentId: string }).agentId;
      expect((await client.fetchAgent(childId))?.agent.status).toBe("running");
      // Kill only after the running snapshot commits, so this exercises bootstrap repair
      // rather than recovery of the earlier idle snapshot while its write is pending.
      await expect
        .poll(
          async () =>
            (await withHomeAgentStorage(first.paseoHome, (storage) => storage.get(childId)))
              ?.lastStatus,
        )
        .toBe("running");
      expect(await readSavedSubscriptions(first.paseoHome)).toHaveLength(1);
      await mcp.close();
      mcp = undefined;
      await client.close();
      client = undefined;
      await stopFixture(first.child, abrupt);
      const second = await restartFixture(root, { resumeOnStartup: true });
      processes.push(second.child);
      await expect.poll(() => readPrompts(root), { timeout: 15000 }).toHaveLength(1);
      const prompts = await readPrompts(root);
      expect(prompts[0]).toContain(`Agent ${childId}`);
      expect(prompts[0]).not.toContain("was closed");
      const recoveredPrompts = (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(recoveredPrompts.filter((entry) => entry.prompt === "Resume working.")).toHaveLength(
        1,
      );
      const restored = recoveredPrompts.find((entry) => entry.prompt === "Resume working.").config;
      const original = recoveredPrompts.find((entry) =>
        String(entry.prompt).includes("HOLD_CHILD"),
      ).config;
      expect(restored).toMatchObject({
        provider: original.provider,
        model: original.model,
        modeId: original.modeId,
        cwd: original.cwd,
      });

      // Subscription remains durable in SQLite with lastNotifiedTurnId recorded.
      await expect
        .poll(async () => (await readSavedSubscriptions(second.paseoHome))[0]?.lastNotifiedTurnId, {
          timeout: 5000,
        })
        .toBeTruthy();
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      expect((await client.fetchAgent(childId))?.agent.status).toBe("idle");
      await client.close();
      client = undefined;
      await stopFixture(second.child, false);
      const third = await restartFixture(root, { resumeOnStartup: true });
      processes.push(third.child);
      // Third restart must not replay the already-notified turn.
      expect(await readPrompts(root)).toHaveLength(1);
      expect(await readSavedSubscriptions(third.paseoHome)).toHaveLength(1);
    } catch (error) {
      console.error(
        await readFile(path.join(root, "fixture.log"), "utf8").catch(() => "No fixture log"),
      );
      throw error;
    } finally {
      await mcp?.close();
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
    }
  },
  60000,
);

test.each([undefined, false, true])(
  "host restart recovery settings (enabled=%s)",
  async (enabled) => {
    const root = await createTempDir("resume-settings-process-");
    const processes: ChildProcess[] = [];
    let client: DaemonClient | undefined;
    const settings = { resumeOnStartup: enabled, resumePrompt: "Continue exactly.\n" };
    try {
      const first = await restartFixture(root, settings);
      processes.push(first.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      const working = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      const idle = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      await client.sendMessage(working.id, "HOLD_CHILD");
      await expect
        .poll(
          async () =>
            (await withHomeAgentStorage(first.paseoHome, (storage) => storage.get(working.id)))
              ?.lastStatus,
        )
        .toBe("running");
      const original = await withHomeAgentStorage(first.paseoHome, (storage) =>
        storage.get(working.id),
      );
      await client.close();
      client = undefined;
      await stopFixture(first.child, false);
      const second = await restartFixture(root, settings);
      processes.push(second.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      // Resume runs in the background; it is done once the saved intent is consumed.
      // Construct a fresh AgentStorage per poll so the in-memory cache does not hide disk updates.
      await expect
        .poll(
          async () =>
            (await withHomeAgentStorage(second.paseoHome, (storage) => storage.get(working.id)))
              ?.resumeOnStartup,
          { timeout: 10000 },
        )
        .toBe(false);
      const resumePrompts = async () =>
        (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.prompt === settings.resumePrompt);
      await expect.poll(resumePrompts).toHaveLength(enabled ? 1 : 0);
      expect((await client.fetchAgent(idle.id))?.agent.status).toBe("closed");
      const restored = await withHomeAgentStorage(second.paseoHome, (storage) =>
        storage.get(working.id),
      );
      expect(restored?.persistence?.sessionId).toBe(original?.persistence?.sessionId);
    } finally {
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
    }
  },
  60000,
);

test("a provider that is slow to reopen does not hold daemon startup", async () => {
  const root = await createTempDir("resume-background-process-");
  const processes: ChildProcess[] = [];
  let client: DaemonClient | undefined;
  try {
    const first = await restartFixture(root, { resumeOnStartup: true });
    processes.push(first.child);
    client = new DaemonClient({ url: `ws://127.0.0.1:${first.port}/ws`, appVersion: "0.13.0" });
    await client.connect();
    const working = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    await client.sendMessage(working.id, "HOLD_CHILD");
    await expect
      .poll(
        async () =>
          (await withHomeAgentStorage(first.paseoHome, (storage) => storage.get(working.id)))
            ?.lastStatus,
      )
      .toBe("running");
    await client.close();
    client = undefined;
    await stopFixture(first.child, false);

    const second = await restartFixture(root, { resumeOnStartup: true }, { holdResume: true });
    processes.push(second.child);
    client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
    await client.connect();
    expect((await client.fetchAgent(working.id))?.agent.id).toBe(working.id);
    second.child.send("release-resume");
    await expect
      .poll(async () =>
        (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).prompt)
          .filter((prompt) => prompt === "Resume working."),
      )
      .toHaveLength(1);
  } finally {
    await client?.close();
    for (const child of processes.toReversed()) await stopFixture(child, true);
  }
}, 30000);

/** Real daemon processes: state reaches disk asynchronously. */
const SETTLE = { timeout: 15000 };
async function connectClient(port: number): Promise<DaemonClient> {
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws`, appVersion: "0.13.0" });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return client;
}
async function readSavedSubscriptions(paseoHome: string) {
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return [];
  const database = openDaemonDatabase({
    path: dbPath,
    modules: [agentSubscriptionsSchema],
    logger: createTestLogger(),
  });
  try {
    return await createSqliteAgentSubscriptionStore(database).list();
  } finally {
    database.close();
  }
}
async function readSavedQueue(
  paseoHome: string,
  agentId: string,
): Promise<Array<{ text: string; held: boolean; attachments: unknown[] }>> {
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return [];
  const database = openDaemonDatabase({
    path: dbPath,
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
  try {
    return await createSqliteAgentMessageQueueStore(database).listByRecipient(agentId);
  } finally {
    database.close();
  }
}
async function readAllPrompts(root: string): Promise<string[]> {
  return (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.stringify(JSON.parse(line).prompt));
}
async function promptsContaining(root: string, text: string): Promise<string[]> {
  return (await readAllPrompts(root)).filter((prompt) => prompt.includes(text));
}
/** An agent whose turn stays open until the daemon process goes away. */
async function createBusyAgent(client: DaemonClient, paseoHome: string, cwd: string) {
  const agent = await client.createAgent({ provider: "claude", cwd, modeId: "full-access" });
  await client.sendMessage(agent.id, "HOLD_CHILD");
  await expect
    .poll(
      async () =>
        (await withHomeAgentStorage(paseoHome, (storage) => storage.get(agent.id)))?.lastStatus,
      SETTLE,
    )
    .toBe("running");
  return agent.id;
}
async function withDaemons(
  run: (daemons: {
    root: string;
    start(
      settings?: Parameters<typeof restartFixture>[1],
      fixture?: Parameters<typeof restartFixture>[2],
    ): ReturnType<typeof restartFixture>;
    connect(port: number): Promise<DaemonClient>;
  }) => Promise<void>,
): Promise<void> {
  const root = await createTempDir("durable-queue-process-");
  const processes: ChildProcess[] = [];
  const clients: DaemonClient[] = [];
  try {
    await run({
      root,
      async start(settings, options) {
        const fixture = await restartFixture(root, settings, options);
        processes.push(fixture.child);
        return fixture;
      },
      async connect(port) {
        const client = await connectClient(port);
        clients.push(client);
        return client;
      },
    });
  } catch (error) {
    console.error(
      await readFile(path.join(root, "fixture.log"), "utf8").catch(() => "No fixture log"),
    );
    throw error;
  } finally {
    for (const client of clients) await client.close();
    for (const child of processes.toReversed()) await stopFixture(child, true);
  }
}

test.each([false, true])(
  "a queued agent message survives a restart and runs before its finish notice (abrupt=%s)",
  async (abrupt) => {
    await withDaemons(async ({ root, start, connect }) => {
      const first = await start();
      const client = await connect(first.port);
      const parent = await client.createAgent({
        provider: "claude",
        cwd: first.cwd,
        modeId: "full-access",
      });
      const childId = await createBusyAgent(client, first.paseoHome, first.cwd);
      const mcp = new Client({ name: "queue-parent", version: "1" });
      await mcp.connect(
        new StreamableHTTPClientTransport(
          new URL(`http://127.0.0.1:${first.port}/_internal/mcp/agents?callerAgentId=${parent.id}`),
          {
            requestInit: ownerRequest(first.ownerEndpoint!),
          },
        ),
      );
      await mcp.callTool({
        name: "subscribe_agent",
        arguments: { agentId: childId },
      });
      const sent = await mcp.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: childId, prompt: "QUEUED_FOLLOW_UP" },
      });
      expect(sent.structuredContent).toMatchObject({ deliveryStatus: "queued", subscribed: true });
      expect(await readSavedQueue(first.paseoHome, childId)).toMatchObject([
        { text: "QUEUED_FOLLOW_UP", held: false },
      ]);
      await mcp.close();
      await client.close();
      await stopFixture(first.child, abrupt);

      await start();
      await expect.poll(() => readPrompts(root), SETTLE).toHaveLength(1);

      const prompts = await readAllPrompts(root);
      const followUp = prompts.findIndex(
        (prompt) => prompt.includes("QUEUED_FOLLOW_UP") && !prompt.includes("agent-notification"),
      );
      const notice = prompts.findIndex((prompt) => prompt.includes("agent-notification"));
      expect(followUp).toBeGreaterThanOrEqual(0);
      expect(notice).toBeGreaterThan(followUp);
      expect(prompts[notice]).toContain("finished.");
      expect(prompts[notice]).not.toContain("was closed");
    });
  },
  60000,
);

/** Leaves the queue as a crash does between the provider taking a message and its removal. */
async function saveInterruptedDispatch(
  paseoHome: string,
  message: { recipientId: string; id: string; text: string },
): Promise<void> {
  const database = openDaemonDatabase({
    path: path.join(paseoHome, "paseo.db"),
    modules: [agentMessageQueueSchema],
    logger: createTestLogger(),
  });
  try {
    const store = createSqliteAgentMessageQueueStore(database);
    const enqueuedAt = new Date().toISOString();
    await store.enqueue({
      ...message,
      enqueuedAt,
      attachments: [],
      source: null,
      unarchive: true,
      clearPendingPermissions: false,
      urgency: null,
      held: false,
    });
    await store.markDispatching(message.recipientId, [message.id], enqueuedAt);
  } finally {
    database.close();
  }
}

test("after a crash only the dispatch missing from the history is sent again", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const agent = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    await client.sendMessage(agent.id, "DELIVERED_NOTE", { messageId: "delivered" });
    await client.waitForFinish(agent.id, SETTLE.timeout);
    await client.close();
    await stopFixture(first.child, true);
    for (const [id, text] of [
      ["delivered", "DELIVERED_NOTE"],
      ["lost", "LOST_NOTE"],
    ]) {
      await saveInterruptedDispatch(first.paseoHome, { recipientId: agent.id, id, text });
    }

    await start();
    await expect.poll(() => readSavedQueue(first.paseoHome, agent.id), SETTLE).toEqual([]);
    await expect.poll(() => promptsContaining(root, "LOST_NOTE"), SETTLE).toHaveLength(1);

    expect(await promptsContaining(root, "DELIVERED_NOTE")).toHaveLength(1);
  });
}, 60000);

test("Stop holds the queue and its finish notice across a restart until the next prompt", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const parent = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    const agentId = await createBusyAgent(client, first.paseoHome, first.cwd);
    const mcp = new Client({ name: "held-parent", version: "1" });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${first.port}/_internal/mcp/agents?callerAgentId=${parent.id}`),
        {
          requestInit: ownerRequest(first.ownerEndpoint!),
        },
      ),
    );
    await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { agentId, prompt: "HELD_NOTE respond with exactly: HELD_DONE" },
    });
    await client.cancelAgent(agentId);
    await expect
      .poll(() => readSavedQueue(first.paseoHome, agentId), SETTLE)
      .toMatchObject([{ text: "HELD_NOTE respond with exactly: HELD_DONE", held: true }]);
    await mcp.callTool({
      name: "subscribe_agent",
      arguments: { agentId },
    });
    await mcp.close();
    await client.close();
    await stopFixture(first.child, false);

    const second = await start();
    const restarted = await connect(second.port);
    expect(await readSavedQueue(second.paseoHome, agentId)).toMatchObject([{ held: true }]);
    await restarted.sendMessage(agentId, "NEXT_PROMPT respond with exactly: FOLLOW_UP_DONE");

    // The held message stays held across restart, drains after the next prompt reopens the queue,
    // and the durable subscription notifies once settled.
    await expect.poll(() => readSavedQueue(second.paseoHome, agentId), SETTLE).toEqual([]);
    await expect
      .poll(async () => (await readPrompts(root)).join("\n"), SETTLE)
      .toContain("HELD_DONE");
    const prompts = await readAllPrompts(root);
    const nextIdx = prompts.findIndex((prompt) => prompt.includes("NEXT_PROMPT"));
    const heldIdx = prompts.findIndex((prompt) => prompt.includes("HELD_NOTE"));
    expect(nextIdx).toBeGreaterThanOrEqual(0);
    expect(heldIdx).toBeGreaterThan(nextIdx);
  });
}, 60000);

test("archive and delete drop a recipient's queue, and shutdown keeps it", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const archived = await createBusyAgent(client, first.paseoHome, first.cwd);
    const deleted = await createBusyAgent(client, first.paseoHome, first.cwd);
    const kept = await createBusyAgent(client, first.paseoHome, first.cwd);
    for (const agentId of [archived, deleted, kept])
      await client.sendMessage(agentId, `NOTE_FOR_${agentId}`, { activeTurnBehavior: "queue" });

    await client.archiveAgent(archived);
    await client.deleteAgent(deleted);

    await expect.poll(() => readSavedQueue(first.paseoHome, archived), SETTLE).toEqual([]);
    await expect.poll(() => readSavedQueue(first.paseoHome, deleted), SETTLE).toEqual([]);
    await client.close();
    await stopFixture(first.child, false);
    expect(await readSavedQueue(first.paseoHome, kept)).toMatchObject([
      { text: `NOTE_FOR_${kept}`, held: false },
    ]);
    expect(await promptsContaining(root, `NOTE_FOR_${archived}`)).toEqual([]);
    expect(await promptsContaining(root, `NOTE_FOR_${deleted}`)).toEqual([]);
    expect(await promptsContaining(root, `NOTE_FOR_${kept}`)).toEqual([]);
  });
}, 60000);

test("a retried queued message is delivered once across a restart, with its image in uploads", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const agentId = await createBusyAgent(client, first.paseoHome, first.cwd);
    const imageData = Buffer.from("queued image bytes").toString("base64");
    const options = {
      messageId: "retried-message",
      activeTurnBehavior: "queue" as const,
      images: [{ data: imageData, mimeType: "image/png" }],
    };
    await client.sendMessage(agentId, "RETRIED_NOTE", options);
    await client.sendMessage(agentId, "RETRIED_NOTE", options);

    const saved = await readSavedQueue(first.paseoHome, agentId);
    expect(saved).toMatchObject([
      { text: "RETRIED_NOTE", attachments: [{ type: "uploaded_file", role: "image" }] },
    ]);
    expect(JSON.stringify(saved)).not.toContain(imageData);
    await client.close();
    await stopFixture(first.child, true);

    const second = await start();
    await expect.poll(() => promptsContaining(root, "RETRIED_NOTE"), SETTLE).toHaveLength(1);
    await expect.poll(() => readSavedQueue(second.paseoHome, agentId), SETTLE).toEqual([]);
    const restarted = await connect(second.port);
    await restarted.sendMessage(agentId, "RETRIED_NOTE", options);
    await restarted.sendMessage(agentId, "AFTER_RETRY", { activeTurnBehavior: "queue" });

    await expect.poll(() => promptsContaining(root, "AFTER_RETRY"), SETTLE).toHaveLength(1);
    const delivered = await promptsContaining(root, "RETRIED_NOTE");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain(imageData);
  });
}, 60000);

test("a message the saved timeline holds is not sent again after a crash mid-dispatch", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const agent = await client.createAgent({
      provider: "claude",
      cwd: first.cwd,
      modeId: "full-access",
    });
    const text = "DELIVERED_ONCE respond with exactly: OK";
    await client.sendMessage(agent.id, text, { messageId: "crashed-delivery" });
    expect((await client.waitForFinish(agent.id, 15000)).status).toBe("idle");
    await client.close();
    await stopFixture(first.child, false);
    // What a daemon leaves when it dies after the provider took a queued message.
    expect(existsSync(path.join(first.paseoHome, "agent-queues"))).toBe(false);
    await saveInterruptedDispatch(first.paseoHome, {
      recipientId: agent.id,
      id: "crashed-delivery",
      text,
    });

    const second = await start();
    const restarted = await connect(second.port);

    await expect.poll(() => readSavedQueue(second.paseoHome, agent.id), SETTLE).toEqual([]);
    expect(await promptsContaining(root, "DELIVERED_ONCE")).toHaveLength(1);
    // Reading the saved timeline opened no provider session.
    expect((await restarted.fetchAgent(agent.id))?.agent.status).toBe("closed");
  });
}, 60000);

test("message wait collects A after B and again from the same saved home", async () => {
  await withDaemons(async ({ start, connect }) => {
    const first = await start();
    const sender = await connect(first.port);
    const { id } = await sender.createAgent({ provider: "claude", cwd: first.cwd });
    await sender.sendMessage(id, "Respond with exactly: Reply A in full.", { messageId: "A" });
    expect((await sender.waitForFinish(id, SETTLE.timeout)).lastMessage).toBe("Reply A in full.");
    await sender.sendMessage(id, "Respond with exactly: Reply B in full.", { messageId: "B" });
    expect((await sender.waitForFinish(id, SETTLE.timeout)).lastMessage).toBe("Reply B in full.");

    const collector = await connect(first.port);
    const a = await collector.waitForAgentMessage(id, "A", { timeoutMs: SETTLE.timeout });
    const b = await collector.waitForAgentMessage(id, "B", { timeoutMs: SETTLE.timeout });
    expect(a).toEqual({
      agentId: id,
      messageId: "A",
      status: "completed",
      reply: "Reply A in full.",
      turnId: expect.any(String),
      sharedTurn: false,
      permission: null,
      error: null,
    });
    expect(b).toMatchObject({ status: "completed", reply: "Reply B in full." });
    expect(a.turnId).not.toBe(b.turnId);
    expect(await collector.waitForAgentMessage(id, "unsent")).toMatchObject({
      status: "not_found",
    });
    await stopFixture(first.child, true);

    const second = await start();
    const later = await connect(second.port);
    expect(await later.waitForAgentMessage(id, "A")).toEqual(a);
  });
}, 120_000);

function dropSendAcknowledgements(port: number) {
  const proxy = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const dropped = Promise.withResolvers<void>();
  proxy.on("connection", (peer) => {
    const upstream = new WebSocket("ws://127.0.0.1:" + port + "/ws");
    peer.on("close", () => upstream.close());
    upstream.on("error", () => peer.terminate());
    peer.on("message", (data, binary) => {
      const send = () => upstream.send(data, { binary });
      if (upstream.readyState === WebSocket.OPEN) send();
      else upstream.once("open", send);
    });
    upstream.on("message", (data, binary) => {
      if (!binary && JSON.parse(data.toString()).message?.type === "send_agent_message_response") {
        dropped.resolve();
        peer.terminate();
        return;
      }
      if (peer.readyState === WebSocket.OPEN) peer.send(data, { binary });
    });
  });
  return { proxy, dropped };
}

test("message wait recovers a dropped send response and the same ID only runs once", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start();
    const collector = await connect(first.port);
    const { id } = await collector.createAgent({ provider: "claude", cwd: first.cwd });
    const { proxy, dropped } = dropSendAcknowledgements(first.port);
    const senderOptions = { messageId: "lost-ack" };
    const text = "Respond with exactly: Lost acknowledgement recovered.";
    try {
      await once(proxy, "listening");
      const address = proxy.address();
      if (!address || typeof address === "string")
        throw new Error("Expected a loopback proxy port");
      const sender = await connect(address.port);
      const send = sender.sendMessage(id, text, senderOptions);
      await expect(send).rejects.toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
      await dropped.promise;
      await sender.close();

      expect(await collector.waitForAgentMessage(id, "lost-ack")).toMatchObject({
        status: "completed",
        reply: "Lost acknowledgement recovered.",
      });
      await collector.sendMessage(id, text, senderOptions);
      expect(await promptsContaining(root, text)).toHaveLength(1);
    } finally {
      for (const peer of proxy.clients) peer.terminate();
      proxy.close();
    }
  });
}, 120_000);

async function savedAgentStatus(home: string, id: string) {
  return (await withHomeAgentStorage(home, (storage) => storage.get(id)))?.lastStatus;
}

test("message wait reports unknown after SIGKILL and after the automatic resume finishes", async () => {
  await withDaemons(async ({ root, start, connect }) => {
    const first = await start({ resumeOnStartup: true });
    const sender = await connect(first.port);
    const { id } = await sender.createAgent({ provider: "claude", cwd: first.cwd });
    await sender.sendMessage(id, "HOLD_CHILD", { messageId: "interrupted-by-crash" });
    const active = await sender.waitForAgentMessage(id, "interrupted-by-crash", { timeoutMs: 25 });
    expect(active).toMatchObject({ status: "running", turnId: expect.any(String), reply: null });
    await expect.poll(() => savedAgentStatus(first.paseoHome, id), SETTLE).toBe("running");
    await stopFixture(first.child, true);

    const second = await start({ resumeOnStartup: true }, { holdResume: true });
    const later = await connect(second.port);
    const unknown = { ...active, status: "unknown" };
    expect(await later.waitForAgentMessage(id, "interrupted-by-crash")).toEqual(unknown);
    second.child.send("release-resume");
    await expect.poll(() => promptsContaining(root, "Resume working."), SETTLE).toHaveLength(1);
    expect((await later.waitForFinish(id, SETTLE.timeout)).status).toBe("idle");
    expect(await later.waitForAgentMessage(id, "interrupted-by-crash")).toEqual(unknown);
  });
}, 120_000);

test("message wait follows a saved queued message through a restart", async () => {
  await withDaemons(async ({ start, connect }) => {
    const first = await start();
    const sender = await connect(first.port);
    const id = await createBusyAgent(sender, first.paseoHome, first.cwd);
    await sender.sendMessage(id, "Respond with exactly: Queued and delivered.", {
      messageId: "queued-A",
      activeTurnBehavior: "queue",
    });
    await stopFixture(first.child, true);
    const second = await start({ resumeOnStartup: true }, { holdResume: true });
    const collector = await connect(second.port);
    expect(await collector.waitForAgentMessage(id, "queued-A", { timeoutMs: 25 })).toMatchObject({
      status: "queued",
      turnId: null,
      error: null,
    });
    second.child.send("release-resume");
    expect(
      await collector.waitForAgentMessage(id, "queued-A", { timeoutMs: SETTLE.timeout }),
    ).toMatchObject({
      status: "completed",
      reply: "Queued and delivered.",
    });
  });
}, 120_000);

test("message wait keeps the reply after pruning the send receipt and records the latest delivery", async () => {
  await withDaemons(async ({ start, connect }) => {
    const first = await start();
    const sender = await connect(first.port);
    const { id } = await sender.createAgent({ provider: "claude", cwd: first.cwd });
    await sender.sendMessage(id, "Respond with exactly: Original delivery.", {
      messageId: "pruned",
    });
    const original = await sender.waitForAgentMessage(id, "pruned");
    await stopFixture(first.child, false);
    const database = openDaemonDatabase({
      path: path.join(first.paseoHome, "paseo.db"),
      modules: [],
      logger: createTestLogger(),
    });
    try {
      expect(
        database.write((sql) =>
          sql.run(
            "UPDATE message_receipts SET updated_at_ms = 0 WHERE agent_id = ? AND state = 'completed'",
            id,
          ),
        ).changes,
      ).toBe(1);

      const second = await start();
      expect(
        database.read((sql) =>
          sql.get("SELECT COUNT(*) AS count FROM message_receipts WHERE agent_id = ?", id),
        ),
      ).toEqual({ count: 0 });
      const collector = await connect(second.port);
      expect(await collector.waitForAgentMessage(id, "pruned")).toEqual(original);
      await collector.sendMessage(id, "Respond with exactly: Latest delivery.", {
        messageId: "pruned",
      });
      expect((await collector.waitForFinish(id, SETTLE.timeout)).lastMessage).toBe(
        "Latest delivery.",
      );
      const latest = await collector.waitForAgentMessage(id, "pruned");
      expect(latest).toMatchObject({ status: "completed", reply: "Latest delivery." });
      expect(latest.turnId).not.toBe(original.turnId);
    } finally {
      database.close();
    }
  });
}, 120_000);

test("message wait records withdrawal and discard, preserves archive, and removes deleted records", async () => {
  await withDaemons(async ({ start, connect }) => {
    const first = await start();
    const client = await connect(first.port);
    const { id } = await client.createAgent({ provider: "claude", cwd: first.cwd });
    await client.sendMessage(id, "Respond with exactly: Archived reply.", {
      messageId: "archived",
    });
    const original = await client.waitForAgentMessage(id, "archived");
    expect(original).toMatchObject({ status: "completed", reply: "Archived reply." });

    await client.sendMessage(id, "HOLD_CHILD", { messageId: "blocker" });
    await client.sendMessage(id, "Withdraw before delivery", {
      messageId: "withdrawn",
      activeTurnBehavior: "queue",
    });
    const image = await writeUploadedImage({
      paseoHome: first.paseoHome,
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQL0AAAAASUVORK5CYII=",
      mimeType: "image/png",
    });
    await client.sendMessage(id, "Discard if the saved attachment is missing", {
      messageId: "discarded",
      activeTurnBehavior: "queue",
      attachments: [image],
    });
    await unlink(image.path);
    expect(await client.withdrawAgentQueueItem(id, "withdrawn")).toMatchObject({ withdrawn: true });
    expect(await client.waitForAgentMessage(id, "withdrawn")).toMatchObject({
      turnId: null,
      status: "canceled",
      reply: null,
    });
    first.child.send("finish");
    expect(
      await client.waitForAgentMessage(id, "discarded", { timeoutMs: SETTLE.timeout }),
    ).toMatchObject({
      turnId: null,
      status: "failed",
      reply: null,
      error: expect.stringMatching(/^(?:Uploaded image not found:|ENOENT:)/),
    });
    await client.sendMessage(id, "Wait until interrupted", { messageId: "before-stop" });
    await client.sendMessage(id, "Still queued when stopped", {
      messageId: "held",
      activeTurnBehavior: "queue",
    });
    await client.cancelAgent(id);
    expect(await client.waitForAgentMessage(id, "held", { timeoutMs: 10_000 })).toMatchObject({
      status: "queued",
      error: expect.stringContaining("held"),
      turnId: null,
    });
    await client.archiveAgent(id);
    expect(await client.waitForAgentMessage(id, "held")).toMatchObject({ status: "canceled" });
    expect(await client.waitForAgentMessage(id, "archived")).toEqual(original);

    await client.deleteAgent(id);
    await expect(client.waitForAgentMessage(id, "archived")).rejects.toThrow(
      `Agent not found: ${id}`,
    );
    const database = openDaemonDatabase({
      path: path.join(first.paseoHome, "paseo.db"),
      modules: [],
      logger: createTestLogger(),
    });
    try {
      expect(
        database.read((sql) =>
          sql.get("SELECT COUNT(*) AS count FROM agent_message_turns WHERE agent_id = ?", id),
        ),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });
}, 120_000);
