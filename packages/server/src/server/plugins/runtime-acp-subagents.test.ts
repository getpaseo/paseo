import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { AgentManager } from "../agent/agent-manager.js";
import { ensureAgentLoaded } from "../agent/agent-loading.js";
import { PluginAgentClientRegistry } from "../agent/plugin-provider.js";
import { buildProviderRegistry } from "../agent/provider-registry.js";
import { AgentTimeline } from "../agent/timeline/index.js";
import { DeferredTimelineBackend } from "../agent/timeline/testing.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { PluginRuntime } from "./runtime.js";
import { createTestSessionHost } from "./test-fixtures/test-session-host.js";
import { createTempDir, createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";

const POLL_OPTIONS = { timeout: 10_000 } as const;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => removeTempDir(directory)));
});

async function createManagedTempDir(prefix: string): Promise<string> {
  const directory = await createTempDir(prefix);
  temporaryDirectories.push(directory);
  return directory;
}

function hasSessionReady(events: readonly ProviderEvent[]): boolean {
  return events.some((event) => event.type === "session.ready");
}

async function findSubagentById(manager: AgentManager, agentId: string, subagentId: string) {
  const list = await manager.listProviderSubagents(agentId);
  return list.find((child) => child.id === subagentId);
}

async function subagentTimelineItems(input: {
  manager: AgentManager;
  agentId: string;
  subagentId: string;
}) {
  const timeline = await input.manager.fetchProviderSubagentTimeline(
    input.agentId,
    input.subagentId,
  );
  return timeline.rows.map((row) => row.item);
}

