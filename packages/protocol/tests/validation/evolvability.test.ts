import { describe, expect, it } from "vitest";
import {
  SessionInboundMessageSchema,
  WSHelloRejectedMessageSchema,
  WSInboundMessageSchema,
  WSOutboundMessageSchema,
} from "../../src/messages.js";
import { parseHelloRejectedAction } from "../../src/access.js";
import { parseAuthAttemptState, readAuthStep } from "../../src/authentication.js";
import { WSOutboundEnvelopeSchema } from "../../src/validation/ws-outbound-envelope.js";
import { PaseoConfigRawSchema } from "../../src/paseo-config-schema.js";
import { findStrictObjectPaths } from "../../src/validation/wire-schema-audit.js";
import { safeParseSkippingUnknownVariants } from "../../src/validation/unknown-variants.js";
import { validateWSOutboundMessage } from "../../src/validation/ws-outbound.js";

// A newer peer adds fields and variants. These tests pin what an older reader does with them:
// unknown keys are ignored, and a list element whose variant it does not know is skipped
// without losing the rest of the message.

function session(message: Record<string, unknown>) {
  return { type: "session", message };
}

function timelineEntry(seq: number, item: Record<string, unknown>) {
  return {
    provider: "claude",
    item,
    timestamp: "2026-11-29T00:00:00.000Z",
    seqStart: seq,
    seqEnd: seq,
    sourceSeqRanges: [{ startSeq: seq, endSeq: seq }],
    collapsed: [],
  };
}

function timelinePage(entries: unknown[]) {
  return session({
    type: "fetch_agent_timeline_response",
    payload: {
      requestId: "request-1",
      agentId: "agent-1",
      agent: null,
      direction: "tail",
      projection: "projected",
      epoch: "epoch-1",
      reset: false,
      staleCursor: false,
      gap: false,
      window: { minSeq: 1, maxSeq: 3, nextSeq: 4 },
      startCursor: null,
      endCursor: null,
      hasOlder: false,
      hasNewer: false,
      entries,
      error: null,
    },
  });
}

const assistantEntry = timelineEntry(1, { type: "assistant_message", text: "Before" });
const futureEntry = timelineEntry(2, { type: "hologram", frames: 3 });
const laterEntry = timelineEntry(3, { type: "assistant_message", text: "After" });

function entriesOf(result: ReturnType<typeof validateWSOutboundMessage>): unknown {
  if (!result.success || result.data.type !== "session") return result;
  const message = result.data.message;
  return message.type === "fetch_agent_timeline_response" ? message.payload.entries : message;
}

function skillsStatus(op: Record<string, unknown>) {
  return session({
    type: "agent.skills.get_status.response",
    payload: {
      requestId: "request-1",
      state: "drift",
      ops: [op],
      available: ["review"],
      installed: [],
      selection: { mode: "all" },
    },
  });
}

// Browser automation requests are agent-issued tab operations. They stay strict so a request that
// names its tab or workspace in the legacy place fails instead of running against the wrong tab.
// New commands are gated by the host's advertised `supportedCommands`.
const BROWSER_AUTOMATION_REQUEST = "|session.message|browser.automation.execute.request";

describe("wire schemas never reject unknown keys", () => {
  it("has no strict object in any app↔daemon message", () => {
    const outbound = findStrictObjectPaths(WSOutboundMessageSchema);
    expect(outbound.filter((path) => !path.startsWith(BROWSER_AUTOMATION_REQUEST))).toEqual([]);
    expect(findStrictObjectPaths(WSInboundMessageSchema)).toEqual([]);
    expect(findStrictObjectPaths(PaseoConfigRawSchema)).toEqual([]);
  });

  it("accepts a field added by a newer daemon in the generated client validator and in Zod", () => {
    const envelope = skillsStatus({ kind: "add", name: "review", reason: "new upstream skill" });

    expect(validateWSOutboundMessage(envelope).success).toBe(true);
    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(true);
  });

  it("accepts a field added by a newer app on a daemon request", () => {
    const request = {
      type: "agent.skills.save_selection.request",
      requestId: "request-1",
      selection: { mode: "custom", skills: ["review"], pinned: true },
      source: "settings",
    };

    expect(SessionInboundMessageSchema.safeParse(request).success).toBe(true);
  });
});

