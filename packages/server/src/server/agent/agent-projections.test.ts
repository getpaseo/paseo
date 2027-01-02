import { describe, expect, it } from "vitest";

import { AGENT_LIFECYCLE_STATUSES } from "./agent-manager.js";
import {
  AgentProjector,
  toAgentPayload,
  toAgentListItemPayload,
  toRecentProviderSessionDescriptorPayload,
  toStoredAgentRecord,
  type ManagedAgent,
} from "./agent-projections.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import type { AgentSession } from "./agent-sdk-types.js";
import type {
  AgentOptionControl,
  ImportableProviderSession,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

type ManagedAgentOverrides = Omit<Partial<ManagedAgent>, "config" | "pendingPermissions"> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
};

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const now = new Date("2025-01-01T00:00:00.000Z");
  const baseConfig: AgentSessionConfig = {
    provider: "claude",
    cwd: "/tmp/project",
    modeId: "plan",
    model: "claude-3.5-sonnet",
    providerOptions: { allowedTools: ["Read"] },
  };

  const basePersistence: AgentPersistenceHandle = {
    provider: "claude",
    sessionId: "persist-1",
    metadata: { branch: "feature/refactor" },
  };

  const configOverrides = overrides.config ?? {};
  const {
    config: _ignoredConfig,
    pendingPermissions: pendingPermissionsOverride,
    lifecycle = "idle",
    ...restOverrides
  } = overrides;

  const sessionValue =
    lifecycle === "closed" ? null : (restOverrides.session ?? ({} as AgentSession));
  const activeForegroundTurnIdValue =
    restOverrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  const lastErrorValue =
    restOverrides.lastError ?? (lifecycle === "error" ? "encountered error" : undefined);

  const agent: ManagedAgent = {
    id: "agent-123",
    provider: "claude",
    cwd: "/tmp/project",
    session: sessionValue,
    sessionId: "session-123",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    config: { ...baseConfig, ...configOverrides },
    lifecycle,
    createdAt: now,
    updatedAt: now,
    availableModes: [
      { id: "plan", label: "Planning" },
      { id: "build", label: "Building", description: "Detailed" },
    ],
    currentModeId: "plan",
    pendingPermissions: pendingPermissionsOverride ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: activeForegroundTurnIdValue,
    activeTurnId: activeForegroundTurnIdValue,
    activeTurnStartedAt: lifecycle === "running" ? new Date("2025-01-01T00:00:01.000Z") : null,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: [],
    runtimeInfo: {
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    },
    persistence: { ...basePersistence },
    lastUsage: undefined,
    lastError: lastErrorValue,
    lastUserMessageAt: now,
    attention: { requiresAttention: false },
  };

  return {
    ...agent,
    ...restOverrides,
    lifecycle,
    config: agent.config,
    pendingPermissions: agent.pendingPermissions,
  };
}

it("projects the daemon-owned active turn identity", () => {
  expect(toAgentPayload(createManagedAgent({ lifecycle: "running" })).activeTurn).toEqual({
    turnId: "test-turn-id",
    startedAt: "2025-01-01T00:00:01.000Z",
  });
});

function createPermission(overrides: Partial<AgentPermissionRequest> = {}): AgentPermissionRequest {
  const base: AgentPermissionRequest = {
    id: "perm-1",
    provider: "claude",
    name: "execute_command",
    kind: "tool",
    title: "Run command",
    description: "Execute shell command",
    input: { command: "ls", args: undefined },
    suggestions: [{ behavior: "allow" }],
    metadata: { requestedAt: new Date("2025-02-01T12:00:00.000Z") },
  };
  return { ...base, ...overrides };
}

