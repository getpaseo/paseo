import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  MutableDaemonConfigSchema,
  MutableDaemonConfigPatchSchema,
  UsageReportEntrySchema,
  AgentSnapshotPayloadSchema,
  AgentStreamEventPayloadSchema,
  AgentTimelineItemPayloadSchema,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WSHelloMessageSchema,
  WorkspaceSetupSnapshotSchema,
  WorkspaceSetupProgressMessageSchema,
  AgentTimelineEntryPayloadSchema,
  CheckoutStatusResponseSchema,
  BranchSuggestionsRequestSchema,
  WorkspaceBaseBranchSetRequestSchema,
  WorkspaceBaseBranchSetResponseSchema,
} from "./messages.js";

test("model change notifications remain readable by older clients", () => {
  const legacyNotification = z.object({
    type: z.literal("notification"),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
  });
  const item = {
    type: "notification",
    level: "info",
    message: "Switched to target",
    modelChange: { model: "target" },
  };
  expect(AgentTimelineItemPayloadSchema.parse(item)).toEqual(item);
  expect(legacyNotification.parse(item)).toEqual({
    type: "notification",
    level: "info",
    message: "Switched to target",
  });
  expect(
    AgentTimelineItemPayloadSchema.parse({
      type: "notification",
      level: "info",
      message: "Existing notice",
    }),
  ).toEqual({ type: "notification", level: "info", message: "Existing notice" });
});

test("base selection RPCs are correlated while older checkout and branch messages remain valid", () => {
  const payload = {
    cwd: "/repo",
    requestId: "status",
    error: null,
    isGit: true,
    isPaseoOwnedWorktree: false,
    repoRoot: "/repo",
    currentBranch: "feature",
    isDirty: false,
    baseRef: "release",
    aheadBehind: null,
    aheadOfOrigin: null,
    behindOfOrigin: null,
    hasRemote: false,
    remoteUrl: null,
  };
  expect(
    CheckoutStatusResponseSchema.safeParse({ type: "checkout_status_response", payload }).success,
  ).toBe(true);
  expect(
    CheckoutStatusResponseSchema.parse({
      type: "checkout_status_response",
      payload: { ...payload, baseRefExact: "refs/remotes/upstream/release" },
    }).payload.baseRefExact,
  ).toBe("refs/remotes/upstream/release");
  expect(
    BranchSuggestionsRequestSchema.safeParse({
      type: "branch_suggestions_request",
      cwd: "/repo",
      requestId: "branches",
    }).success,
  ).toBe(true);
  const request = {
    type: "workspace.base_branch.set.request",
    workspaceId: "workspace",
    baseRef: "refs/heads/release",
    requestId: "base",
  };
  expect(WorkspaceBaseBranchSetRequestSchema.parse(request)).toEqual(request);
  const response = {
    type: "workspace.base_branch.set.response",
    payload: {
      workspaceId: "workspace",
      baseRef: "refs/heads/release",
      requestId: "base",
      accepted: true,
      error: null,
    },
  };
  expect(WorkspaceBaseBranchSetResponseSchema.parse(response)).toEqual(response);
});

test("checkout status stays valid without pull and push remotes and retains them when sent", () => {
  const olderDaemonPayload = {
    cwd: "/repo",
    requestId: "status",
    error: null,
    isGit: true,
    isPaseoOwnedWorktree: false,
    repoRoot: "/repo",
    currentBranch: "main",
    isDirty: false,
    baseRef: "main",
    aheadBehind: null,
    aheadOfOrigin: 1,
    behindOfOrigin: 2,
    hasRemote: false,
    remoteUrl: null,
    upstreamRef: "refs/remotes/doras-mono/main",
    upstreamState: "tracked",
    firstPushRemote: null,
  };
  const parse = (payload: Record<string, unknown>) =>
    CheckoutStatusResponseSchema.parse({ type: "checkout_status_response", payload }).payload;

  const older = parse(olderDaemonPayload);
  expect(older.pullRemote).toBeUndefined();
  expect(older.pushRemote).toBeUndefined();
  expect(
    parse({ ...olderDaemonPayload, pullRemote: "doras-mono", pushRemote: "doras-mono" }),
  ).toMatchObject({ pullRemote: "doras-mono", pushRemote: "doras-mono" });
  expect(parse({ ...olderDaemonPayload, pullRemote: "upstream", pushRemote: null })).toMatchObject({
    pullRemote: "upstream",
    pushRemote: null,
  });
});

