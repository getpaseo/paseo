import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { z } from "zod";
import { describe, expect, it } from "vitest";
import { compileValidationAot, loadZodAotCompiler } from "../../scripts/compile-validation-aot.mjs";
import { PluginRpcInvokeResponseSchema, WSOutboundMessageSchema } from "../../src/messages.js";
import { validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";

interface GeneratedSchema {
  safeParse(input: unknown): { success: boolean; data?: unknown };
}

const protocolRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const generatedWSOutboundPath = resolve(
  protocolRoot,
  "src/generated/validation/ws-outbound.aot.ts",
);

async function compileInlineSchema(sourceSchema: string): Promise<GeneratedSchema> {
  const scratchRoot = resolve(protocolRoot, "codegen/generated");
  await mkdir(scratchRoot, { recursive: true });
  const tempDir = await mkdtemp(join(scratchRoot, "paseo-zod-aot-"));

  try {
    const sourcePath = join(tempDir, "schema.source.js");
    const outputPath = join(tempDir, "schema.generated.ts");
    await writeFile(join(tempDir, "package.json"), '{"type":"module"}\n');
    await writeFile(
      sourcePath,
      [
        'import { z } from "zod";',
        'import { compile } from "zod-aot";',
        sourceSchema,
        "export const Schema = compile(SourceSchema);",
        "",
      ].join("\n"),
    );

    const { discoverSchemas } = await loadZodAotCompiler();
    const schemas = await discoverSchemas(sourcePath, { cacheBust: true });
    const content = await compileValidationAot(schemas, "./schema.source.js");
    await writeFile(outputPath, content);

    const jiti = createJiti(import.meta.url, { moduleCache: false });
    const generated = await jiti.import(outputPath);
    return generated.Schema as GeneratedSchema;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

describe("WS outbound zod-aot validation", () => {
  it("applies defaults inside discriminated-union branches", async () => {
    const schema = await compileInlineSchema(`
const SourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("with_default"),
    enabled: z.boolean().default(true),
  }),
  z.object({
    type: z.literal("without_default"),
    label: z.string(),
  }),
]);
`);

    expect(schema.safeParse({ type: "with_default" })).toMatchObject({
      success: true,
      data: { type: "with_default", enabled: true },
    });
  });

  it("routes tool-call-like status unions through the current sequential item union", async () => {
    const schema = await compileInlineSchema(`
const ToolCallItemSchema = z.discriminatedUnion("status", [
  z.object({ type: z.literal("tool_call"), status: z.literal("running"), callId: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("completed"), callId: z.string(), output: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("failed"), callId: z.string(), error: z.string() }),
  z.object({ type: z.literal("tool_call"), status: z.literal("canceled"), callId: z.string() }),
]);

const TimelineItemSchema = z.union([
  z.object({ type: z.literal("assistant_message"), text: z.string() }),
  ToolCallItemSchema,
]);

const SourceSchema = z.object({
  item: TimelineItemSchema,
});
`);

    expect(
      schema.safeParse({ item: { type: "tool_call", status: "running", callId: "run" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "running", callId: "run" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "completed", callId: "done", output: "ok" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "completed", callId: "done", output: "ok" } },
    });
    expect(
      schema.safeParse({
        item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" },
      }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "failed", callId: "fail", error: "boom" } },
    });
    expect(
      schema.safeParse({ item: { type: "tool_call", status: "canceled", callId: "stop" } }),
    ).toMatchObject({
      success: true,
      data: { item: { type: "tool_call", status: "canceled", callId: "stop" } },
    });
  });

  it("accepts a minimal valid envelope and rejects a corrupted envelope", () => {
    expect(validateWSOutboundMessage({ type: "pong" }).success).toBe(true);
    expect(validateWSOutboundMessage({ type: "not_a_message" }).success).toBe(false);
  });

  it("accepts timeline pages with and without turn timing and validates timing records", () => {
    const payload = {
      requestId: "timing",
      agentId: "agent",
      agent: null,
      direction: "tail",
      projection: "projected",
      epoch: "epoch",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 0, maxSeq: 0, nextSeq: 1 },
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      hasNewer: false,
      entries: [],
      error: null,
    };
    const timing = {
      turnId: "turn",
      startedAt: "2026-10-15T08:00:00.000Z",
      completedAt: "2026-10-15T08:00:12.000Z",
      status: "turn_completed",
      messageIds: ["reply"],
    };
    function envelope(value: unknown) {
      return {
        type: "session",
        message: { type: "fetch_agent_timeline_response", payload: value },
      };
    }
    expect(validateWSOutboundMessage(envelope(payload)).success).toBe(true);
    const timed = envelope({ ...payload, turnTimings: [timing] });
    expect(validateWSOutboundMessage(timed)).toEqual({
      success: true,
      data: timed,
      skipped: [],
    });
    const invalidTiming = envelope({ ...payload, turnTimings: [{ ...timing, status: "running" }] });
    expect(WSOutboundMessageSchema.safeParse(invalidTiming).success).toBe(false);
    expect(validateWSOutboundMessage(invalidTiming)).toEqual({
      success: true,
      data: envelope({ ...payload, turnTimings: [] }),
      skipped: [["message", "payload", "turnTimings", 0]],
    });
  });

  it("accepts project config responses with and without setup commit status", () => {
    const payload = {
      requestId: "project-config-read",
      repoRoot: "/repo",
      ok: true,
      config: null,
      revision: null,
    };
    const envelope = (
      responsePayload: typeof payload & {
        hasUncommittedWorktreeSetupChanges?: boolean;
      },
    ) => ({
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: responsePayload,
      },
    });

    expect(validateWSOutboundMessage(envelope(payload)).success).toBe(true);
    expect(
      validateWSOutboundMessage(envelope({ ...payload, hasUncommittedWorktreeSetupChanges: true }))
        .success,
    ).toBe(true);
  });

  it("accepts a compact provider snapshot envelope", () => {
    const envelope = {
      type: "session",
      message: {
        type: "get_providers_snapshot_response",
        payload: {
          entries: [],
          compactSnapshot: {
            entries: [
              {
                provider: "pi",
                status: "ready",
                enabled: true,
                models: [{ id: "model-a", label: "Model A", thinkingSet: 0 }],
              },
            ],
            thinkingSets: [
              {
                options: [{ id: "high", label: "High", isDefault: true }],
                defaultOptionId: "high",
              },
            ],
          },
          snapshotHash: "snapshot-hash",
          generatedAt: "2026-08-04T00:00:00.000Z",
          requestId: "provider-snapshot",
        },
      },
    };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
      skipped: [],
    });
  });

  it.each([
    {
      name: "dedicated attention message",
      message: {
        type: "agent_attention_required",
        payload: {
          agentId: "agent-1",
          reason: "finished",
          timestamp: "2026-07-22T18:00:00.000Z",
          shouldNotify: true,
          notification: {
            title: "Agent finished",
            body: "Done",
            data: {
              serverId: "server-1",
              workspaceId: "workspace-1",
              agentId: "agent-1",
              reason: "finished",
            },
          },
        },
      },
    },
    {
      name: "agent stream attention event",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          timestamp: "2026-07-22T18:00:00.000Z",
          event: {
            type: "attention_required",
            provider: "codex",
            reason: "finished",
            timestamp: "2026-07-22T18:00:00.000Z",
            shouldNotify: true,
            notification: {
              title: "Agent finished",
              body: "Done",
              data: {
                serverId: "server-1",
                workspaceId: "workspace-1",
                agentId: "agent-1",
                reason: "finished",
              },
            },
          },
        },
      },
    },
  ])("preserves workspaceId in a $name", ({ message }) => {
    const envelope = { type: "session", message };

    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
      skipped: [],
    });
  });

  it("preserves turn metrics on a completed turn and on its timeline row", () => {
    const metrics = [
      { label: "Model", value: "gpt-5.5" },
      { label: "Cache", value: "82%", tone: "ok" },
    ];
    const completed = {
      type: "session",
      message: {
        type: "agent_stream",
        payload: {
          agentId: "agent-1",
          event: { type: "turn_completed", provider: "codex", turnId: "turn-1", metrics },
          timestamp: "2026-11-22T00:00:00.000Z",
        },
      },
    };
    const timeline = {
      type: "session",
      message: {
        type: "fetch_agent_timeline_response",
        payload: {
          requestId: "timeline",
          agentId: "agent-1",
          agent: null,
          direction: "tail",
          projection: "projected",
          epoch: "epoch-1",
          reset: false,
          staleCursor: false,
          gap: false,
          window: { minSeq: 1, maxSeq: 1, nextSeq: 2 },
          startCursor: null,
          endCursor: null,
          hasOlder: false,
          hasNewer: false,
          entries: [
            {
              provider: "codex",
              item: { type: "assistant_message", text: "Done" },
              timestamp: "2026-11-22T00:00:00.000Z",
              seqStart: 1,
              seqEnd: 1,
              sourceSeqRanges: [{ startSeq: 1, endSeq: 1 }],
              collapsed: [],
              turnMetrics: metrics,
            },
          ],
          error: null,
        },
      },
    };

    expect(validateWSOutboundMessage(completed)).toEqual({
      success: true,
      data: completed,
      skipped: [],
    });
    expect(validateWSOutboundMessage(timeline)).toEqual({
      success: true,
      data: timeline,
      skipped: [],
    });
  });

  it("emits runtime imports with .js extensions", async () => {
    const generated = await readFile(generatedWSOutboundPath, "utf8");
    expect(generated).toContain('from "./ws-outbound-schema-metadata.js"');
  });

  it("accepts a forge.search.response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "forge.search.response",
        payload: {
          items: [
            {
              kind: "change_request",
              number: 17,
              title: "Fix search",
              url: "https://gitlab.com/acme/repo/-/merge_requests/17",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          authState: "authenticated",
          error: null,
          requestId: "search-forge",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts a legacy github_search_response envelope", () => {
    const result = validateWSOutboundMessage({
      type: "session",
      message: {
        type: "github_search_response",
        payload: {
          items: [
            {
              kind: "pr",
              number: 42,
              title: "Legacy PR",
              url: "https://github.com/acme/repo/pull/42",
              state: "open",
              body: null,
              labels: [],
            },
          ],
          featuresEnabled: true,
          githubFeaturesEnabled: true,
          authState: "authenticated",
          error: null,
          requestId: "search-github",
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("keeps each generated validator function small", async () => {
    // A single function for the whole protocol made V8's Maglev tier spend ~800 MB and seconds compiling it.
    const generated = await readFile(generatedWSOutboundPath, "utf8");
    const starts = [...generated.matchAll(/function safeParse_\w+\(/g)].map((match) => match.index);
    const sizes = starts.map((start, index) => (starts[index + 1] ?? generated.length) - start);

    expect(Math.max(...sizes)).toBeLessThan(1_000_000);
    expect(sizes.length).toBeGreaterThan(1);
  });

  it("keeps nested union issue paths rooted at the envelope", () => {
    // Generated validators root branch issues at the input; runtime Zod reports them relative to the union.
    const envelope = {
      type: "session",
      message: {
        type: "read_project_config_response",
        payload: { repoRoot: "/repo", ok: true, config: {}, revision: { mtimeMs: 1, size: 1 } },
      },
    };
    const paths = (issues: z.core.$ZodIssue[]): PropertyKey[][] =>
      issues.flatMap((issue) => [
        issue.path,
        ...(issue.code === "invalid_union" ? paths(issue.errors.flat()) : []),
      ]);

    const result = validateWSOutboundMessage(envelope);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(paths(result.error.issues)).toEqual([
      ["message", "payload"],
      ["message", "payload", "requestId"],
      ["message", "payload", "requestId"],
      ["message", "payload", "ok"],
      ["message", "payload", "error"],
    ]);
  });

  it("applies defaults from the matching session message schema", () => {
    const envelope = {
      type: "session",
      message: {
        type: "agent_update",
        payload: {
          kind: "upsert",
          agent: {
            id: "agent-1",
            provider: "claude",
            cwd: "/repo",
            model: "model",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            lastUserMessageAt: "2026-01-01T00:00:00.000Z",
            status: "initializing",
            capabilities: {
              supportsStreaming: false,
              supportsSessionPersistence: false,
              supportsDynamicModes: false,
              supportsMcpServers: false,
              supportsReasoningStream: false,
              supportsToolInvocations: false,
            },
            currentModeId: "default",
            availableModes: [],
            pendingPermissions: [],
            persistence: { provider: "claude", sessionId: "session-1" },
            title: "Agent",
          },
        },
      },
    };

    const result = validateWSOutboundMessage(envelope);
    const expected = WSOutboundMessageSchema.safeParse(envelope);

    expect(expected.success).toBe(true);
    expect(result).toEqual({ ...expected, skipped: [] });
    expect(result.success && result.data).toMatchObject({
      message: { payload: { agent: { capabilities: { supportsRewindConversation: false } } } },
    });
  });

  it("strips unknown keys on plain object schemas to match Zod while preserving passthrough fields", () => {
    const withPassthrough = {
      type: "session",
      extraEnvelopeKey: "drop-me",
      message: {
        type: "set_daemon_config_response",
        extraMessageKey: "drop-me-too",
        payload: {
          requestId: "req-config",
          config: {
            mcp: { injectIntoAgents: false, extraMcpField: "keep-via-passthrough" },
            extraConfigField: "keep-via-passthrough",
          },
          extraPayloadField: "keep-via-passthrough",
        },
      },
    };
    const withPlainPayload = {
      type: "session",
      extraEnvelopeKey: "drop-me",
      message: {
        type: "project.remove.response",
        extraMessageKey: "drop-me-too",
        payload: {
          requestId: "req-remove",
          projectId: "proj-1",
          accepted: true,
          error: null,
          extraPayloadField: "drop-me-too",
        },
      },
    };

    for (const input of [withPassthrough, withPlainPayload]) {
      const result = validateWSOutboundMessage(structuredClone(input));
      const expected = WSOutboundMessageSchema.safeParse(structuredClone(input));

      expect(expected.success).toBe(true);
      expect(result).toEqual({ ...expected, skipped: [] });
    }
    expect(validateWSOutboundMessage(structuredClone(withPassthrough))).toMatchObject({
      success: true,
      data: {
        message: {
          payload: {
            config: {
              mcp: { extraMcpField: "keep-via-passthrough" },
              extraConfigField: "keep-via-passthrough",
            },
            extraPayloadField: "keep-via-passthrough",
          },
        },
      },
    });
  });
});

it("accepts omitted RPC output so the receiving client can apply schema defaults", () => {
  const message = { type: "plugin.rpc.invoke.response", payload: { requestId: "default-output" } };
  expect(PluginRpcInvokeResponseSchema.safeParse(message).success).toBe(true);
});

it("validates agent.queue outbound responses and update events via zod-aot", () => {
  const item = {
    id: "msg-1",
    seq: 1,
    enqueuedAt: "2026-11-30T08:00:00.000Z",
    text: "Queued prompt",
    sender: { kind: "user" },
    held: false,
    state: "queued",
  };
  for (const message of [
    {
      type: "agent.queue.sync.response",
      payload: {
        requestId: "req-1",
        subscriptionId: "sub-1",
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 1, reason: "no_cursor" },
        snapshot: { items: [{ seq: 1, value: item }], meta: { held: false } },
        error: null,
      },
    },
    {
      type: "agent.queue.sync.response",
      payload: {
        requestId: "req-1b",
        subscriptionId: "sub-1",
        sync: { mode: "changes", epoch: "epoch-1", headSeq: 4 },
        delta: { upserts: [], removals: [{ id: "msg-0", seq: 4 }], meta: { held: true } },
        error: null,
      },
    },
    {
      type: "agent.queue.withdraw.response",
      payload: {
        requestId: "req-2",
        agentId: "agent-1",
        messageId: "msg-1",
        withdrawn: true,
        item,
        reason: null,
        error: null,
      },
    },
    {
      type: "agent.queue.promote.response",
      payload: {
        requestId: "req-3",
        agentId: "agent-1",
        messageId: "msg-1",
        promoted: false,
        reason: "already_dispatching",
        error: null,
      },
    },
    {
      type: "agent.queue.update",
      payload: {
        subscriptionId: "sub-1",
        epoch: "epoch-1",
        prevSeq: 4,
        seq: 5,
        event: { upserts: [{ seq: 5, value: item }], removals: [] },
      },
    },
    {
      type: "send_agent_message_response",
      payload: {
        requestId: "req-4",
        agentId: "agent-1",
        accepted: true,
        deliveryStatus: "queued",
        messageId: "msg-1",
        error: null,
      },
    },
  ]) {
    const envelope = { type: "session", message };
    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
      skipped: [],
    });
  }
});

it("validates heartbeat.live outbound responses and update events via zod-aot", () => {
  const heartbeat = {
    id: "hb-1",
    name: "Daily probe",
    prompt: "Check upstream",
    cadence: { type: "cron", expression: "0 8 * * *" },
    target: { type: "agent", agentId: "11111111-1111-4111-8111-111111111111" },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: "2026-12-09T08:00:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
  };
  for (const message of [
    {
      type: "heartbeat.live.sync.response",
      payload: {
        requestId: "req-1",
        subscriptionId: "sub-1",
        sync: { mode: "snapshot", epoch: "epoch-1", headSeq: 1, reason: "no_cursor" },
        snapshot: { items: [{ seq: 1, value: heartbeat }], meta: null },
        error: null,
      },
    },
    {
      type: "heartbeat.live.sync.response",
      payload: {
        requestId: "req-2",
        error: "Not allowed",
        errorCode: "forbidden",
      },
    },
    {
      type: "heartbeat.live.update",
      payload: {
        subscriptionId: "sub-1",
        epoch: "epoch-1",
        prevSeq: 1,
        seq: 2,
        event: { upserts: [], removals: [{ id: "hb-1", seq: 2 }] },
      },
    },
  ]) {
    const envelope = { type: "session", message };
    expect(validateWSOutboundMessage(envelope)).toEqual({
      success: true,
      data: envelope,
      skipped: [],
    });
  }
});

it("preserves workspace PR runtime fields and strips unknown keys via zod-aot", () => {
  const pullRequest = {
    number: 15784,
    url: "https://gitlab.example.com/group/subgroup/repo/-/merge_requests/15784",
    title: "Preserve PR runtime fields",
    state: "open",
    baseRefName: "main",
    headRefName: "fix/workspace-pr-head-sha",
    headSha: "a".repeat(40),
    projectPath: "group/subgroup/repo",
    isMerged: false,
    isDraft: false,
    mergeable: "MERGEABLE" as const,
    checks: [
      {
        name: "ci",
        status: "success" as const,
        url: "https://gitlab.example.com/group/subgroup/repo/-/jobs/101",
        workflow: "build",
        duration: "12s",
        checkRunId: 101,
        workflowRunId: 202,
        traits: ["manual"],
      },
    ],
    checksStatus: "success" as const,
    reviewDecision: "approved" as const,
    repoOwner: "group/subgroup",
    repoName: "repo",
    forgeSpecific: { forge: "gitlab", detailedMergeStatus: "mergeable" },
  };
  const workspace = {
    id: "ws-pr-fields",
    projectId: "remote:gitlab.example.com/group/subgroup/repo",
    projectDisplayName: "group/subgroup/repo",
    projectRootPath: "/tmp/repo",
    workspaceDirectory: "/tmp/repo",
    projectKind: "git" as const,
    workspaceKind: "local_checkout" as const,
    name: "main",
    status: "done" as const,
    activityAt: null,
    githubRuntime: {
      featuresEnabled: true,
      pullRequest: {
        ...pullRequest,
        unknownPullRequestField: "drop-me",
        checks: [{ ...pullRequest.checks[0], unknownCheckField: "drop-me-too" }],
      },
      error: null,
    },
  };

  for (const message of [
    {
      type: "fetch_workspaces_response" as const,
      payload: {
        requestId: "req-pr-fields",
        entries: [workspace],
        pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
      },
    },
    {
      type: "workspace_update" as const,
      payload: {
        kind: "upsert" as const,
        workspace,
      },
    },
  ]) {
    const input = { type: "session", message };
    const expected = WSOutboundMessageSchema.safeParse(structuredClone(input));
    const result = validateWSOutboundMessage(structuredClone(input));

    expect(expected.success).toBe(true);
    expect(result).toEqual({ ...expected, skipped: [] });
    if (!result.success) {
      throw new Error(`Expected ${message.type} to validate`);
    }
    const parsedMessage = result.data.message;
    if (parsedMessage.type === "fetch_workspaces_response") {
      expect(parsedMessage.payload.entries[0]?.githubRuntime?.pullRequest).toEqual(pullRequest);
    } else if (
      parsedMessage.type === "workspace_update" &&
      parsedMessage.payload.kind === "upsert"
    ) {
      expect(parsedMessage.payload.workspace.githubRuntime?.pullRequest).toEqual(pullRequest);
    } else {
      throw new Error(`Unexpected parsed message type: ${parsedMessage.type}`);
    }
  }
});