describe("toStoredAgentRecord", () => {
  it("captures lifecycle metadata, config, and persistence", () => {
    const agent = createManagedAgent({
      currentModeId: "focus",
      persistence: {
        provider: "claude",
        sessionId: "persist-2",
        metadata: { resumedAt: new Date("2025-01-05T00:00:00.000Z"), note: "warm" },
      },
    });

    const record = toStoredAgentRecord(agent, { title: "Refactor Agent" });

    expect(record).toMatchObject({
      id: agent.id,
      provider: agent.provider,
      cwd: agent.cwd,
      title: "Refactor Agent",
      lastStatus: agent.lifecycle,
      lastModeId: "focus",
    });
    expect(record.createdAt).toBe(agent.createdAt.toISOString());
    expect(record.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastActivityAt).toBe(agent.updatedAt.toISOString());
    expect(record.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(record.persistence).toEqual({
      provider: "claude",
      sessionId: "persist-2",
      metadata: {
        resumedAt: "2025-01-05T00:00:00.000Z",
        note: "warm",
      },
    });
    expect(record.runtimeInfo).toEqual({
      provider: "claude",
      sessionId: "session-123",
      model: "claude-3.5-sonnet",
      modeId: "plan",
    });
    expect(record.config).toEqual({
      modeId: agent.config.modeId,
      model: agent.config.model,
      providerOptions: { allowedTools: ["Read"] },
    });

    record.config!.providerOptions!.allowedTools = ["Bash"];
    expect(agent.config.providerOptions!.allowedTools).toEqual(["Read"]);
    record.persistence!.sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-2");
  });

  it("falls back to config mode when current mode is null and handles null title", () => {
    const agent = createManagedAgent({
      currentModeId: null,
      config: { modeId: "auto" },
      lastUserMessageAt: null,
    });

    const record = toStoredAgentRecord(agent);
    expect(record.title).toBeNull();
    expect(record.lastModeId).toBe("auto");
    expect(record.lastUserMessageAt).toBeNull();
  });

  it("omits config when no serializable fields exist", () => {
    const agent = createManagedAgent({
      config: {
        modeId: undefined,
        model: undefined,
        providerOptions: undefined,
        toolPolicy: undefined,
      },
    });

    const record = toStoredAgentRecord(agent);
    expect(record.config).toBeNull();
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const record = toStoredAgentRecord(agent);
      expect(record.lastStatus).toBe(status);
    }
  });
});

