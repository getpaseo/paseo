import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "./test-utils/session-stubs.js";
import pino from "pino";
import { z } from "zod";
import { describe, expect, test } from "vitest";

import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import {
  AgentTimelineItemPayloadSchema,
  FetchAgentTimelineResponseMessageSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  type SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { Session, type SessionOptions } from "./session.js";
import { ProjectIconStore } from "../utils/project-custom-icon.js";
import { WorkspaceSetupObservation } from "./workspace-setup-observation.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { DirectorySyncService } from "./directory-sync/index.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import type { AgentTimelineRow } from "./agent/agent-manager.js";
import type { AgentMetric, AgentUsage } from "@getpaseo/protocol/agent-types";
import { AgentTimeline } from "./agent/timeline/index.js";
import type { AgentTimelineFetchOptions } from "./agent/agent-timeline-store-types.js";
import { handleCreatePaseoWorktreeRequest } from "./worktree-session.js";
import { createPersistedProjectRecord } from "./workspace-registry.js";

const LegacyTimelineEntryPayloadSchema = z.object({
  provider: z.enum(["claude", "codex", "opencode"]),
  item: AgentTimelineItemPayloadSchema,
  timestamp: z.string(),
  seqStart: z.number().int().nonnegative(),
  seqEnd: z.number().int().nonnegative(),
  sourceSeqRanges: z.array(
    z.object({
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
    }),
  ),
  // Copied from v0.1.65-beta.3: no reasoning_merge on the wire yet.
  collapsed: z.array(z.enum(["assistant_merge", "tool_lifecycle"])),
});

const LegacyFetchAgentTimelineResponseMessageSchema = z.object({
  type: z.literal("fetch_agent_timeline_response"),
  payload: FetchAgentTimelineResponseMessageSchema.shape.payload.extend({
    entries: z.array(LegacyTimelineEntryPayloadSchema),
  }),
});

interface SessionInternals {
  handleFetchAgentTimelineRequest: (
    message: Extract<
      z.infer<typeof SessionInboundMessageSchema>,
      { type: "fetch_agent_timeline_request" }
    >,
  ) => Promise<void>;
}

class InMemoryAgentManager {
  private readonly timeline = new AgentTimeline();
  usage: AgentUsage | undefined;
  sessionMetrics: AgentMetric[] | undefined;
  beforeTimelineRead: (() => Promise<void>) | undefined;

  constructor(rows: AgentTimelineRow[]) {
    // The timeline runs operations in call order, so every fetch observes this seed.
    void this.timeline.create(
      { agentId: "agent-1" },
      {
        epoch: "epoch-1",
        rows,
        nextSeq: (rows.at(-1)?.seq ?? 0) + 1,
      },
    );
  }

  getAgent() {
    return {
      id: "agent-1",
      provider: "codex",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: new Date("2026-05-02T00:00:00.000Z"),
      updatedAt: new Date("2026-05-02T00:00:00.000Z"),
      lastUserMessageAt: null,
      lifecycle: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: false,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      config: { provider: "codex", cwd: "/tmp/project" },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: new Map(),
      bufferedPermissionResolutions: new Map(),
      inFlightPermissionResponses: new Set(),
      pendingTurnClaim: null,
      persistence: null,
      lastUsage: this.usage,
      sessionMetrics: this.sessionMetrics,
      lastError: undefined,
      attention: { requiresAttention: false, attentionReason: null, attentionTimestamp: null },
      foregroundTurnWaiters: new Set(),
      finalizedForegroundTurnIds: new Set(),
      unsubscribeSession: null,
      session: null,
      activeForegroundTurnId: null,
      labels: {},
    };
  }

  getAgentBackgroundWorkSummary() {
    return undefined;
  }

  getAgentWaitingOn() {
    return 0;
  }

  getAgentLocalWaitingOn() {
    return 0;
  }

  async fetchTimeline(_agentId: string, options?: AgentTimelineFetchOptions) {
    await this.beforeTimelineRead?.();
    return this.timeline.fetch({ agentId: "agent-1" }, options);
  }

  listAgents() {
    return [];
  }

  subscribe() {
    return () => {};
  }
}

class EmptyAgentStorage {
  onRecordChange() {
    return () => {};
  }

  async listActive() {
    return [];
  }

  async get() {
    return null;
  }
  async listByWorkspaces() {
    return [];
  }
  async lastUserMessageAtByWorkspace() {
    return new Map<string, string>();
  }
  async listAll() {
    return [];
  }
}

class EmptyProjectRegistry {
  async list() {
    return [];
  }

  async get() {
    return null;
  }

  async upsert() {}
  async archive() {}
  async remove() {}
  async initialize() {}
  async existsOnDisk() {
    return false;
  }
}

class EmptyWorkspaceRegistry {
  listActive() {
    return [];
  }
  listAll() {
    return [];
  }
  get() {
    return null;
  }

  list() {
    return [];
  }
}

class EmptyDaemonConfigStore {
  get() {
    return {
      mcp: { injectIntoAgents: false },
      providers: {},
    };
  }

  onChange() {
    return () => {};
  }
}

class InMemoryWorktreeWorkflow {
  readonly capturedInputs: unknown[] = [];

  async create(input: unknown) {
    this.capturedInputs.push(input);
    return {} as never;
  }
}

function createSessionForWireCompatTest(options?: {
  clientCapabilities?: Record<string, unknown> | null;
  agentManager?: InMemoryAgentManager;
  directorySync?: DirectorySyncService;
  messages?: SessionOutboundMessage[];
  onMessageToSource?: SessionOptions["onMessageToSource"];
  rows?: AgentTimelineRow[];
  workspaceRegistry?: SessionOptions["workspaceRegistry"];
}): Session {
  const messages = options?.messages ?? [];
  const rows: AgentTimelineRow[] = [
    {
      seq: 1,
      timestamp: "2026-05-02T00:00:00.000Z",
      item: { type: "reasoning", text: "Step " },
    },
    {
      seq: 2,
      timestamp: "2026-05-02T00:00:00.100Z",
      item: { type: "reasoning", text: "by step" },
    },
    {
      seq: 3,
      timestamp: "2026-05-02T00:00:00.200Z",
      item: { type: "assistant_message", text: "done" },
    },
  ];

  const session = new Session({
    workspaceRuntimeStore: createWorkspaceRuntimeStore(),
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    creationService: createTestCreationService(),
    ...createTestProjectConfigResources(),
    clientId: "wire-compat-client",
    permissions: OWNER_PERMISSIONS,
    clientCapabilities: options?.clientCapabilities ?? null,
    onMessage: (message) => messages.push(message),
    onMessageToSource: options?.onMessageToSource ?? ((_source, message) => messages.push(message)),
    logger: pino({ level: "silent" }),
    downloadTokenStore: {} as SessionOptions["downloadTokenStore"],
    pushNotifications: {} as SessionOptions["pushNotifications"],
    paseoHome: "/tmp/paseo-home",
    projectIconStore: new ProjectIconStore({ paseoHome: "/tmp/paseo-home" }),
    agentManager: (options?.agentManager ??
      new InMemoryAgentManager(options?.rows ?? rows)) as unknown as SessionOptions["agentManager"],
    agentStorage: new EmptyAgentStorage() as unknown as SessionOptions["agentStorage"],
    projectRegistry: new EmptyProjectRegistry() as unknown as SessionOptions["projectRegistry"],
    workspaceRegistry:
      options?.workspaceRegistry ??
      (new EmptyWorkspaceRegistry() as unknown as SessionOptions["workspaceRegistry"]),
    directorySync: options?.directorySync,
    scheduleService: {} as SessionOptions["scheduleService"],
    checkoutDiffManager: {
      async scheduleRefreshForCwd() {},
      onWorkspaceStateMayHaveChanged() {},
    } as unknown as SessionOptions["checkoutDiffManager"],
    github: {
      invalidate() {},
      async searchIssuesAndPrs() {
        return [];
      },
      async createPullRequest() {
        return null;
      },
    } as unknown as SessionOptions["github"],
    workspaceGitService: {
      async getCheckoutDiff() {
        return null;
      },
      async getSnapshot() {
        return null;
      },
      async suggestBranchesForCwd() {
        return [];
      },
      async listStashes() {
        return [];
      },

      async validateBranchRef() {
        return { ok: false, error: "not found" };
      },
      async hasLocalBranch() {
        return false;
      },
      async resolveRepoRemoteUrl() {
        return null;
      },
      async getProjectSlug() {
        return "project";
      },
    } as unknown as SessionOptions["workspaceGitService"],
    daemonConfigStore:
      new EmptyDaemonConfigStore() as unknown as SessionOptions["daemonConfigStore"],
    stt: null,
    tts: null,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    terminalManager: null,
  });

  session.updateClientCapabilities(options?.clientCapabilities ?? null, {});
  return session;
}

async function emitTimelineResponse(options?: {
  clientCapabilities?: Record<string, unknown> | null;
  rows?: AgentTimelineRow[];
  request?: Partial<
    Extract<z.infer<typeof SessionInboundMessageSchema>, { type: "fetch_agent_timeline_request" }>
  >;
}): Promise<Extract<SessionOutboundMessage, { type: "fetch_agent_timeline_response" }>> {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForWireCompatTest({
    clientCapabilities: options?.clientCapabilities,
    rows: options?.rows,
    messages,
  });
  const internals = session as unknown as SessionInternals;

  await internals.handleFetchAgentTimelineRequest({
    type: "fetch_agent_timeline_request",
    requestId: "req-timeline",
    agentId: "agent-1",
    projection: "projected",
    ...options?.request,
  });

  const response = messages[0];
  expect(response?.type).toBe("fetch_agent_timeline_response");
  if (!response || response.type !== "fetch_agent_timeline_response") {
    throw new Error("Expected fetch_agent_timeline_response");
  }
  return response;
}

test("timeline replies carry the latest usage even when it changes during the timeline read", async () => {
  const agentManager = new InMemoryAgentManager([]);
  agentManager.usage = {
    contextWindowUsedTokens: 180_000,
    contextWindowMaxTokens: 200_000,
    totalCostUsd: 0.25,
  };
  agentManager.sessionMetrics = [{ label: "Context", value: "90%" }];
  const freshUsage = {
    contextWindowUsedTokens: 45_000,
    contextWindowMaxTokens: 1_000_000,
    totalCostUsd: 0.3,
  };
  const freshMetrics = [{ label: "Context", value: "4.5%" }];
  agentManager.beforeTimelineRead = async () => {
    // Usage can advance (or compact) without changing the agent's general updatedAt.
    agentManager.usage = freshUsage;
    agentManager.sessionMetrics = freshMetrics;
  };
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForWireCompatTest({ agentManager, messages });
  try {
    await session.handleMessage({
      type: "fetch_agent_timeline_request",
      requestId: "latest-usage",
      agentId: "agent-1",
      direction: "tail",
    });
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "fetch_agent_timeline_response",
        payload: expect.objectContaining({
          requestId: "latest-usage",
          error: null,
          agent: expect.objectContaining({
            updatedAt: "2026-05-02T00:00:00.000Z",
            lastUsage: freshUsage,
            sessionMetrics: freshMetrics,
          }),
        }),
      }),
    );
  } finally {
    await session.cleanup();
  }
});

