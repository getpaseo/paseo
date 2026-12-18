import { describe, expect, test } from "vitest";
import type pino from "pino";
import { createAgentUpdatesService, matchesAgentUpdatesFilter } from "./agent-updates-service.js";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  SessionOutboundMessage,
} from "../../messages.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { StoredAgentRecord } from "../../agent/agent-storage.js";
import { DirectorySyncService } from "../../directory-sync/index.js";
import { createPersistedWorkspaceRecord } from "../../workspace-registry.js";

// No mocks — every dependency is an injected in-memory fake. The agent payloads
// are supplied through the fake builders, so each test fully controls the
// (agent, project, filter) triple the service reasons about and asserts the
// emitted `agent_update` payloads.

type AgentUpdatePayload = Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"];

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function makeAgentPayload(input: {
  id: string;
  workspaceId?: string;
  provider?: string;
  status?: AgentSnapshotPayload["status"];
  updatedAt?: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  requiresAttention?: boolean;
  effectiveThinkingOptionId?: string | null;
  thinkingOptionId?: string | null;
  internal?: boolean;
}): AgentSnapshotPayload {
  const updatedAt = input.updatedAt ?? "2026-03-01T12:00:00.000Z";
  const provider = input.provider ?? "codex";
  return {
    id: input.id,
    provider,
    cwd: "/tmp/repo",
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.internal ? { internal: true } : {}),
    model: null,
    thinkingOptionId: input.thinkingOptionId ?? null,
    effectiveThinkingOptionId: input.effectiveThinkingOptionId ?? null,
    createdAt: updatedAt,
    updatedAt,
    lastUserMessageAt: null,
    status: input.status ?? "running",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    runtimeInfo: { provider, sessionId: null },
    title: null,
    labels: input.labels ?? {},
    requiresAttention: input.requiresAttention ?? false,
    attentionReason: null,
    attentionTimestamp: null,
    archivedAt: input.archivedAt ?? null,
  };
}

