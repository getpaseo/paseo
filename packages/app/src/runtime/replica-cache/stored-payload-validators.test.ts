import type { PluginTimelineData } from "@getpaseo/plugin";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import {
  AgentBackgroundWorkSummarySchema,
  AgentMetricSchema,
  AgentStatusSchema,
  AgentTimelineItemPayloadSchema,
  ForgeWebSchema,
  WorkspaceGitHubRuntimePayloadSchema,
} from "@getpaseo/protocol/messages";
import { AgentProviderSchema } from "@getpaseo/protocol/provider-manifest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DIRECTORY_CHECKPOINT_VERSION,
  INVALID_STORED_PAYLOAD,
  isIsoDateString,
  validateStoredAgent,
  validateStoredDirectoryCheckpoint,
  validateStoredProject,
  validateStoredTimeline,
  validateStoredWorkspace,
  type StoredPayloadValidator,
} from "./stored-payload-validators";

const IsoDateSchema = z.iso.datetime();
const TimelinePositionSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
  anchorSeq: z.number().int().nonnegative().optional(),
});

const PluginTimelineDataSchema: z.ZodType<PluginTimelineData> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number(),
    z.string(),
    z.array(PluginTimelineDataSchema),
    z.record(z.string(), PluginTimelineDataSchema),
  ]),
);

const TimelineItemBaseShape = {
  id: z.string(),
  timelineCursor: TimelinePositionSchema.optional(),
  turnId: z.string().optional(),
  timestamp: IsoDateSchema,
};

const TodoEntrySchema = z.strictObject({
  text: z.string(),
  completed: z.boolean(),
  id: z.string().optional(),
  status: z.enum(["pending", "in_progress", "completed"]).optional(),
  activeForm: z.string().optional(),
});

const TaskActivitySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("created"), count: z.number().int().nonnegative() }),
  z.strictObject({
    type: z.enum(["added", "started", "completed"]),
    task: z.string(),
  }),
]);

const StoredTimelineItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("user_message"),
    clientMessageId: z.string().optional(),
    messageId: z.string().optional(),
    text: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("assistant_message"),
    messageId: z.string().optional(),
    turnMetrics: z.array(AgentMetricSchema).optional(),
    text: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("thought"),
    text: z.string(),
    status: z.enum(["loading", "ready"]),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("todo_list"),
    provider: AgentProviderSchema,
    items: z.array(TodoEntrySchema),
    activity: TaskActivitySchema,
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("notification"),
    sourceType: z.enum(["error", "notification"]),
    level: z.enum(["info", "warning", "error"]),
    message: z.string(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("compaction"),
    status: z.enum(["loading", "completed"]),
    trigger: z.enum(["auto", "manual"]).optional(),
    preTokens: z.number().nonnegative().optional(),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("provider_switch"),
    fromProvider: AgentProviderSchema,
    toProvider: AgentProviderSchema,
    fromModel: z.string().nullable().optional(),
    toModel: z.string().nullable().optional(),
    fromSessionId: z.string().nullable().optional(),
    toSessionId: z.string().nullable().optional(),
    context: z.strictObject({
      includedItems: z.number().int().nonnegative(),
      truncated: z.boolean(),
      charCount: z.number().int().nonnegative(),
      budgetChars: z.number().int().positive(),
      omittedReasons: z.array(z.string()).optional(),
    }),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("tool_call"),
    provider: AgentProviderSchema,
    turnMetrics: z.array(AgentMetricSchema).optional(),
    item: AgentTimelineItemPayloadSchema.refine((item) => item.type === "tool_call"),
  }),
  z.strictObject({
    ...TimelineItemBaseShape,
    kind: z.literal("plugin"),
    pluginId: z.string(),
    pluginItemId: z.string(),
    itemKind: z.string(),
    version: z.number().int().positive(),
    data: PluginTimelineDataSchema,
  }),
]);

const StoredTimelineSchema = z.strictObject({
  agentId: z.string(),
  items: z.array(StoredTimelineItemSchema),
  range: z
    .strictObject({
      epoch: z.string(),
      startSeq: z.number().int().nonnegative(),
      endSeq: z.number().int().nonnegative(),
      activeSegmentStartSeq: z.number().int().nonnegative().optional(),
    })
    .nullable(),
  hasOlder: z.boolean(),
  unsettledTurn: z
    .strictObject({ turnId: z.string().nullable(), startedAt: IsoDateSchema.nullable() })
    .optional(),
});

const AgentCapabilitiesSchema = z.strictObject({
  supportsStreaming: z.boolean(),
  supportsSessionPersistence: z.boolean(),
  supportsSessionListing: z.boolean().optional(),
  supportsDynamicModes: z.boolean(),
  supportsMcpServers: z.boolean(),
  supportsReasoningStream: z.boolean(),
  supportsToolInvocations: z.boolean(),
  supportsRewindConversation: z.boolean().optional(),
  supportsRewindFiles: z.boolean().optional(),
  supportsRewindBoth: z.boolean().optional(),
});