test("checkout status stays valid without worktreeRelativeCwd and retains string or null values", () => {
  const olderDaemonPayload = {
    cwd: "/symlink/repo",
    requestId: "status",
    error: null,
    isGit: true,
    isPaseoOwnedWorktree: false,
    repoRoot: "/real/repo",
    currentBranch: "main",
    isDirty: false,
    baseRef: "main",
    aheadBehind: null,
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: false,
    remoteUrl: null,
  };
  const parse = (payload: Record<string, unknown>) =>
    CheckoutStatusResponseSchema.parse({ type: "checkout_status_response", payload }).payload;

  expect(parse(olderDaemonPayload).worktreeRelativeCwd).toBeUndefined();
  expect(parse({ ...olderDaemonPayload, worktreeRelativeCwd: "" })).toMatchObject({
    worktreeRelativeCwd: "",
  });
  expect(parse({ ...olderDaemonPayload, worktreeRelativeCwd: "packages/foo" })).toMatchObject({
    worktreeRelativeCwd: "packages/foo",
  });
  expect(parse({ ...olderDaemonPayload, worktreeRelativeCwd: null })).toMatchObject({
    worktreeRelativeCwd: null,
  });
});

test("terminal listings accept older rows and retain new per-terminal directories", () => {
  const response = {
    type: "list_terminals_response",
    payload: {
      requestId: "terminal-list",
      cwd: "/workspace",
      terminals: [{ id: "terminal", name: "Shell", workspaceId: "workspace" }],
    },
  };
  expect(SessionOutboundMessageSchema.parse(response)).toEqual(response);
  const withDirectory = {
    ...response,
    payload: {
      ...response.payload,
      terminals: [{ ...response.payload.terminals[0], cwd: "/workspace/subdirectory" }],
    },
  };
  expect(SessionOutboundMessageSchema.parse(withDirectory)).toEqual(withDirectory);
});

const LegacySubAgentToolCallSchema = z.object({
  type: z.literal("tool_call"),
  callId: z.string(),
  name: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  error: z.unknown().nullable(),
  detail: z.object({
    type: z.literal("sub_agent"),
    subAgentType: z.string().optional(),
    description: z.string().optional(),
    log: z.string(),
    // Copied from v0.1.65-beta.3: actions was required even though the UI ignored it.
    actions: z.array(
      z.object({
        index: z.number().int().positive(),
        toolName: z.string(),
        summary: z.string().optional(),
      }),
    ),
  }),
});

const LegacyAgentCapabilityFlagsSchema = z.object({
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
});

const LegacyAgentSnapshotPayloadSchema = AgentSnapshotPayloadSchema.extend({
  capabilities: LegacyAgentCapabilityFlagsSchema,
});