function makeProject(overrides?: Partial<ProjectPlacementPayload>): ProjectPlacementPayload {
  return {
    projectKey: "proj-1",
    projectName: "repo",
    workspaceName: "main",
    checkout: {
      cwd: "/tmp/repo",
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
    ...overrides,
  };
}

function buildHarness() {
  const emitted: SessionOutboundMessage[] = [];
  const workspaceUpdates: string[] = [];
  const queuedWorkspaceUpdates: Promise<void>[] = [];
  const loggedErrors: unknown[][] = [];
  const payloadById = new Map<string, AgentSnapshotPayload>();
  const queuedPayloadBuilds: Promise<AgentSnapshotPayload>[] = [];
  const projectByWorkspaceId = new Map<string, ProjectPlacementPayload | null>();
  let providerVisible: (provider: string) => boolean = () => true;
  let buildAgentPayloadError: Error | null = null;
  let enrichProjectedPayload = false;
  let resolveLatestAgentPayloadOverride:
    | ((agentId: string) => Promise<AgentSnapshotPayload | null>)
    | null = null;
  const directorySync = new DirectorySyncService("test-generation");

  const service = createAgentUpdatesService({
    emit: (message) => emitted.push(message),
    enrichAgentPayload: async (payload) => {
      if (enrichProjectedPayload) {
        return payload;
      }
      const queuedPayload = queuedPayloadBuilds.shift();
      if (queuedPayload) {
        return queuedPayload;
      }
      if (buildAgentPayloadError) {
        throw buildAgentPayloadError;
      }
      const registeredPayload = payloadById.get(payload.id);
      if (!registeredPayload) {
        throw new Error(`no payload registered for ${payload.id}`);
      }
      return registeredPayload;
    },
    resolveLatestAgentPayload: async (agentId) => {
      if (resolveLatestAgentPayloadOverride) {
        return resolveLatestAgentPayloadOverride(agentId);
      }
      if (buildAgentPayloadError) {
        throw buildAgentPayloadError;
      }
      const payload = payloadById.get(agentId);
      if (!payload) {
        throw new Error(`no payload registered for ${agentId}`);
      }
      return payload;
    },
    isProviderVisibleToClient: (provider) => providerVisible(provider),
    buildProjectPlacementForWorkspaceId: async (workspaceId) =>
      projectByWorkspaceId.get(workspaceId) ?? null,
    emitWorkspaceUpdateForWorkspaceId: async (workspaceId) => {
      workspaceUpdates.push(workspaceId);
      const pending = queuedWorkspaceUpdates.shift();
      if (pending) {
        await pending;
      }
    },
    sequenceAgentUpdate: (payload, agent, project, agentId, includeSequence) =>
      directorySync.sequenceAgentUpdate(
        payload,
        agent && project ? { agent, project } : null,
        agentId,
        includeSequence,
      ),
    logger: { error: (...args: unknown[]) => loggedErrors.push(args) } as unknown as pino.Logger,
  });

  return {
    service,
    emitted,
    workspaceUpdates,
    loggedErrors,
    // Register the payload a builder returns for an agent id, plus the project
    // its workspaceId resolves to (null = no placement).
    register(
      payload: AgentSnapshotPayload,
      project: ProjectPlacementPayload | null = makeProject(),
    ) {
      payloadById.set(payload.id, payload);
      if (payload.workspaceId) {
        projectByWorkspaceId.set(payload.workspaceId, project);
      }
      return payload;
    },
    setProviderVisible(fn: (provider: string) => boolean) {
      providerVisible = fn;
    },
    useProjectedPayload() {
      enrichProjectedPayload = true;
    },
    setResolveLatestAgentPayload(
      resolver: (agentId: string) => Promise<AgentSnapshotPayload | null>,
    ) {
      resolveLatestAgentPayloadOverride = resolver;
    },
    failBuildAgentPayload(error: Error) {
      buildAgentPayloadError = error;
    },
    queuePayloadBuilds(...payloads: Promise<AgentSnapshotPayload>[]) {
      queuedPayloadBuilds.push(...payloads);
    },
    queueWorkspaceUpdates(...updates: Promise<void>[]) {
      queuedWorkspaceUpdates.push(...updates);
    },
    agentUpdates(): AgentUpdatePayload[] {
      return emitted
        .filter((message) => message.type === "agent_update")
        .map(
          (message) =>
            (message as Extract<SessionOutboundMessage, { type: "agent_update" }>).payload,
        );
    },
    managed(id: string): ManagedAgent {
      const payload = payloadById.get(id) ?? makeAgentPayload({ id });
      return {
        ...payload,
        lifecycle: payload.status,
        config: {
          provider: payload.provider,
          cwd: payload.cwd,
        },
        createdAt: new Date(payload.createdAt),
        updatedAt: new Date(payload.updatedAt),
        lastUserMessageAt: null,
        pendingPermissions: new Map(),
        attention: {
          requiresAttention: payload.requiresAttention ?? false,
          attentionReason: null,
          attentionTimestamp: new Date(payload.updatedAt),
        },
        activeTurnId: null,
        activeTurnStartedAt: null,
      } as unknown as ManagedAgent;
    },
    stored(id: string): StoredAgentRecord {
      return { id } as unknown as StoredAgentRecord;
    },
  };
}

describe("matchesAgentUpdatesFilter", () => {
  const project = makeProject();

  test("no filter matches", () => {
    expect(matchesAgentUpdatesFilter({ agent: makeAgentPayload({ id: "a" }), project })).toBe(true);
  });

  test("label match vs mismatch", () => {
    const agent = makeAgentPayload({ id: "a", labels: { surface: "voice" } });
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { labels: { surface: "voice" } } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { labels: { surface: "cli" } } }),
    ).toBe(false);
  });

  test("archived agents are excluded unless includeArchived", () => {
    const agent = makeAgentPayload({ id: "a", archivedAt: "2026-03-02T00:00:00.000Z" });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: {} })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { includeArchived: true } })).toBe(
      true,
    );
  });

  test("archivedOnly keeps archived agents and drops active ones, as the listing does", () => {
    const archived = makeAgentPayload({ id: "a", archivedAt: "2026-03-02T00:00:00.000Z" });
    const active = makeAgentPayload({ id: "b" });
    const filter = { archivedOnly: true };
    expect(matchesAgentUpdatesFilter({ agent: archived, project, filter })).toBe(true);
    expect(matchesAgentUpdatesFilter({ agent: active, project, filter })).toBe(false);
  });

  test("internal agents are excluded unless includeInternal", () => {
    const agent = makeAgentPayload({ id: "a", internal: true });
    expect(matchesAgentUpdatesFilter({ agent, project })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: {} })).toBe(false);
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { includeInternal: true } })).toBe(
      true,
    );
  });

  test("thinking-option filter compares the resolved option", () => {
    const high = makeAgentPayload({ id: "a", effectiveThinkingOptionId: "high" });
    expect(
      matchesAgentUpdatesFilter({ agent: high, project, filter: { thinkingOptionId: "high" } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({ agent: high, project, filter: { thinkingOptionId: "low" } }),
    ).toBe(false);
    // undefined means "don't filter on thinking option".
    expect(matchesAgentUpdatesFilter({ agent: high, project, filter: {} })).toBe(true);
  });

  test("status filter", () => {
    const agent = makeAgentPayload({ id: "a", status: "running" });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { statuses: ["running"] } })).toBe(
      true,
    );
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { statuses: ["closed"] } })).toBe(
      false,
    );
  });

  test("requiresAttention filter", () => {
    const agent = makeAgentPayload({ id: "a", requiresAttention: true });
    expect(matchesAgentUpdatesFilter({ agent, project, filter: { requiresAttention: true } })).toBe(
      true,
    );
    expect(
      matchesAgentUpdatesFilter({ agent, project, filter: { requiresAttention: false } }),
    ).toBe(false);
  });

  test("projectKeys filter, ignoring blank entries", () => {
    const agent = makeAgentPayload({ id: "a" });
    const inProject = makeProject({ projectKey: "proj-1" });
    const otherProject = makeProject({ projectKey: "proj-2" });
    expect(
      matchesAgentUpdatesFilter({ agent, project: inProject, filter: { projectKeys: ["proj-1"] } }),
    ).toBe(true);
    expect(
      matchesAgentUpdatesFilter({
        agent,
        project: otherProject,
        filter: { projectKeys: ["proj-1"] },
      }),
    ).toBe(false);
    // A whitespace-only key is trimmed away, leaving no constraint.
    expect(
      matchesAgentUpdatesFilter({ agent, project: otherProject, filter: { projectKeys: ["  "] } }),
    ).toBe(true);
  });
});