describe("checkout status base fields", () => {
  function checkoutStatus(fields: Record<string, unknown>) {
    return session({
      type: "checkout_status_response",
      payload: {
        cwd: "/repo/.paseo/worktrees/on-main",
        error: null,
        requestId: "request-1",
        isGit: true,
        isPaseoOwnedWorktree: true,
        repoRoot: "/repo/.paseo/worktrees/on-main",
        mainRepoRoot: "/repo",
        currentBranch: "main",
        isDirty: false,
        baseRef: "main",
        baseRefExact: "refs/remotes/origin/main",
        aheadBehind: null,
        aheadOfOrigin: 0,
        behindOfOrigin: 0,
        hasRemote: true,
        remoteUrl: "https://github.com/acme/repo.git",
        ...fields,
      },
    });
  }

  function payloadOf(envelope: unknown): Record<string, unknown> {
    const parsed = WSOutboundMessageSchema.parse(envelope);
    if (parsed.type !== "session" || parsed.message.type !== "checkout_status_response") {
      throw new Error("expected a checkout status response");
    }
    return parsed.message.payload;
  }

  it("reads the default base and base branch a newer daemon reports", () => {
    const envelope = checkoutStatus({
      defaultBaseRef: "refs/remotes/origin/main",
      baseRefBranch: { branch: "main", remote: "origin", isCurrent: true },
    });

    expect(validateWSOutboundMessage(envelope).success).toBe(true);
    expect(payloadOf(envelope)).toMatchObject({
      defaultBaseRef: "refs/remotes/origin/main",
      baseRefBranch: { branch: "main", remote: "origin", isCurrent: true },
    });
  });

  it("reads a status from a daemon that predates them", () => {
    const envelope = checkoutStatus({});

    expect(validateWSOutboundMessage(envelope).success).toBe(true);
    const payload = payloadOf(envelope);
    expect(payload.defaultBaseRef).toBeUndefined();
    expect(payload.baseRefBranch).toBeUndefined();
  });

  it("reads a repository without a default and a tag base", () => {
    const envelope = checkoutStatus({ defaultBaseRef: null, baseRefBranch: null });

    expect(validateWSOutboundMessage(envelope).success).toBe(true);
    expect(payloadOf(envelope)).toMatchObject({ defaultBaseRef: null, baseRefBranch: null });
  });
});