describe("wire schema compatibility", () => {
  test("hello parses with and without the project update capability", () => {
    const legacy = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "legacy-client",
      clientType: "mobile",
      protocolVersion: 1,
    });
    const capable = WSHelloMessageSchema.parse({
      type: "hello",
      clientId: "capable-client",
      clientType: "mobile",
      protocolVersion: 1,
      capabilities: { project_updates: true },
    });

    expect([legacy, capable]).toEqual([
      {
        type: "hello",
        clientId: "legacy-client",
        clientType: "mobile",
        protocolVersion: 1,
      },
      {
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { project_updates: true },
      },
    ]);
  });

  test("timeline replacement invalidation is opt-in and carries no timeline rows", () => {
    expect(
      WSHelloMessageSchema.parse({
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { timeline_replacement_invalidation: true },
      }).capabilities,
    ).toEqual({ timeline_replacement_invalidation: true });

    expect(
      SessionOutboundMessageSchema.parse({
        type: "agent.timeline.replacement",
        payload: { agentId: "agent-1", epoch: "epoch-2" },
      }),
    ).toEqual({
      type: "agent.timeline.replacement",
      payload: { agentId: "agent-1", epoch: "epoch-2" },
    });
  });

  test("bounded timeline pages are opt-in", () => {
    const hello = {
      type: "hello",
      clientId: "client",
      clientType: "mobile",
      protocolVersion: 1,
    };
    expect(
      WSHelloMessageSchema.parse({ ...hello, capabilities: { bounded_timeline_pages: true } })
        .capabilities,
    ).toEqual({ bounded_timeline_pages: true });
    expect(WSHelloMessageSchema.parse({ ...hello, capabilities: {} }).capabilities).toEqual({});
  });

  test("rewind operations are opt-in and older fetch responses still parse", () => {
    expect(
      WSHelloMessageSchema.parse({
        type: "hello",
        clientId: "capable-client",
        clientType: "mobile",
        protocolVersion: 1,
        capabilities: { timeline_rewind_operations: true },
      }).capabilities,
    ).toEqual({ timeline_rewind_operations: true });

    const rewind = {
      type: "agent.timeline.rewind",
      payload: {
        subscriptionId: "sub-1",
        agentId: "agent-1",
        epoch: "epoch-1",
        seq: 12,
        retireFromSeq: 7,
      },
    };
    expect(SessionOutboundMessageSchema.parse(rewind)).toEqual(rewind);

    const page = {
      requestId: "fetch-1",
      agentId: "agent-1",
      agent: null,
      direction: "after",
      projection: "projected",
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 14, nextSeq: 15 },
      startCursor: { epoch: "epoch-1", seq: 13 },
      endCursor: { epoch: "epoch-1", seq: 14 },
      hasOlder: true,
      hasNewer: false,
      entries: [],
      error: null,
    };
    const withRetirements = { ...page, retirements: [{ seq: 12, retireFromSeq: 7 }] };
    expect(
      SessionOutboundMessageSchema.parse({
        type: "fetch_agent_timeline_response",
        payload: withRetirements,
      }),
    ).toMatchObject({ payload: { retirements: [{ seq: 12, retireFromSeq: 7 }] } });
    // A daemon before rewind operations sends no retirements.
    const older = SessionOutboundMessageSchema.parse({
      type: "fetch_agent_timeline_response",
      payload: page,
    });
    expect(older.type === "fetch_agent_timeline_response" && older.payload.retirements).toBe(
      undefined,
    );
  });

  test("fetch_agent_timeline_response accepts optional totalCount, omits it for older hosts, and rejects invalid values", () => {
    const base = {
      requestId: "req-tc",
      agentId: "ag-1",
      agent: null,
      direction: "tail" as const,
      projection: "projected" as const,
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 250, nextSeq: 251 },
      startCursor: { epoch: "epoch-1", seq: 51 },
      endCursor: { epoch: "epoch-1", seq: 250 },
      hasOlder: true,
      hasNewer: false,
      entries: [],
      error: null,
    };

    const withTotal = SessionOutboundMessageSchema.parse({
      type: "fetch_agent_timeline_response",
      payload: { ...base, totalCount: 250 },
    });
    expect(
      withTotal.type === "fetch_agent_timeline_response" ? withTotal.payload.totalCount : undefined,
    ).toBe(250);

    const withoutTotal = SessionOutboundMessageSchema.parse({
      type: "fetch_agent_timeline_response",
      payload: base,
    });
    expect(
      withoutTotal.type === "fetch_agent_timeline_response"
        ? withoutTotal.payload.totalCount
        : "unexpected",
    ).toBeUndefined();

    for (const invalid of [-1, 1.5, "250"]) {
      expect(
        SessionOutboundMessageSchema.safeParse({
          type: "fetch_agent_timeline_response",
          payload: { ...base, totalCount: invalid },
        }).success,
      ).toBe(false);
    }
  });

  test("server info strips unknown legacy features while accepting former turn identity", () => {
    const parsed = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "legacy-server",
      features: {
        workspaceGithubClone: true,
        agentTurnIdentity: true,
      },
    });

    expect(parsed).toEqual({
      status: "server_info",
      serverId: "legacy-server",
      hostname: null,
      version: null,
      features: { agentTurnIdentity: true },
    });
  });

  test("server info accepts optional machineKind and older clients drop it cleanly", () => {
    const legacyServerInfo = z.object({
      status: z.literal("server_info"),
      serverId: z.string().trim().min(1),
      hostname: z.string().nullable().optional(),
      version: z.string().nullable().optional(),
    });
    const withKind = {
      status: "server_info",
      serverId: "macbook-server",
      hostname: "mbp.local",
      version: "0.9.5",
      machineKind: "laptop",
    };

    expect(ServerInfoStatusPayloadSchema.parse(withKind).machineKind).toBe("laptop");
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...withKind, machineKind: null }).machineKind,
    ).toBeNull();
    expect(
      ServerInfoStatusPayloadSchema.parse({
        status: "server_info",
        serverId: "older-server",
      }).machineKind,
    ).toBeUndefined();
    expect(legacyServerInfo.parse(withKind)).not.toHaveProperty("machineKind");
  });

  test("assistant timeline message ids are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "old daemon shape",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "old daemon shape",
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "assistant_message",
        text: "new daemon shape",
        messageId: "msg-1",
      }),
    ).toEqual({
      type: "assistant_message",
      text: "new daemon shape",
      messageId: "msg-1",
    });
  });

  test("task progress fields are optional on the wire", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [{ text: "Legacy task", completed: false }],
      }),
    ).toEqual({ type: "todo", items: [{ text: "Legacy task", completed: false }] });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "todo",
        items: [
          {
            id: "task-1",
            text: "Current task",
            activeForm: "Working on current task",
            status: "in_progress",
            completed: false,
          },
        ],
      }),
    ).toEqual({
      type: "todo",
      items: [
        {
          id: "task-1",
          text: "Current task",
          activeForm: "Working on current task",
          status: "in_progress",
          completed: false,
        },
      ],
    });
  });

  test("a sub-agent launch marker still parses against the v0.1.65-beta.3 schema", () => {
    const card = {
      type: "tool_call",
      callId: "call-sub-agent-1",
      name: "Task",
      status: "completed",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        childSessionId: "child-session-1",
        log: "",
        actions: [],
      },
    } as const;

    const parsed = LegacySubAgentToolCallSchema.parse(JSON.parse(JSON.stringify(card)));
    expect(parsed.detail).toMatchObject({ log: "", actions: [] });
    const { log: _log, ...withoutLog } = card.detail;
    expect(LegacySubAgentToolCallSchema.safeParse({ ...card, detail: withoutLog }).success).toBe(
      false,
    );
    expect(AgentTimelineItemPayloadSchema.parse({ ...card, detail: withoutLog })).toMatchObject({
      detail: { type: "sub_agent", description: "Inspect repository structure" },
    });
    expect(
      AgentTimelineItemPayloadSchema.parse({
        ...card,
        detail: { ...card.detail, log: "[Read] README.md" },
      }),
    ).toMatchObject({ detail: { log: "[Read] README.md" } });
  });

  test("old clients parse agent snapshots with rewind capabilities", () => {
    const parsed = LegacyAgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
        supportsActiveTurnSteering: false,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    });

    expect(parsed.capabilities).toEqual({
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    });
  });

  test("new clients parse agent snapshots without rewind capabilities", () => {
    const parsed = AgentSnapshotPayloadSchema.parse({
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle",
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
      title: null,
      labels: {},
    });

    expect(parsed.capabilities.supportsRewindConversation).toBe(false);
    expect(parsed.capabilities.supportsRewindFiles).toBe(false);
    expect(parsed.capabilities.supportsRewindBoth).toBe(false);
    expect(parsed.capabilities.supportsActiveTurnSteering).toBeUndefined();
  });

  test("agent snapshots still accept legacy supportsActiveTurnSteering via catchall", () => {
    const base = {
      id: "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      thinkingOptionId: null,
      effectiveThinkingOptionId: null,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z",
      lastUserMessageAt: null,
      status: "idle" as const,
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      labels: {},
    };
    const baseCapabilities = {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    };

    expect(
      AgentSnapshotPayloadSchema.parse({
        ...base,
        capabilities: { ...baseCapabilities, supportsActiveTurnSteering: true },
      }).capabilities.supportsActiveTurnSteering,
    ).toBe(true);
    expect(
      AgentSnapshotPayloadSchema.parse({
        ...base,
        capabilities: { ...baseCapabilities, supportsActiveTurnSteering: false },
      }).capabilities.supportsActiveTurnSteering,
    ).toBe(false);
  });

  test("notification timeline items parse their level and message", () => {
    expect(
      AgentTimelineItemPayloadSchema.parse({
        type: "notification",
        level: "warning",
        message: "Command blocked by user",
      }),
    ).toEqual({
      type: "notification",
      level: "warning",
      message: "Command blocked by user",
    });
  });
});