test("oversized timeline replies return a correlated error to the requesting source", async () => {
  const source = {};
  const replies: SessionOutboundMessage[] = [];
  let session!: Session;
  session = createSessionForWireCompatTest({
    onMessageToSource: async (target, message) => {
      expect(target).toBe(source);
      expect(session.delivery.permits(target, message)).toBe(true);
      replies.push(message);
      if (replies.length === 1) throw new Error("Logical message too large");
    },
  });
  session.updateClientCapabilities({ owned_subscriptions: true }, source);
  try {
    await session.handleMessage(
      {
        type: "fetch_agent_timeline_request",
        requestId: "oversized-request",
        agentId: "agent-1",
        direction: "tail",
        limit: 200,
        projection: "projected",
      },
      source,
    );
    expect(replies).toHaveLength(2);
    expect(replies[1]).toMatchObject({
      type: "fetch_agent_timeline_response",
      payload: {
        requestId: "oversized-request",
        agentId: "agent-1",
        entries: [],
        error: "Logical message too large",
      },
    });
  } finally {
    await session.cleanup();
  }
});

describe("wire compatibility", () => {
  test("sends project updates only to clients that declare support", async () => {
    const project = createPersistedProjectRecord({
      projectId: "project-1",
      rootPath: "/tmp/project",
      kind: "git",
      displayName: "project",
      customName: "Favorite project",
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    });
    const legacyMessages: SessionOutboundMessage[] = [];
    const capableMessages: SessionOutboundMessage[] = [];
    const legacy = createSessionForWireCompatTest({ messages: legacyMessages });
    const capable = createSessionForWireCompatTest({
      clientCapabilities: { [CLIENT_CAPS.projectUpdates]: true },
      messages: capableMessages,
    });

    await Promise.all([
      legacy.emitProjectUpdate({ kind: "upsert", project }),
      legacy.emitProjectUpdate({ kind: "remove", projectId: project.projectId }),
      capable.emitProjectUpdate({ kind: "upsert", project }),
      capable.emitProjectUpdate({ kind: "remove", projectId: project.projectId }),
    ]);

    expect(legacyMessages).toEqual([]);
    expect(capableMessages.map((message) => SessionOutboundMessageSchema.parse(message))).toEqual([
      {
        type: "project.update",
        payload: {
          generation: expect.any(String),
          seq: 1,
          kind: "upsert",
          project: {
            projectId: "project-1",
            projectDisplayName: "Favorite project",
            projectCustomName: "Favorite project",
            projectCustomIconRevision: null,
            projectIconRevision: "automatic:none:v1",
            projectRootPath: "/tmp/project",
            projectKind: "git",
          },
        },
      },
      {
        type: "project.update",
        payload: { kind: "remove", projectId: "project-1", generation: expect.any(String), seq: 2 },
      },
    ]);
  });

  test("publishes rapid project mutations in order before incremental reconciliation", async () => {
    const directorySync = new DirectorySyncService("generation");
    const initial = directorySync.synchronizeProjects([], {});
    const messages: SessionOutboundMessage[] = [];
    const session = createSessionForWireCompatTest({
      clientCapabilities: { [CLIENT_CAPS.projectUpdates]: true },
      directorySync,
      messages,
    });
    const project = createPersistedProjectRecord({
      projectId: "project-ordered",
      rootPath: "/tmp/project-ordered",
      kind: "git",
      displayName: "Ordered project",
      createdAt: "2026-07-15T00:00:00.000Z",
      updatedAt: "2026-07-15T00:00:00.000Z",
    });

    await Promise.all([
      session.emitProjectUpdate({ kind: "upsert", project }),
      session.emitProjectUpdate({ kind: "remove", projectId: project.projectId }),
    ]);

    expect(
      messages.flatMap((message) =>
        message.type === "project.update" ? [message.payload.kind] : [],
      ),
    ).toEqual(["upsert", "remove"]);
    expect(
      directorySync.synchronizeProjects([], {
        generation: initial.sync.generation,
        afterSeq: initial.sync.headSeq,
      }),
    ).toEqual({
      projects: [],
      sync: {
        generation: "generation",
        mode: "changes",
        headSeq: 2,
        removals: [{ id: "project-ordered", seq: 2 }],
      },
    });
  });

  test("downgrades reasoning_merge for clients that do not declare the capability", async () => {
    const response = await emitTimelineResponse();

    const currentParsed = FetchAgentTimelineResponseMessageSchema.parse(response);
    expect(currentParsed.payload.entries[0]?.collapsed).not.toContain("reasoning_merge");

    const legacyParsed = LegacyFetchAgentTimelineResponseMessageSchema.parse(response);
    expect(legacyParsed.payload.entries[0]?.collapsed).toEqual([]);
  });

  test("preserves reasoning_merge for clients that declare the capability", async () => {
    const response = await emitTimelineResponse({
      clientCapabilities: { [CLIENT_CAPS.reasoningMergeEnum]: true },
    });

    const currentParsed = FetchAgentTimelineResponseMessageSchema.parse(response);
    expect(currentParsed.payload.entries[0]?.collapsed).toContain("reasoning_merge");
  });

  test("serves each entry with the provider that wrote it, the agent's when the row has none", async () => {
    const response = await emitTimelineResponse({
      rows: [
        {
          seq: 1,
          timestamp: "2026-05-02T00:00:00.000Z",
          provider: "claude",
          item: { type: "user_message", text: "prompt" },
        },
        {
          seq: 2,
          timestamp: "2026-05-02T00:00:01.000Z",
          item: { type: "assistant_message", text: "done" },
        },
      ],
    });

    expect(response.payload.entries.map((entry) => entry.provider)).toEqual(["claude", "codex"]);
  });

  test("carries canonical turn IDs to new clients while legacy schemas ignore them", async () => {
    const response = await emitTimelineResponse({
      rows: [
        {
          seq: 1,
          timestamp: "2026-05-02T00:00:00.000Z",
          turnId: "turn-1",
          item: { type: "user_message", text: "prompt", clientMessageId: "message-1" },
        },
        {
          seq: 2,
          timestamp: "2026-05-02T00:00:01.000Z",
          turnId: "turn-1",
          item: { type: "assistant_message", text: "done" },
        },
      ],
    });

    expect(FetchAgentTimelineResponseMessageSchema.parse(response).payload.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ turnId: "turn-1" })]),
    );
    expect(LegacyFetchAgentTimelineResponseMessageSchema.parse(response).payload.entries).toEqual(
      expect.arrayContaining([expect.not.objectContaining({ turnId: expect.anything() })]),
    );
  });

  test("returns native terminal evidence on the exact prompt while legacy schemas ignore it", async () => {
    const turnTerminal = {
      sessionId: "thread",
      providerTurnId: "native",
      outcome: "completed",
    } as const;
    const response = await emitTimelineResponse({
      rows: [
        {
          seq: 1,
          timestamp: "2026-05-02T00:00:00.000Z",
          provider: "codex",
          turnId: "turn-1",
          item: { type: "user_message", text: "prompt", clientMessageId: "message-1" },
          turnTerminal,
        },
        {
          seq: 2,
          timestamp: "2026-05-02T00:00:01.000Z",
          turnId: "turn-2",
          item: { type: "user_message", text: "prompt", clientMessageId: "message-2" },
        },
      ],
    });
    const { entries } = FetchAgentTimelineResponseMessageSchema.parse(response).payload;
    expect(entries.map((entry) => entry.turnTerminal)).toEqual([turnTerminal, undefined]);
    const legacy = LegacyFetchAgentTimelineResponseMessageSchema.parse(response);
    expect(legacy.payload.entries[0]).not.toHaveProperty("turnTerminal");
  });

  test("returns turn metrics on the turn's footer row while legacy schemas ignore them", async () => {
    const turnMetrics = [
      { label: "Model", value: "GPT-5.4" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    const response = await emitTimelineResponse({
      rows: [
        {
          seq: 1,
          timestamp: "2026-05-02T00:00:00.000Z",
          item: { type: "user_message", text: "prompt" },
        },
        {
          seq: 2,
          timestamp: "2026-05-02T00:00:01.000Z",
          item: { type: "assistant_message", text: "done" },
          turnMetrics,
        },
      ],
    });

    expect(
      FetchAgentTimelineResponseMessageSchema.parse(response).payload.entries.map(
        (entry) => entry.turnMetrics ?? null,
      ),
    ).toEqual([null, turnMetrics]);
    // A row without metrics sends no field at all.
    expect(JSON.parse(JSON.stringify(response)).payload.entries[0]).not.toHaveProperty(
      "turnMetrics",
    );
    expect(LegacyFetchAgentTimelineResponseMessageSchema.parse(response).payload.entries).toEqual([
      expect.not.objectContaining({ turnMetrics: expect.anything() }),
      expect.not.objectContaining({ turnMetrics: expect.anything() }),
    ]);
  });

  test("legacy worktree request shape normalizes to the same internal input as the new shape", async () => {
    const workflow = new InMemoryWorktreeWorkflow();

    const dependencies = {
      paseoHome: "/tmp/paseo-home",
      describeWorkspaceRecord: async () =>
        ({
          id: "ws-1",
          projectId: "proj-1",
          projectDisplayName: "repo",
          projectRootPath: "/tmp/repo",
          projectKind: "directory",
          workspaceKind: "checkout",
          name: "repo",
          cwd: "/tmp/repo",
          status: "ready",
          activityAt: null,
          scripts: [],
        }) as never,
      emit() {},
      sessionLogger: pino({ level: "silent" }),
      createPaseoWorktreeWorkflow: workflow.create.bind(workflow),
    };

    const legacyRequest = SessionInboundMessageSchema.parse({
      type: "create_paseo_worktree_request",
      requestId: "req-legacy",
      cwd: "/tmp/repo",
      worktreeSlug: "legacy-worktree",
      nameContext: "Investigate flaky test",
      attachments: [
        {
          type: "github_issue",
          mimeType: "application/github-issue",
          number: 55,
          title: "Improve startup error details",
          url: "https://github.com/getpaseo/paseo/issues/55",
        },
      ],
    });

    const newRequest = SessionInboundMessageSchema.parse({
      type: "create_paseo_worktree_request",
      requestId: "req-new",
      cwd: "/tmp/repo",
      worktreeSlug: "legacy-worktree",
      firstAgentContext: {
        prompt: "Investigate flaky test",
        attachments: [
          {
            type: "github_issue",
            mimeType: "application/github-issue",
            number: 55,
            title: "Improve startup error details",
            url: "https://github.com/getpaseo/paseo/issues/55",
          },
        ],
      },
    });

    if (legacyRequest.type !== "create_paseo_worktree_request") {
      throw new Error("Expected legacy worktree request");
    }
    if (newRequest.type !== "create_paseo_worktree_request") {
      throw new Error("Expected new worktree request");
    }

    await handleCreatePaseoWorktreeRequest(dependencies, legacyRequest);
    await handleCreatePaseoWorktreeRequest(dependencies, newRequest);

    expect(workflow.capturedInputs).toHaveLength(2);
    expect(workflow.capturedInputs[0]).toEqual(workflow.capturedInputs[1]);
    expect(workflow.capturedInputs[0]).toEqual({
      cwd: "/tmp/repo",
      worktreeSlug: "legacy-worktree",
      firstAgentContext: {
        prompt: "Investigate flaky test",
        attachments: [
          {
            type: "github_issue",
            mimeType: "application/github-issue",
            number: 55,
            title: "Improve startup error details",
            url: "https://github.com/getpaseo/paseo/issues/55",
          },
        ],
      },
      refName: undefined,
      action: undefined,
      githubPrNumber: undefined,

      paseoHome: "/tmp/paseo-home",
    });
  });
});