describe("forwardLiveAgent", () => {
  test("emits snapshots for one agent in forward call order", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    const idle = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "idle" });
    const running = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" });
    h.register(running);
    const delayedIdleBuild = deferred<AgentSnapshotPayload>();
    h.queuePayloadBuilds(delayedIdleBuild.promise, Promise.resolve(running));

    const idleForward = h.service.forwardLiveAgent(h.managed("a"));
    const runningForward = h.service.forwardLiveAgent(h.managed("a"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedIdleBuild.resolve(idle);
    await Promise.all([idleForward, runningForward]);

    expect(
      h.agentUpdates().map((update) => update.kind === "upsert" && update.agent.status),
    ).toEqual(["idle", "running"]);
  });

  test("emits removal after an earlier queued upsert for the same agent", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    const running = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" });
    h.register(running);
    const delayedBuild = deferred<AgentSnapshotPayload>();
    h.queuePayloadBuilds(delayedBuild.promise);

    const runningForward = h.service.forwardLiveAgent(h.managed("a"));
    const removal = h.service.removeAgent("a");
    await new Promise<void>((resolve) => setImmediate(resolve));
    delayedBuild.resolve(running);
    await Promise.all([runningForward, removal]);

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
      { kind: "remove", agentId: "a" },
    ]);
  });

  test("emits an upsert for a matching agent and updates its workspace", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("never projects MCP credentials into ordinary client updates", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));
    h.useProjectedPayload();
    const agent = h.managed("a");
    agent.config.mcpServers = {
      hub: {
        type: "http",
        url: "https://hub.test/mcp/executions/execution-1",
        headers: { Authorization: "Bearer execution-secret" },
      },
    };
    agent.persistence = {
      provider: "codex",
      sessionId: "session-a",
      metadata: {
        conversationId: "conversation-a",
        mcpServers: agent.config.mcpServers,
      },
    };
    expect(agent.config).toMatchObject({
      provider: "codex",
      mcpServers: {
        hub: {
          type: "http",
          url: "https://hub.test/mcp/executions/execution-1",
          headers: { Authorization: "Bearer execution-secret" },
        },
      },
    });

    await h.service.forwardLiveAgent(agent);

    const update = h.agentUpdates()[0];
    expect(update).toEqual({
      kind: "upsert",
      agent: expect.objectContaining({ id: "a" }),
      project: makeProject(),
    });
    if (update?.kind !== "upsert") {
      throw new Error("Expected an agent upsert");
    }
    expect(update.agent).not.toHaveProperty("config");
    expect(update.agent).not.toHaveProperty("mcpServers");
    expect(update.agent.persistence?.metadata).toEqual({ conversationId: "conversation-a" });
    expect(JSON.stringify(update.agent)).not.toContain("execution-secret");
  });

  test("emits a remove when an included agent's workspace resolves to no project", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }), null);

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("emits a remove when an included agent no longer matches the filter", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: { statuses: ["closed"] } });
    h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("with no subscription, emits no agent_update but still updates the workspace", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([]);
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("drops an upsert whose provider is not visible to the client", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.setProviderVisible(() => false);
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", provider: "pi" }));

    await h.service.forwardLiveAgent(h.managed("a"));

    expect(h.agentUpdates()).toEqual([]);
    // The workspace-update tail still fires regardless of visibility.
    expect(h.workspaceUpdates).toEqual(["ws-1"]);
  });

  test("swallows and logs a build error without throwing", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.failBuildAgentPayload(new Error("boom"));

    await expect(h.service.forwardLiveAgent(h.managed("a"))).resolves.toBeUndefined();
    expect(h.loggedErrors).toHaveLength(1);
    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("emitStoredRecord", () => {
  test("returns the built payload and emits an upsert when matching", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub");
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    const payload = await h.service.emitStoredRecord(h.stored("a"));

    expect(payload?.id).toBe("a");
    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
  });

  test("emits a remove when an included record's project no longer resolves", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }), null);

    await h.service.emitStoredRecord(h.stored("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("emits a remove when an included record no longer matches the filter", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: { includeArchived: false } });
    h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });
    h.register(
      makeAgentPayload({ id: "a", workspaceId: "ws-1", archivedAt: "2026-03-02T00:00:00.000Z" }),
    );

    await h.service.emitStoredRecord(h.stored("a"));

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("returns the payload but emits nothing when there is no subscription", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    const payload = await h.service.emitStoredRecord(h.stored("a"));

    expect(payload?.id).toBe("a");
    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("bootstrap buffering", () => {
  test("buffers updates while bootstrapping and replays them on flush", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));

    await h.service.forwardLiveAgent(h.managed("a"));
    expect(h.agentUpdates()).toEqual([]); // buffered, not emitted yet

    h.service.flushBootstrapped("sub");
    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
    ]);
  });

  test("keeps only the latest buffered update per agent", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" }));
    await h.service.forwardLiveAgent(h.managed("a"));
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "closed" }));
    await h.service.forwardLiveAgent(h.managed("a"));

    h.service.flushBootstrapped("sub");

    const updates = h.agentUpdates();
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      kind: "upsert",
      agent: { id: "a", status: "closed" },
    });
  });

  test("skips a buffered upsert that is older than the snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.register(
      makeAgentPayload({ id: "stale", workspaceId: "ws-1", updatedAt: "2026-03-01T00:00:00.000Z" }),
    );
    await h.service.forwardLiveAgent(h.managed("stale"));
    h.register(
      makeAgentPayload({ id: "fresh", workspaceId: "ws-1", updatedAt: "2026-03-05T00:00:00.000Z" }),
    );
    await h.service.forwardLiveAgent(h.managed("fresh"));

    h.service.flushBootstrapped("sub", {
      snapshotUpdatedAtByAgentId: new Map([
        ["stale", Date.parse("2026-03-02T00:00:00.000Z")], // snapshot newer → drop
        ["fresh", Date.parse("2026-03-02T00:00:00.000Z")], // update newer → keep
      ]),
    });

    expect(h.agentUpdates()).toEqual([
      { kind: "upsert", agent: expect.objectContaining({ id: "fresh" }), project: makeProject() },
    ]);
  });

  test("replays a buffered live update with the same revision as the snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(
      makeAgentPayload({
        id: "equal-revision",
        workspaceId: "ws-1",
        status: "running",
        updatedAt: "2026-03-02T00:00:00.000Z",
      }),
    );

    await h.service.forwardLiveAgent(h.managed("equal-revision"));
    h.service.flushBootstrapped("sub", {
      snapshotUpdatedAtByAgentId: new Map([
        ["equal-revision", Date.parse("2026-03-02T00:00:00.000Z")],
      ]),
    });

    expect(h.agentUpdates()).toEqual([
      {
        kind: "upsert",
        agent: expect.objectContaining({ id: "equal-revision", status: "running" }),
        project: makeProject(),
      },
    ]);
  });

  test("a removed agent is always replayed, even against a snapshot", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    await h.service.removeAgent("a");
    expect(h.agentUpdates()).toEqual([]); // buffered

    h.service.flushBootstrapped("sub", {
      snapshotUpdatedAtByAgentId: new Map([["a", Date.parse("2030-01-01T00:00:00.000Z")]]),
    });
    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });

  test("does not buffer an upsert for a provider that is not visible", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.setProviderVisible(() => false);
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1", provider: "pi" }));

    await h.service.forwardLiveAgent(h.managed("a"));
    h.service.flushBootstrapped("sub");

    expect(h.agentUpdates()).toEqual([]);
  });
});