test("0.8 timeline and setup capabilities remain optional in the hello", () => {
  const hello = { type: "hello", clientId: "compat", clientType: "mobile", protocolVersion: 1 };
  expect(WSHelloMessageSchema.safeParse(hello).success).toBe(true);
  expect(
    WSHelloMessageSchema.parse({
      ...hello,
      capabilities: { plugin_timeline_items: true, workspace_setup_blocked: true },
    }).capabilities,
  ).toEqual({ plugin_timeline_items: true, workspace_setup_blocked: true });
});

test("plugin rows and identity merges require a capable receiver", () => {
  const item = {
    type: "plugin",
    id: "task",
    pluginId: "tasks",
    kind: "tasks",
    version: 1,
    data: { text: "Working" },
  };
  expect(AgentTimelineItemPayloadSchema.parse(item)).toEqual(item);
  const legacyItems = z.object({
    type: z.enum([
      "user_message",
      "assistant_message",
      "reasoning",
      "tool_call",
      "todo",
      "error",
      "notification",
      "compaction",
    ]),
  });
  expect(legacyItems.safeParse(item).success).toBe(false);
  const entry = {
    provider: "codex",
    item,
    timestamp: "2026-09-07T00:00:00.000Z",
    seqStart: 1,
    seqEnd: 2,
    sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
    collapsed: ["identity"],
  };
  expect(AgentTimelineEntryPayloadSchema.parse(entry)).toEqual(entry);
  const legacyCollapsed = z.array(z.enum(["assistant_merge", "reasoning_merge", "tool_lifecycle"]));
  expect(legacyCollapsed.safeParse(entry.collapsed).success).toBe(false);
});