describe("toAgentPayload", () => {
  it("serializes dates, clones arrays, and hides session", () => {
    const permissionA = createPermission({ id: "perm-a" });
    const permissionB = createPermission({
      id: "perm-b",
      provider: "codex",
      metadata: { requestedAt: new Date("2025-02-02T00:00:00.000Z"), extra: { flag: true } },
    });
    const pending = new Map([
      [permissionA.id, permissionA],
      [permissionB.id, permissionB],
    ]);
    const agent = createManagedAgent({
      pendingPermissions: pending,
      lastUsage: { inputTokens: 10, outputTokens: 20 },
      lastError: "boom",
    });

    const payload = toAgentPayload(agent, { title: "UI Payload" });

    expect(payload.createdAt).toBe(agent.createdAt.toISOString());
    expect(payload.updatedAt).toBe(agent.updatedAt.toISOString());
    expect(payload.lastUserMessageAt).toBe(agent.lastUserMessageAt?.toISOString());
    expect(payload.title).toBe("UI Payload");
    expect(payload.model).toBe(agent.config.model);
    expect(payload.thinkingOptionId).toBeNull();
    expect(payload.pendingPermissions.map((item) => item.id)).toEqual(["perm-a", "perm-b"]);
    expect(payload.pendingPermissions[0]).not.toBe(permissionA);
    expect(payload.pendingPermissions[0].input).toEqual({ command: "ls" });
    expect(payload.pendingPermissions[1].metadata).toEqual({
      requestedAt: "2025-02-02T00:00:00.000Z",
      extra: { flag: true },
    });
    expect(payload.runtimeInfo).toEqual(agent.runtimeInfo);
    expect(payload.runtimeInfo).not.toBe(agent.runtimeInfo);
    expect(payload.availableModes).not.toBe(agent.availableModes);
    expect(payload.availableModes).toEqual(agent.availableModes);
    expect(payload.capabilities).not.toBe(agent.capabilities);
    expect(payload.capabilities).toEqual(agent.capabilities);
    expect(payload.lastUsage).toEqual(agent.lastUsage);
    expect(payload.lastUsage).not.toBe(agent.lastUsage);
    expect(payload.lastError).toBe("boom");
    expect((payload as unknown as { session?: unknown }).session).toBeUndefined();

    payload.availableModes[0].label = "Changed";
    expect(agent.availableModes[0].label).toBe("Planning");
    payload.capabilities.supportsStreaming = false;
    expect(agent.capabilities.supportsStreaming).toBe(true);
    payload.pendingPermissions[0].title = "Mutated title";
    expect(permissionA.title).toBe("Run command");
  });

  it("changes the usage scope key when the harness session or its model changes", () => {
    function usageScopeKey(usageSession: ReturnType<NonNullable<AgentSession["usageSession"]>>) {
      const session = { usageSession: () => usageSession } as unknown as AgentSession;
      return toAgentPayload(createManagedAgent({ session })).usageScopeKey;
    }
    const scope = { provider: "claude", model: "opus", env: {}, sessionKey: "session-a" };

    expect(usageScopeKey(scope)).toBe(usageScopeKey({ ...scope }));
    expect(usageScopeKey({ ...scope, sessionKey: "session-b" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey({ ...scope, model: "sonnet" })).not.toBe(usageScopeKey(scope));
    expect(usageScopeKey(null)).toBeUndefined();
  });

  it("omits usage when any numeric usage field is NaN", () => {
    const fields = [
      "inputTokens",
      "cachedInputTokens",
      "outputTokens",
      "totalCostUsd",
      "contextWindowMaxTokens",
      "contextWindowUsedTokens",
    ] as const;

    for (const field of fields) {
      const agent = createManagedAgent({
        lastUsage: {
          inputTokens: 10,
          cachedInputTokens: 5,
          outputTokens: 20,
          totalCostUsd: 0.5,
          contextWindowMaxTokens: 200_000,
          contextWindowUsedTokens: 100_000,
          [field]: Number.NaN,
        },
      });

      const payload = toAgentPayload(agent);
      expect(payload.lastUsage).toBeUndefined();
    }
  });

  it("produces null title and current mode even without overrides", () => {
    const agent = createManagedAgent({ currentModeId: null, lastUserMessageAt: null });
    const payload = toAgentPayload(agent);
    expect(payload.title).toBeNull();
    expect(payload.currentModeId).toBeNull();
    expect(payload.lastUserMessageAt).toBeNull();
    expect(payload.pendingPermissions).toEqual([]);
  });

  it("propagates lifecycle status for all states", () => {
    for (const status of AGENT_LIFECYCLE_STATUSES) {
      const agent = createManagedAgent({ lifecycle: status });
      const payload = toAgentPayload(agent);
      expect(payload.status).toBe(status);
    }
  });

  it("keeps persistence handles sanitized and detached", () => {
    const agent = createManagedAgent({
      persistence: {
        provider: "codex",
        sessionId: "persist-99",
        nativeHandle: { id: "native" } as unknown,
        metadata: {
          restored: new Date("2025-03-01T00:00:00.000Z"),
          paseoInstructionReceipt: { threadId: "persist-99", digest: "internal-digest" },
          claudePromptSnapshot: { sessionId: "persist-99", detached: true },
          claudeResolvedModel: { configured: "sonnet", resolved: "claude-sonnet-5-6" },
          empty: {},
          mcpServers: {
            hub: {
              type: "http",
              headers: { Authorization: "Bearer projection-secret" },
            },
          },
        },
      },
    });
    const payload = toAgentPayload(agent);
    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-99",
      nativeHandle: { id: "native" },
      metadata: { restored: "2025-03-01T00:00:00.000Z" },
    });
    (payload.persistence as AgentPersistenceHandle).sessionId = "mutated";
    expect(agent.persistence!.sessionId).toBe("persist-99");
  });

  it("removes empty persistence metadata after projecting MCP configuration", () => {
    const payload = toAgentPayload(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-mcp-only",
          metadata: { mcpServers: { hub: { type: "http", url: "https://hub.test/mcp" } } },
        },
      }),
    );

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-mcp-only",
    });
  });

  it("omits accumulated async question records from wire persistence", () => {
    const questions = [
      {
        id: "q-1",
        prompt: "Which module should be read next?",
        answers: [{ id: "a-1", text: "src/index.ts" }],
      },
    ];
    const agent = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      persistence: {
        provider: "codex",
        sessionId: "persist-questions",
        metadata: {
          conversationId: "conversation-questions",
          asyncQuestions: questions,
        },
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-questions",
      metadata: { conversationId: "conversation-questions" },
    });
    expect(agent.persistence?.metadata?.asyncQuestions).toEqual(questions);

    const record = toStoredAgentRecord(agent);
    expect(record.persistence?.metadata?.asyncQuestions).toEqual(questions);
    expect(
      buildStoredAgentPayload(record, ["codex"], ownOptionsOnly).persistence?.metadata,
    ).toEqual({
      conversationId: "conversation-questions",
    });
  });

  it("drops persistence metadata that only held async question records", () => {
    const payload = toAgentPayload(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-questions-only",
          metadata: { asyncQuestions: [{ id: "q-only" }] },
        },
      }),
    );

    expect(payload.persistence).toEqual({
      provider: "codex",
      sessionId: "persist-questions-only",
    });
  });

  it("strips MCP metadata from stored wire payloads while preserving private persistence", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        config: { provider: "codex" },
        persistence: {
          provider: "codex",
          sessionId: "persist-stored",
          metadata: {
            conversationId: "conversation-stored",
            pluginAppendSystemPrompt: ["plugin instruction"],
            daemonAppendSystemPrompt: "daemon instruction",
            mcpServers: {
              hub: {
                type: "http",
                headers: { Authorization: "Bearer stored-projection-secret" },
              },
            },
          },
        },
      }),
    );

    const payload = projectTestStoredAgent(record, {
      validProviders: ["codex"],
    });

    expect(record.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
      pluginAppendSystemPrompt: ["plugin instruction"],
      daemonAppendSystemPrompt: "daemon instruction",
      mcpServers: {
        hub: {
          type: "http",
          headers: { Authorization: "Bearer stored-projection-secret" },
        },
      },
    });
    expect(payload.persistence?.metadata).toEqual({
      conversationId: "conversation-stored",
    });
  });

  it("projects a closed agent's stored controls and options", () => {
    const controls: AgentOptionControl[] = [
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "priority", label: "Fast" },
        ],
      },
    ];
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "codex",
        lifecycle: "closed",
        controls,
        config: {
          provider: "codex",
          providerOptions: { service_tier: "priority", sandbox_mode: "read-only" },
        },
      }),
    );

    const payload = projectTestStoredAgent(record, {
      validProviders: ["codex"],
    });

    expect(payload.status).toBe("closed");
    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ service_tier: "priority", sandbox_mode: "read-only" });
    expect(payload.features).toEqual([
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "priority",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "priority", label: "Fast" },
        ],
      },
    ]);
  });

  it("projects a closed agent's options with the provider defaults under its own, like a live one", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        lifecycle: "closed",
        controls: [{ type: "toggle", key: "fast_mode", label: "Fast" }],
        config: { provider: "claude", providerOptions: {} },
      }),
    );
    const withConfigDefaults = (_provider: string, own: Record<string, unknown> | undefined) => ({
      fast_mode: true,
      ...own,
    });

    const payload = projectTestStoredAgent(record, {
      validProviders: ["claude"],
      effectiveOptionsFor: withConfigDefaults,
    });

    expect(payload.options).toEqual({ fast_mode: true });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast", value: true },
    ]);
  });

  it("carries a stored lastError onto the payload", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({ provider: "codex", config: { provider: "codex" }, lastError: "boom" }),
    );

    expect(
      projectTestStoredAgent(record, {
        validProviders: ["codex"],
      }).lastError,
    ).toBe("boom");
    expect(
      projectTestStoredAgent(
        { ...record, lastError: null },
        {
          validProviders: ["codex"],
        },
      ),
    ).not.toHaveProperty("lastError");
  });

  it("projects lastSettledTurnId from live and stored agents, defaulting to null", () => {
    const settled = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      lastSettledTurnId: "turn-settled-1",
    });
    const settledRecord = toStoredAgentRecord(settled);
    expect(toAgentPayload(settled).lastSettledTurnId).toBe("turn-settled-1");
    expect(settledRecord.lastSettledTurnId).toBe("turn-settled-1");
    expect(
      projectTestStoredAgent(settledRecord, {
        validProviders: ["codex"],
      }).lastSettledTurnId,
    ).toBe("turn-settled-1");
    expect(
      projectTestStoredAgent(
        { ...settledRecord, archivedAt: "2026-12-21T00:00:00.000Z" },
        {
          validProviders: ["codex"],
        },
      ).lastSettledTurnId,
    ).toBe("turn-settled-1");

    const unsettled = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      lastSettledTurnId: null,
    });
    const unsettledRecord = toStoredAgentRecord(unsettled);
    expect(toAgentPayload(unsettled).lastSettledTurnId).toBeNull();
    expect(
      toAgentPayload(createManagedAgent({ lastSettledTurnId: undefined })).lastSettledTurnId,
    ).toBeNull();
    expect(
      projectTestStoredAgent(unsettledRecord, {
        validProviders: ["codex"],
      }).lastSettledTurnId,
    ).toBeNull();
    expect(
      projectTestStoredAgent(
        { ...unsettledRecord, lastSettledTurnId: null },
        {
          validProviders: ["codex"],
        },
      ).lastSettledTurnId,
    ).toBeNull();
  });

  it("shows session metrics on a live agent and on the same agent once it is closed", () => {
    const sessionMetrics = [
      { label: "Cost", value: "$1.23" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    const agent = createManagedAgent({
      provider: "codex",
      config: { provider: "codex" },
      sessionMetrics,
    });

    const record = toStoredAgentRecord(agent);

    expect(toAgentPayload(agent).sessionMetrics).toEqual(sessionMetrics);
    expect(record.sessionMetrics).toEqual(sessionMetrics);
    expect(
      projectTestStoredAgent(record, {
        validProviders: ["codex"],
      }).sessionMetrics,
    ).toEqual(sessionMetrics);
  });

  it("omits session metrics for an agent whose provider reports none", () => {
    const agent = createManagedAgent({ provider: "codex", config: { provider: "codex" } });
    const record = toStoredAgentRecord(agent);

    expect(toAgentPayload(agent)).not.toHaveProperty("sessionMetrics");
    expect(record).not.toHaveProperty("sessionMetrics");
    expect(
      projectTestStoredAgent(record, {
        validProviders: ["codex"],
      }),
    ).not.toHaveProperty("sessionMetrics");
    expect(toAgentPayload({ ...agent, sessionMetrics: [] })).not.toHaveProperty("sessionMetrics");
  });

  it("omits lastUsage when not available", () => {
    const agent = createManagedAgent({ lastUsage: undefined });
    const payload = toAgentPayload(agent);
    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("preserves context window usage fields when they are valid numbers", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 42_000,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 42_000,
    });
  });

  it("omits lastUsage when context window usage fields are invalid", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        contextWindowMaxTokens: "200000" as unknown as number,
        contextWindowUsedTokens: NaN,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload).not.toHaveProperty("lastUsage");
  });

  it("keeps existing lastUsage behavior when context window fields are absent", () => {
    const agent = createManagedAgent({
      lastUsage: {
        inputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 1.25,
      },
    });

    const payload = toAgentPayload(agent);

    expect(payload.lastUsage).toEqual({
      inputTokens: 10,
      outputTokens: 20,
      totalCostUsd: 1.25,
    });
  });

  it("projects controls, effective options, and legacy features from the same source", () => {
    const controls: AgentOptionControl[] = [
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ];
    // `config.json` supplies fast_mode; the agent itself sets nothing for service_tier.
    // Options without a control are part of the snapshot too.
    const agent = createManagedAgent({
      controls,
      effectiveOptions: { fast_mode: true, sandbox_mode: "workspace-write" },
    });

    const payload = toAgentPayload(agent);

    expect(payload.controls).toEqual(controls);
    expect(payload.options).toEqual({ fast_mode: true, sandbox_mode: "workspace-write" });
    expect(payload.features).toEqual([
      { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
      {
        type: "select",
        id: "service_tier",
        label: "Speed",
        value: "default",
        options: [
          { id: "default", label: "Normal", isDefault: true },
          { id: "fast", label: "Fast" },
        ],
      },
    ]);
  });
});