describe("unknown list variants degrade to one skipped element", () => {
  it("keeps a timeline page when one entry has an unknown item type", () => {
    const result = validateWSOutboundMessage(
      timelinePage([assistantEntry, futureEntry, laterEntry]),
    );

    expect(result.success).toBe(true);
    expect(entriesOf(result)).toEqual([assistantEntry, laterEntry]);
  });

  it("keeps a timeline page when a tool call carries an unknown detail type", () => {
    const toolCall = timelineEntry(2, {
      type: "tool_call",
      callId: "call-1",
      name: "teleport",
      status: "running",
      error: null,
      detail: { type: "teleport", destination: "mars" },
    });

    const result = validateWSOutboundMessage(timelinePage([assistantEntry, toolCall, laterEntry]));

    expect(entriesOf(result)).toEqual([assistantEntry, laterEntry]);
  });

  it("skips an unknown enum value inside a list", () => {
    const merged = { ...assistantEntry, collapsed: ["assistant_merge", "hologram_merge"] };

    const result = validateWSOutboundMessage(timelinePage([merged]));

    expect(entriesOf(result)).toEqual([{ ...assistantEntry, collapsed: ["assistant_merge"] }]);
  });

  it("skips an unknown skill operation and keeps the status response", () => {
    const result = validateWSOutboundMessage(skillsStatus({ kind: "rename", name: "review" }));

    expect(result).toMatchObject({
      success: true,
      data: { message: { payload: { ops: [], state: "drift" } } },
    });
  });

  it("matches the generated validator when reading with Zod", () => {
    const envelope = timelinePage([assistantEntry, futureEntry, laterEntry]);

    const generated = validateWSOutboundMessage(envelope);
    const zod = safeParseSkippingUnknownVariants(WSOutboundMessageSchema, envelope);

    expect(zod.success).toBe(true);
    expect(zod.success && zod.data).toEqual(generated.success && generated.data);
    expect(zod.success && zod.skipped).toEqual([["message", "payload", "entries", 1]]);
  });

  it("does not mutate the message it reads", () => {
    const envelope = timelinePage([assistantEntry, futureEntry, laterEntry]);
    const snapshot = structuredClone(envelope);

    validateWSOutboundMessage(envelope);

    expect(envelope).toEqual(snapshot);
  });

  it("skips an unknown tool pre-approval on a daemon request", () => {
    const request = {
      type: "create_agent_request",
      requestId: "request-1",
      config: {
        provider: "claude",
        cwd: "/workspace",
        toolPolicy: {
          preapproved: [
            { kind: "mcp", server: "paseo", tool: "list_agents" },
            { kind: "plugin_tool", plugin: "jira", tool: "search" },
          ],
        },
      },
    };

    const result = safeParseSkippingUnknownVariants(SessionInboundMessageSchema, request);

    expect(result).toMatchObject({
      success: true,
      data: {
        config: {
          toolPolicy: { preapproved: [{ kind: "mcp", server: "paseo", tool: "list_agents" }] },
        },
      },
    });
  });

  it("skips a queued message item with an unknown sender variant and keeps the update", () => {
    const knownItem = {
      id: "msg-1",
      seq: 1,
      enqueuedAt: "2026-11-30T08:00:00.000Z",
      text: "Check logs",
      sender: { kind: "user" },
      held: false,
      state: "queued",
    };
    const futureItem = {
      id: "msg-2",
      seq: 2,
      enqueuedAt: "2026-11-30T08:00:01.000Z",
      text: "Future trigger",
      sender: { kind: "future_trigger", source: "cron" },
      held: false,
      state: "queued",
    };
    const envelope = session({
      type: "agent.queue.update",
      payload: {
        epoch: "epoch-1",
        prevSeq: 1,
        seq: 3,
        event: {
          upserts: [
            { seq: 2, value: knownItem },
            { seq: 3, value: futureItem },
          ],
          removals: [],
        },
      },
    });

    const generated = validateWSOutboundMessage(envelope);
    const zod = safeParseSkippingUnknownVariants(WSOutboundMessageSchema, envelope);

    expect(generated).toMatchObject({
      success: true,
      data: {
        message: {
          payload: {
            epoch: "epoch-1",
            prevSeq: 1,
            seq: 3,
            event: { upserts: [{ seq: 2, value: knownItem }], removals: [] },
          },
        },
      },
    });
    expect(zod.success).toBe(true);
    expect(zod.success && zod.data).toEqual(generated.success && generated.data);
  });
});

describe("what still fails", () => {
  it("rejects a known item that is missing a required field", () => {
    const broken = timelineEntry(2, { type: "assistant_message" });

    expect(validateWSOutboundMessage(timelinePage([assistantEntry, broken])).success).toBe(false);
  });

  it("reports an unknown variant outside any list so the reader can drop that one message", () => {
    const envelope = session({
      type: "agent_stream",
      payload: {
        agentId: "agent-1",
        timestamp: "2026-11-29T00:00:00.000Z",
        event: { type: "hologram_started", provider: "claude" },
      },
    });

    const generated = validateWSOutboundMessage(envelope);
    const zod = safeParseSkippingUnknownVariants(WSOutboundMessageSchema, envelope);

    expect(generated).toMatchObject({ success: false, unknownVariant: true });
    expect(zod).toMatchObject({ success: false, unknownVariant: true });
  });

  it("does not report a malformed known message as an unknown variant", () => {
    const envelope = session({
      type: "agent_stream",
      payload: { agentId: "agent-1", timestamp: "now", event: { type: "turn_started" } },
    });

    expect(validateWSOutboundMessage(envelope)).toMatchObject({
      success: false,
      unknownVariant: false,
    });
  });
});