test("blocked setup preserves the legacy failed shape and optional provenance", () => {
  const snapshot = {
    status: "blocked",
    error: null,
    detail: {
      type: "worktree_setup",
      worktreePath: "/workspace",
      branchName: "fork",
      log: "",
      commands: [],
    },
    blockedSource: {
      kind: "change_request",
      forge: "github",
      number: 42,
      headRepository: "contributor/project",
    },
  };
  expect(WorkspaceSetupSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  const legacyStatus = z.enum(["running", "completed", "failed"]);
  const legacySnapshot = WorkspaceSetupSnapshotSchema.omit({ blockedSource: true }).extend({
    status: legacyStatus,
  });
  expect(legacySnapshot.safeParse(snapshot).success).toBe(false);
  const failed = { ...snapshot, status: "failed", error: "Update Paseo to review and run setup." };
  expect(legacySnapshot.safeParse(failed).success).toBe(true);
  const progress = {
    type: "workspace_setup_progress",
    payload: { ...failed, workspaceId: "workspace" },
  };
  expect(WorkspaceSetupProgressMessageSchema.parse(progress)).toEqual(progress);
  expect(WorkspaceSetupSnapshotSchema.parse(legacySnapshot.parse(failed))).toEqual(
    legacySnapshot.parse(failed),
  );
});

test("usage login errors are additive and older reports still parse", () => {
  const entry = {
    id: "codex:account",
    account: {},
    fetchedAt: "2026-10-05T00:00:00.000Z",
    sourceId: "codex",
    sourceLabel: "Codex",
    report: { status: "error", error: "Usage API returned 500" },
  };
  const legacy = z.object({
    type: z.literal("usage.list_reports.update"),
    payload: z.object({
      requestId: z.string(),
      report: z.object({
        id: z.string(),
        account: z.object({ label: z.string().optional() }),
        fetchedAt: z.string(),
        sourceId: z.string(),
        sourceLabel: z.string(),
        icon: z.string().optional(),
        report: z.discriminatedUnion("status", [
          z.object({ status: z.literal("available"), windows: z.array(z.unknown()) }),
          z.object({ status: z.literal("unavailable"), problem: z.unknown() }),
          z.object({ status: z.literal("error"), error: z.string() }),
        ]),
      }),
    }),
  });
  const oldMessage = {
    type: "usage.list_reports.update",
    payload: { requestId: "usage", report: entry },
  };
  const newMessage = {
    ...oldMessage,
    payload: {
      ...oldMessage.payload,
      report: {
        ...entry,
        loginErrors: [{ harness: "Codex", report: entry.report }],
      },
    },
  };
  expect(SessionOutboundMessageSchema.parse(oldMessage)).toEqual(oldMessage);
  expect(SessionOutboundMessageSchema.parse(newMessage)).toEqual(newMessage);
  expect(legacy.parse(newMessage)).toEqual(oldMessage);

  // A failure's retry time is additive: older clients still see the failure and its text.
  const rateLimited = {
    status: "error",
    error: "Rate limited by Claude. Try again in 5m.",
    retryAt: "2026-10-05T00:05:00.000Z",
  };
  const retryMessage = {
    ...oldMessage,
    payload: {
      ...oldMessage.payload,
      report: {
        ...entry,
        report: rateLimited,
        loginErrors: [{ harness: "Claude", report: rateLimited }],
      },
    },
  };
  expect(SessionOutboundMessageSchema.parse(retryMessage)).toEqual(retryMessage);
  expect(legacy.parse(retryMessage).payload.report.report).toEqual({
    status: "error",
    error: rateLimited.error,
  });
});

test("usage entries accept older failures and additive successful snapshots", () => {
  const oldEntry = {
    id: "source:account",
    sourceId: "source",
    sourceLabel: "Source",
    account: {},
    fetchedAt: "2026-10-17T10:06:00Z",
    report: { status: "error", error: "Rate limited" },
  };
  expect(UsageReportEntrySchema.parse(oldEntry)).toEqual(oldEntry);
  const retained = {
    ...oldEntry,
    lastSuccessful: {
      fetchedAt: "2026-10-17T10:00:00Z",
      report: { status: "available", windows: [{ id: "weekly", label: "Weekly", usedPct: 42 }] },
    },
  };
  expect(UsageReportEntrySchema.parse(retained)).toEqual(retained);
  const available = {
    ...oldEntry,
    report: retained.lastSuccessful.report,
    successfulAt: "2026-10-17T10:00:15Z",
  };
  expect(UsageReportEntrySchema.parse(available)).toEqual(available);
  const hintedOff = { ...available, defaultEnabled: false };
  expect(UsageReportEntrySchema.parse(hintedOff)).toEqual(hintedOff);
  expect(UsageReportEntrySchema.omit({ defaultEnabled: true }).parse(hintedOff)).toEqual(available);
  expect(
    UsageReportEntrySchema.omit({ lastSuccessful: true, successfulAt: true }).parse(available),
  ).toEqual({ ...oldEntry, report: available.report });
  // An older client's entry shape strips the additive snapshot and still sees the failure.
  expect(UsageReportEntrySchema.omit({ lastSuccessful: true }).parse(retained)).toEqual(oldEntry);
  expect(
    UsageReportEntrySchema.safeParse({
      ...oldEntry,
      lastSuccessful: { fetchedAt: oldEntry.fetchedAt, report: oldEntry.report },
    }).success,
  ).toBe(false);
});

// Frozen setup detail shape from v0.8.0: log is required, command output is optional.
const ReleasedSetupDetailSchema = z.object({
  type: z.literal("worktree_setup"),
  worktreePath: z.string(),
  branchName: z.string(),
  log: z.string(),
  commands: z.array(
    z.object({
      index: z.number().int().positive(),
      command: z.string(),
      cwd: z.string(),
      log: z.string().optional().default(""),
      status: z.enum(["running", "completed", "failed"]),
      exitCode: z.number().nullable(),
      durationMs: z.number().nonnegative().optional(),
    }),
  ),
  truncated: z.boolean().optional(),
});

test("released setup clients parse empty combined logs and retain command output", () => {
  const detail = {
    type: "worktree_setup",
    worktreePath: "/workspace",
    branchName: "feature",
    log: "",
    commands: [
      {
        index: 1,
        command: "echo ready",
        cwd: "/workspace",
        log: "ready\n",
        status: "completed",
        exitCode: 0,
      },
    ],
  };
  const parsed = ReleasedSetupDetailSchema.parse(JSON.parse(JSON.stringify(detail)));
  expect(parsed).toEqual(detail);
  expect(parsed.commands[0]?.log).toBe("ready\n");
  const { log: _log, ...withoutLegacyField } = detail;
  expect(ReleasedSetupDetailSchema.safeParse(withoutLegacyField).success).toBe(false);
  expect(
    WorkspaceSetupSnapshotSchema.parse({
      status: "completed",
      detail: { ...detail, log: "old daemon combined output" },
      error: null,
    }).detail.log,
  ).toBe("old daemon combined output");
});

test("local STT language survives wire reads and patches", () => {
  const patch = {
    features: {
      dictation: { stt: { provider: "local", language: "fr" } },
      voiceMode: { stt: { provider: "local", language: null } },
    },
  };
  expect(MutableDaemonConfigPatchSchema.parse(patch)).toEqual(patch);
});

test("speech config reads remain compatible with clients before features and future providers", () => {
  const oldSchema = MutableDaemonConfigSchema.omit({ features: true, envOverrides: true });
  const oldRead = oldSchema.parse({
    providers: {},
    relay: { enabled: false },
    mcp: { enabled: true, injectIntoAgents: true },
  });
  const read = {
    ...oldRead,
    features: {
      dictation: { enabled: true, stt: { provider: "local", language: "fr" } },
      voiceMode: {
        enabled: false,
        stt: { provider: "future", model: "future-model", region: "eu" },
        tts: { provider: "openai", hasApiKey: false },
      },
    },
    envOverrides: { "features.voiceMode.stt.provider": "PASEO_VOICE_STT_PROVIDER" },
  };
  expect(oldSchema.parse(read)).toEqual(read);
  expect(MutableDaemonConfigSchema.parse(oldRead)).toEqual(oldRead);
  expect(MutableDaemonConfigSchema.parse(read).features?.dictation.stt).toEqual(
    read.features.dictation.stt,
  );
  expect(MutableDaemonConfigSchema.parse(read).features?.voiceMode.stt).toEqual(
    read.features.voiceMode.stt,
  );
  const oldPatchSchema = MutableDaemonConfigPatchSchema.omit({ features: true });
  const oldPatch = oldPatchSchema.parse({ relay: { enabled: true } });
  expect(MutableDaemonConfigPatchSchema.parse(oldPatch)).toEqual(oldPatch);
  expect(
    MutableDaemonConfigPatchSchema.parse({
      features: { voiceMode: { stt: { provider: "future", region: "eu" } } },
    }).features?.voiceMode?.stt,
  ).toEqual({ provider: "future", region: "eu" });
});

const baseAgentSnapshot = {
  id: "agent-1",
  provider: "codex",
  cwd: "/tmp/project",
  model: null,
  thinkingOptionId: null,
  effectiveThinkingOptionId: null,
  createdAt: "2026-11-22T00:00:00.000Z",
  updatedAt: "2026-11-22T00:00:00.000Z",
  lastUserMessageAt: null,
  status: "idle" as const,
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
  title: null,
  labels: {},
};

describe("provider metrics", () => {
  const metrics = [
    { label: "Model", value: "gpt-5.5" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];
  const snapshot = baseAgentSnapshot;
  const turnCompleted = { type: "turn_completed", provider: "codex", turnId: "turn-1" };
  const entry = {
    provider: "codex",
    item: { type: "assistant_message", text: "Done" },
    timestamp: "2026-11-22T00:00:00.000Z",
    seqStart: 1,
    seqEnd: 1,
    sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
    collapsed: [],
  };

  test("new apps read session, turn and timeline metrics from a new daemon", () => {
    expect(
      AgentSnapshotPayloadSchema.parse({ ...snapshot, sessionMetrics: metrics }).sessionMetrics,
    ).toEqual(metrics);
    expect(AgentStreamEventPayloadSchema.parse({ ...turnCompleted, metrics })).toEqual({
      ...turnCompleted,
      metrics,
    });
    expect(AgentTimelineEntryPayloadSchema.parse({ ...entry, turnMetrics: metrics })).toEqual({
      ...entry,
      turnMetrics: metrics,
    });
  });

  test("new apps accept payloads from daemons that send no metrics", () => {
    expect(AgentSnapshotPayloadSchema.parse(snapshot).sessionMetrics).toBeUndefined();
    expect(AgentStreamEventPayloadSchema.parse(turnCompleted)).toEqual(turnCompleted);
    expect(AgentTimelineEntryPayloadSchema.parse(entry)).toEqual(entry);
  });

  test("apps released before metrics drop the fields they do not know", () => {
    const legacySnapshot = AgentSnapshotPayloadSchema.omit({ sessionMetrics: true });
    const legacyTurnCompleted = z.object({
      type: z.literal("turn_completed"),
      provider: z.string(),
      turnId: z.string().optional(),
    });
    const legacyEntry = AgentTimelineEntryPayloadSchema.omit({ turnMetrics: true });

    expect(legacySnapshot.parse({ ...snapshot, sessionMetrics: metrics })).not.toHaveProperty(
      "sessionMetrics",
    );
    expect(legacyTurnCompleted.parse({ ...turnCompleted, metrics })).toEqual(turnCompleted);
    expect(legacyEntry.parse({ ...entry, turnMetrics: metrics })).toEqual(entry);
  });

  test("metric tone is a closed set, so a new tone needs a capability gate", () => {
    expect(
      AgentTimelineEntryPayloadSchema.safeParse({
        ...entry,
        turnMetrics: [{ label: "Cache", value: "82%", tone: "sparkly" }],
      }).success,
    ).toBe(false);
  });

  test("send_agent_message_response accepts messageId and disposition while older apps ignore them", () => {
    const withMessageId = {
      type: "send_agent_message_response",
      payload: {
        requestId: "req-1",
        agentId: "agent-1",
        accepted: true,
        deliveryStatus: "queued" as const,
        messageId: "msg-1",
        error: null,
      },
    };
    expect(SessionOutboundMessageSchema.parse(withMessageId)).toEqual(withMessageId);

    const dispatched = {
      type: "send_agent_message_response",
      payload: {
        requestId: "req-2",
        agentId: "agent-1",
        accepted: true,
        disposition: "steered" as const,
        messageId: "msg-2",
        activeTurnBehavior: "steer" as const,
        guidance:
          "Steered the running turn. The agent reads your message at its next step and keeps working.",
        error: null,
      },
    };
    expect(SessionOutboundMessageSchema.parse(dispatched)).toEqual(dispatched);

    const legacyPayload = z.object({
      requestId: z.string(),
      agentId: z.string(),
      accepted: z.boolean(),
      deliveryStatus: z.literal("queued").optional(),
      error: z.string().nullable(),
    });
    expect(legacyPayload.parse(withMessageId.payload)).not.toHaveProperty("messageId");
    expect(legacyPayload.parse(dispatched.payload)).not.toHaveProperty("disposition");
  });
});

describe("daemon tools config wire compatibility", () => {
  const baseConfig = {
    mcp: { enabled: true, injectIntoAgents: true },
    browserTools: { enabled: false },
  };
  const tools = {
    enabled: true,
    groups: {
      orchestration: true,
      schedules: true,
      changeRequests: true,
      browser: false,
    },
  };

  test("new apps read daemon.tools and daemonToolsConfig feature from a new daemon", () => {
    const parsed = MutableDaemonConfigSchema.parse({ ...baseConfig, tools });
    expect(parsed.tools).toEqual(tools);

    const serverInfo = ServerInfoStatusPayloadSchema.parse({
      status: "server_info",
      serverId: "srv_1",
      features: { daemonToolsConfig: true },
    });
    expect(serverInfo.features?.daemonToolsConfig).toBe(true);
  });

  test("new apps accept configs from older daemons that omit tools and daemonToolsConfig", () => {
    const parsed = MutableDaemonConfigSchema.parse(baseConfig);
    expect(parsed.tools).toBeUndefined();
    expect(parsed.mcp.injectIntoAgents).toBe(true);
    expect(parsed.browserTools.enabled).toBe(false);
  });

  test("patches accept both unified tools patches and legacy mcp/browserTools patches", () => {
    expect(
      MutableDaemonConfigPatchSchema.parse({
        tools: { enabled: false, groups: { browser: true } },
      }).tools,
    ).toEqual({ enabled: false, groups: { browser: true } });

    expect(
      MutableDaemonConfigPatchSchema.parse({
        mcp: { injectIntoAgents: false },
        browserTools: { enabled: true },
      }),
    ).toMatchObject({
      mcp: { injectIntoAgents: false },
      browserTools: { enabled: true },
    });
  });

  test("set_daemon_config_request rejects invalid provider IDs while allowing partial extends patches and unknown forward-compat provider fields", () => {
    const parsePatch = (providers: Record<string, unknown>) =>
      SessionInboundMessageSchema.safeParse({
        type: "set_daemon_config_request",
        requestId: "req-1",
        config: { providers },
      });

    expect(parsePatch({ Invalid_Provider: { enabled: false } }).success).toBe(false);
    // The saved entry may already carry the label, so completeness is checked on the merged entry.
    expect(parsePatch({ "my-claude": { extends: "claude" } }).success).toBe(true);
    expect(parsePatch({ claude: { enabled: false, bogusField: true } }).success).toBe(true);
  });
});

describe("provider snapshot extends wire compatibility", () => {
  test("new apps read extends when sent and accept older daemons omitting extends", () => {
    const legacyEntry = {
      provider: "claude-work",
      status: "ready",
      enabled: true,
      source: "custom",
      label: "Claude (Work)",
    };
    const newerEntry = {
      ...legacyEntry,
      extends: "claude",
    };

    const legacyParsed = SessionOutboundMessageSchema.parse({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: "req-legacy",
        generatedAt: "2026-12-15T00:00:00.000Z",
        entries: [legacyEntry],
      },
    });
    expect(legacyParsed).toMatchObject({
      type: "get_providers_snapshot_response",
      payload: { entries: [{ provider: "claude-work" }] },
    });
    expect(legacyParsed).not.toMatchObject({
      payload: { entries: [{ extends: expect.anything() }] },
    });

    const newerParsed = SessionOutboundMessageSchema.parse({
      type: "providers_snapshot_update",
      payload: {
        cwd: "/repo",
        generatedAt: "2026-12-15T00:00:00.000Z",
        entries: [newerEntry],
      },
    });
    expect(newerParsed).toMatchObject({
      type: "providers_snapshot_update",
      payload: { entries: [{ extends: "claude" }] },
    });
  });

  test("older clients without extends ignore extends on incoming provider snapshots", () => {
    const LegacyProviderSnapshotEntrySchema = z.object({
      provider: z.string(),
      status: z.enum(["ready", "loading", "unavailable", "error"]),
      enabled: z.boolean().optional().default(true),
      source: z.enum(["builtin", "custom"]).optional(),
      label: z.string().optional(),
      iconSvg: z.string().optional(),
    });
    const parsed = LegacyProviderSnapshotEntrySchema.parse({
      provider: "claude-work",
      status: "ready",
      enabled: true,
      source: "custom",
      extends: "claude",
      label: "Claude (Work)",
    });

    expect(parsed).toEqual({
      provider: "claude-work",
      status: "ready",
      enabled: true,
      source: "custom",
      label: "Claude (Work)",
    });
  });
});

describe("agent snapshot lastSettledTurnId compatibility", () => {
  test("accepts lastSettledTurnId as a string, null, or omitted", () => {
    expect(
      AgentSnapshotPayloadSchema.parse({
        ...baseAgentSnapshot,
        lastSettledTurnId: "turn-42",
      }).lastSettledTurnId,
    ).toBe("turn-42");
    expect(
      AgentSnapshotPayloadSchema.parse({
        ...baseAgentSnapshot,
        lastSettledTurnId: null,
      }).lastSettledTurnId,
    ).toBeNull();
    expect(AgentSnapshotPayloadSchema.parse(baseAgentSnapshot).lastSettledTurnId).toBeUndefined();
  });

  test("older clients without lastSettledTurnId ignore it on incoming snapshots", () => {
    const legacySnapshot = AgentSnapshotPayloadSchema.omit({ lastSettledTurnId: true });
    expect(
      legacySnapshot.parse({ ...baseAgentSnapshot, lastSettledTurnId: "turn-42" }),
    ).not.toHaveProperty("lastSettledTurnId");
  });
});
