import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";

import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { AgentNotFoundError, ensureAgentLoaded, loadAgentHistory } from "./agent-loading.js";
import { startAgentRun } from "./agent-prompt.js";
import { toAgentPayload } from "./agent-projections.js";
import {
  TestAgentStorage as AgentStorage,
  withHomeAgentStorage,
} from "../test-utils/agent-storage.js";
import { AgentTimeline } from "./timeline/index.js";
import { createProviderInstanceStorage } from "./provider-instances/index.js";
import { buildProviderRegistry } from "./provider-registry.js";
import { createClaudeInstanceHooks } from "./providers/claude/instance-hooks.js";
import { openProviderInstanceTestDatabase } from "../test-utils/provider-instance.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";
import { readAllAgentTimelineItems } from "./timeline/testing.js";

test("loads archived records for history and active records with the interactive default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-purpose-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClient("pi");

  const resumeOptions: Array<AgentResumeSessionOptions | undefined> = [];
  const launchContexts: AgentLaunchContext[] = [];
  const resolvedWorkspaceIds: string[] = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => {
      launchContexts.push(launchContext ?? {});
      return await baseClient.createSession(config, launchContext);
    },
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> => {
      resumeOptions.push(options);
      launchContexts.push(launchContext ?? {});
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { pi: client },
    registry: storage,
    resolveWorkspaceProjectResourceApproval: async (workspaceId) => {
      resolvedWorkspaceIds.push(workspaceId);
      return workspaceId === "workspace-active";
    },
    logger,
  });

  const archivedId = "00000000-0000-4000-8000-000000000301";
  const activeId = "00000000-0000-4000-8000-000000000302";

  try {
    const archived = await manager.createAgent({ provider: "pi", cwd: root }, archivedId, {
      workspaceId: "workspace-archived",
    });
    await manager.archiveAgent(archived.id);

    const active = await manager.createAgent({ provider: "pi", cwd: root }, activeId, {
      workspaceId: "workspace-active",
    });
    await manager.closeAgent(active.id);

    await ensureAgentLoaded(archived.id, { agentManager: manager, agentStorage: storage, logger });
    await ensureAgentLoaded(active.id, { agentManager: manager, agentStorage: storage, logger });

    expect(resumeOptions).toEqual([
      { purpose: "history", authoritativeConfig: true },
      { purpose: "interactive", authoritativeConfig: true },
    ]);
    expect(resolvedWorkspaceIds).toEqual(["workspace-active"]);
    expect(launchContexts[2]?.approveProjectResources).toBeUndefined();
    expect(launchContexts[3]?.approveProjectResources).toBe(true);
  } finally {
    await Promise.all([
      manager.closeAgent(archivedId).catch(() => undefined),
      manager.closeAgent(activeId).catch(() => undefined),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("resuming a stored agent keeps its unread flag and its last-activity time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-resume-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000401";
  const lastActive = "2026-01-02T03:04:05.000Z";
  const markedUnread = "2026-01-09T03:04:05.000Z";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await storage.get(agentId);
    if (!stored) {
      throw new Error("expected a stored agent");
    }
    // The agent finished days ago, and was marked unread later without being opened, which
    // moves `updatedAt` on its own. Clients already hold that newer time, and
    // `acceptAgentDirectoryUpdate` drops anything older, so the resumed agent must not come
    // back carrying only `lastActivityAt`.
    await storage.upsert({
      ...stored,
      updatedAt: markedUnread,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });

    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();

    // Loading the runtime is neither the agent working nor the user reading the chat.
    // Forging either rewrites the workspace's "last used" and drops it out of Ready to review.
    const resumed = await storage.get(agentId);
    expect(resumed?.requiresAttention).toBe(true);
    expect(resumed?.attentionReason).toBe("finished");
    expect(resumed?.updatedAt).toBe(markedUnread);
    expect(resumed?.lastActivityAt).toBe(lastActive);
    expect(manager.getAgent(agentId)?.attention.requiresAttention).toBe(true);
    expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(markedUnread);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

/** A manager over a duplicate of Claude named "Claude Work", built the way the daemon builds it. */
function claudeWorkManager(input: {
  root: string;
  storage: AgentStorage;
  credentialSource: "cli_login" | "api_key";
  hooks?: ProviderInstanceHooks;
}): AgentManager {
  const logger = createTestLogger();
  const providers = buildProviderRegistry(logger, {
    builtinInstanceHooks: { claude: input.hooks ?? createClaudeInstanceHooks() },
    instanceStorage: createProviderInstanceStorage({
      paseoHome: input.root,
      database: openProviderInstanceTestDatabase(),
    }),
    providerOverrides: {
      "claude-work": {
        extends: "claude",
        label: "Claude Work",
        instanceSettings: { credentialSource: input.credentialSource },
      },
    },
  });
  return new AgentManager({
    clients: { "claude-work": providers["claude-work"]!.createClient(logger) },
    registry: input.storage,
    logger,
  });
}

test("an instance that lost its key says so when an agent is reopened or started on it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-key-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const agentId = "00000000-0000-4000-8000-000000000402";
  const refusal = "Claude Work is missing its API key. Add it in the provider's settings.";

  // The agent ran while the provider still had what it needed.
  const before = new AgentManager({
    clients: { "claude-work": createTestAgentClient("claude-work") },
    registry: storage,
    logger,
  });
  const agent = await before.createAgent({ provider: "claude-work", cwd: root }, agentId, {
    workspaceId: "workspace-a",
  });
  await before.closeAgent(agent.id);
  await before.flush();
  await storage.flush();

  // The daemon restarts with "API key" chosen and none saved.
  const manager = claudeWorkManager({ root, storage, credentialSource: "api_key" });
  onTestFinished(() => manager.flush());

  const deps = { agentManager: manager, agentStorage: storage, logger };
  await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow(new RegExp(`^${refusal}$`));
  // Nothing is remembered about the first attempt, so a second one answers the same.
  await expect(ensureAgentLoaded(agentId, deps)).rejects.toThrow(new RegExp(`^${refusal}$`));
  await expect(
    manager.createAgent({ provider: "claude-work", cwd: root, model: "haiku" }, undefined, {
      workspaceId: "workspace-a",
    }),
  ).rejects.toThrow(new RegExp(`^${refusal}$`));
});

test("a refusal keeps the reason the availability check gave, even if a second check would pass", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-flaky-hook-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const storage = new AgentStorage(path.join(root, "agents"), createTestLogger());
  const claude = createClaudeInstanceHooks();
  let attempts = 0;
  const manager = claudeWorkManager({
    root,
    storage,
    credentialSource: "cli_login",
    hooks: {
      ...claude,
      resolveInstance(context) {
        attempts += 1;
        if (attempts === 1) throw new Error("The credential service is restarting.");
        return claude.resolveInstance(context);
      },
    },
  });

  await expect(
    manager.listDraftCommands({ provider: "claude-work", cwd: root, model: "haiku" }),
  ).rejects.toThrow(/^The credential service is restarting\.$/);
});

test("clearing unread before resume preserves last activity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-clear-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });
  const agentId = "00000000-0000-4000-8000-000000000402";
  const lastActive = "2026-01-02T03:04:05.000Z";
  try {
    await manager.createAgent({ provider: "codex", cwd: root }, agentId, { workspaceId: "w" });
    await manager.closeAgent(agentId);
    await manager.flush();
    await storage.flush();
    const stored = await storage.get(agentId);
    if (!stored) throw new Error("expected a stored agent");
    await storage.upsert({
      ...stored,
      updatedAt: lastActive,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });
    const seen: string[] = [];
    const unsub = manager.subscribe((event) => {
      if (event.type === "stored_agent_updated" && event.record.id === agentId) {
        seen.push(event.record.lastActivityAt ?? "missing");
      }
    });
    await manager.clearAgentAttention(agentId);
    unsub();
    expect(seen).toContain(lastActive);
    await storage.flush();
    const cleared = await storage.get(agentId);
    expect(cleared?.requiresAttention).toBe(false);
    expect(cleared?.lastActivityAt).toBe(lastActive);
    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();
    const resumed = await storage.get(agentId);
    expect(resumed?.updatedAt).toBe(cleared?.updatedAt);
    expect(resumed?.lastActivityAt).toBe(lastActive);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reloading after clearing unread preserves last activity", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-reload-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });
  const agentId = "00000000-0000-4000-8000-000000000403";
  const lastActive = "2026-01-02T03:04:05.000Z";
  try {
    await manager.createAgent({ provider: "codex", cwd: root }, agentId, { workspaceId: "w" });
    await manager.closeAgent(agentId);
    await manager.flush();
    await storage.flush();
    const stored = await storage.get(agentId);
    if (!stored) throw new Error("expected a stored agent");
    await storage.upsert({
      ...stored,
      updatedAt: lastActive,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });
    await manager.clearAgentAttention(agentId);
    await storage.flush();
    const cleared = await storage.get(agentId);
    expect(cleared?.lastActivityAt).toBe(lastActive);
    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    const reloaded = await manager.reloadAgentSession(agentId);
    expect(reloaded.lastActivityAt).toBe(lastActive);
    expect(toAgentPayload(reloaded).lastActivityAt).toBe(lastActive);
    expect(manager.getAgent(agentId)?.lastActivityAt).toBe(lastActive);
    await manager.flush();
    await storage.flush();
    const afterReload = await storage.get(agentId);
    expect(afterReload?.lastActivityAt).toBe(lastActive);
    expect(afterReload?.updatedAt).toBe(cleared?.updatedAt);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reopening an agent with no resumable session keeps a metadata write that overlaps it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-handleless-metadata-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const base = createTestAgentClients().codex!;
  let holdCreate: Promise<void> | null = null;
  let createEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    createEntered = resolve;
  });
  // A provider whose sessions leave nothing to resume (Codex before its first prompt).
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: async (config, context) => {
      if (holdCreate) {
        createEntered();
        await holdCreate;
      }
      const session = await base.createSession(config, context);
      session.describePersistence = () => null;
      const runtimeInfo = session.getRuntimeInfo.bind(session);
      session.getRuntimeInfo = async () => {
        const { sessionId: _sessionId, ...rest } = await runtimeInfo();
        return rest;
      };
      return session;
    },
    resumeSession: (handle, overrides, context, options) =>
      base.resumeSession(handle, overrides, context, options),
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });
  const agentId = "00000000-0000-4000-8000-000000000701";

  try {
    await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
      metadata: { first: 1 },
    });
    await manager.closeAgent(agentId);
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.persistence ?? null).toBeNull();

    // The reopen is held while its provider opens and a plugin writes metadata to the same agent.
    let release!: () => void;
    holdCreate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reopened = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await entered;
    const saved = manager.setMetadata(agentId, { second: 2 });
    release();

    expect(await saved).toEqual({ first: 1, second: 2 });
    await reopened;
    expect(manager.getAgent(agentId)?.metadata).toEqual({ first: 1, second: 2 });
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.metadata).toEqual({ first: 1, second: 2 });
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reads stored history without starting or requiring the provider, and imports history that is not stored", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("expected Codex test client");
  }
  let resumes = 0;
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config: AgentSessionConfig, launchContext?: AgentLaunchContext) =>
      await baseClient.createSession(config, launchContext),
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ) => {
      resumes += 1;
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const agentId = "00000000-0000-4000-8000-000000000601";
  const managers: AgentManager[] = [];
  function startDaemon(
    clients: Partial<Record<AgentProvider, AgentClient>> = { codex: client },
    timeline = new AgentTimeline(),
  ) {
    const manager = new AgentManager({ clients, registry: storage, timeline, logger });
    managers.push(manager);
    return manager;
  }

  try {
    const sharedTimeline = new AgentTimeline();
    const manager = startDaemon({ codex: client }, sharedTimeline);
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.runAgent(agent.id, "hello");
    const transcript = await readAllAgentTimelineItems(manager, agent.id);
    expect(transcript.map((item) => item.type)).toContain("assistant_message");
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await loadAgentHistory(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(stored).toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(await readAllAgentTimelineItems(manager, agentId)).toEqual(transcript);
    expect(manager.getAgent(agentId)).toBeNull();
    // Stored history needs no provider, so it still reads once the provider is removed.
    const withoutProvider = startDaemon({}, sharedTimeline);
    await expect(
      loadAgentHistory(agentId, {
        agentManager: withoutProvider,
        agentStorage: storage,
        logger,
      }),
    ).resolves.toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(resumes).toBe(0);

    // A restarted daemon has no history in memory; the provider's own history is imported,
    // which needs the provider.
    const restartedWithoutProvider = startDaemon({});
    await expect(
      loadAgentHistory(agentId, {
        agentManager: restartedWithoutProvider,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toThrow("references unavailable provider 'codex'");
    const restarted = startDaemon();
    const loaded = await loadAgentHistory(agentId, {
      agentManager: restarted,
      agentStorage: storage,
      logger,
    });
    expect(loaded).toMatchObject({ kind: "live", agent: { id: agentId } });
    expect(resumes).toBe(1);
    expect((await readAllAgentTimelineItems(restarted, agentId)).map((item) => item.type)).toEqual(
      transcript.map((item) => item.type),
    );

    await expect(
      loadAgentHistory("00000000-0000-4000-8000-000000000602", {
        agentManager: restarted,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
  } finally {
    for (const manager of managers) {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
    }
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "loads history after its working directory is removed (archived: %s)",
  async (archived) => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-cwd-"));
    const worktree = path.join(root, "managed-worktree");
    await mkdir(worktree, { recursive: true });
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });

    const agentId = "00000000-0000-4000-8000-000000000501";

    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: worktree }, agentId, {
        workspaceId: "workspace-worktree",
      });
      await startAgentRun(manager, agent.id, "what did you change", logger, {});
      // Dispatching a run does not finish it: the provider appends the reply to its
      // history afterwards, and the turn is finalized only once that append lands.
      // Archive after the turn is finalized so the transcript this test reads back is
      // already on disk when the worktree goes away.
      const finished = await manager.waitForAgentEvent(agent.id);
      expect(finished.status).toBe("idle");
      if (archived) await manager.archiveAgent(agent.id);
      await manager.closeAgent(agent.id);
      await manager.flush();
      await storage.flush();

      // Archiving the workspace removes the worktree it owned. The agent's history is
      // persisted and reading it must not depend on that directory still being there.
      await rm(worktree, { recursive: true, force: true });

      const loaded = await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });

      expect(loaded.id).toBe(agentId);
      // The manager kept the transcript when the agent closed, so the reply the agent gave
      // before the worktree went away is still readable.
      const replies = (await readAllAgentTimelineItems(manager, agentId)).filter(
        (item) => item.type === "assistant_message",
      );
      expect(replies.length).toBeGreaterThan(0);
      expect(
        replies.every((item) => item.type === "assistant_message" && item.text.length > 0),
      ).toBe(true);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
      await storage.flush().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("timeline requests read unarchived stored history with a deleted cwd", async () => {
  const ctx = await createDaemonTestContext();
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-deleted-cwd-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.client.sendMessage(agent.id, "remember this conversation");
    await ctx.client.waitForFinish(agent.id, 15000);
    const before = await ctx.client.fetchAgentTimeline(agent.id);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.daemon.daemon.agentManager.flush();
    await rm(cwd, { recursive: true, force: true });
    const after = await ctx.client.fetchAgentTimeline(agent.id);
    expect(after.entries).toEqual(before.entries);
    expect(after.entries.length).toBeGreaterThan(0);
    await expect(ctx.client.sendMessage(agent.id, "continue")).rejects.toThrow(
      "Working directory does not exist",
    );
    await expect(ctx.client.createAgent({ provider: "codex", cwd })).rejects.toThrow(
      "Working directory does not exist",
    );
    await mkdir(cwd);
    await ctx.client.sendMessage(agent.id, "continue after restoring directory");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test.each([
  {
    name: "with a provider session",
    persistence: { provider: "codex", sessionId: "legacy-session" },
  },
  { name: "without a provider session", persistence: null },
] satisfies Array<{ name: string; persistence: AgentPersistenceHandle | null }>)(
  "reading a closed agent $name before timeline migration does not broadcast a busy status",
  async ({ persistence }) => {
    const root = await mkdtemp(path.join(tmpdir(), "timeline-legacy-status-"));
    const agentId = "00000000-0000-4000-8000-000000000602";
    const now = new Date().toISOString();
    try {
      await withHomeAgentStorage(path.join(root, ".paseo"), (storage) =>
        storage.upsert({
          id: agentId,
          provider: "codex",
          cwd: root,
          createdAt: now,
          updatedAt: now,
          labels: {},
          lastStatus: "closed",
          archivedAt: null,
          persistence,
        }),
      );
      const ctx = await createDaemonTestContext({
        paseoHomeRoot: root,
        agentClients: createTestAgentClients({
          historyEvents: [
            {
              type: "timeline",
              provider: "codex",
              item: { type: "user_message", text: "saved question" },
            },
          ],
        }),
      });
      try {
        const statuses = new Set<string>();
        const stop = ctx.client.on("agent_update", (message) => {
          if (message.payload.kind === "upsert" && message.payload.agent.id === agentId) {
            statuses.add(message.payload.agent.status);
          }
        });
        try {
          const page = await ctx.client.fetchAgentTimeline(agentId, {
            direction: "tail",
            limit: 50,
          });
          await ctx.client.fetchAgents();
          expect(page.entries.map(({ item }) => item)).toEqual(
            persistence
              ? [expect.objectContaining({ type: "user_message", text: "saved question" })]
              : [],
          );
          expect([...statuses]).toEqual(["idle"]);
        } finally {
          stop();
        }
      } finally {
        await ctx.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("timeline reads of stored history leave the provider closed until a prompt resumes it interactively", async () => {
  const clients = createTestAgentClients();
  const base = clients.codex!;
  const purposes: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: (config, context) => base.createSession(config, context),
    resumeSession: (handle, overrides, context, options) => {
      purposes.push(options);
      return base.resumeSession(handle, overrides, context, options);
    },
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  const ctx = await createDaemonTestContext({ agentClients: { codex: client } });
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-interactive-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.client.fetchAgentTimeline(agent.id);
    // The manager serves the stored timeline itself, so the read resumes no provider session.
    expect(purposes).toEqual([]);
    await ctx.client.sendMessage(agent.id, "continue after opening history");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
    const timeline = await ctx.client.fetchAgentTimeline(agent.id);
    expect(timeline.entries.length).toBeGreaterThan(0);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await rm(cwd, { recursive: true, force: true });
    await ctx.client.fetchAgentTimeline(agent.id);
    await mkdir(cwd);
    const manager = ctx.daemon.daemon.agentManager;
    await Promise.all([
      manager.tryRunOutOfBand(agent.id, "first prompt"),
      manager.tryRunOutOfBand(agent.id, "second prompt"),
    ]);
    // Ordinary prompts leave loading to dispatch. Only commands need a provider here.
    expect(purposes).toEqual([{ purpose: "interactive", authoritativeConfig: true }]);
    await Promise.all([
      manager.tryRunOutOfBand(agent.id, "/first"),
      manager.tryRunOutOfBand(agent.id, "/second"),
    ]);
    // Concurrent commands share one interactive resume after the removed-cwd read.
    expect(purposes).toEqual([
      { purpose: "interactive", authoritativeConfig: true },
      { purpose: "interactive", authoritativeConfig: true },
    ]);
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test.each(["mode", "thinking", "rewind"])(
  "restored OMP history accepts %s before starting an interactive turn",
  async (setting) => {
    const { OmpAgentClient } = await import("./providers/omp/agent.js");
    const { FakeOmp } = await import("./providers/omp/test-utils/fake-omp.js");
    const { sendPreparedPromptToAgent } = await import("./agent-prompt.js");
    const root = await mkdtemp(path.join(tmpdir(), "history-mode-"));
    const cwd = path.join(root, "removed-worktree");
    const sessionFile = path.join(root, "session.jsonl");
    await writeFile(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "user-1",
          parentId: "root",
          message: { role: "user", content: "saved question" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const runtime = new FakeOmp();
    const manager = new AgentManager({
      clients: {
        omp: new OmpAgentClient({
          logger,
          runtime,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    const agentId = "00000000-0000-4000-8000-000000000601";
    const now = new Date().toISOString();
    try {
      await storage.upsert({
        id: agentId,
        provider: "omp",
        cwd,
        createdAt: now,
        updatedAt: now,
        labels: {},
        lastStatus: "closed",
        archivedAt: null,
        persistence: {
          provider: "omp",
          sessionId: "history-mode",
          nativeHandle: sessionFile,
          metadata: { cwd },
        },
      });
      await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });
      expect(
        runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
      ).toHaveLength(0);
      await mkdir(cwd);
      if (setting === "rewind") {
        await manager.rewind(agentId, "user-1", "conversation");
        expect(runtime.latestSession().branchRequests).toEqual(["user-1"]);
      }
      if (setting === "thinking") {
        // Editing config on a history-only session evicts it and saves desired config without waking.
        await manager.applyAgentConfig(agentId, { thinkingOptionId: "high" });
        expect(
          runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
        ).toHaveLength(0);
        expect(manager.getAgent(agentId)).toBeNull();
        expect((await storage.get(agentId))?.config?.thinkingOptionId).toBe("high");
      }
      await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId,
        logger,
        prompt: "continue",
        sessionMode: "full",
      });
      const resumedLaunches = runtime.recordedLaunches.filter(
        (launch) => launch.session === sessionFile,
      );
      expect(resumedLaunches).toHaveLength(1);
      if (setting === "thinking") {
        expect(manager.getAgent(agentId)?.config.thinkingOptionId).toBe("high");
        expect(resumedLaunches[0]?.thinkingOptionId).toBe("high");
      }
      expect(manager.getAgent(agentId)?.currentModeId).toBe("full");
      const resumedSession = runtime
        .allSessions()
        .find((session) => session.state.sessionFile === sessionFile);
      expect(resumedSession).toBeDefined();
      if (!resumedSession) throw new Error("Expected resumed OMP session");
      // The run reads its timeline before the provider starts the turn.
      await vi.waitFor(() =>
        expect(resumedSession.prompts).toEqual([expect.objectContaining({ message: "continue" })]),
      );
      resumedSession.beginTurn();
      resumedSession.finishTurn();
      await manager.waitForAgentEvent(agentId);
      await manager.archiveAgent(agentId);
      await manager.closeAgent(agentId);
      await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
      const launchesBeforeModeChange = runtime.recordedLaunches.length;
      await expect(manager.applyAgentConfig(agentId, { modeId: "full" })).rejects.toThrow(
        "Agent is archived",
      );
      expect(runtime.recordedLaunches).toHaveLength(launchesBeforeModeChange);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("two AgentManager instances loading the same agentId concurrently do not share pending initializations", async () => {
  const rootA = await mkdtemp(path.join(tmpdir(), "agent-loading-iso-a-"));
  const rootB = await mkdtemp(path.join(tmpdir(), "agent-loading-iso-b-"));
  const logger = createTestLogger();
  const storageA = new AgentStorage(path.join(rootA, "agents"), logger);
  const storageB = new AgentStorage(path.join(rootB, "agents"), logger);
  const agentId = "00000000-0000-4000-8000-000000000999";

  let releaseA!: () => void;
  const releaseAPromise = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let startedA!: () => void;
  const startedAPromise = new Promise<void>((resolve) => {
    startedA = resolve;
  });

  const clientA = createTestAgentClient("codex", {
    beforeResumeSession: async () => {
      startedA();
      await releaseAPromise;
    },
  });
  const clientB = createTestAgentClient("codex");

  const managerA = new AgentManager({
    clients: { codex: clientA },
    registry: storageA,
    logger,
  });
  const managerB = new AgentManager({
    clients: { codex: clientB },
    registry: storageB,
    logger,
  });

  try {
    const now = "2026-01-01T00:00:00.000Z";
    await storageA.upsert({
      id: agentId,
      provider: "codex",
      cwd: rootA,
      createdAt: now,
      updatedAt: now,
      title: "Instance A",
      lastStatus: "closed",
      persistence: { provider: "codex", sessionId: "session-a" },
    });
    await storageB.upsert({
      id: agentId,
      provider: "codex",
      cwd: rootB,
      createdAt: now,
      updatedAt: now,
      title: "Instance B",
      lastStatus: "closed",
      persistence: { provider: "codex", sessionId: "session-b" },
    });

    const loadA = ensureAgentLoaded(agentId, {
      agentManager: managerA,
      agentStorage: storageA,
      logger,
    });
    await startedAPromise;

    // Start B while A is in flight, then release A before awaiting both so a shared
    // pending promise fails directly on the distinct cwd/sessionId assertions.
    const loadB = ensureAgentLoaded(agentId, {
      agentManager: managerB,
      agentStorage: storageB,
      logger,
    });
    releaseA();
    const [agentA, agentB] = await Promise.all([loadA, loadB]);
    expect(agentA.cwd).toBe(rootA);
    expect(agentA.persistence?.sessionId).toBe("session-a");
    expect(agentB.cwd).toBe(rootB);
    expect(agentB.persistence?.sessionId).toBe("session-b");
  } finally {
    releaseA();
    await Promise.all([
      managerA.closeAgent(agentId).catch(() => undefined),
      managerB.closeAgent(agentId).catch(() => undefined),
    ]);
    await Promise.all([
      managerA.flush().catch(() => undefined),
      managerB.flush().catch(() => undefined),
    ]);
    await Promise.all([
      storageA.flush().catch(() => undefined),
      storageB.flush().catch(() => undefined),
    ]);
    await Promise.all([
      rm(rootA, { recursive: true, force: true }),
      rm(rootB, { recursive: true, force: true }),
    ]);
  }
});