const StoredProjectCheckoutSchema = z.union([
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(false),
    currentBranch: z.null(),
    remoteUrl: z.null(),
    worktreeRoot: z.null(),
    isPaseoOwnedWorktree: z.literal(false),
    mainRepoRoot: z.null(),
  }),
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(true),
    currentBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
    worktreeRoot: z.string(),
    isPaseoOwnedWorktree: z.literal(false),
    mainRepoRoot: z.string().nullable(),
  }),
  z.strictObject({
    cwd: z.string(),
    isGit: z.literal(true),
    currentBranch: z.string().nullable(),
    remoteUrl: z.string().nullable(),
    worktreeRoot: z.string(),
    isPaseoOwnedWorktree: z.literal(true),
    mainRepoRoot: z.string(),
  }),
]);

const StoredProjectPlacementSchema = z.strictObject({
  projectKey: z.string(),
  projectName: z.string(),
  workspaceName: z.string().nullable().optional(),
  checkout: StoredProjectCheckoutSchema,
});

const StoredAgentSnapshotSchema = z.strictObject({
  id: z.string(),
  provider: AgentProviderSchema,
  cwd: z.string(),
  workspaceId: z.string().optional(),
  model: z.string().nullable(),
  thinkingOptionId: z.string().nullable().optional(),
  createdAt: IsoDateSchema,
  updatedAt: IsoDateSchema,
  lastUserMessageAt: IsoDateSchema.nullable(),
  status: AgentStatusSchema,
  backgroundWork: AgentBackgroundWorkSummarySchema.optional(),
  waitingOn: z.number().int().nonnegative().optional(),
  activeTurn: z
    .strictObject({
      turnId: z.string(),
      startedAt: IsoDateSchema.nullable(),
    })
    .nullable()
    .optional(),
  capabilities: AgentCapabilitiesSchema,
  currentModeId: z.string().nullable(),
  availableModes: z.array(z.never()).max(0),
  pendingPermissions: z.array(z.never()).max(0),
  persistence: z.null(),
  lastError: z.string().optional(),
  title: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
  metadata: z.record(z.string(), z.unknown() as z.ZodType<JsonValue>),
  background: z.boolean().optional(),
  requiresAttention: z.boolean().optional(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().optional(),
  attentionTimestamp: IsoDateSchema.nullable().optional(),
  archivedAt: IsoDateSchema.nullable().optional(),
});

const StoredAgentSchema = z.strictObject({
  snapshot: StoredAgentSnapshotSchema,
  turn: z
    .discriminatedUnion("phase", [
      z.strictObject({ phase: z.literal("idle") }),
      z.strictObject({
        phase: z.literal("open"),
        turnId: z.string().nullable(),
        startedAt: IsoDateSchema.nullable(),
      }),
    ])
    .optional(),
  projectPlacement: StoredProjectPlacementSchema.nullable().optional(),
  lastActivityAt: IsoDateSchema,
});

const WorkspaceScriptSchema = z.strictObject({
  scriptName: z.string(),
  type: z.enum(["script", "service"]),
  hostname: z.string(),
  port: z.number().int().positive().nullable(),
  localProxyUrl: z.string().nullable().optional(),
  publicProxyUrl: z.string().nullable().optional(),
  proxyUrl: z.string().nullable(),
  lifecycle: z.enum(["running", "stopped"]),
  health: z.enum(["healthy", "unhealthy"]).nullable(),
  exitCode: z.number().nullable(),
  terminalId: z.string().nullable(),
});

const WorkspaceGitRuntimeSchema = z
  .strictObject({
    currentBranch: z.string().nullable().optional(),
    remoteUrl: z.string().nullable().optional(),
    isPaseoOwnedWorktree: z.boolean().optional(),
    isDirty: z.boolean().nullable().optional(),
    aheadBehind: z.strictObject({ ahead: z.number(), behind: z.number() }).nullable().optional(),
    aheadOfOrigin: z.number().nullable().optional(),
    behindOfOrigin: z.number().nullable().optional(),
  })
  .nullable()
  .optional();

const StoredWorkspaceSchema = z.strictObject({
  parentWorkspaceId: z.string().optional(),
  createdAt: IsoDateSchema.nullable(),
  lastUserMessageAt: IsoDateSchema.nullable(),
  id: z.string(),
  projectId: z.string().nullable(),
  projectDisplayName: z.string().nullable(),
  projectCustomName: z.string().nullable(),
  projectCustomIconRevision: z.string().nullable(),
  projectRootPath: z.string().nullable(),
  workspaceDirectory: z.string(),
  worktreeSlug: z.string().optional(),
  projectKind: z.enum(["git", "non_git", "directory"]).nullable(),
  workspaceKind: z.enum(["directory", "local_checkout", "checkout", "worktree"]),
  background: z.boolean(),
  name: z.string(),
  title: z.string().nullable(),
  branch: z.string().nullable().optional(),
  pinnedAt: z.string().nullable(),
  labels: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown() as z.ZodType<JsonValue>),
  status: z.enum(["needs_input", "failed", "running", "waiting", "attention", "done"]),
  statusEnteredAt: IsoDateSchema.nullable(),
  waitingOn: z.number().int().nonnegative().nullable(),
  heartbeatCount: z.number().int().nonnegative().nullable(),
  activityAt: z.null(),
  archivingAt: z.string().nullable(),
  diffStat: z.strictObject({ additions: z.number(), deletions: z.number() }).nullable(),
  scripts: z.array(WorkspaceScriptSchema),
  gitRuntime: WorkspaceGitRuntimeSchema,
  githubRuntime: WorkspaceGitHubRuntimePayloadSchema,
  forge: z.string().optional(),
  forgeWeb: ForgeWebSchema.optional(),
});