async function closeManagerAgents(manager: AgentManager): Promise<void> {
  await Promise.allSettled(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
}

function createTestRuntime(): PluginRuntime {
  const dataDirectory = createTempDirSync("paseo-plugin-data-");
  temporaryDirectories.push(dataDirectory);
  return new PluginRuntime(pino({ level: "silent" }), "0.4.0", {
    dataDirectory,
    sessionHost: createTestSessionHost("0.4.0"),
  });
}

function adaptRuntimeProvider(
  runtime: PluginRuntime,
  pluginId: string,
  metadata: { id: string; label: string; description?: string; icon?: string },
): ProviderRegistration {
  return {
    ...metadata,
    connect: (request) => runtime.connectProvider(pluginId, metadata.id, request),
  };
}

async function createAcpPluginFixture(input: {
  pluginId: string;
  providerId: string;
  agentScript: string;
  pluginSource?: string;
}): Promise<{ directory: string; agentPath: string }> {
  const directory = await createManagedTempDir(`paseo-acp-subagents-${input.pluginId}-`);
  const agentPath = path.join(directory, "fake-acp.cjs");
  await writeFile(agentPath, input.agentScript, "utf8");
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: input.pluginId }),
    "utf8",
  );
  const source = (
    input.pluginSource ??
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: ${JSON.stringify(input.providerId)},
    label: "ACP Subagents Test",
    command: [process.execPath, __AGENT_PATH__],
  }));
  return () => {};
}
`
  ).replaceAll("__AGENT_PATH__", JSON.stringify(agentPath));
  await writeFile(path.join(directory, "index.server.ts"), source, "utf8");
  return { directory, agentPath };
}

async function createHostedManager(
  runtime: PluginRuntime,
  pluginId: string,
  persistence?: { storage: AgentStorage; timeline: AgentTimeline },
) {
  const [metadata] = runtime.getProviderRegistrations(pluginId);
  const logger = pino({ level: "silent" });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([adaptRuntimeProvider(runtime, pluginId, metadata!)]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { [metadata!.id]: registry[metadata!.id].createClient(logger) },
    providerDefinitions: { [metadata!.id]: registry[metadata!.id] },
    ...(persistence ? { registry: persistence.storage, timeline: persistence.timeline } : {}),
  });
  return { providerId: metadata!.id, plugins, manager, logger };
}

describe("PluginRuntime real host ACP v1 subagents", () => {
  it("isolates two concurrent roots spawning worker-1 on one ProviderConnection, survives reload in both orders, and imports without splitting timelines", async () => {
    const stateFile = path.join(
      await createManagedTempDir("paseo-acp-concurrent-state-"),
      "state.json",
    );

    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-concurrent-host",
      providerId: "acp-concurrent",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const stateFile = ${JSON.stringify(stateFile)};
const readState = () => {
  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { seq: 0, sessions: {} }; }
};
const writeState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s), "utf8");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    const state = readState();
    const nativeId = "native-root-" + (++state.seq);
    state.sessions[nativeId] = { label: null, replayed: [] };
    writeState(state);
    send({ id: msg.id, result: { sessionId: nativeId } });
  } else if (msg.method === "session/load") {
    const state = readState();
    const rec = state.sessions[msg.params.sessionId];
    if (rec && rec.label) {
      update(msg.params.sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: "worker-1",
        title: rec.label + " Worker",
        state: { state: "running" },
      });
      update("worker-1", {
        sessionUpdate: "agent_message_chunk",
        messageId: "m-1",
        content: { type: "text", text: rec.label + " output" },
      });
    }
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    const label = msg.params.prompt?.[0]?.text ?? "Run";
    const state = readState();
    state.sessions[msg.params.sessionId] = { label };
    writeState(state);
    update(msg.params.sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: "worker-1",
      title: label + " Worker",
      state: { state: "running" },
    });
    update("worker-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-1",
      content: { type: "text", text: label + " output" },
    });
    update(msg.params.sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: "worker-1",
      state: { state: "idle", stopReason: "end_turn" },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-concurrent-host", directory);
    const { providerId, plugins, manager } = await createHostedManager(
      runtime,
      "acp-concurrent-host",
    );

    try {
      const rootA = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      const rootB = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(rootA.id, "Alpha");
      await manager.runAgent(rootB.id, "Beta");

      await expect
        .poll(() => manager.listProviderSubagents(rootA.id), POLL_OPTIONS)
        .toHaveLength(1);
      await expect
        .poll(() => manager.listProviderSubagents(rootB.id), POLL_OPTIONS)
        .toHaveLength(1);

      expect(await manager.listProviderSubagents(rootA.id)).toMatchObject([
        { id: "worker-1", title: "Alpha Worker", status: "completed" },
      ]);
      expect(await manager.listProviderSubagents(rootB.id)).toMatchObject([
        { id: "worker-1", title: "Beta Worker", status: "completed" },
      ]);

      const aTimelineBefore = await manager.fetchProviderSubagentTimeline(rootA.id, "worker-1");
      const bTimelineBefore = await manager.fetchProviderSubagentTimeline(rootB.id, "worker-1");
      expect(aTimelineBefore.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Alpha output" }),
      );
      expect(bTimelineBefore.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Beta output" }),
      );

      // Reload order 1: rootA then rootB.
      await manager.reloadAgentSession(rootA.id);
      await manager.reloadAgentSession(rootB.id);
      expect(await manager.listProviderSubagents(rootA.id)).toMatchObject([
        { id: "worker-1", title: "Alpha Worker", status: "completed" },
      ]);
      expect(await manager.listProviderSubagents(rootB.id)).toMatchObject([
        { id: "worker-1", title: "Beta Worker", status: "completed" },
      ]);

      // Reload order 2: rootB then rootA (reverse order).
      await manager.reloadAgentSession(rootB.id);
      await manager.reloadAgentSession(rootA.id);
      expect(await manager.listProviderSubagents(rootA.id)).toHaveLength(1);
      expect(await manager.listProviderSubagents(rootB.id)).toHaveLength(1);

      // Import rootA's native session into a fresh agent and verify worker-1 imports cleanly without splitting.
      const persistenceA = manager.getAgent(rootA.id)!.persistence!;
      const imported = await manager.importProviderSession({
        provider: providerId,
        cwd: directory,
        providerHandleId: persistenceA.sessionId,
        workspaceId: "",
        assertWorkspaceActive: async () => {},
      });
      expect(await manager.listProviderSubagents(imported.id)).toMatchObject([
        { id: "worker-1", title: "Alpha Worker", status: "completed", subtitle: "State unknown" },
      ]);
      const importedTimeline = await manager.fetchProviderSubagentTimeline(imported.id, "worker-1");
      expect(importedTimeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Alpha output" }),
      );
    } finally {
      await Promise.all(manager.listAgents().map((a) => manager.closeAgent(a.id)));
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);

  it("enforces older-daemon fallback when the host omits session.subsession.lifecycle", async () => {
    const initLog = path.join(await createManagedTempDir("paseo-acp-older-daemon-"), "init.json");

    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-older-daemon",
      providerId: "acp-older",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const initLog = ${JSON.stringify(initLog)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    const prev = fs.existsSync(initLog) ? JSON.parse(fs.readFileSync(initLog, "utf8")) : [];
    prev.push(msg.params.clientCapabilities);
    fs.writeFileSync(initLog, JSON.stringify(prev), "utf8");
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-1" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-older-daemon", directory);
    try {
      const connection = await runtime.connectProvider("acp-older-daemon", "acp-older", {
        versions: [1],
        // Older daemon: offers session.subsession but NOT session.subsession.lifecycle.
        capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      });
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        expect(connection.capabilities).toContain("session.subsession");
        expect(connection.capabilities).not.toContain("session.subsession.lifecycle");
        await connection.send({
          type: "session.open",
          requestId: "open-1",
          sessionId: "root-1",
          config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
          history: "skip",
        });
        await expect.poll(() => hasSessionReady(events), POLL_OPTIONS).toBe(true);
        const recordedInits = JSON.parse(await readFile(initLog, "utf8")) as Array<
          Record<string, unknown>
        >;
        expect(recordedInits.length).toBeGreaterThanOrEqual(2);
        for (const caps of recordedInits) {
          expect(caps).not.toHaveProperty("subagents");
        }
      } finally {
        await connection.close();
      }
    } finally {
      await runtime.stopAll();
    }
  }, 20_000);

  it("preserves archived, failed, and canceled children on reopen, settles previously-running children to State unknown, and imports unseen replayed children", async () => {
    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-replay-rules",
      providerId: "acp-replay-rules",
      agentScript: String.raw`