describe("toRecentProviderSessionDescriptorPayload", () => {
  it("projects provider import rows to provider-opaque public recent sessions", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "codex-custom",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
    };

    const payload = toRecentProviderSessionDescriptorPayload(session, {
      providerLabel: "Custom Codex",
    });

    expect(payload).toEqual({
      providerId: "codex-custom",
      providerLabel: "Custom Codex",
      providerHandleId: "provider-native-handle",
      cwd: "/tmp/project",
      title: "Import me",
      firstPromptPreview: "First prompt with spacing",
      lastPromptPreview: "Second prompt",
      lastActivityAt: "2026-04-30T12:34:56.000Z",
    });
    expect(payload).not.toHaveProperty("providerKind");
    expect(payload).not.toHaveProperty("sessionId");
    expect(payload).not.toHaveProperty("nativeHandle");
  });

  it("preserves null prompt previews", () => {
    const session: ImportableProviderSession & { provider: string } = {
      provider: "claude-custom",
      providerHandleId: "provider-session-id",
      cwd: "/tmp/project",
      title: null,
      lastActivityAt: new Date("2026-04-30T12:34:56.000Z"),
      firstPromptPreview: null,
      lastPromptPreview: null,
    };

    expect(
      toRecentProviderSessionDescriptorPayload(session, {
        providerLabel: "Custom Claude",
      }),
    ).toMatchObject({
      providerId: "claude-custom",
      providerLabel: "Custom Claude",
      providerHandleId: "provider-session-id",
      firstPromptPreview: null,
      lastPromptPreview: null,
    });
  });
});

