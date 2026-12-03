import { AgentStorage } from "../agent/agent-storage.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  agentMessageQueueSchema,
  createSqliteAgentMessageQueueStore,
} from "../agent/agent-messages/index.js";
import { openDaemonDatabase } from "../database/index.js";
import {
  createDaemonTestContext,
  createTestPaseoDaemon,
  type DaemonTestContext,
} from "../test-utils/index.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import type { PersistenceHandle } from "@getpaseo/protocol/messages";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "daemon-restart-resume-"));
}

describe("daemon restart resume", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60_000);

  test("Codex agent survives daemon restart with persistence handle", async () => {
    const cwd = tmpCwd();
    const marker = `DAEMON_RESTART_MARKER_${Date.now()}`;
    try {
      const agent = await ctx.client.createAgent({
        provider: "codex",
        cwd,
        title: "Daemon Restart Test Agent",
        modeId: "full-access",
      });

      await ctx.client.sendMessage(
        agent.id,
        `Remember this marker string for a test: "${marker}".`,
      );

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
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});

// These run in separate OS processes so SIGKILL cannot invoke daemon shutdown hooks.
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { DaemonClient } from "../test-utils/daemon-client.js";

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
  let output = "";
  child.stdout?.on("data", (data) => {
    output += data;
  });
  child.stderr?.on("data", (data) => {
    output += data;
  });
  const ready = await Promise.race([
    once(child, "message").then(
      ([message]) => message as { port: number; paseoHome: string; cwd: string },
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
    const root = await mkdtemp(path.join(tmpdir(), "durable-finish-process-"));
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
          new URL(`http://127.0.0.1:${first.port}/mcp/agents?callerAgentId=${parent.id}`),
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
            (
              await new AgentStorage(path.join(first.paseoHome, "agents"), createTestLogger()).get(
                childId,
              )
            )?.lastStatus,
        )
        .toBe("running");
      expect(
        JSON.parse(await readFile(path.join(first.paseoHome, "finish-subscriptions.json"), "utf8")),
      ).toHaveLength(1);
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

      await expect
        .poll(
          async () =>
            JSON.parse(
              await readFile(path.join(second.paseoHome, "finish-subscriptions.json"), "utf8"),
            ),
          { timeout: 5000 },
        )
        .toEqual([]);
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      expect((await client.fetchAgent(childId))?.agent.status).toBe("idle");
      await client.close();
      client = undefined;
      await stopFixture(second.child, false);
      const third = await restartFixture(root, { resumeOnStartup: true });
      processes.push(third.child);
      expect(await readPrompts(root)).toHaveLength(1);
      expect(
        JSON.parse(await readFile(path.join(third.paseoHome, "finish-subscriptions.json"), "utf8")),
      ).toEqual([]);
    } catch (error) {
      console.error(
        await readFile(path.join(root, "fixture.log"), "utf8").catch(() => "No fixture log"),
      );
      throw error;
    } finally {
      await mcp?.close();
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test.each([undefined, false, true])(
  "host restart recovery settings (enabled=%s)",
  async (enabled) => {
    const root = await mkdtemp(path.join(tmpdir(), "resume-settings-process-"));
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
            (
              await new AgentStorage(path.join(first.paseoHome, "agents"), createTestLogger()).get(
                working.id,
              )
            )?.lastStatus,
        )
        .toBe("running");
      const original = await new AgentStorage(
        path.join(first.paseoHome, "agents"),
        createTestLogger(),
      ).get(working.id);
      await client.close();
      client = undefined;
      await stopFixture(first.child, false);
      const second = await restartFixture(root, settings);
      processes.push(second.child);
      client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws`, appVersion: "0.13.0" });
      await client.connect();
      const storage = new AgentStorage(path.join(second.paseoHome, "agents"), createTestLogger());
      // Resume runs in the background; it is done once the saved intent is consumed.
      await expect.poll(async () => (await storage.get(working.id))?.resumeOnStartup).toBe(false);
      const resumePrompts = async () =>
        (await readFile(path.join(root, "all-prompts.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.prompt === settings.resumePrompt);
      await expect.poll(resumePrompts).toHaveLength(enabled ? 1 : 0);
      expect((await client.fetchAgent(idle.id))?.agent.status).toBe("closed");
      const restored = await storage.get(working.id);
      expect(restored?.persistence?.sessionId).toBe(original?.persistence?.sessionId);
    } finally {
      await client?.close();
      for (const child of processes.toReversed()) await stopFixture(child, true);
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);

test("a provider that is slow to reopen does not hold daemon startup", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "resume-background-process-"));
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
          (
            await new AgentStorage(path.join(first.paseoHome, "agents"), createTestLogger()).get(
              working.id,
            )
          )?.lastStatus,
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
    await rm(root, { recursive: true, force: true });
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
  const storage = new AgentStorage(path.join(paseoHome, "agents"), createTestLogger());
  await expect.poll(async () => (await storage.get(agent.id))?.lastStatus, SETTLE).toBe("running");
  return agent.id;
}
async function withDaemons(
  run: (daemons: {
    root: string;
    start(): ReturnType<typeof restartFixture>;
    connect(port: number): Promise<DaemonClient>;
  }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "durable-queue-process-"));
  const processes: ChildProcess[] = [];
  const clients: DaemonClient[] = [];
  try {
    await run({
      root,
      async start() {
        const fixture = await restartFixture(root);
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
    await rm(root, { recursive: true, force: true });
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
          new URL(`http://127.0.0.1:${first.port}/mcp/agents?callerAgentId=${parent.id}`),
        ),
      );
      const sent = await mcp.callTool({
        name: "send_agent_prompt",
        arguments: { agentId: childId, prompt: "QUEUED_FOLLOW_UP", notifyOnFinish: true },
      });
      expect(sent.structuredContent).toMatchObject({ deliveryStatus: "queued" });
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
        new URL(`http://127.0.0.1:${first.port}/mcp/agents?callerAgentId=${parent.id}`),
      ),
    );
    await mcp.callTool({
      name: "send_agent_prompt",
      arguments: { agentId, prompt: "HELD_NOTE", notifyOnFinish: true },
    });
    await mcp.close();
    await client.cancelAgent(agentId);
    await expect
      .poll(() => readSavedQueue(first.paseoHome, agentId), SETTLE)
      .toMatchObject([{ text: "HELD_NOTE", held: true }]);
    await client.close();
    await stopFixture(first.child, false);

    const second = await start();
    const restarted = await connect(second.port);
    expect(await readSavedQueue(second.paseoHome, agentId)).toMatchObject([{ held: true }]);
    await restarted.sendMessage(agentId, "NEXT_PROMPT respond with exactly: FOLLOW_UP_DONE");

    // The only notice is for the turn that carried the held message.
    await expect.poll(() => readPrompts(root), SETTLE).toHaveLength(1);
    await expect.poll(() => readSavedQueue(second.paseoHome, agentId), SETTLE).toEqual([]);
    const prompts = await readAllPrompts(root);
    const carried = prompts.findIndex((prompt) => prompt.includes("NEXT_PROMPT"));
    expect(prompts[carried]).toContain("HELD_NOTE");
    expect((await readPrompts(root))[0]).toContain("FOLLOW_UP_DONE");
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
    const database = openDaemonDatabase({
      path: path.join(first.paseoHome, "paseo.db"),
      modules: [agentMessageQueueSchema],
      logger: createTestLogger(),
    });
    try {
      const store = createSqliteAgentMessageQueueStore(database);
      await store.enqueue({
        id: "crashed-delivery",
        recipientId: agent.id,
        enqueuedAt: new Date().toISOString(),
        text,
        attachments: [],
        source: null,
        unarchive: true,
        clearPendingPermissions: false,
        urgency: null,
        held: false,
      });
      await store.markDispatching(agent.id, ["crashed-delivery"], new Date().toISOString());
    } finally {
      database.close();
    }

    const second = await start();
    const restarted = await connect(second.port);

    await expect.poll(() => readSavedQueue(second.paseoHome, agent.id), SETTLE).toEqual([]);
    expect(await promptsContaining(root, "DELIVERED_ONCE")).toHaveLength(1);
    // Reading the saved timeline opened no provider session.
    expect((await restarted.fetchAgent(agent.id))?.agent.status).toBe("closed");
  });
}, 60000);