describe("evolvable hello.rejected refusals", () => {
  it("accepts known reasons, future reasons, future accepts, omitted accepts, and optional message in Zod and AOT", () => {
    const validFrames = [
      { type: "hello.rejected", reason: "password_required", accepts: ["password"] },
      { type: "hello.rejected", reason: "incorrect_password", accepts: ["password"] },
      { type: "hello.rejected", reason: "incompatible_protocol", accepts: [] },
      {
        type: "hello.rejected",
        reason: "pairing_required",
        accepts: ["invite"],
        message: "Pair this device again.",
      },
      {
        type: "hello.rejected",
        reason: "credential_revoked",
        accepts: ["password", "invite"],
        message: "Device access was revoked.",
      },
      { type: "hello.rejected", reason: "maintenance", accepts: [], message: "Back in 5m" },
      { type: "hello.rejected", reason: "rate_limited" },
      { type: "hello.rejected", reason: "future_reason", extraField: true },
    ];

    for (const frame of validFrames) {
      expect(WSHelloRejectedMessageSchema.safeParse(frame).success).toBe(true);
      expect(WSOutboundMessageSchema.safeParse(frame).success).toBe(true);
      expect(validateWSOutboundMessage(frame).success).toBe(true);
    }
  });

  it("rejects malformed hello.rejected payloads", () => {
    const invalidFrames = [
      { type: "hello.rejected", reason: "" },
      { type: "hello.rejected", reason: 42 },
      { type: "hello.rejected" },
      { type: "hello.rejected", reason: "pairing_required", accepts: "invite" },
      { type: "hello.rejected", reason: "pairing_required", accepts: [""] },
      { type: "hello.rejected", reason: "pairing_required", accepts: [123] },
      { type: "hello.rejected", reason: "pairing_required", message: 123 },
    ];

    for (const frame of invalidFrames) {
      expect(WSHelloRejectedMessageSchema.safeParse(frame).success).toBe(false);
      expect(validateWSOutboundMessage(frame).success).toBe(false);
    }
  });
});

describe("future hello.rejected action", () => {
  it("keeps the refusal and ignores an action this reader does not know", () => {
    const frame = {
      type: "hello.rejected",
      reason: "auth_required",
      accepts: ["password"],
      message: "Sign in to continue.",
      action: { type: "future_action", foo: 1 },
    };

    for (const schema of [
      WSHelloRejectedMessageSchema,
      WSOutboundEnvelopeSchema,
      WSOutboundMessageSchema,
    ]) {
      expect(schema.safeParse(frame).data).toMatchObject(frame);
    }
    expect(validateWSOutboundMessage(frame)).toMatchObject({ success: true, data: frame });
    expect(parseHelloRejectedAction(frame.action)).toBeUndefined();
  });
});

describe("future authentication attempt variants", () => {
  const openUrl = { type: "open_url", url: "https://example.com/login", label: "Sign in" };
  const showCode = { type: "show_code", code: "ABCD", instruction: "Enter this code" };
  const copyCommand = { type: "copy_command", command: "login", label: "Run this" };
  const future = { type: "future_action", foo: 1 };

  function attemptUpdate(overrides: Record<string, unknown>) {
    return session({
      type: "authentication.attempt.update",
      payload: {
        subscriptionId: "subscription-1",
        attempt: {
          id: "attempt-1",
          sourceId: "source-1",
          methodId: "browser",
          state: "waiting",
          deadline: "2099-01-01T00:00:00.000Z",
          ...overrides,
        },
      },
    });
  }

  function receivedAttempt(frame: unknown) {
    const zod = WSOutboundMessageSchema.safeParse(frame);
    const generated = validateWSOutboundMessage(frame);
    expect(zod.data).toEqual(frame);
    expect(generated).toMatchObject({ success: true, data: frame, skipped: [] });
    if (!generated.success || generated.data.type !== "session") throw new Error("rejected");
    const message = generated.data.message;
    if (message.type !== "authentication.attempt.update") throw new Error(message.type);
    return message.payload.attempt;
  }

  it.each([
    [
      "mixed known and unknown",
      [openUrl, future, showCode, copyCommand],
      [openUrl, showCode, copyCommand],
    ],
    ["only unknown", [future, "text", null], []],
    ["known with invalid fields", [{ ...openUrl, url: "vscode://login" }, showCode], [showCode]],
    [
      "more than a plugin may publish",
      [...Array(8).fill(showCode), future],
      Array(8).fill(showCode),
    ],
  ])("keeps the recognized actions of a step: %s", (_name, actions, recognized) => {
    const attempt = receivedAttempt(attemptUpdate({ step: { message: "Approve", actions } }));

    expect(readAuthStep(attempt).actions).toEqual(recognized);
  });

  const prompt = { id: "code", label: "Code", secret: false };
  it.each([
    ["offers only unknown actions", { actions: [future] }, {}, true],
    ["is in an unknown state", { actions: [future] }, { state: "awaiting_approval" }, true],
    ["offers a known action too", { actions: [future, showCode] }, {}, false],
    ["is only a message", { actions: [] }, {}, false],
    ["also asks for input", { actions: [future] }, { prompt }, false],
    ["belongs to a finished attempt", { actions: [future] }, { state: "failed" }, false],
  ])("says whether a step that %s needs an update", (_name, step, overrides, needsUpdate) => {
    const attempt = receivedAttempt(
      attemptUpdate({ ...overrides, step: { message: "Approve", ...step } }),
    );

    expect(readAuthStep(attempt).needsUpdate).toBe(needsUpdate);
  });

  it("reads a state this reader does not know as waiting", () => {
    const attempt = receivedAttempt(attemptUpdate({ state: "awaiting_approval" }));

    expect(parseAuthAttemptState(attempt.state)).toBe("waiting");
    expect(parseAuthAttemptState("expired")).toBe("expired");
  });
});