const readline = require("node:readline");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-rules" } });
  } else if (msg.method === "session/prompt") {
    // 1. archived-child: finishes completed (will be archived before reload)
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "archived-child", title: "Archived", state: { state: "running" } });
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "archived-child", state: { state: "idle", stopReason: "end_turn" } });
    // 2. failed-child: finishes failed
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "failed-child", title: "Failed", state: { state: "running" } });
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "failed-child", state: { state: "idle", stopReason: "error", error: { message: "boom" } } });
    // 3. canceled-child: finishes canceled
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "canceled-child", title: "Canceled", state: { state: "running" } });
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "canceled-child", state: { state: "idle", stopReason: "cancelled" } });
    // 4. running-child: stays running across simulated crash/reload
    update("native-rules", { sessionUpdate: "subagent_update", sessionId: "running-child", title: "Still Running", state: { state: "running" } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/load") {
    // Re-announce all 4 stored children + 1 brand-new unseen child during replay!
    for (const [id, title] of [
      ["archived-child", "Archived"],
      ["failed-child", "Failed"],
      ["canceled-child", "Canceled"],
      ["running-child", "Still Running"],
      ["unseen-child", "Unseen Replayed"],
    ]) {
      update(msg.params.sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: id,
        title,
        state: { state: "running" },
      });
    }
    update("unseen-child", {
      sessionUpdate: "agent_message_chunk",
      messageId: "u-1",
      content: { type: "text", text: "Recovered unseen timeline" },
    });
    send({ id: msg.id, result: {} });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-replay-rules", directory);
    const storageDir = await createManagedTempDir("paseo-acp-replay-storage-");
    const logger = pino({ level: "silent" });
    const storage = new AgentStorage(storageDir, logger);
    const timelineBackend = new DeferredTimelineBackend();
    const firstHost = await createHostedManager(runtime, "acp-replay-rules", {
      storage,
      timeline: new AgentTimeline(timelineBackend),
    });
    let secondHost: Awaited<ReturnType<typeof createHostedManager>> | null = null;

    try {
      const agent = await firstHost.manager.createAgent(
        { provider: firstHost.providerId, cwd: directory },
        undefined,
        { workspaceId: undefined },
      );
      await firstHost.manager.runAgent(agent.id, "Spawn all 4");
      await expect
        .poll(() => firstHost.manager.listProviderSubagents(agent.id), POLL_OPTIONS)
        .toHaveLength(4);

      // Archive archived-child before simulating a daemon restart without closing the chat.
      const archiveResult = await firstHost.manager.archiveProviderSubagents(agent.id, {
        subagentIds: ["archived-child"],
      });
      expect(archiveResult.archived).toHaveLength(1);
      const archivedBefore = (
        await firstHost.manager.listProviderSubagents(agent.id, { includeArchived: true })
      ).find((c) => c.id === "archived-child")!;
      expect(archivedBefore.archivedAt).toBeTruthy();

      const beforeReopen = await firstHost.manager.listProviderSubagents(agent.id, {
        includeArchived: true,
      });
      expect(beforeReopen.find((c) => c.id === "running-child")?.status).toBe("running");

      // Flush persisted state, then reopen in a second manager over the same storage and timeline
      // without closing the first chat (leaving running-child stored as "running").
      await firstHost.manager.flush();
      await storage.flush();

      secondHost = await createHostedManager(runtime, "acp-replay-rules", {
        storage,
        timeline: new AgentTimeline(timelineBackend),
      });
      await ensureAgentLoaded(agent.id, {
        agentManager: secondHost.manager,
        agentStorage: storage,
        logger,
      });
      await secondHost.manager.flush();

      const afterReopen = await secondHost.manager.listProviderSubagents(agent.id, {
        includeArchived: true,
      });
      // Archived child keeps its exact archivedAt.
      const archivedAfter = afterReopen.find((c) => c.id === "archived-child")!;
      expect(archivedAfter.archivedAt).toBe(archivedBefore.archivedAt);
      expect(archivedAfter.status).toBe("completed");
      // Failed & canceled children are untouched.
      expect(afterReopen.find((c) => c.id === "failed-child")?.status).toBe("failed");
      expect(afterReopen.find((c) => c.id === "canceled-child")?.status).toBe("canceled");
      // Previously-running stored child settles to "completed" / "State unknown".
      expect(afterReopen.find((c) => c.id === "running-child")).toMatchObject({
        title: "Still Running",
        status: "completed",
        subtitle: "State unknown",
      });
      // Unseen replayed child was imported with its full timeline.
      const unseen = afterReopen.find((c) => c.id === "unseen-child")!;
      expect(unseen).toMatchObject({
        id: "unseen-child",
        title: "Unseen Replayed",
        status: "completed",
        subtitle: "State unknown",
      });
      const unseenTimeline = await secondHost.manager.fetchProviderSubagentTimeline(
        agent.id,
        "unseen-child",
      );
      expect(unseenTimeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Recovered unseen timeline" }),
      );
    } finally {
      await closeManagerAgents(firstHost.manager);
      if (secondHost) await closeManagerAgents(secondHost.manager);
      await firstHost.plugins.shutdown();
      await secondHost?.plugins.shutdown();
      await storage.flush().catch(() => undefined);
      await runtime.stopAll();
    }
  }, 30_000);

  it("settles active children and pending child permissions on session.close and unexpected process exit through PluginRuntime", async () => {
    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-settlement-host",
      providerId: "acp-settlement",
      agentScript: String.raw`
const readline = require("node:readline");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-settle" } });
  } else if (msg.method === "session/prompt") {
    const mode = msg.params.prompt?.[0]?.text ?? "close";
    if (mode === "crash-now") {
      process.exit(1);
    }
    update("native-settle", {
      sessionUpdate: "subagent_update",
      sessionId: "bg-worker",
      title: "Background Worker",
      state: { state: "running" },
    });
    send({
      id: "perm-bg",
      method: "session/request_permission",
      params: {
        sessionId: "bg-worker",
        toolCall: { toolCallId: "bg-call", title: "Write file" },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-settlement-host", directory);
    const { providerId, plugins, manager } = await createHostedManager(
      runtime,
      "acp-settlement-host",
    );

    try {
      // 1. Unexpected process exit while child is running with a pending permission.
      const crashAgent = await manager.createAgent(
        { provider: providerId, cwd: directory },
        undefined,
        { workspaceId: undefined },
      );
      await manager.runAgent(crashAgent.id, "start");
      await expect
        .poll(() => manager.getPendingPermissions(crashAgent.id), POLL_OPTIONS)
        .toHaveLength(1);
      expect(await manager.listProviderSubagents(crashAgent.id)).toMatchObject([
        { id: "bg-worker", status: "running" },
      ]);
      // Trigger immediate child process exit on next prompt.
      await manager.runAgent(crashAgent.id, "crash-now").catch(() => undefined);
      await expect
        .poll(() => findSubagentById(manager, crashAgent.id, "bg-worker"), POLL_OPTIONS)
        .toMatchObject({ status: "completed", subtitle: "Disconnected" });
      await expect
        .poll(() => manager.getPendingPermissions(crashAgent.id).length, POLL_OPTIONS)
        .toBe(0);

      // 2. Explicit PluginAgentSession.close() settles active child and resolves pending permission.
      const directClient = plugins.clients()[providerId]!;
      const directSession = await directClient.createSession({
        provider: providerId,
        cwd: directory,
      });
      const closeEvents: Array<{ type: string; event?: unknown; requestId?: string }> = [];
      directSession.subscribe((event) => {
        closeEvents.push(event as { type: string; event?: unknown; requestId?: string });
      });
      await directSession.run("start");
      await expect.poll(() => directSession.getPendingPermissions(), POLL_OPTIONS).toHaveLength(1);
      await directSession.close();
      expect(closeEvents).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "upsert",
            id: "bg-worker",
            status: "completed",
            subtitle: "Disconnected",
          }),
        }),
      );
      expect(closeEvents).toContainEqual(
        expect.objectContaining({
          type: "permission_resolved",
        }),
      );
    } finally {
      await Promise.all(manager.listAgents().map((a) => manager.closeAgent(a.id)));
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);

  it("preserves settled child outcomes and disconnects running children when the plugin host process exits", async () => {
    const pidFile = path.join(await createManagedTempDir("paseo-acp-host-exit-"), "worker.pid");
    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-host-exit",
      providerId: "acp-host-exit",
      agentScript: String.raw`
const readline = require("node:readline");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-host-exit" } });
  } else if (msg.method === "session/prompt") {
    update("native-host-exit", { sessionUpdate: "subagent_update", sessionId: "done-child", title: "Done", state: { state: "running" } });
    update("native-host-exit", { sessionUpdate: "subagent_update", sessionId: "done-child", state: { state: "idle", stopReason: "end_turn" } });
    update("native-host-exit", { sessionUpdate: "subagent_update", sessionId: "canceled-child", title: "Canceled", state: { state: "running" } });
    update("native-host-exit", { sessionUpdate: "subagent_update", sessionId: "canceled-child", state: { state: "idle", stopReason: "cancelled" } });
    update("native-host-exit", { sessionUpdate: "subagent_update", sessionId: "active-child", title: "Active", state: { state: "running" } });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
      pluginSource: `import { writeFileSync } from "node:fs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: "acp-host-exit",
    label: "ACP Host Exit",
    command: [process.execPath, __AGENT_PATH__],
  }));
  return () => {};
}
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-host-exit", directory);
    const { providerId, plugins, manager } = await createHostedManager(runtime, "acp-host-exit");

    try {
      const agent = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(agent.id, "Spawn finished and running children");
      await expect
        .poll(() => manager.listProviderSubagents(agent.id), POLL_OPTIONS)
        .toHaveLength(3);

      // Kill the plugin worker subprocess itself so PluginRuntime.handleChildClose emits
      // session.runtime_failed for the root and every still-open ACP child session.
      const workerPid = Number((await readFile(pidFile, "utf8")).trim());
      process.kill(workerPid, "SIGKILL");

      await expect
        .poll(() => findSubagentById(manager, agent.id, "active-child"), POLL_OPTIONS)
        .toMatchObject({ status: "completed", subtitle: "Disconnected" });

      const allAfterExit = await manager.listProviderSubagents(agent.id);
      expect(allAfterExit.find((c) => c.id === "done-child")).toMatchObject({
        status: "completed",
        subtitle: null,
      });
      expect(allAfterExit.find((c) => c.id === "canceled-child")).toMatchObject({
        status: "canceled",
        subtitle: null,
      });
      expect(allAfterExit.find((c) => c.id === "active-child")).toMatchObject({
        status: "completed",
        subtitle: "Disconnected",
      });
    } finally {
      await closeManagerAgents(manager);
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);

  it("propagates nested children, permission/elicitation isolation, post-cancel tool updates, session_message, and session tool linking through PluginRuntime", async () => {
    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-full-host",
      providerId: "acp-full",
      agentScript: String.raw`
const readline = require("node:readline");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-full" } });
  } else if (msg.method === "session/prompt") {
    const cmd = msg.params.prompt?.[0]?.text ?? "spawn";
    if (cmd === "spawn") {
      update("native-full", {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: "Lead Worker",
        description: "Coordinates",
        state: { state: "running" },
      });
      update("child-1", {
        sessionUpdate: "subagent_update",
        sessionId: "grandchild-1",
        title: "Leaf Worker",
        state: { state: "running" },
      });
      update("native-full", {
        sessionUpdate: "tool_call",
        toolCallId: "spawn-1",
        name: "Agent",
        title: "Launch worker",
        status: "completed",
        content: [{ type: "session", sessionId: "child-1" }],
      });
      update("child-1", {
        sessionUpdate: "tool_call",
        toolCallId: "c1-write",
        name: "Write",
        title: "Write file",
        kind: "edit",
        status: "in_progress",
        rawInput: { filePath: "/repo/out.txt", newText: "hi" },
      });
      send({
        id: "perm-c1",
        method: "session/request_permission",
        params: {
          sessionId: "child-1",
          toolCall: { toolCallId: "c1-write", title: "Write file" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
      });
      send({
        id: "elicit-gc1",
        method: "elicitation/create",
        params: {
          sessionId: "grandchild-1",
          mode: "form",
          message: "Confirm mode",
          requestedSchema: {
            type: "object",
            properties: { ok: { type: "boolean", title: "Proceed?" } },
            required: ["ok"],
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    } else if (cmd === "cancel-c1") {
      update("native-full", {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        state: { state: "idle", stopReason: "cancelled" },
      });
      update("child-1", {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1-write",
        status: "completed",
        rawOutput: { written: true },
      });
      update("child-1", {
        sessionUpdate: "subagent_update",
        sessionId: "grandchild-1",
        state: { state: "idle", stopReason: "end_turn" },
      });
      update("native-full", {
        sessionUpdate: "session_message",
        messageId: "reply-post-idle",
        senderSessionId: "child-1",
        recipientSessionId: "native-full",
        content: [{ type: "text", text: "Final summary" }],
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    }
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-full-host", directory);
    const { providerId, plugins, manager } = await createHostedManager(runtime, "acp-full-host");

    try {
      const agent = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(agent.id, "spawn");

      await expect
        .poll(() => manager.listProviderSubagents(agent.id), POLL_OPTIONS)
        .toHaveLength(2);
      await expect
        .poll(() => manager.getPendingPermissions(agent.id), POLL_OPTIONS)
        .toHaveLength(2);

      expect(await manager.listProviderSubagents(agent.id)).toMatchObject([
        {
          id: "child-1",
          parentSubagentId: null,
          toolCallId: "spawn-1",
          title: "Lead Worker",
          status: "running",
        },
        {
          id: "grandchild-1",
          parentSubagentId: "child-1",
          title: "Leaf Worker",
          status: "running",
        },
      ]);

      // Canceling child-1 clears ONLY child-1's permission, leaving grandchild-1's elicitation open!
      await manager.runAgent(agent.id, "cancel-c1");
      await expect
        .poll(() => manager.getPendingPermissions(agent.id), POLL_OPTIONS)
        .toHaveLength(1);
      const remaining = manager.getPendingPermissions(agent.id)[0]!;
      expect(remaining.kind).toBe("question");
      expect(remaining.title).toContain("Leaf Worker:");

      // Answer grandchild-1 elicitation cleanly.
      await manager.respondToPermission(agent.id, remaining.id, {
        behavior: "allow",
        updatedInput: { answers: { Question: "Yes" } },
      });
      await expect
        .poll(() => manager.getPendingPermissions(agent.id), POLL_OPTIONS)
        .toHaveLength(0);

      // Post-cancel tool_call_update updated child-1's tool call to completed.
      const childTimeline = await manager.fetchProviderSubagentTimeline(agent.id, "child-1");
      expect(childTimeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          callId: "c1-write",
          status: "completed",
        }),
      );

      // Post-idle incoming session_message arrived on parent timeline as info notification.
      const parentTimeline = await manager.fetchTimeline(agent.id);
      expect(parentTimeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({
          type: "notification",
          level: "info",
          message: "From Lead Worker:\nFinal summary",
        }),
      );
      expect(parentTimeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          callId: "spawn-1",
          detail: expect.objectContaining({
            type: "sub_agent",
            childSessionId: "child-1",
            description: "Lead Worker",
          }),
        }),
      );
    } finally {
      await Promise.all(manager.listAgents().map((a) => manager.closeAgent(a.id)));
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);

  it("preserves Grok/Antigravity observer precedence and unknown vendor updates through PluginRuntime", async () => {
    const initCapsLog = path.join(
      await createManagedTempDir("paseo-acp-observer-init-"),
      "init.json",
    );

    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-observer-host",
      providerId: "acp-observer",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const initCapsLog = ${JSON.stringify(initCapsLog)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    const prev = fs.existsSync(initCapsLog) ? JSON.parse(fs.readFileSync(initCapsLog, "utf8")) : [];
    prev.push(msg.params.clientCapabilities);
    fs.writeFileSync(initCapsLog, JSON.stringify(prev), "utf8");
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-obs" } });
  } else if (msg.method === "session/prompt") {
    update("native-obs", { sessionUpdate: "subagent_spawned", subagent_id: "grok-child-1", title: "Grok Worker" });
    update("grok-child-1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Observer child msg" } });
    update("native-obs", { sessionUpdate: "subagent_finished", subagent_id: "grok-child-1" });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
      pluginSource: `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: "acp-observer",
    label: "ACP Observer",
    command: [process.execPath, __AGENT_PATH__],
    transformers: [{
      createSessionObserver(context) {
        return {
          onNotification({ method, params }) {
            if (method !== "session/update" || !params || typeof params !== "object") return;
            const record = params as { sessionId?: string; update?: Record<string, unknown> };
            const u = record.update;
            if (!u) return;
            if (u.sessionUpdate === "subagent_spawned") {
              context.emit({
                type: "session.opened",
                sessionId: String(u.subagent_id),
                parentSessionId: context.sessionId,
                capabilities: [],
                restoration: "parent",
                title: String(u.title ?? ""),
                cwd: context.cwd,
              });
            } else if (record.sessionId === "grok-child-1" && u.sessionUpdate === "agent_message_chunk") {
              const text = (u.content as { text?: string })?.text ?? "";
              context.emit({
                type: "timeline.item",
                sessionId: "grok-child-1",
                item: { type: "assistant_message", id: "obs-m1", text },
              });
            } else if (u.sessionUpdate === "subagent_finished") {
              context.emit({ type: "session.closed", sessionId: String(u.subagent_id) });
            }
          },
        };
      },
    }],
  }));
  return () => {};
}
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-observer-host", directory);
    const { providerId, plugins, manager } = await createHostedManager(
      runtime,
      "acp-observer-host",
    );

    try {
      const agent = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(agent.id, "Trigger observer");
      await expect
        .poll(() => manager.listProviderSubagents(agent.id), POLL_OPTIONS)
        .toHaveLength(1);
      expect(await manager.listProviderSubagents(agent.id)).toMatchObject([
        { id: "grok-child-1", title: "Grok Worker", status: "completed" },
      ]);
      const timeline = await manager.fetchProviderSubagentTimeline(agent.id, "grok-child-1");
      expect(timeline.rows.map((r) => r.item)).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Observer child msg" }),
      );
      const recordedInits = JSON.parse(await readFile(initCapsLog, "utf8")) as Array<
        Record<string, unknown>
      >;
      for (const caps of recordedInits) {
        expect(caps).not.toHaveProperty("subagents");
      }
    } finally {
      await Promise.all(manager.listAgents().map((a) => manager.closeAgent(a.id)));
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 20_000);

  it("preserves 0 ms post-load live child updates across reload (running and cancelled), daemon restart, and import", async () => {
    const modeFile = path.join(await createManagedTempDir("paseo-acp-post-load-"), "mode.json");
    const setLoadMode = async (mode: {
      title: string;
      state: { state: "running" } | { state: "idle"; stopReason: "cancelled" };
      liveRow: string;
    }) => {
      await writeFile(modeFile, JSON.stringify(mode), "utf8");
    };

    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-post-load-live",
      providerId: "acp-post-load-live",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const modeFile = ${JSON.stringify(modeFile)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-post-load" } });
  } else if (msg.method === "session/prompt") {
    update("native-post-load", {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: "Child",
      state: { state: "running" },
    });
    update("child-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-old",
      content: { type: "text", text: "OLD ROW" },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/load") {
    update(msg.params.sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: "Child",
      state: { state: "running" },
    });
    update("child-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-old",
      content: { type: "text", text: "OLD ROW" },
    });
    send({ id: msg.id, result: {} });
    // Emit live current state 0 ms after the session/load response.
    const mode = JSON.parse(fs.readFileSync(modeFile, "utf8"));
    update(msg.params.sessionId, {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: mode.title,
      state: mode.state,
    });
    update("child-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-live-" + mode.liveRow,
      content: { type: "text", text: mode.liveRow },
    });
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const storageDir = await createManagedTempDir("paseo-acp-post-load-storage-");
    const logger = pino({ level: "silent" });
    const storage = new AgentStorage(storageDir, logger);
    const timelineBackend = new DeferredTimelineBackend();
    const timeline = new AgentTimeline(timelineBackend);
    const runtime1 = createTestRuntime();
    await runtime1.startPlugin("acp-post-load-live", directory);
    const host1 = await createHostedManager(runtime1, "acp-post-load-live", { storage, timeline });

    try {
      const agent = await host1.manager.createAgent(
        { provider: host1.providerId, cwd: directory },
        undefined,
        { workspaceId: undefined },
      );
      await host1.manager.runAgent(agent.id, "Spawn child");
      await expect
        .poll(() => findSubagentById(host1.manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Child", status: "running" });

      // 1. Reload + running 0 ms after session/load response.
      await setLoadMode({
        title: "Renamed Running",
        state: { state: "running" },
        liveRow: "LIVE RUNNING",
      });
      await host1.manager.reloadAgentSession(agent.id);
      await expect
        .poll(() => findSubagentById(host1.manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Renamed Running", status: "running" });
      await expect
        .poll(
          () =>
            subagentTimelineItems({
              manager: host1.manager,
              agentId: agent.id,
              subagentId: "child-1",
            }),
          POLL_OPTIONS,
        )
        .toContainEqual(
          expect.objectContaining({ type: "assistant_message", text: "LIVE RUNNING" }),
        );

      // 2. Reload + cancelled 0 ms after session/load response.
      await setLoadMode({
        title: "Renamed Canceled",
        state: { state: "idle", stopReason: "cancelled" },
        liveRow: "LIVE CANCELED",
      });
      await host1.manager.reloadAgentSession(agent.id);
      await expect
        .poll(() => findSubagentById(host1.manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Renamed Canceled", status: "canceled" });
      await expect
        .poll(
          () =>
            subagentTimelineItems({
              manager: host1.manager,
              agentId: agent.id,
              subagentId: "child-1",
            }),
          POLL_OPTIONS,
        )
        .toContainEqual(
          expect.objectContaining({ type: "assistant_message", text: "LIVE CANCELED" }),
        );

      // 3. Import + running 0 ms after session/load response.
      const persistence = host1.manager.getAgent(agent.id)!.persistence!;
      await setLoadMode({
        title: "Renamed Import",
        state: { state: "running" },
        liveRow: "LIVE IMPORT",
      });
      const imported = await host1.manager.importProviderSession({
        provider: host1.providerId,
        cwd: directory,
        providerHandleId: persistence.sessionId,
        workspaceId: "",
        assertWorkspaceActive: async () => {},
      });
      await expect
        .poll(() => findSubagentById(host1.manager, imported.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({
          id: "child-1",
          title: "Renamed Import",
          status: "running",
          subtitle: null,
        });
      await expect
        .poll(
          () =>
            subagentTimelineItems({
              manager: host1.manager,
              agentId: imported.id,
              subagentId: "child-1",
            }),
          POLL_OPTIONS,
        )
        .toContainEqual(
          expect.objectContaining({ type: "assistant_message", text: "LIVE IMPORT" }),
        );

      // Seed agent in storage with child-1 stored as "running" (simulating daemon crash without close).
      await setLoadMode({
        title: "Child",
        state: { state: "running" },
        liveRow: "BEFORE RESTART",
      });
      await host1.manager.reloadAgentSession(agent.id);
      await expect
        .poll(() => findSubagentById(host1.manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", status: "running" });

      await host1.manager.flush();
      await storage.flush();

      const agentId = agent.id;
      await host1.plugins.shutdown();
      await runtime1.stopAll();

      // 4. Daemon restart with child stored running + running 0 ms after session/load response.
      await setLoadMode({
        title: "Renamed Restart",
        state: { state: "running" },
        liveRow: "LIVE RESTART",
      });
      const runtime2 = createTestRuntime();
      await runtime2.startPlugin("acp-post-load-live", directory);
      const host2 = await createHostedManager(runtime2, "acp-post-load-live", {
        storage,
        timeline: new AgentTimeline(timelineBackend),
      });
      try {
        await ensureAgentLoaded(agentId, {
          agentManager: host2.manager,
          agentStorage: storage,
          logger,
        });
        await expect
          .poll(() => findSubagentById(host2.manager, agentId, "child-1"), POLL_OPTIONS)
          .toMatchObject({
            id: "child-1",
            title: "Renamed Restart",
            status: "running",
            subtitle: null,
          });
        await expect
          .poll(
            () =>
              subagentTimelineItems({
                manager: host2.manager,
                agentId,
                subagentId: "child-1",
              }),
            POLL_OPTIONS,
          )
          .toContainEqual(
            expect.objectContaining({ type: "assistant_message", text: "LIVE RESTART" }),
          );
      } finally {
        await closeManagerAgents(host2.manager);
        await host2.plugins.shutdown();
        await runtime2.stopAll();
      }
    } finally {
      await closeManagerAgents(host1.manager);
      await host1.plugins.shutdown();
      await runtime1.stopAll();
    }
  }, 45_000);

  it("preserves live child updates arriving before and right after session/resume response on resume-only agents", async () => {
    const modeFile = path.join(await createManagedTempDir("paseo-acp-resume-live-"), "mode.json");
    const setResumeMode = async (mode: {
      timing: "before" | "after";
      title: string;
      liveRow: string;
    }) => {
      await writeFile(modeFile, JSON.stringify(mode), "utf8");
    };

    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-resume-live",
      providerId: "acp-resume-live",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const modeFile = ${JSON.stringify(modeFile)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, sessionCapabilities: { resume: {} } },
      },
    });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-resume-only" } });
  } else if (msg.method === "session/prompt") {
    update("native-resume-only", {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: "Child",
      state: { state: "running" },
    });
    update("child-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-old",
      content: { type: "text", text: "OLD ROW" },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/resume") {
    const mode = JSON.parse(fs.readFileSync(modeFile, "utf8"));
    const emitLive = () => {
      update(msg.params.sessionId, {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: mode.title,
        state: { state: "running" },
      });
      update("child-1", {
        sessionUpdate: "agent_message_chunk",
        messageId: "m-live-" + mode.liveRow,
        content: { type: "text", text: mode.liveRow },
      });
    };
    if (mode.timing === "before") {
      emitLive();
      send({ id: msg.id, result: {} });
    } else {
      send({ id: msg.id, result: {} });
      emitLive();
    }
  } else if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-resume-live", directory);
    const { providerId, plugins, manager } = await createHostedManager(runtime, "acp-resume-live");

    try {
      const agent = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(agent.id, "Spawn child");
      await expect
        .poll(() => findSubagentById(manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Child", status: "running" });

      // 1. Live update BEFORE session/resume response.
      await setResumeMode({
        timing: "before",
        title: "Renamed Before",
        liveRow: "LIVE BEFORE",
      });
      await manager.reloadAgentSession(agent.id);
      await expect
        .poll(() => findSubagentById(manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Renamed Before", status: "running" });
      await expect
        .poll(
          () => subagentTimelineItems({ manager, agentId: agent.id, subagentId: "child-1" }),
          POLL_OPTIONS,
        )
        .toContainEqual(
          expect.objectContaining({ type: "assistant_message", text: "LIVE BEFORE" }),
        );

      // 2. Live update 0 ms AFTER session/resume response.
      await setResumeMode({
        timing: "after",
        title: "Renamed After",
        liveRow: "LIVE AFTER",
      });
      await manager.reloadAgentSession(agent.id);
      await expect
        .poll(() => findSubagentById(manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Renamed After", status: "running" });
      await expect
        .poll(
          () => subagentTimelineItems({ manager, agentId: agent.id, subagentId: "child-1" }),
          POLL_OPTIONS,
        )
        .toContainEqual(expect.objectContaining({ type: "assistant_message", text: "LIVE AFTER" }));
    } finally {
      await closeManagerAgents(manager);
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);

  it("delivers post-quiet child updates before the first prompt when loadReplayQuietPeriodMs is configured", async () => {
    const triggerFile = path.join(
      await createManagedTempDir("paseo-acp-quiet-period-"),
      "emit-live",
    );
    const { directory } = await createAcpPluginFixture({
      pluginId: "acp-quiet-period",
      providerId: "acp-quiet-period",
      agentScript: String.raw`
const fs = require("node:fs");
const readline = require("node:readline");
const triggerFile = ${JSON.stringify(triggerFile)};
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });

let timer = null;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "native-quiet" } });
  } else if (msg.method === "session/prompt") {
    update("native-quiet", {
      sessionUpdate: "subagent_update",
      sessionId: "child-1",
      title: "Child",
      state: { state: "running" },
    });
    update("child-1", {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-old",
      content: { type: "text", text: "OLD ROW" },
    });
    send({ id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.method === "session/load") {
    send({ id: msg.id, result: {} });
    // Late replay during the quiet period.
    setTimeout(() => {
      update("native-quiet", {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: "Child",
        state: { state: "running" },
      });
      update("child-1", {
        sessionUpdate: "agent_message_chunk",
        messageId: "m-old",
        content: { type: "text", text: "OLD ROW" },
      });
    }, 10);
    // Watch for the host test to signal that reloadAgentSession finished (past quiet period, before any prompt).
    timer = setInterval(() => {
      if (!fs.existsSync(triggerFile)) return;
      clearInterval(timer);
      timer = null;
      update("native-quiet", {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: "Post Quiet",
        state: { state: "running" },
      });
      update("child-1", {
        sessionUpdate: "agent_message_chunk",
        messageId: "m-post-quiet",
        content: { type: "text", text: "POST QUIET ROW" },
      });
    }, 15);
  } else if (msg.method === "session/close") {
    if (timer) clearInterval(timer);
    send({ id: msg.id, result: {} });
  }
});
`,
      pluginSource: `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: "acp-quiet-period",
    label: "ACP Quiet Period",
    command: [process.execPath, __AGENT_PATH__],
    acpOptions: { loadReplayQuietPeriodMs: 60 },
  }));
  return () => {};
}
`,
    });

    const runtime = createTestRuntime();
    await runtime.startPlugin("acp-quiet-period", directory);
    const { providerId, plugins, manager } = await createHostedManager(runtime, "acp-quiet-period");

    try {
      const agent = await manager.createAgent({ provider: providerId, cwd: directory }, undefined, {
        workspaceId: undefined,
      });
      await manager.runAgent(agent.id, "Spawn child");
      await expect
        .poll(() => findSubagentById(manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Child", status: "running" });

      await manager.reloadAgentSession(agent.id);
      // Reload finished past loadReplayQuietPeriodMs; trigger live child updates before any prompt.
      await writeFile(triggerFile, "go", "utf8");

      await expect
        .poll(() => findSubagentById(manager, agent.id, "child-1"), POLL_OPTIONS)
        .toMatchObject({ id: "child-1", title: "Post Quiet", status: "running" });
      await expect
        .poll(
          () => subagentTimelineItems({ manager, agentId: agent.id, subagentId: "child-1" }),
          POLL_OPTIONS,
        )
        .toContainEqual(
          expect.objectContaining({ type: "assistant_message", text: "POST QUIET ROW" }),
        );
    } finally {
      await closeManagerAgents(manager);
      await plugins.shutdown();
      await runtime.stopAll();
    }
  }, 30_000);
});