const StoredProjectSchema = z.strictObject({
  projectId: z.string(),
  projectKey: z.string().optional(),
  projectDisplayName: z.string(),
  projectCustomName: z.string().nullable(),
  projectCustomIconRevision: z.string().nullable(),
  projectIconRevision: z.string().optional(),
  projectRootPath: z.string(),
  projectKind: z.enum(["git", "non_git", "directory"]),
});

const DirectoryCursorSchema = z.strictObject({
  generation: z.string(),
  afterSeq: z.number().int().nonnegative(),
});

const StoredDirectoryCheckpointSchema = z.strictObject({
  version: z.literal(DIRECTORY_CHECKPOINT_VERSION),
  cursors: z.strictObject({
    projects: DirectoryCursorSchema.optional(),
    workspaces: DirectoryCursorSchema.optional(),
    agents: DirectoryCursorSchema.optional(),
  }),
});

const TS = "2026-04-12T08:15:30.123Z";

function assertEquivalent<T>(
  schema: z.ZodType<T>,
  validate: StoredPayloadValidator<T>,
  input: unknown,
  label: string,
): void {
  const zodResult = schema.safeParse(input);
  const fastResult = validate(input);
  if (zodResult.success) {
    expect(fastResult, `${label}: expected accept`).not.toBe(INVALID_STORED_PAYLOAD);
    expect(fastResult, `${label}: returned data mismatch`).toEqual(zodResult.data);
  } else {
    expect(fastResult, `${label}: expected reject`).toBe(INVALID_STORED_PAYLOAD);
  }
}

function makeValidAgent() {
  return {
    snapshot: {
      id: "agent-1",
      provider: "claude",
      cwd: "/repo/app",
      workspaceId: "ws-1",
      model: "claude-opus-4-6",
      thinkingOptionId: "high",
      createdAt: TS,
      updatedAt: TS,
      lastUserMessageAt: TS,
      status: "idle" as const,
      backgroundWork: { count: 2, runningCount: 1, heartbeatCount: 1 },
      waitingOn: 0,
      activeTurn: { turnId: "turn-1", startedAt: TS },
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsSessionListing: true,
        supportsDynamicModes: true,
        supportsMcpServers: true,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
        supportsRewindConversation: true,
        supportsRewindFiles: false,
        supportsRewindBoth: false,
      },
      currentModeId: "default",
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      lastError: "none",
      title: "Fix bug",
      labels: { env: "dev" },
      metadata: { nested: [1, true, null, { a: "b" }] },
      background: false,
      requiresAttention: false,
      attentionReason: "finished" as const,
      attentionTimestamp: TS,
      archivedAt: null,
    },
    turn: { phase: "open" as const, turnId: "turn-1", startedAt: TS },
    projectPlacement: {
      projectKey: "proj-key",
      projectName: "paseo",
      workspaceName: "main",
      checkout: {
        cwd: "/repo/app",
        isGit: true as const,
        currentBranch: "main",
        remoteUrl: "https://github.com/example/repo.git",
        worktreeRoot: "/repo/app",
        isPaseoOwnedWorktree: true as const,
        mainRepoRoot: "/repo",
      },
    },
    lastActivityAt: TS,
  };
}