describe("subscription lifecycle", () => {
  test("attention eligibility follows the active directory subscription filter", async () => {
    const h = buildHarness();
    h.register(makeAgentPayload({ id: "matching", workspaceId: "ws-1", labels: { team: "a" } }));
    h.register(makeAgentPayload({ id: "excluded", workspaceId: "ws-2", labels: { team: "b" } }));

    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(false);

    h.service.beginSubscription({ subscriptionId: "sub", filter: { labels: { team: "a" } } });
    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(true);
    expect(await h.service.includesLiveAgent(h.managed("excluded"))).toBe(false);

    h.service.clearSubscription("sub");
    expect(await h.service.includesLiveAgent(h.managed("matching"))).toBe(false);
  });

  test("flushBootstrapped is a no-op for a stale subscription id", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.register(makeAgentPayload({ id: "a", workspaceId: "ws-1" }));
    await h.service.forwardLiveAgent(h.managed("a"));

    h.service.flushBootstrapped("other-sub");
    expect(h.agentUpdates()).toEqual([]); // still buffering

    h.service.flushBootstrapped("sub");
    expect(h.agentUpdates()).toHaveLength(1);
  });

  test("clearSubscription only clears the current subscription", () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });

    h.service.clearSubscription("other-sub");
    expect(h.service.hasSubscription()).toBe(true);

    h.service.clearSubscription("sub");
    expect(h.service.hasSubscription()).toBe(false);
  });

  test("dispose drops the subscription", () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    expect(h.service.hasSubscription()).toBe(true);

    h.service.dispose();
    expect(h.service.hasSubscription()).toBe(false);
  });

  test("removeAgent is a no-op without a subscription", async () => {
    const h = buildHarness();
    await h.service.removeAgent("a");
    expect(h.agentUpdates()).toEqual([]);
  });

  test("removeAgent emits a remove for an included agent on a live subscription", async () => {
    const h = buildHarness();
    h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
    h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });

    await h.service.removeAgent("a");

    expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
  });
});