test("daemon shutdown recovers provider-canceled turns but does not restart explicitly stopped turns", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "daemon-shutdown-cancel-vs-stop-"));
  const cwd = path.join(root, "workspace");
  await (await import("node:fs/promises")).mkdir(cwd, { recursive: true });
  const heldTurns = new Map<string, PromiseWithResolvers<void>>();
  const sessionControls = new Map<
    string,
    {
      emit: (event: AgentStreamEvent) => void;
      getLastTurnId: () => string | null;
    }
  >();
  const startedPrompts: Array<{ sessionId: string; prompt: string }> = [];

  const wrapClient = (base: AgentClient): AgentClient => {
    const wrapSession = (session: AgentSession): AgentSession => {
      const subscribers = new Set<(event: AgentStreamEvent) => void>();
      let lastTurnId: string | null = null;
      const emit = (event: AgentStreamEvent) => {
        for (const cb of subscribers) cb(event);
      };
      sessionControls.set(session.id, { emit, getLastTurnId: () => lastTurnId });
      const origStartTurn = session.startTurn.bind(session);
      const origSubscribe = session.subscribe.bind(session);
      const origInterrupt = session.interrupt.bind(session);
      return {
        get id() {
          return session.id;
        },
        get provider() {
          return session.provider;
        },
        get capabilities() {
          return session.capabilities;
        },
        get controls() {
          return session.controls;
        },
        run: session.run.bind(session),
        startTurn: async (prompt, options) => {
          startedPrompts.push({ sessionId: session.id, prompt: String(prompt) });
          const res = await origStartTurn(prompt, options);
          lastTurnId = res.turnId;
          return res;
        },
        streamHistory: session.streamHistory.bind(session),
        subscribe: (cb) => {
          subscribers.add(cb);
          const unsub = origSubscribe(cb);
          return () => {
            subscribers.delete(cb);
            unsub();
          };
        },
        getRuntimeInfo: session.getRuntimeInfo.bind(session),
        getAvailableModes: session.getAvailableModes.bind(session),
        getCurrentMode: session.getCurrentMode.bind(session),
        setMode: session.setMode.bind(session),
        getPendingPermissions: session.getPendingPermissions.bind(session),
        respondToPermission: session.respondToPermission.bind(session),
        describePersistence: session.describePersistence.bind(session),
        interrupt: async () => {
          await origInterrupt();
          if (lastTurnId) {
            emit({
              type: "turn_canceled",
              provider: session.provider,
              reason: "Interrupted",
              turnId: lastTurnId,
            });
          }
        },
        close: session.close.bind(session),
      };
    };

    return {
      capabilities: base.capabilities,
      isAvailable: base.isAvailable.bind(base),
      fetchCatalog: base.fetchCatalog.bind(base),
      createSession: async (config: AgentSessionConfig, ctxArg?: AgentLaunchContext) =>
        wrapSession(await base.createSession(config, ctxArg)),
      resumeSession: async (
        handle: AgentPersistenceHandle,
        overrides?: Partial<AgentSessionConfig>,
        ctxArg?: AgentLaunchContext,
      ) => wrapSession(await base.resumeSession(handle, overrides, ctxArg)),
    };
  };

  const makeClients = () => {
    const baseClients = createTestAgentClients({
      beforeTurnComplete: async (prompt) => {
        const key = String(prompt);
        if (key.includes("HOLD_TURN")) {
          const gate = Promise.withResolvers<void>();
          heldTurns.set(key, gate);
          await gate.promise;
        }
      },
    });
    return {
      claude: wrapClient(baseClients.claude!),
      codex: wrapClient(baseClients.codex!),
      opencode: wrapClient(baseClients.opencode!),
    };
  };

  let firstDaemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  let secondDaemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  let client: DaemonClient | undefined;
  try {
    firstDaemon = await createTestPaseoDaemon({
      paseoHomeRoot: root,
      cleanup: false,
      resumeOnStartup: true,
      agentClients: makeClients(),
    });
    client = await connectClient(firstDaemon.port);

    const providerCanceled = await client.createAgent({
      provider: "claude",
      cwd,
      title: "Provider canceled",
      modeId: "full-access",
    });
    const explicitlyStopped = await client.createAgent({
      provider: "claude",
      cwd,
      title: "Explicitly stopped",
      modeId: "full-access",
    });
    const completed = await client.createAgent({
      provider: "claude",
      cwd,
      title: "Completed",
      modeId: "full-access",
    });

    await client.sendMessage(providerCanceled.id, "HOLD_TURN_CANCEL");
    await client.sendMessage(explicitlyStopped.id, "HOLD_TURN_STOP");
    await client.sendMessage(completed.id, "HOLD_TURN_COMPLETE");

    const readPersisted = () =>
      new AgentStorage(path.join(firstDaemon!.paseoHome, "agents"), createTestLogger());
    await expect
      .poll(async () => {
        const reader = readPersisted();
        const statuses = await Promise.all([
          reader.get(providerCanceled.id),
          reader.get(explicitlyStopped.id),
          reader.get(completed.id),
        ]);
        return statuses.map((s) => s?.lastStatus);
      }, SETTLE)
      .toEqual(["running", "running", "running"]);

    const providerCanceledSid = firstDaemon.daemon.agentManager.getAgent(providerCanceled.id)!
      .persistence!.sessionId;
    const completedSid = firstDaemon.daemon.agentManager.getAgent(completed.id)!.persistence!
      .sessionId;

    // Begin daemon shutdown, then force provider cancellation, explicit Stop,
    // and normal completion while shutdown is in progress (before scan/close).
    const stopPromise = firstDaemon.daemon.stop();

    const cancelCtrl = sessionControls.get(providerCanceledSid)!;
    cancelCtrl.emit({
      type: "turn_canceled",
      provider: "claude",
      reason: "provider shutdown cancel",
      turnId: cancelCtrl.getLastTurnId()!,
    });

    await expect(
      firstDaemon.daemon.agentManager.cancelAgentRun(explicitlyStopped.id),
    ).resolves.toEqual({ status: "settled" });

    const completeCtrl = sessionControls.get(completedSid)!;
    completeCtrl.emit({
      type: "turn_completed",
      provider: "claude",
      turnId: completeCtrl.getLastTurnId()!,
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    await stopPromise;
    await client.close();
    client = undefined;

    const afterStopStorage = readPersisted();
    const stoppedSid = (await afterStopStorage.get(explicitlyStopped.id))!.persistence!.sessionId;
    expect((await afterStopStorage.get(providerCanceled.id))?.resumeOnStartup).toBe(true);
    expect((await afterStopStorage.get(explicitlyStopped.id))?.resumeOnStartup).toBe(false);
    expect((await afterStopStorage.get(completed.id))?.resumeOnStartup).toBe(false);

    startedPrompts.length = 0;
    secondDaemon = await createTestPaseoDaemon({
      paseoHomeRoot: root,
      cleanup: false,
      resumeOnStartup: true,
      agentClients: makeClients(),
    });

    await expect
      .poll(() => startedPrompts.filter((entry) => entry.prompt === "Resume working."), SETTLE)
      .toEqual([{ sessionId: providerCanceledSid, prompt: "Resume working." }]);

    // Give the event loop a moment to confirm neither stopped nor completed agents are resumed.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(
      startedPrompts.filter(
        (entry) =>
          entry.prompt === "Resume working." &&
          (entry.sessionId === stoppedSid || entry.sessionId === completedSid),
      ),
    ).toEqual([]);
  } finally {
    for (const gate of heldTurns.values()) gate.resolve();
    await client?.close().catch(() => undefined);
    await firstDaemon?.close().catch(() => undefined);
    await secondDaemon?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