it("omits unknown background work and preserves known summary in list items", () => {
  const snapshot = toAgentPayload(createManagedAgent());
  expect(toAgentListItemPayload(snapshot)).not.toHaveProperty("backgroundWork");
  expect(toAgentListItemPayload({ ...snapshot, backgroundWork: { count: 2 } })).toMatchObject({
    backgroundWork: { count: 2 },
  });
});

describe("AgentProjector", () => {
  it("resolves capabilities and peeked modes for available providers and falls back when unavailable", () => {
    const record = toStoredAgentRecord(
      createManagedAgent({
        provider: "claude",
        cwd: "/tmp/project",
        lifecycle: "closed",
        config: { provider: "claude", cwd: "/tmp/project", providerOptions: { fast: true } },
      }),
    );
    let registeredProviders = ["claude"];
    const projector = new AgentProjector({
      agentManager: {
        effectiveOptionsFor: (_provider, own) => ({ base: true, ...own }),
        resolveCapabilitiesFor: (provider, effectiveOptions) =>
          provider === "claude" && effectiveOptions.base === true && effectiveOptions.fast === true
            ? {
                supportsStreaming: true,
                supportsSessionPersistence: true,
                supportsDynamicModes: true,
                supportsMcpServers: true,
                supportsReasoningStream: true,
                supportsToolInvocations: true,
                supportsRewindConversation: true,
                supportsRewindFiles: true,
                supportsRewindBoth: true,
              }
            : null,
        getAgentBackgroundWorkSummary: () => ({ count: 1 }),
        getAgentWaitingOn: () => 2,
        getAgentLocalWaitingOn: () => 1,
      },
      providerSnapshotManager: {
        listRegisteredProviderIds: () => registeredProviders,
        peek: (cwd, provider) =>
          cwd === "/tmp/project" && provider === "claude"
            ? { modes: [{ id: "plan", label: "Plan" }] }
            : { modes: [] },
      },
    });

    const available = projector.projectStored(record);
    expect(available.capabilities.supportsRewindConversation).toBe(true);
    expect(available.capabilities.supportsRewindBoth).toBe(true);
    expect(available.availableModes).toEqual([{ id: "plan", label: "Plan" }]);
    expect(available.waitingOn).toBe(2);
    expect(available.localWaitingOn).toBe(1);
    expect(available.backgroundWork).toEqual({ count: 1 });
    expect(available.providerUnavailable).toBeUndefined();

    // Keep the same Claude record and positive resolver/peek responses so this fails
    // if projectStored stops gating capabilities and modes on provider availability.
    registeredProviders = [];
    const unavailable = projector.projectStored(record);
    expect(unavailable.providerUnavailable).toBe(true);
    expect(unavailable.capabilities.supportsRewindConversation).toBe(false);
    expect(unavailable.availableModes).toEqual([]);
  });

  it("prefers persisted lastCapabilities and lastAvailableModes (including empty array) over resolver and peek fallbacks", () => {
    const persistedCapabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
      supportsRewindConversation: true,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
      supportsCustomPluginFlag: true,
    };
    const persistedModes = [{ id: "dynamic", label: "Dynamic Mode" }];
    const baseRecord = toStoredAgentRecord(
      createManagedAgent({
        provider: "opencode",
        cwd: "/tmp/project",
        lifecycle: "closed",
        capabilities: persistedCapabilities,
        capabilitiesLoaded: true,
        availableModes: persistedModes,
        availableModesLoaded: true,
        commands: [{ name: "compact", description: "Compact", argumentHint: "" }],
      }),
    );
    expect(baseRecord.lastCapabilities).toEqual(persistedCapabilities);
    expect(baseRecord.lastAvailableModes).toEqual(persistedModes);
    expect(baseRecord.lastCommands).toEqual([
      { name: "compact", description: "Compact", argumentHint: "" },
    ]);

    const unloadedRecord = toStoredAgentRecord(
      createManagedAgent({
        provider: "opencode",
        cwd: "/tmp/project",
        lifecycle: "closed",
        capabilities: persistedCapabilities,
        capabilitiesLoaded: false,
        availableModes: persistedModes,
        availableModesLoaded: false,
        commands: undefined,
      }),
    );
    expect(unloadedRecord).not.toHaveProperty("lastCapabilities");
    expect(unloadedRecord).not.toHaveProperty("lastAvailableModes");
    expect(unloadedRecord).not.toHaveProperty("lastCommands");

    const projector = new AgentProjector({
      agentManager: {
        effectiveOptionsFor: (_provider, own) => own ?? {},
        resolveCapabilitiesFor: () => ({
          supportsStreaming: false,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: false,
          supportsToolInvocations: true,
          supportsRewindConversation: false,
        }),
        getAgentBackgroundWorkSummary: () => undefined,
        getAgentWaitingOn: () => 0,
        getAgentLocalWaitingOn: () => 0,
      },
      providerSnapshotManager: {
        listRegisteredProviderIds: () => ["opencode"],
        peek: () => ({ modes: [{ id: "static", label: "Static Fallback" }] }),
      },
    });

    const projected = projector.projectStored(baseRecord);
    expect(projected.capabilities).toEqual(persistedCapabilities);
    expect(projected.availableModes).toEqual(persistedModes);

    const zeroModes = projector.projectStored({ ...baseRecord, lastAvailableModes: [] });
    expect(zeroModes.availableModes).toEqual([]);

    const legacy = projector.projectStored(unloadedRecord);
    expect(legacy.capabilities.supportsRewindConversation).toBe(false);
    expect(legacy.availableModes).toEqual([{ id: "static", label: "Static Fallback" }]);
  });
});