test("an idle session skips agent hydration while preserving workspace updates", async () => {
  const h = buildHarness();
  const agent = { ...h.managed("unobserved"), workspaceId: "workspace" };
  // No payload is registered: attempting to hydrate this agent would fail.
  await h.service.forwardLiveAgent(agent);
  expect(h.loggedErrors).toEqual([]);
  expect(h.agentUpdates()).toEqual([]);
  expect(h.workspaceUpdates).toEqual([agent.workspaceId]);
});

test("skips non-matching agents that are not in the subscription without advancing DirectorySync", async () => {
  const h = buildHarness();
  h.service.beginSubscription({
    subscriptionId: "sub",
    filter: { includeArchived: false },
    syncEnabled: true,
  });
  h.service.flushBootstrapped("sub", { snapshotAgentIds: [] });

  const archived = makeAgentPayload({
    id: "archived-a",
    workspaceId: "ws-1",
    archivedAt: "2026-03-02T00:00:00.000Z",
  });
  h.register(archived);

  // Never included: emits zero removals and does not advance DirectorySync sequence numbers.
  await h.service.emitStoredRecord(h.stored("archived-a"));
  await h.service.forwardLiveAgent(h.managed("archived-a"));
  expect(h.agentUpdates()).toEqual([]);

  // First real inclusion gets sequence 1 (proving the skipped archived events did not advance seq).
  const active = makeAgentPayload({ id: "archived-a", workspaceId: "ws-1", archivedAt: null });
  h.register(active);
  await h.service.emitStoredRecord(h.stored("archived-a"));

  // Archiving an included agent emits exactly one remove (sequence 2) and ignores repeats.
  h.register(archived);
  await h.service.emitStoredRecord(h.stored("archived-a"));
  await h.service.emitStoredRecord(h.stored("archived-a"));
  await h.service.forwardLiveAgent(h.managed("archived-a"));

  const updates = h.agentUpdates();
  expect(updates).toEqual([
    expect.objectContaining({
      kind: "upsert",
      agent: expect.objectContaining({ id: "archived-a", archivedAt: null }),
      seq: 1,
    }),
    expect.objectContaining({
      kind: "remove",
      agentId: "archived-a",
      seq: 2,
    }),
  ]);
});

test("flushPendingUpdates waits for in-flight live agent updates to finish", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
  h.service.flushBootstrapped("sub");

  const gate = deferred<AgentSnapshotPayload>();
  const active = makeAgentPayload({ id: "a", workspaceId: "ws-1" });
  h.register(active);
  h.queuePayloadBuilds(gate.promise);

  const forwardPromise = h.service.forwardLiveAgent(h.managed("a"));
  let flushed = false;
  const flushPromise = (async () => {
    await h.service.flushPendingUpdates();
    flushed = true;
  })();

  await Promise.resolve();
  expect(flushed).toBe(false);

  gate.resolve(active);
  await flushPromise;
  await forwardPromise;

  expect(flushed).toBe(true);
  expect(h.agentUpdates()).toEqual([
    { kind: "upsert", agent: expect.objectContaining({ id: "a" }), project: makeProject() },
  ]);
});