describe("AgentMode isUnattended wire field", () => {
  function listModesResponse(modes: unknown[]) {
    return session({
      type: "list_provider_modes_response",
      payload: {
        provider: "antigravity",
        modes,
        error: null,
        fetchedAt: "2026-12-06T00:00:00.000Z",
        requestId: "request-1",
      },
    });
  }

  it("preserves optional boolean isUnattended and accepts omitted values from older daemons", () => {
    const envelope = listModesResponse([
      { id: "plan", label: "Plan", colorTier: "planning" },
      { id: "auto", label: "Auto", colorTier: "moderate", isUnattended: false },
      { id: "full-access", label: "Full access", colorTier: "dangerous", isUnattended: true },
    ]);

    const zodResult = WSOutboundMessageSchema.safeParse(envelope);
    const aotResult = validateWSOutboundMessage(envelope);

    expect(zodResult.success).toBe(true);
    expect(aotResult.success).toBe(true);
    if (
      zodResult.success &&
      zodResult.data.type === "session" &&
      zodResult.data.message.type === "list_provider_modes_response"
    ) {
      expect(zodResult.data.message.payload.modes).toEqual([
        { id: "plan", label: "Plan", colorTier: "planning" },
        { id: "auto", label: "Auto", colorTier: "moderate", isUnattended: false },
        { id: "full-access", label: "Full access", colorTier: "dangerous", isUnattended: true },
      ]);
    }
  });

  it("rejects non-boolean isUnattended values in Zod and AOT", () => {
    const envelope = listModesResponse([
      { id: "full-access", label: "Full access", isUnattended: "yes" },
    ]);

    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
    expect(validateWSOutboundMessage(envelope).success).toBe(false);
  });
});

describe("AgentMode permissionTier wire field", () => {
  function listModesResponse(modes: unknown[]) {
    return session({
      type: "list_provider_modes_response",
      payload: {
        provider: "antigravity",
        modes,
        error: null,
        fetchedAt: "2026-12-06T00:00:00.000Z",
        requestId: "request-1",
      },
    });
  }

  it("preserves optional permissionTier and accepts omitted values from older daemons", () => {
    const envelope = listModesResponse([
      { id: "default", label: "Default", permissionTier: "safe" },
      { id: "auto", label: "Auto", permissionTier: "dangerous", isUnattended: false },
      { id: "plan", label: "Plan", colorTier: "#ff6b6b", permissionTier: "planning" },
      { id: "legacy", label: "Legacy", colorTier: "moderate" },
    ]);

    const zodResult = WSOutboundMessageSchema.safeParse(envelope);
    const aotResult = validateWSOutboundMessage(envelope);

    expect(zodResult.success).toBe(true);
    expect(aotResult.success).toBe(true);
    if (
      zodResult.success &&
      zodResult.data.type === "session" &&
      zodResult.data.message.type === "list_provider_modes_response"
    ) {
      expect(zodResult.data.message.payload.modes).toEqual([
        { id: "default", label: "Default", permissionTier: "safe" },
        { id: "auto", label: "Auto", permissionTier: "dangerous", isUnattended: false },
        { id: "plan", label: "Plan", colorTier: "#ff6b6b", permissionTier: "planning" },
        { id: "legacy", label: "Legacy", colorTier: "moderate" },
      ]);
    }
  });

  it("rejects unknown permissionTier values in Zod and skips unknown variants in AOT", () => {
    const envelope = listModesResponse([
      { id: "default", label: "Default", permissionTier: "safe" },
      { id: "auto", label: "Auto", permissionTier: "unrestricted" },
    ]);

    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
    const aotResult = validateWSOutboundMessage(envelope);
    expect(aotResult.success).toBe(true);
    if (
      aotResult.success &&
      aotResult.data.type === "session" &&
      aotResult.data.message.type === "list_provider_modes_response"
    ) {
      expect(aotResult.data.message.payload.modes).toEqual([
        { id: "default", label: "Default", permissionTier: "safe" },
      ]);
      expect(aotResult.skipped).toHaveLength(1);
    }
  });
});

