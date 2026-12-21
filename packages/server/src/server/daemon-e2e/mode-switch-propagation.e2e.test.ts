import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import {
  createDaemonTestContext,
  createTestPaseoDaemon,
  type DaemonTestContext,
} from "../test-utils/index.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import type { SessionOutboundMessage } from "../messages.js";
import type { AgentMode } from "../agent/agent-sdk-types.js";

type AgentUpdateMessage = Extract<SessionOutboundMessage, { type: "agent_update" }>;
type AgentUpdatePayload = AgentUpdateMessage["payload"];
type AgentUpsertPayload = Extract<AgentUpdatePayload, { kind: "upsert" }>;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function collectAgentUpdates(client: DaemonClient): {
  updates: AgentUpdatePayload[];
  unsub: () => void;
} {
  const updates: AgentUpdatePayload[] = [];
  const unsub = client.on("agent_update", (message) => {
    if (message.type === "agent_update") {
      updates.push(message.payload);
    }
  });
  return { updates, unsub };
}

function lastUpsertFor(
  updates: AgentUpdatePayload[],
  agentId: string,
): AgentUpsertPayload | undefined {
  return updates.findLast(
    (u): u is AgentUpsertPayload => u.kind === "upsert" && u.agent.id === agentId,
  );
}

describe("mode-switch update propagation", () => {
  let ctx: DaemonTestContext;

  beforeAll(async () => {
    ctx = await createDaemonTestContext();
  }, 30000);

  afterAll(async () => {
    if (ctx) await ctx.cleanup();
  }, 30000);

  test("agent_update event arrives with updated currentModeId after setAgentMode", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    expect(agent.currentModeId).toBe("default");

    await sleep(300);
    const beforeCount = updates.length;

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await sleep(500);

    const modeUpdate = updates
      .slice(beforeCount)
      .find(
        (u): u is AgentUpsertPayload =>
          u.kind === "upsert" &&
          u.agent.id === agent.id &&
          u.agent.currentModeId === "bypassPermissions",
      );

    expect(modeUpdate).toBeDefined();
    unsub();
  });

  test("updatedAt is bumped when mode changes", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });

    await sleep(300);

    const updatedAtBefore = lastUpsertFor(updates, agent.id)?.agent.updatedAt;

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await sleep(500);

    const updatedAtAfter = lastUpsertFor(updates, agent.id)?.agent.updatedAt;

    expect(updatedAtBefore).toBeTruthy();
    expect(updatedAtAfter).toBeTruthy();
    expect(updatedAtAfter).not.toBe(updatedAtBefore);

    unsub();
  });

  test("mode switch is visible in second client bootstrap snapshot", async () => {
    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    await sleep(200);

    await ctx.client.setAgentMode(agent.id, "plan");
    await sleep(200);

    const client2 = new DaemonClient({
      url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    });
    await client2.connect();

    const bootstrapResult = await client2.fetchAgents({
      subscribe: {},
    });

    const found = bootstrapResult.entries.find((e) => e.agent.id === agent.id);
    expect(found?.agent.currentModeId).toBe("plan");

    const { updates: client2Updates, unsub } = collectAgentUpdates(client2);

    await ctx.client.setAgentMode(agent.id, "acceptEdits");
    await sleep(500);

    const modeUpdate = client2Updates.find(
      (u): u is AgentUpsertPayload =>
        u.kind === "upsert" && u.agent.id === agent.id && u.agent.currentModeId === "acceptEdits",
    );
    expect(modeUpdate).toBeDefined();

    unsub();
    await client2.close();
  });

  test("rapid mode switches settle to the final value", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });

    await ctx.client.setAgentMode(agent.id, "bypassPermissions");
    await ctx.client.setAgentMode(agent.id, "plan");
    await ctx.client.setAgentMode(agent.id, "acceptEdits");

    await sleep(500);

    expect(lastUpsertFor(updates, agent.id)?.agent.currentModeId).toBe("acceptEdits");

    unsub();
  });

  test("mode switch immediately after creation reflects correct mode", async () => {
    const { updates, unsub } = collectAgentUpdates(ctx.client);

    const agent = await ctx.client.createAgent({
      provider: "claude",
      cwd: "/tmp",
      modeId: "default",
    });
    await ctx.client.setAgentMode(agent.id, "bypassPermissions");

    await sleep(500);

    expect(lastUpsertFor(updates, agent.id)?.agent.currentModeId).toBe("bypassPermissions");

    unsub();
  });

  test("idle agents keep availableModes across daemon restart, stay lazy on listCommands, and apply mode switch before next prompt", async () => {
    const paseoHomeRoot = await createTempDir("paseo-idle-modes-restart-");
    const workDir = await createTempDir("paseo-idle-modes-work-");
    const customOpenCodeModes: AgentMode[] = [
      { id: "plan", label: "Plan" },
      { id: "build", label: "Build" },
      { id: "ops", label: "ops" },
    ];
    const observedRunModes: string[] = [];

    const makeClients = () => {
      const base = createTestAgentClients({
        onStartTurn: (_prompt, config) => {
          if (config.provider === "opencode" && config.modeId) {
            observedRunModes.push(config.modeId);
          }
        },
      });
      const opencodeBase = base.opencode!;
      const wrapOpenCodeSession = (
        session: Awaited<ReturnType<typeof opencodeBase.createSession>>,
      ) =>
        Object.assign(session, {
          getAvailableModes: async () => customOpenCodeModes,
        });
      const opencode = {
        ...opencodeBase,
        isAvailable: () => opencodeBase.isAvailable(),
        fetchCatalog: async (options: Parameters<typeof opencodeBase.fetchCatalog>[0]) => ({
          ...(await opencodeBase.fetchCatalog(options)),
          modes: customOpenCodeModes,
        }),
        createSession: async (...args: Parameters<typeof opencodeBase.createSession>) =>
          wrapOpenCodeSession(await opencodeBase.createSession(...args)),
        resumeSession: async (...args: Parameters<typeof opencodeBase.resumeSession>) =>
          wrapOpenCodeSession(await opencodeBase.resumeSession(...args)),
        listCommands: opencodeBase.listCommands?.bind(opencodeBase),
      };
      const piBase = createTestAgentClient("pi");
      const wrapPiSession = (session: Awaited<ReturnType<typeof piBase.createSession>>) =>
        Object.assign(session, { getAvailableModes: async () => [] as AgentMode[] });
      const pi = {
        ...piBase,
        isAvailable: () => piBase.isAvailable(),
        fetchCatalog: async (options: Parameters<typeof piBase.fetchCatalog>[0]) => ({
          ...(await piBase.fetchCatalog(options)),
          modes: [] as AgentMode[],
        }),
        createSession: async (...args: Parameters<typeof piBase.createSession>) =>
          wrapPiSession(await piBase.createSession(...args)),
        resumeSession: async (...args: Parameters<typeof piBase.resumeSession>) =>
          wrapPiSession(await piBase.resumeSession(...args)),
      };
      return { ...base, opencode, pi };
    };

    const daemon1 = await createTestPaseoDaemon({
      paseoHomeRoot,
      workDir,
      cleanup: false,
      agentClients: makeClients(),
    });
    const client1 = new DaemonClient({ url: `ws://127.0.0.1:${daemon1.port}/ws` });
    let openCodeId = "";
    let legacyClaudeId = "";
    let piId = "";
    try {
      await client1.connect();
      const openCodeAgent = await client1.createAgent({
        provider: "opencode",
        cwd: workDir,
        modeId: "plan",
        model: "test-model",
      });
      openCodeId = openCodeAgent.id;
      await client1.sendMessage(openCodeId, "hello");
      await client1.waitForFinish(openCodeId, { timeoutMs: 10_000 });

      const claudeAgent = await client1.createAgent({
        provider: "claude",
        cwd: workDir,
        modeId: "default",
        model: "haiku",
      });
      legacyClaudeId = claudeAgent.id;
      await client1.sendMessage(legacyClaudeId, "hello");
      await client1.waitForFinish(legacyClaudeId, { timeoutMs: 10_000 });

      const piAgent = await client1.createAgent({
        provider: "pi",
        cwd: workDir,
        model: "test-model",
      });
      piId = piAgent.id;
      await client1.sendMessage(piId, "hello");
      await client1.waitForFinish(piId, { timeoutMs: 10_000 });
    } finally {
      await client1.close();
      await daemon1.close();
    }

    // Simulate a pre-fix legacy agent record on disk (no `availableModes` field).
    const agentsDir = path.join(daemon1.paseoHome, "agents");
    let strippedLegacy = false;
    for (const dir of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(agentsDir, dir.name, `${legacyClaudeId}.json`);
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
        delete parsed.availableModes;
        writeFileSync(candidate, JSON.stringify(parsed, null, 2));
        strippedLegacy = true;
      } catch {
        // not in this project subdir
      }
    }
    expect(strippedLegacy).toBe(true);

    // Restart daemon against the same PASEO_HOME so all agents start unloaded.
    const daemon2 = await createTestPaseoDaemon({
      paseoHomeRoot,
      workDir,
      cleanup: false,
      agentClients: makeClients(),
    });
    const client2 = new DaemonClient({ url: `ws://127.0.0.1:${daemon2.port}/ws` });
    try {
      await client2.connect();
      const fetched = await client2.fetchAgents({ subscribe: {} });
      const openCodeEntry = fetched.entries.find((e) => e.agent.id === openCodeId);
      const legacyClaudeEntry = fetched.entries.find((e) => e.agent.id === legacyClaudeId);
      const piEntry = fetched.entries.find((e) => e.agent.id === piId);

      // Persisted custom OpenCode modes and legacy Claude fallback modes are both restored;
      // Pi stays empty (no mode picker).
      expect(openCodeEntry?.agent.availableModes.map((m) => m.id)).toEqual([
        "plan",
        "build",
        "ops",
      ]);
      expect(legacyClaudeEntry?.agent.availableModes.length).toBeGreaterThan(0);
      expect(piEntry?.agent.availableModes).toEqual([]);

      // All three agents remain unloaded, even after reading timeline and listing slash commands.
      await client2.fetchAgentTimeline(openCodeId, { limit: 20 });
      await client2.listCommands(openCodeId);
      expect(daemon2.daemon.agentManager.getAgent(openCodeId)).toBeNull();
      expect(daemon2.daemon.agentManager.getAgent(legacyClaudeId)).toBeNull();
      expect(daemon2.daemon.agentManager.getAgent(piId)).toBeNull();

      // Switch mode on the unloaded OpenCode agent before sending the next prompt.
      await client2.setAgentMode(openCodeId, "build");
      const afterSwitch = await client2.fetchAgent(openCodeId);
      expect(afterSwitch?.agent.currentModeId).toBe("build");
      expect(afterSwitch?.agent.availableModes.map((m) => m.id)).toEqual(["plan", "build", "ops"]);

      // Send the next turn and confirm it executes with the newly switched mode.
      observedRunModes.length = 0;
      await client2.sendMessage(openCodeId, "next prompt after mode switch");
      await client2.waitForFinish(openCodeId, { timeoutMs: 10_000 });
      expect(observedRunModes).toEqual(["build"]);
    } finally {
      await client2.close();
      await daemon2.close();
      await removeTempDir(paseoHomeRoot);
      await removeTempDir(workDir);
    }
  }, 30_000);
});