function makeValidWorkspace() {
  return {
    parentWorkspaceId: "ws-parent",
    createdAt: TS,
    lastUserMessageAt: TS,
    id: "ws-1",
    projectId: "proj-1",
    projectDisplayName: "Paseo",
    projectCustomName: null,
    projectCustomIconRevision: "rev-1",
    projectRootPath: "/repo",
    workspaceDirectory: "/repo/wt",
    worktreeSlug: "wt",
    projectKind: "git" as const,
    workspaceKind: "worktree" as const,
    background: false,
    name: "wt",
    title: "Worktree",
    pinnedAt: null,
    labels: ["bug", "p1"],
    metadata: { owner: "team" },
    status: "running" as const,
    statusEnteredAt: TS,
    waitingOn: 1,
    heartbeatCount: 0,
    activityAt: null,
    archivingAt: null,
    diffStat: { additions: 12, deletions: 4 },
    scripts: [
      {
        scriptName: "dev",
        type: "service" as const,
        hostname: "localhost",
        port: 3000,
        localProxyUrl: "http://localhost:3000",
        publicProxyUrl: null,
        proxyUrl: "https://dev.example.com",
        lifecycle: "running" as const,
        health: "healthy" as const,
        exitCode: null,
        terminalId: "term-1",
      },
    ],
    gitRuntime: {
      currentBranch: "feat/fast",
      remoteUrl: "git@github.com:example/repo.git",
      isPaseoOwnedWorktree: true,
      isDirty: true,
      aheadBehind: { ahead: 2, behind: 1 },
      aheadOfOrigin: 2,
      behindOfOrigin: 1,
    },
    githubRuntime: {
      featuresEnabled: true,
      pullRequest: {
        number: 42,
        url: "https://github.com/example/repo/pull/42",
        title: "Speed up hydration",
        state: "OPEN",
        baseRefName: "main",
        headRefName: "feat/fast",
        isMerged: false,
        isDraft: false,
        mergeable: "MERGEABLE" as const,
        checks: [
          {
            name: "unit",
            status: "success" as const,
            url: "https://github.com/example/repo/runs/1",
            workflow: "CI",
            duration: "12s",
            traits: ["required"],
          },
        ],
        checksStatus: "success" as const,
        reviewDecision: "approved" as const,
        repoOwner: "example",
        repoName: "repo",
        github: { raw: true },
      },
      error: null,
      refreshedAt: TS,
    },
    forge: "github",
    forgeWeb: { host: "github.com", referenceRepository: "upstream/repo" },
  };
}

function makeValidProject() {
  return {
    projectId: "proj-1",
    projectKey: "key-1",
    projectDisplayName: "Paseo",
    projectCustomName: "My Paseo",
    projectCustomIconRevision: null,
    projectIconRevision: "icon-1",
    projectRootPath: "/repo",
    projectKind: "git" as const,
  };
}

function makeBaseItem(id: string) {
  return {
    id,
    timelineCursor: { epoch: "ep-1", seq: 1, anchorSeq: 1 },
    turnId: "turn-1",
    timestamp: TS,
  };
}