test("setup progress is adapted per socket without changing the canonical snapshot", async () => {
  const legacy = {};
  const capable = {};
  const modern = {};
  const modernCapable = {};
  const delivered = new Map<object, SessionOutboundMessage[]>();
  const session = createSessionForWireCompatTest({
    onMessageToSource: (source, message) =>
      delivered.set(source, [...(delivered.get(source) ?? []), message]),
  });
  for (const [source, blocked, owned] of [
    [legacy, false, false],
    [capable, true, false],
    [modern, false, true],
    [modernCapable, true, true],
  ] as const) {
    session.updateClientCapabilities(
      {
        explicit_event_subscriptions: true,
        owned_subscriptions: owned,
        workspace_setup_blocked: blocked,
      },
      source,
    );
    await session.handleMessage(
      {
        type: "session.events.set_subscription.request",
        requestId: "setup",
        events: ["workspace_setup_progress"],
      },
      source,
    );
    expect(delivered.get(source)).toContainEqual(
      expect.objectContaining({ type: "session.events.set_subscription.response" }),
    );
  }
  delivered.clear();
  const message = {
    type: "workspace_setup_progress" as const,
    payload: {
      workspaceId: "fork-workspace",
      status: "blocked" as const,
      error: null,
      detail: {
        type: "worktree_setup" as const,
        worktreePath: "/workspace",
        branchName: "fork",
        log: "",
        commands: [],
      },
      blockedSource: {
        kind: "change_request" as const,
        forge: "github",
        number: 42,
        headRepository: "contributor/project",
      },
    },
  };
  session.publish(message);
  expect(delivered.get(capable)).toEqual([message]);
  expect(delivered.get(legacy)).toEqual([
    {
      ...message,
      payload: {
        ...message.payload,
        status: "failed",
        error:
          "Workspace setup is blocked pending approval of code from a fork pull request. Update Paseo to review and run setup.",
      },
    },
  ]);
  expect(delivered.get(modernCapable)).toEqual([
    { ...message, payload: { ...message.payload, subscriptionId: expect.any(String) } },
  ]);
  expect(delivered.get(modern)).toEqual([
    {
      ...message,
      payload: {
        ...message.payload,
        status: "failed",
        error: expect.stringContaining("Update Paseo"),
        subscriptionId: expect.any(String),
      },
    },
  ]);
  expect(message.payload.status).toBe("blocked");
  await session.cleanup();
});