test("filtered non-sync removal does not tombstone an active agent in shared DirectorySyncService", async () => {
  const directorySync = new DirectorySyncService("shared-generation");
  const syncedMessages: SessionOutboundMessage[] = [];
  const filteredMessages: SessionOutboundMessage[] = [];
  const project = makeProject();

  let agentA: AgentSnapshotPayload = {
    ...makeAgentPayload({ id: "agent-a", workspaceId: "ws-1" }),
    title: "Alpha",
  };
  let agentB: AgentSnapshotPayload = {
    ...makeAgentPayload({ id: "agent-b", workspaceId: "ws-1" }),
    title: "Beta",
  };

  const service = createAgentUpdatesService({
    emit: () => {},
    enrichAgentPayload: async (value) => value,
    resolveLatestAgentPayload: async (id) => {
      if (id === agentA.id) return agentA;
      if (id === agentB.id) return agentB;
      return null;
    },
    isProviderVisibleToClient: () => true,
    buildProjectPlacementForWorkspaceId: async () => project,
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    sequenceAgentUpdate: (payload, agent, placement, agentId, includeSequence, includeBackground) =>
      directorySync.sequenceAgentUpdate(
        payload,
        agent ? { agent, project: placement } : null,
        agentId,
        includeSequence,
        includeBackground,
      ),
    logger: { error: () => {} } as unknown as pino.Logger,
  });

  const initial = directorySync.synchronizeAgents(
    [
      { agent: agentA, project },
      { agent: agentB, project },
    ],
    {},
  );
  service.beginSubscription({
    subscriptionId: "synced",
    filter: { includeArchived: false },
    syncEnabled: true,
    emit: (message) => syncedMessages.push(message),
  });
  service.flushBootstrapped("synced", { snapshotAgentIds: [agentA.id, agentB.id] });

  service.beginSubscription({
    subscriptionId: "filtered",
    filter: { query: "Alpha" },
    syncEnabled: false,
    emit: (message) => filteredMessages.push(message),
  });
  service.flushBootstrapped("filtered", { snapshotAgentIds: [agentA.id] });

  // Agent A stops matching the filtered subscription while remaining active.
  agentA = { ...makeAgentPayload({ id: "agent-a", workspaceId: "ws-1" }), title: "Gamma" };
  await service.emitStoredRecord({ id: agentA.id, workspaceId: "ws-1" } as StoredAgentRecord);

  // Agent B updates, advancing the synced client's cursor past where the premature tombstone would sit.
  agentB = { ...makeAgentPayload({ id: "agent-b", workspaceId: "ws-1" }), title: "Beta-2" };
  await service.emitStoredRecord({ id: agentB.id, workspaceId: "ws-1" } as StoredAgentRecord);

  const syncedSeqs = syncedMessages
    .filter((message) => message.type === "agent_update" && typeof message.payload.seq === "number")
    .map((message) => (message.type === "agent_update" ? (message.payload.seq ?? 0) : 0));
  const afterSeq = Math.max(initial.sync.headSeq, ...syncedSeqs);

  expect(
    filteredMessages.map((message) => (message.type === "agent_update" ? message.payload : null)),
  ).toEqual([{ kind: "remove", agentId: agentA.id }]);

  // Synced client goes offline; agent A is then archived.
  service.clearSubscription("synced");
  const catchup = directorySync.synchronizeAgents([{ agent: agentB, project }], {
    generation: initial.sync.generation,
    afterSeq,
  });

  expect(catchup.sync.mode).toBe("changes");
  expect(catchup.sync.removals).toEqual([{ id: agentA.id, seq: afterSeq + 1 }]);
});

test("hiding an active agent from a background-filtered synced subscription does not tombstone it", async () => {
  const directorySync = new DirectorySyncService("shared-generation");
  const foregroundMessages: SessionOutboundMessage[] = [];
  const project = makeProject();

  let backgroundVisible = true;
  let agentBg: AgentSnapshotPayload = {
    ...makeAgentPayload({ id: "agent-bg", workspaceId: "ws-bg" }),
    title: "Worker",
  };
  let agentOther: AgentSnapshotPayload = {
    ...makeAgentPayload({ id: "agent-other", workspaceId: "ws-1" }),
    title: "Other",
  };

  const service = createAgentUpdatesService({
    emit: () => {},
    enrichAgentPayload: async (value) => value,
    resolveLatestAgentPayload: async (id) => {
      if (id === agentBg.id) return agentBg;
      if (id === agentOther.id) return agentOther;
      return null;
    },
    isProviderVisibleToClient: () => true,
    includesWorkspace: async (agent, visibility) =>
      visibility === true || agent.id !== agentBg.id || backgroundVisible,
    buildProjectPlacementForWorkspaceId: async () => project,
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    sequenceAgentUpdate: (payload, agent, placement, agentId, includeSequence, includeBackground) =>
      directorySync.sequenceAgentUpdate(
        payload,
        agent ? { agent, project: placement } : null,
        agentId,
        includeSequence,
        includeBackground,
      ),
    logger: { error: () => {} } as unknown as pino.Logger,
  });

  const initialBg = directorySync.synchronizeAgents(
    [
      { agent: agentBg, project },
      { agent: agentOther, project },
    ],
    {},
    true,
  );
  service.beginSubscription({
    subscriptionId: "foreground-synced",
    filter: { includeArchived: false },
    backgroundVisibility: false,
    syncEnabled: true,
    emit: (message) => foregroundMessages.push(message),
  });
  service.flushBootstrapped("foreground-synced", {
    snapshotAgentIds: [agentBg.id, agentOther.id],
  });

  // Workspace moves to background: hidden from foreground-synced, still active for includeBackground=true.
  backgroundVisible = false;
  agentBg = { ...makeAgentPayload({ id: "agent-bg", workspaceId: "ws-bg" }), title: "Worker BG" };
  await service.emitStoredRecord({ id: agentBg.id, workspaceId: "ws-bg" } as StoredAgentRecord);

  // Foreground client receives a sequenced removal.
  expect(
    foregroundMessages.map((message) => (message.type === "agent_update" ? message.payload : null)),
  ).toEqual([
    expect.objectContaining({
      kind: "remove",
      agentId: agentBg.id,
      generation: "shared-generation",
      seq: expect.any(Number),
    }),
  ]);

  // Another update advances headSeq past the hidden-workspace event.
  agentOther = {
    ...makeAgentPayload({ id: "agent-other", workspaceId: "ws-1" }),
    title: "Other 2",
  };
  await service.emitStoredRecord({ id: agentOther.id, workspaceId: "ws-1" } as StoredAgentRecord);
  const midSync = directorySync.synchronizeAgents(
    [
      { agent: agentBg, project },
      { agent: agentOther, project },
    ],
    { generation: initialBg.sync.generation, afterSeq: initialBg.sync.headSeq },
    true,
  );
  expect(midSync.sync.removals).toEqual([]);

  // Now agentBg is actually archived while the includeBackground=true client is offline.
  const catchup = directorySync.synchronizeAgents(
    [{ agent: agentOther, project }],
    { generation: midSync.sync.generation, afterSeq: midSync.sync.headSeq },
    true,
  );
  expect(catchup.sync.mode).toBe("changes");
  expect(catchup.sync.removals).toEqual([{ id: agentBg.id, seq: midSync.sync.headSeq + 1 }]);
});