describe("plugin.notification open target evolvability", () => {
  function notificationEnvelope(open: unknown) {
    return session({
      type: "plugin.notification",
      payload: {
        pluginId: "review",
        notificationId: "notif-1",
        title: "Done",
        body: "Check result",
        open,
        shouldNotify: true,
      },
    });
  }

  it("accepts unrecognized future open.type values without dropping the notification in Zod and AOT", () => {
    const envelope = notificationEnvelope({ type: "terminal", terminalId: "term-1" });

    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(true);
    expect(validateWSOutboundMessage(envelope).success).toBe(true);
  });

  it("still rejects malformed known open target variants in Zod and AOT", () => {
    const malformed = notificationEnvelope({ type: "agent", agentId: 123 });

    expect(WSOutboundMessageSchema.safeParse(malformed).success).toBe(false);
    expect(validateWSOutboundMessage(malformed).success).toBe(false);
  });
});

describe("authentication protocol evolvability (Phase 1B)", () => {
  it("accepts login-only sources and links without credentialType, plus env_override status", () => {
    const sourcesEnvelope = session({
      type: "authentication.list_sources.response",
      payload: {
        requestId: "req-1",
        sources: [
          {
            id: "login-only",
            label: "Login only",
            methods: [{ id: "browser", label: "Browser" }],
            supportsRevoke: false,
            status: { status: "connected", via: "env_override", envKey: "VENDOR_API_KEY" },
          },
        ],
      },
    });
    const snapshotEnvelope = session({
      type: "get_providers_snapshot_response",
      payload: {
        requestId: "req-2",
        cwd: "/tmp",
        generatedAt: "2026-12-15T12:00:00.000Z",
        entries: [
          {
            provider: "custom-login",
            status: "ready",
            enabled: true,
            authentication: { sourceId: "login-only" },
          },
        ],
      },
    });

    expect(WSOutboundMessageSchema.safeParse(sourcesEnvelope).success).toBe(true);
    expect(validateWSOutboundMessage(sourcesEnvelope).success).toBe(true);
    expect(WSOutboundMessageSchema.safeParse(snapshotEnvelope).success).toBe(true);
    expect(validateWSOutboundMessage(snapshotEnvelope).success).toBe(true);
  });

  it("accepts optional isLocalClient on authentication.start.request", () => {
    const request = {
      type: "authentication.start.request",
      requestId: "req-1",
      sourceId: "login-only",
      methodId: "browser",
      isLocalClient: false,
    };

    expect(SessionInboundMessageSchema.safeParse(request).success).toBe(true);
  });
});

describe("agent_stream seqStart wire field", () => {
  const streamEvent = (position: Record<string, unknown>) =>
    session({
      type: "agent_stream",
      payload: {
        agentId: "agent-1",
        timestamp: "2026-12-26T00:00:00.000Z",
        event: {
          type: "timeline",
          provider: "claude",
          item: { type: "assistant_message", text: "Hi" },
        },
        epoch: "epoch-1",
        ...position,
      },
    });

  it.each([
    { name: "present", position: { seq: 7, seqStart: 3 } },
    { name: "absent on older daemons", position: { seq: 7 } },
  ])("keeps the event unchanged when seqStart is $name", ({ position }) => {
    const envelope = streamEvent(position);

    expect(WSOutboundMessageSchema.parse(envelope)).toEqual(envelope);
    expect(validateWSOutboundMessage(envelope)).toMatchObject({ success: true, data: envelope });
  });

  it("rejects a seqStart that is not a seq", () => {
    const envelope = streamEvent({ seq: 7, seqStart: -1 });

    expect(WSOutboundMessageSchema.safeParse(envelope).success).toBe(false);
    expect(validateWSOutboundMessage(envelope).success).toBe(false);
  });
});