function makeAllTimelineItems(): unknown[] {
  return [
    {
      ...makeBaseItem("u1"),
      kind: "user_message",
      clientMessageId: "c1",
      messageId: "m1",
      text: "hello",
    },
    {
      ...makeBaseItem("a1"),
      kind: "assistant_message",
      messageId: "m2",
      turnMetrics: [{ label: "tokens", value: "100", tone: "ok" }],
      text: "world",
    },
    {
      ...makeBaseItem("th1"),
      kind: "thought",
      text: "thinking...",
      status: "ready",
    },
    {
      ...makeBaseItem("td1"),
      kind: "todo_list",
      provider: "claude",
      items: [
        { text: "task 1", completed: false, id: "t1", status: "in_progress", activeForm: "Doing" },
      ],
      activity: { type: "created", count: 1 },
    },
    {
      ...makeBaseItem("td2"),
      kind: "todo_list",
      provider: "codex",
      items: [{ text: "task 2", completed: true }],
      activity: { type: "completed", task: "task 2" },
    },
    {
      ...makeBaseItem("n1"),
      kind: "notification",
      sourceType: "notification",
      level: "warning",
      message: "heads up",
    },
    {
      ...makeBaseItem("c1"),
      kind: "compaction",
      status: "completed",
      trigger: "auto",
      preTokens: 12345.5,
    },
    {
      ...makeBaseItem("ps1"),
      kind: "provider_switch",
      fromProvider: "claude",
      toProvider: "codex",
      fromModel: "opus",
      toModel: null,
      fromSessionId: "s1",
      toSessionId: null,
      context: {
        includedItems: 10,
        truncated: false,
        charCount: 500,
        budgetChars: 1000,
        omittedReasons: ["old"],
      },
    },
    {
      ...makeBaseItem("pl1"),
      kind: "plugin",
      pluginId: "plugin.demo",
      pluginItemId: "item-1",
      itemKind: "card",
      version: 1,
      data: { ok: true, count: 3, list: [null, "a", 1.5, { nested: false }] },
    },
    // All 11 ToolCallDetail variants + statuses
    {
      ...makeBaseItem("tc-shell"),
      kind: "tool_call",
      provider: "claude",
      turnMetrics: [{ label: "dur", value: "1s" }],
      item: {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "ls", cwd: "/repo", output: "a\nb", exitCode: 0 },
        mcp: { server: "fs", tool: "run" },
        metadata: { k: "v" },
        agentMessage: {
          event: "message",
          sender: { id: "a-2", serverId: "srv-1", title: "Helper" },
          text: "done",
        },
      },
    },
    {
      ...makeBaseItem("tc-read"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-2",
        name: "read",
        status: "running",
        error: null,
        detail: { type: "read", filePath: "/a.ts", content: "hi", offset: 1, limit: 10 },
      },
    },
    {
      ...makeBaseItem("tc-edit"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-3",
        name: "edit",
        status: "canceled",
        error: null,
        detail: {
          type: "edit",
          filePath: "/a.ts",
          oldString: "a",
          newString: "b",
          unifiedDiff: "@@",
        },
      },
    },
    {
      ...makeBaseItem("tc-write"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-4",
        name: "write",
        status: "failed",
        error: { message: "EACCES" },
        detail: { type: "write", filePath: "/b.ts", content: "x" },
      },
    },
    {
      ...makeBaseItem("tc-search"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-5",
        name: "search",
        status: "completed",
        error: null,
        detail: {
          type: "search",
          query: "foo",
          toolName: "grep",
          content: "match",
          filePaths: ["a.ts"],
          webResults: [{ title: "Doc", url: "https://example.com" }],
          annotations: ["a"],
          numFiles: 1,
          numMatches: 2,
          durationMs: 12,
          durationSeconds: 0.012,
          truncated: false,
          mode: "content",
        },
      },
    },
    {
      ...makeBaseItem("tc-fetch"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-6",
        name: "fetch",
        status: "completed",
        error: null,
        detail: {
          type: "fetch",
          url: "https://example.com",
          prompt: "get",
          result: "ok",
          code: 200,
          codeText: "OK",
          bytes: 512,
          durationMs: 40,
        },
      },
    },
    {
      ...makeBaseItem("tc-sub"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-7",
        name: "sub",
        status: "completed",
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "explore",
          description: "find",
          childSessionId: "ch-1",
          log: "",
          actions: [{ index: 1, toolName: "read", summary: "ok" }],
        },
      },
    },
    {
      ...makeBaseItem("tc-plain"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-8",
        name: "plain",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "Info", text: "ok", icon: "sparkles" },
      },
    },
    {
      ...makeBaseItem("tc-plan"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-9",
        name: "plan",
        status: "completed",
        error: null,
        detail: { type: "plan", text: "step 1" },
      },
    },
    {
      ...makeBaseItem("tc-unknown"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-10",
        name: "custom",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: { a: 1 }, output: null },
      },
    },
    {
      ...makeBaseItem("tc-wt"),
      kind: "tool_call",
      provider: "claude",
      item: {
        type: "tool_call",
        callId: "call-11",
        name: "setup",
        status: "completed",
        error: null,
        detail: {
          type: "worktree_setup",
          worktreePath: "/repo/wt",
          branchName: "feat/x",
          log: "ok",
          truncated: false,
          commands: [
            {
              index: 1,
              command: "npm i",
              cwd: "/repo/wt",
              log: "done",
              status: "completed",
              exitCode: 0,
              durationMs: 100,
            },
          ],
        },
      },
    },
  ];
}