test("non-sync paginated subscriptions (snapshotAgentIds: null) still emit removals for page-2+ agents", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: { archived: false } });
  h.service.flushBootstrapped("sub", { snapshotAgentIds: null });

  const pageTwoArchived = makeAgentPayload({
    id: "page-2-agent",
    archivedAt: "2026-04-20T00:05:00.000Z",
  });
  h.register(pageTwoArchived);

  await h.service.forwardLiveAgent(h.managed("page-2-agent"));

  expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "page-2-agent" }]);
});

test("does not block a subsequent agent_update behind a slow workspace update", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: {} });
  h.service.flushBootstrapped("sub");

  const running = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "running" });
  const idle = makeAgentPayload({ id: "a", workspaceId: "ws-1", status: "idle" });
  h.register(running);
  h.queuePayloadBuilds(Promise.resolve(running), Promise.resolve(idle));
  const slowWorkspaceUpdate = deferred<void>();
  h.queueWorkspaceUpdates(slowWorkspaceUpdate.promise);

  const runningForward = h.service.forwardLiveAgent(h.managed("a"));
  const idleForward = h.service.forwardLiveAgent(h.managed("a"));

  // Both agent_update emissions complete while the first workspace broadcast is still in flight.
  await expect
    .poll(() => h.agentUpdates().map((update) => update.kind === "upsert" && update.agent.status))
    .toEqual(["running", "idle"]);

  let flushed = false;
  const flushPromise = (async () => {
    await h.service.flushPendingUpdates();
    flushed = true;
  })();
  await Promise.resolve();
  expect(flushed).toBe(false);

  slowWorkspaceUpdate.resolve();
  await Promise.all([runningForward, idleForward, flushPromise]);
  expect(flushed).toBe(true);
});

test("keeps projectless agents matching workspace title or branch in live query subscriptions", async () => {
  const emitted: SessionOutboundMessage[] = [];
  const projectlessWorkspace = createPersistedWorkspaceRecord({
    workspaceId: "wks_1111111111111111",
    projectId: null,
    cwd: "/tmp/paseo/workspaces/wks_1111111111111111",
    kind: "directory",
    displayName: "New workspace",
    title: "Standup Notes",
    branch: "notes-branch",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  });
  const payload = makeAgentPayload({
    id: "ag-projectless",
    workspaceId: projectlessWorkspace.workspaceId,
    status: "running",
  });
  const directorySync = new DirectorySyncService("test-generation");
  const service = createAgentUpdatesService({
    emit: (message) => emitted.push(message),
    enrichAgentPayload: async (value) => value,
    resolveLatestAgentPayload: async () => payload,
    isProviderVisibleToClient: () => true,
    buildProjectPlacementForWorkspaceId: async () => null,
    resolveWorkspacePlacement: async (workspaceId) =>
      workspaceId === projectlessWorkspace.workspaceId
        ? { project: null, workspace: projectlessWorkspace }
        : null,
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    sequenceAgentUpdate: (agentPayload, agent, project, agentId, includeSequence) =>
      directorySync.sequenceAgentUpdate(
        agentPayload,
        agent ? { agent, project } : null,
        agentId,
        includeSequence,
      ),
    logger: { error: () => {} } as unknown as pino.Logger,
  });

  service.beginSubscription({
    subscriptionId: "sub",
    filter: { query: "Standup Notes" },
  });
  service.flushBootstrapped("sub", { snapshotAgentIds: [payload.id] });

  await service.forwardLiveAgent({
    ...payload,
    provider: payload.provider,
    config: { cwd: payload.cwd, provider: payload.provider },
    persistence: null,
    archivedAt: null,
    labels: {},
    lifecycle: "running",
    createdAt: new Date(payload.createdAt),
    updatedAt: new Date(payload.updatedAt),
    lastUserMessageAt: null,
    pendingPermissions: new Map(),
    attention: { requiresAttention: false, reason: null, timestamp: null },
  } as unknown as ManagedAgent);

  expect(
    emitted.filter((message) => message.type === "agent_update").map((message) => message.payload),
  ).toEqual([
    expect.objectContaining({
      kind: "upsert",
      agent: expect.objectContaining({ id: payload.id }),
      project: null,
    }),
  ]);
});