test("scoped setup clients never receive session-wide setup output", async () => {
  const messages: SessionOutboundMessage[] = [];
  const session = createSessionForWireCompatTest({
    messages,
    clientCapabilities: { owned_subscriptions: true, workspace_setup_observation: true },
  });
  const source = {};
  session.updateClientCapabilities(
    { owned_subscriptions: true, workspace_setup_observation: true },
    source,
  );
  await session.handleMessage(
    {
      type: "session.events.set_subscription.request",
      requestId: "events",
      events: ["workspace_setup_progress"],
    },
    source,
  );
  messages.length = 0;
  for (const workspaceId of ["setup-a", "setup-b", "setup-c"]) {
    for (let chunk = 0; chunk < 10; chunk++) {
      session.publish({
        type: "workspace_setup_progress",
        payload: {
          workspaceId,
          status: "running",
          error: null,
          detail: {
            type: "worktree_setup",
            worktreePath: "/workspace",
            branchName: "setup",
            log: "output".repeat(chunk * 1000),
            commands: [],
          },
        },
      });
    }
  }
  expect(messages).toEqual([]);
  await session.cleanup();
});

test("setup output invalidates directory metadata only when visible setup status changes", () => {
  const setup = new WorkspaceSetupObservation();
  const earlier = {
    status: "failed" as const,
    error: "failed before any connection",
    detail: {
      type: "worktree_setup" as const,
      worktreePath: "/workspace",
      branchName: "test",
      log: "earlier output",
      commands: [],
    },
  };
  setup.publish("earlier", earlier);
  expect(setup.get("earlier")).toEqual(earlier);
  expect(setup.status({ workspaceId: "earlier", untrustedSource: null })).toBe("failed");
  const changes: boolean[] = [];
  setup.subscribe((_workspaceId, _snapshot, changed) => changes.push(changed));
  const detail = {
    type: "worktree_setup" as const,
    worktreePath: "/workspace",
    branchName: "test",
    log: "",
    commands: [
      {
        index: 0,
        command: "setup",
        cwd: "/workspace",
        log: "",
        status: "running" as const,
        exitCode: null,
      },
    ],
  };
  for (const log of ["", "one", "one two", "one two three"])
    setup.publish("workspace", { status: "running", error: null, detail: { ...detail, log } });
  setup.publish("workspace", { status: "failed", error: "failed", detail });
  expect(changes).toEqual([true, false, false, false, true]);
  expect(setup.status({ workspaceId: "workspace", untrustedSource: null })).toBe("failed");
  expect(setup.status({ workspaceId: "empty", untrustedSource: null })).toBeNull();
  setup.publish("empty", { status: "completed", error: null, detail: { ...detail, commands: [] } });
  expect(setup.status({ workspaceId: "empty", untrustedSource: null })).toBeNull();
});