describe("stored-payload-validators equivalence with Zod schemas", () => {
  it("matches z.iso.datetime() across valid and invalid timestamps", () => {
    const cases: unknown[] = [
      "2026-04-12T08:15:30.123Z",
      "2026-04-12T08:15:30Z",
      "2026-04-12T08:15Z",
      "2026-04-12T08:15:30.1Z",
      "2026-04-12T08:15:30.123456789Z",
      "2024-02-29T23:59:59Z",
      "2000-02-29T00:00Z",
      "0000-02-29T00:00Z",
      "2025-02-29T00:00Z",
      "1900-02-29T00:00Z",
      "2026-04-31T00:00Z",
      "2026-00-10T00:00Z",
      "2026-13-10T00:00Z",
      "2026-01-00T00:00Z",
      "2026-01-32T00:00Z",
      "2026-01-01T24:00Z",
      "2026-01-01T00:60Z",
      "2026-01-01T00:00:60Z",
      "2026-01-01T00:00.123Z",
      "2026-01-01T00:00:00.Z",
      "2026-01-01T00:00:00+00:00",
      "2026-01-01 00:00:00Z",
      "2026-01-01",
      "",
      null,
      12345,
    ];
    for (const c of cases) {
      expect(isIsoDateString(c), `timestamp: ${String(c)}`).toBe(
        IsoDateSchema.safeParse(c).success,
      );
    }
  });

  it("matches StoredAgentSchema on valid, variant, stripped, and invalid inputs", () => {
    const base = makeValidAgent();
    const cases: Array<[string, unknown]> = [
      ["valid full", base],
      ["turn idle", { ...base, turn: { phase: "idle" } }],
      ["turn omitted", { ...base, turn: undefined }],
      ["projectPlacement null", { ...base, projectPlacement: null }],
      [
        "checkout non-git",
        {
          ...base,
          projectPlacement: {
            projectKey: "k",
            projectName: "n",
            checkout: {
              cwd: "/tmp",
              isGit: false,
              currentBranch: null,
              remoteUrl: null,
              worktreeRoot: null,
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          },
        },
      ],
      [
        "checkout git non-paseo",
        {
          ...base,
          projectPlacement: {
            projectKey: "k",
            projectName: "n",
            checkout: {
              cwd: "/tmp",
              isGit: true,
              currentBranch: null,
              remoteUrl: null,
              worktreeRoot: "/tmp",
              isPaseoOwnedWorktree: false,
              mainRepoRoot: null,
            },
          },
        },
      ],
      [
        "checkout git paseo missing mainRepoRoot",
        {
          ...base,
          projectPlacement: {
            projectKey: "k",
            projectName: "n",
            checkout: {
              cwd: "/tmp",
              isGit: true,
              currentBranch: "main",
              remoteUrl: null,
              worktreeRoot: "/tmp",
              isPaseoOwnedWorktree: true,
              mainRepoRoot: null,
            },
          },
        },
      ],
      [
        "non-strict backgroundWork strips extra keys",
        {
          ...base,
          snapshot: { ...base.snapshot, backgroundWork: { count: 1, extra: "stripped" } },
        },
      ],
      ["extra root key rejected", { ...base, extra: 1 }],
      ["extra root undefined key rejected", { ...base, extra: undefined }],
      ["extra snapshot key rejected", { ...base, snapshot: { ...base.snapshot, extra: 1 } }],
      [
        "extra capabilities key rejected",
        {
          ...base,
          snapshot: {
            ...base.snapshot,
            capabilities: { ...base.snapshot.capabilities, extra: true },
          },
        },
      ],
      ["extra turn key rejected", { ...base, turn: { phase: "idle", extra: 1 } }],
      [
        "availableModes non-empty rejected",
        { ...base, snapshot: { ...base.snapshot, availableModes: ["x"] } },
      ],
      [
        "pendingPermissions non-empty rejected",
        { ...base, snapshot: { ...base.snapshot, pendingPermissions: [{}] } },
      ],
      [
        "persistence non-null rejected",
        { ...base, snapshot: { ...base.snapshot, persistence: {} } },
      ],
      [
        "missing metadata rejected",
        {
          ...base,
          snapshot: Object.fromEntries(
            Object.entries(base.snapshot).filter(([k]) => k !== "metadata"),
          ),
        },
      ],
      ["labels non-string rejected", { ...base, snapshot: { ...base.snapshot, labels: { a: 1 } } }],
      ["waitingOn float rejected", { ...base, snapshot: { ...base.snapshot, waitingOn: 1.5 } }],
      ["waitingOn negative rejected", { ...base, snapshot: { ...base.snapshot, waitingOn: -1 } }],
      ["bad status rejected", { ...base, snapshot: { ...base.snapshot, status: "bogus" } }],
      ["bad lastActivityAt rejected", { ...base, lastActivityAt: "not-a-date" }],
      ["null input rejected", null],
      ["array input rejected", []],
    ];
    for (const [label, input] of cases) {
      assertEquivalent(StoredAgentSchema, validateStoredAgent, input, label);
    }
  });

  it("matches StoredWorkspaceSchema on valid, stripped, catch, and invalid inputs", () => {
    const base = makeValidWorkspace();
    const cases: Array<[string, unknown]> = [
      ["valid full", base],
      ["gitRuntime null, githubRuntime null", { ...base, gitRuntime: null, githubRuntime: null }],
      [
        "githubRuntime mergeable bogus caught as UNKNOWN",
        {
          ...base,
          githubRuntime: {
            ...base.githubRuntime,
            pullRequest: { ...base.githubRuntime.pullRequest, mergeable: "BOGUS" },
          },
        },
      ],
      [
        "githubRuntime mergeable null caught as UNKNOWN",
        {
          ...base,
          githubRuntime: {
            ...base.githubRuntime,
            pullRequest: { ...base.githubRuntime.pullRequest, mergeable: null },
          },
        },
      ],
      [
        "githubRuntime non-strict extra keys stripped",
        {
          ...base,
          githubRuntime: {
            ...base.githubRuntime,
            extraRoot: 1,
            error: { message: "err", extraErr: 2 },
            pullRequest: {
              ...base.githubRuntime.pullRequest,
              extraPr: 3,
              checks: [{ ...base.githubRuntime.pullRequest.checks[0], extraCheck: 4 }],
            },
          },
        },
      ],
      [
        "forgeWeb non-strict extra keys stripped",
        { ...base, forgeWeb: { host: "github.com", extra: "drop" } },
      ],
      ["extra root key rejected", { ...base, extra: true }],
      ["extra diffStat key rejected", { ...base, diffStat: { additions: 1, deletions: 2, x: 3 } }],
      [
        "extra script key (tunnel) rejected",
        { ...base, scripts: [{ ...base.scripts[0], tunnel: { url: "x" } }] },
      ],
      ["script port 0 rejected", { ...base, scripts: [{ ...base.scripts[0], port: 0 }] }],
      ["extra gitRuntime key rejected", { ...base, gitRuntime: { ...base.gitRuntime, extra: 1 } }],
      [
        "extra aheadBehind key rejected",
        { ...base, gitRuntime: { aheadBehind: { ahead: 1, behind: 0, extra: 2 } } },
      ],
      ["diffStat NaN rejected", { ...base, diffStat: { additions: Number.NaN, deletions: 0 } }],
      ["activityAt non-null rejected", { ...base, activityAt: TS }],
      ["waitingOn negative rejected", { ...base, waitingOn: -1 }],
      ["heartbeatCount float rejected", { ...base, heartbeatCount: 0.5 }],
      [
        "missing background rejected",
        Object.fromEntries(Object.entries(base).filter(([k]) => k !== "background")),
      ],
      ["bad workspaceKind rejected", { ...base, workspaceKind: "invalid" }],
      ["bad status rejected", { ...base, status: "unknown" }],
    ];
    for (const [label, input] of cases) {
      assertEquivalent(StoredWorkspaceSchema, validateStoredWorkspace, input, label);
    }
  });

  it("matches StoredProjectSchema on valid and invalid inputs", () => {
    const base = makeValidProject();
    const cases: Array<[string, unknown]> = [
      ["valid full", base],
      [
        "valid minimal",
        {
          projectId: "p1",
          projectDisplayName: "P",
          projectCustomName: null,
          projectCustomIconRevision: null,
          projectRootPath: "/p",
          projectKind: "directory",
        },
      ],
      ["extra key rejected", { ...base, extra: 1 }],
      ["bad projectKind rejected", { ...base, projectKind: "svn" }],
      [
        "missing projectId rejected",
        Object.fromEntries(Object.entries(base).filter(([k]) => k !== "projectId")),
      ],
      ["null rejected", null],
    ];
    for (const [label, input] of cases) {
      assertEquivalent(StoredProjectSchema, validateStoredProject, input, label);
    }
  });

  it("matches StoredDirectoryCheckpointSchema on valid and invalid inputs", () => {
    const cases: Array<[string, unknown]> = [
      ["valid empty cursors", { version: DIRECTORY_CHECKPOINT_VERSION, cursors: {} }],
      [
        "valid all cursors",
        {
          version: DIRECTORY_CHECKPOINT_VERSION,
          cursors: {
            projects: { generation: "g1", afterSeq: 0 },
            workspaces: { generation: "g2", afterSeq: 10 },
            agents: { generation: "g3", afterSeq: 42 },
          },
        },
      ],
      ["wrong version 2", { version: 2, cursors: {} }],
      ["extra root key", { version: DIRECTORY_CHECKPOINT_VERSION, cursors: {}, extra: 1 }],
      [
        "extra cursors key",
        {
          version: DIRECTORY_CHECKPOINT_VERSION,
          cursors: { extra: { generation: "g", afterSeq: 0 } },
        },
      ],
      [
        "extra cursor key",
        {
          version: DIRECTORY_CHECKPOINT_VERSION,
          cursors: { agents: { generation: "g", afterSeq: 0, extra: 1 } },
        },
      ],
      [
        "negative afterSeq",
        {
          version: DIRECTORY_CHECKPOINT_VERSION,
          cursors: { agents: { generation: "g", afterSeq: -1 } },
        },
      ],
      [
        "unsafe integer afterSeq",
        {
          version: DIRECTORY_CHECKPOINT_VERSION,
          cursors: { agents: { generation: "g", afterSeq: Number.MAX_SAFE_INTEGER + 1 } },
        },
      ],
    ];
    for (const [label, input] of cases) {
      assertEquivalent(
        StoredDirectoryCheckpointSchema,
        validateStoredDirectoryCheckpoint,
        input,
        label,
      );
    }
  });

  it("matches StoredTimelineSchema across all item variants, tool call details, stripping, defaults, and rejections", () => {
    const allItems = makeAllTimelineItems();
    const baseTimeline = {
      agentId: "agent-1",
      items: allItems,
      range: { epoch: "ep-1", startSeq: 1, endSeq: 20, activeSegmentStartSeq: 1 },
      hasOlder: true,
      unsettledTurn: { turnId: "turn-1", startedAt: TS },
    };

    const cases: Array<[string, unknown]> = [
      ["valid all variants", baseTimeline],
      ["range null, no unsettledTurn", { agentId: "a1", items: [], range: null, hasOlder: false }],
      [
        "worktree_setup command log default empty string",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("tc-wt-default"),
              kind: "tool_call",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "c1",
                name: "setup",
                status: "completed",
                error: null,
                detail: {
                  type: "worktree_setup",
                  worktreePath: "/wt",
                  branchName: "main",
                  log: "ok",
                  commands: [
                    {
                      index: 1,
                      command: "npm i",
                      cwd: "/wt",
                      status: "completed",
                      exitCode: 0,
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
      [
        "non-strict tool_call + turnMetrics strip extra keys",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("tc-strip"),
              kind: "tool_call",
              provider: "claude",
              turnMetrics: [{ label: "t", value: "1", extraMetric: true }],
              item: {
                type: "tool_call",
                callId: "c1",
                name: "shell",
                status: "completed",
                error: null,
                extraTool: 1,
                mcp: { server: "s", tool: "t", extraMcp: 2 },
                agentMessage: {
                  event: "message",
                  sender: { id: "a1", extraSender: 3 },
                  text: "hi",
                  extraMsg: 4,
                },
                detail: { type: "shell", command: "ls", extraDetail: 5 },
              },
            },
          ],
        },
      ],
      [
        "tool_call refinement rejects non-tool_call item",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-tc"),
              kind: "tool_call",
              provider: "claude",
              item: { type: "user_message", text: "not a tool call" },
            },
          ],
        },
      ],
      [
        "tool_call failed with null error rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-tc-err"),
              kind: "tool_call",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "c1",
                name: "x",
                status: "failed",
                error: null,
                detail: { type: "plan", text: "p" },
              },
            },
          ],
        },
      ],
      [
        "tool_call completed with non-null error rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-tc-err2"),
              kind: "tool_call",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "c1",
                name: "x",
                status: "completed",
                error: "err",
                detail: { type: "plan", text: "p" },
              },
            },
          ],
        },
      ],
      [
        "tool_call agentMessage empty sender.id rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-tc-sender"),
              kind: "tool_call",
              provider: "claude",
              item: {
                type: "tool_call",
                callId: "c1",
                name: "x",
                status: "completed",
                error: null,
                agentMessage: { event: "message", sender: { id: "" }, text: "hi" },
                detail: { type: "plan", text: "p" },
              },
            },
          ],
        },
      ],
      [
        "assistant_message with legacy fragments extra key rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("legacy-a"),
              kind: "assistant_message",
              text: "hi",
              fragments: ["hi"],
            },
          ],
        },
      ],
      [
        "plugin with NaN in nested data rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-pl"),
              kind: "plugin",
              pluginId: "p",
              pluginItemId: "i",
              itemKind: "k",
              version: 1,
              data: { nested: [Number.NaN] },
            },
          ],
        },
      ],
      [
        "plugin version 0 rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-pl-ver"),
              kind: "plugin",
              pluginId: "p",
              pluginItemId: "i",
              itemKind: "k",
              version: 0,
              data: null,
            },
          ],
        },
      ],
      [
        "provider_switch budgetChars 0 rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-ps"),
              kind: "provider_switch",
              fromProvider: "a",
              toProvider: "b",
              context: { includedItems: 0, truncated: false, charCount: 0, budgetChars: 0 },
            },
          ],
        },
      ],
      [
        "compaction negative preTokens rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-comp"),
              kind: "compaction",
              status: "completed",
              preTokens: -1,
            },
          ],
        },
      ],
      [
        "todo_list extra activity key rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-todo"),
              kind: "todo_list",
              provider: "claude",
              items: [],
              activity: { type: "created", count: 0, extra: 1 },
            },
          ],
        },
      ],
      [
        "extra timelineCursor key rejected",
        {
          ...baseTimeline,
          items: [
            {
              ...makeBaseItem("bad-cur"),
              timelineCursor: { epoch: "e", seq: 1, anchorSeq: 1, extra: 2 },
              kind: "user_message",
              text: "hi",
            },
          ],
        },
      ],
      ["extra root timeline key rejected", { ...baseTimeline, extra: 1 }],
      [
        "extra range key rejected",
        { ...baseTimeline, range: { epoch: "e", startSeq: 0, endSeq: 1, extra: 2 } },
      ],
      [
        "extra unsettledTurn key rejected",
        { ...baseTimeline, unsettledTurn: { turnId: null, startedAt: null, extra: 1 } },
      ],
    ];

    for (const [label, input] of cases) {
      assertEquivalent(StoredTimelineSchema, validateStoredTimeline, input, label);
    }
  });
});