test("serializes emitStoredRecord behind an in-flight forwardLiveAgent via liveAgentUpdateTails", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: { includeArchived: false } });
  h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });

  const livePayload = makeAgentPayload({
    id: "a",
    workspaceId: "ws-1",
    status: "idle",
    archivedAt: null,
  });
  const archivedPayload = makeAgentPayload({
    id: "a",
    workspaceId: "ws-1",
    status: "closed",
    archivedAt: "2026-03-02T00:00:00.000Z",
  });
  h.register(archivedPayload);

  const slowLiveEnrich = deferred<AgentSnapshotPayload>();
  h.queuePayloadBuilds(slowLiveEnrich.promise);

  const liveUpdate = h.service.forwardLiveAgent(h.managed("a"));
  const archiveEmit = h.service.emitStoredRecord(h.stored("a"));

  slowLiveEnrich.resolve(livePayload);
  await Promise.all([liveUpdate, archiveEmit]);

  expect(h.agentUpdates()).toEqual([
    { kind: "upsert", agent: livePayload, project: makeProject() },
    { kind: "remove", agentId: "a" },
  ]);
});

test("emitStoredRecord resolves latest state inside liveAgentUpdateTails and never overwrites an unarchive with stale remove", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: { includeArchived: false } });
  h.service.flushBootstrapped("sub", { snapshotAgentIds: [] });

  const unarchivedPayload = makeAgentPayload({
    id: "a",
    workspaceId: "ws-1",
    status: "closed",
    archivedAt: null,
  });
  h.register(unarchivedPayload);

  let current = unarchivedPayload;
  h.setResolveLatestAgentPayload(async () => current);

  const slowQueued = deferred<AgentSnapshotPayload>();
  h.queuePayloadBuilds(slowQueued.promise);
  const inFlight = h.service.forwardLiveAgent(h.managed("a"));
  const staleArchiveEmit = h.service.emitStoredRecord({
    ...h.stored("a"),
    archivedAt: "2026-03-02T00:00:00.000Z",
  });

  slowQueued.resolve(unarchivedPayload);
  const [_, returnedPayload] = await Promise.all([inFlight, staleArchiveEmit]);

  expect(returnedPayload?.archivedAt).toBeNull();
  expect(h.agentUpdates()).toEqual([
    { kind: "upsert", agent: unarchivedPayload, project: makeProject() },
    { kind: "upsert", agent: unarchivedPayload, project: makeProject() },
  ]);
});

test("forwardStoredAgent resolves latest state inside liveAgentUpdateTails and emits remove after intervening archive", async () => {
  const h = buildHarness();
  h.service.beginSubscription({ subscriptionId: "sub", filter: { includeArchived: false } });
  h.service.flushBootstrapped("sub", { snapshotAgentIds: ["a"] });

  const activePayload = makeAgentPayload({
    id: "a",
    workspaceId: "ws-1",
    status: "closed",
    archivedAt: null,
  });
  const archivedPayload = makeAgentPayload({
    id: "a",
    workspaceId: "ws-1",
    status: "closed",
    archivedAt: "2026-03-02T00:00:00.000Z",
  });
  h.register(activePayload);

  let current = activePayload;
  h.setResolveLatestAgentPayload(async () => current);

  const slowQueued = deferred<AgentSnapshotPayload>();
  h.queuePayloadBuilds(slowQueued.promise);
  const inFlight = h.service.forwardLiveAgent(h.managed("a"));
  const staleForwardStored = h.service.forwardStoredAgent(h.stored("a"));

  // Storage transitions to archived before either queued update publishes.
  current = archivedPayload;
  slowQueued.resolve(archivedPayload);
  await Promise.all([inFlight, staleForwardStored]);

  expect(h.agentUpdates()).toEqual([{ kind: "remove", agentId: "a" }]);
});

test("emitStoredRecord rejects caller without triggering an unhandledRejection on queue cleanup", async () => {
  const h = buildHarness();
  h.setResolveLatestAgentPayload(async () => {
    throw new Error("storage read failed");
  });

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await expect(h.service.emitStoredRecord(h.stored("a"))).rejects.toThrow("storage read failed");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