test("setup observation includes a transition that happens during its initial registry read", async () => {
  let completeRead!: (value: null) => void;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const pendingRead = new Promise<null>((resolve) => {
    completeRead = resolve;
  });
  const messages: SessionOutboundMessage[] = [];
  const source = {};
  const session = createSessionForWireCompatTest({
    messages,
    clientCapabilities: { owned_subscriptions: true, workspace_setup_observation: true },
    workspaceRegistry: {
      get: () => {
        readStarted();
        return pendingRead;
      },
      listActive: () => [],
    } as unknown as SessionOptions["workspaceRegistry"],
  });
  session.updateClientCapabilities(
    { owned_subscriptions: true, workspace_setup_observation: true },
    source,
  );
  try {
    const request = session.handleMessage(
      { type: "workspace.setup.subscribe.request", workspaceId: "setup", requestId: "observe" },
      source,
    );
    await started;
    session.publish({
      type: "workspace_setup_progress",
      payload: {
        workspaceId: "setup",
        status: "failed",
        error: "bootstrap failure",
        detail: {
          type: "worktree_setup",
          worktreePath: "/workspace",
          branchName: "test",
          log: "failure output",
          commands: [],
        },
      },
    });
    completeRead(null);
    await request;
    expect(messages).toEqual([
      {
        type: "workspace.setup.subscribe.response",
        payload: {
          requestId: "observe",
          workspaceId: "setup",
          subscriptionId: expect.any(String),
          snapshot: {
            status: "failed",
            error: "bootstrap failure",
            detail: {
              type: "worktree_setup",
              worktreePath: "/workspace",
              branchName: "test",
              log: "failure output",
              commands: [],
            },
          },
        },
      },
    ]);
  } finally {
    await session.cleanup();
  }
});
