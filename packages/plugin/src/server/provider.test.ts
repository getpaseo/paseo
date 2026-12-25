import { describe, expect, it } from "vitest";
import { z } from "zod";
import { findStrictObjectPaths } from "@getpaseo/protocol/validation/wire-schema-audit";
import { jsonRecord, jsonValue } from "./acp-internal/connection.js";
import {
  ProviderEventSchema,
  ProviderInputSchema,
  isJsonValue,
  negotiateProviderCapabilities,
  parseProviderEvent,
  parseProviderInput,
  parseStrictProviderEvent,
  requireProviderCapabilities,
  type ProviderEvent,
  type ProviderInput,
  type ProviderMetric,
} from "./provider.js";

type ReviewMode = "uncommitted" | "base" | "all";
type Delivery = "auto" | "steer";

const contextLine = {
  oldLineNumber: null,
  newLineNumber: 12,
  type: "add",
  content: "const value = 1;",
} as const;

function reviewPrompt(mode: ReviewMode, delivery: Delivery): ProviderInput {
  return {
    type: "session.prompt",
    sessionId: "session-1",
    prompt: {
      clientMessageId: "message-1",
      delivery,
      input: {
        type: "message",
        content: [
          {
            type: "review",
            mimeType: "application/paseo-review",
            cwd: "/workspace",
            mode,
            baseRef: "main",
            comments: [
              {
                filePath: "src/index.ts",
                side: "new",
                lineNumber: 12,
                body: "Please review this change.",
                context: {
                  hunkHeader: "@@ -10,2 +10,3 @@",
                  targetLine: contextLine,
                  lines: [{ ...contextLine, type: "context", oldLineNumber: 11 }, contextLine],
                },
              },
            ],
          },
        ],
      },
    },
  };
}

describe("Provider review attachments", () => {
  it.each(["uncommitted", "base", "all"] as const)(
    "preserves mode %s on an ordinary prompt",
    (mode) => {
      const input = reviewPrompt(mode, "auto");
      expect(ProviderInputSchema.parse(input)).toEqual(input);
    },
  );

  it.each(["uncommitted", "base", "all"] as const)(
    "preserves mode %s on a steering prompt",
    (mode) => {
      const input = reviewPrompt(mode, "steer");
      expect(ProviderInputSchema.parse(input)).toEqual(input);
    },
  );
});

describe("Provider metrics", () => {
  const metrics: ProviderMetric[] = [
    { label: "Model", value: "agent-large" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];

  it("publishes the session's metrics as one replaceable list", () => {
    const event: ProviderEvent = { type: "session.metrics", sessionId: "session-1", metrics };
    expect(ProviderEventSchema.parse(event)).toEqual(event);
  });

  it("attaches metrics to the turn they describe when it completes", () => {
    const event: ProviderEvent = {
      type: "session.turn",
      sessionId: "session-1",
      turnId: "turn-1",
      state: "completed",
      metrics,
    };
    expect(ProviderEventSchema.parse(event)).toEqual(event);
  });

  it("keeps completing turns without metrics", () => {
    const event: ProviderEvent = {
      type: "session.turn",
      sessionId: "session-1",
      turnId: "turn-1",
      state: "completed",
    };
    expect(ProviderEventSchema.parse(event)).toEqual(event);
  });

  it("tells a provider whether this Paseo shows session metrics", () => {
    const supported = ["prompt.message", "session.metrics"] as const;
    expect(
      negotiateProviderCapabilities(["prompt.message", "session.metrics"], supported),
    ).toContain("session.metrics");
    // A Paseo from before session metrics never offers them.
    expect(negotiateProviderCapabilities(["prompt.message"], supported)).toEqual([
      "prompt.message",
    ]);
  });

  it("refuses a metric whose value is not text Paseo can show as given", () => {
    expect(
      ProviderEventSchema.safeParse({
        type: "session.metrics",
        sessionId: "session-1",
        metrics: [{ label: "Cost", value: 1.23 }],
      }).success,
    ).toBe(false);
  });
});

describe("Provider launch wrap", () => {
  const open = (wrap?: readonly [string, ...string[]]): ProviderInput =>
    ProviderInputSchema.parse({
      type: "session.open",
      requestId: "open",
      sessionId: "session-1",
      history: "skip",
      config: {
        cwd: "/workspace",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
        ...(wrap ? { wrap } : {}),
      },
    });

  it("requires session.launch_wrap only for an open that carries a wrap", () => {
    expect(() => requireProviderCapabilities([], open(["/bin/sandbox", "a b"]))).toThrow(
      "session.launch_wrap",
    );
    expect(() =>
      requireProviderCapabilities(["session.launch_wrap"], open(["/bin/sandbox"])),
    ).not.toThrow();
    expect(() => requireProviderCapabilities([], open())).not.toThrow();
  });

  it("keeps each wrap element whole and rejects an empty wrap", () => {
    expect(open(["/bin/sandbox", "a b"])).toMatchObject({
      config: { wrap: ["/bin/sandbox", "a b"] },
    });
    expect(() => open([] as unknown as [string])).toThrow();
  });
});

// A daemon and a plugin are built against different versions of this package. These tests pin
// what an older reader does with what a newer peer sends.
describe("Provider protocol evolvability", () => {
  it("has no object that rejects keys a newer peer adds", () => {
    expect(findStrictObjectPaths(ProviderInputSchema)).toEqual([]);
    expect(findStrictObjectPaths(ProviderEventSchema)).toEqual([]);
  });

  it("accepts fields a newer Paseo adds to a session open and a prompt", () => {
    const open = parseProviderInput({
      type: "session.open",
      requestId: "open",
      sessionId: "session-1",
      history: "skip",
      config: {
        cwd: "/workspace",
        env: {},
        mcpServers: { docs: { type: "http", url: "https://docs.test", timeoutMs: 5_000 } },
        toolPolicy: { preapproved: [{ kind: "mcp", server: "docs", tool: "search", note: "x" }] },
        settings: {},
        persist: true,
        sandbox: { network: false },
      },
    });
    const prompt = parseProviderInput({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        priority: "high",
        input: {
          type: "message",
          content: [{ type: "image", data: "aGk=", mimeType: "image/png", altText: "a cat" }],
        },
      },
    });

    expect(open).toMatchObject({ config: { cwd: "/workspace" } });
    expect(prompt).toEqual({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
        },
      },
    });
  });

  it("skips a prompt content block of a kind this plugin does not know", () => {
    const input = parseProviderInput({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Look at this" },
            { type: "video", url: "file:///clip.mp4" },
          ],
        },
      },
    });

    expect(input).toMatchObject({
      prompt: { input: { content: [{ type: "text", text: "Look at this" }] } },
    });
  });

  it("skips a list element a newer plugin adds and keeps the event", () => {
    expect(
      parseProviderEvent({
        type: "session.commands",
        sessionId: "session-1",
        commands: [
          { name: "review", description: "Review the diff", kind: "skill" },
          { name: "deploy", description: "Deploy", kind: "workflow" },
        ],
      }),
    ).toEqual({
      type: "session.commands",
      sessionId: "session-1",
      commands: [{ name: "review", description: "Review the diff", kind: "skill" }],
    });
  });

  it("drops an event this Paseo does not know instead of failing the connection", () => {
    expect(parseProviderEvent({ type: "session.hologram", sessionId: "session-1" })).toBeNull();
    expect(
      parseProviderEvent({
        type: "timeline.item",
        sessionId: "session-1",
        item: { id: "item-1", type: "hologram", frames: 3 },
      }),
    ).toBeNull();
  });

  it("keeps the MCP identity on a tool call and its permission request", () => {
    const mcp = { server: "test_mcp", tool: "echo_ping" };
    const row: ProviderEvent = {
      type: "timeline.item",
      sessionId: "session-1",
      item: {
        id: "call-1",
        type: "tool_call",
        callId: "call-1",
        name: "mcp_test_mcp_echo_ping",
        mcp,
        detail: { type: "unknown", input: {}, output: null },
        status: "running",
        error: null,
      },
    };
    const permission: ProviderEvent = {
      type: "session.permission",
      sessionId: "session-1",
      request: { id: "permission-1", name: "mcp_test_mcp_echo_ping", kind: "tool", mcp },
    };

    expect(ProviderEventSchema.parse(row)).toEqual(row);
    expect(ProviderEventSchema.parse(permission)).toEqual(permission);
  });

  it("still rejects a malformed event of a known kind", () => {
    expect(() => parseProviderEvent({ type: "session.turn", sessionId: "session-1" })).toThrow();
  });

  it("preserves explicit permissionTier on catalog and session modes", () => {
    const modes = [
      {
        id: "plan",
        label: "Plan",
        colorTier: "#ff6b6b",
        permissionTier: "planning" as const,
      },
      {
        id: "auto",
        label: "Auto",
        colorTier: "moderate",
        permissionTier: "dangerous" as const,
        isUnattended: false,
      },
      {
        id: "full-access",
        label: "Full access",
        colorTier: "dangerous",
        permissionTier: "dangerous" as const,
        isUnattended: true,
      },
    ];
    const catalogEvent: ProviderEvent = {
      type: "catalog",
      requestId: "catalog-1",
      catalog: { models: [], modes },
    };
    const configEvent: ProviderEvent = {
      type: "session.config",
      sessionId: "session-1",
      config: { models: [], modes, thinkingOptions: [] },
    };

    expect(ProviderEventSchema.parse(catalogEvent)).toEqual(catalogEvent);
    expect(ProviderEventSchema.parse(configEvent)).toEqual(configEvent);
    expect(
      ProviderEventSchema.safeParse({
        type: "catalog",
        requestId: "catalog-2",
        catalog: {
          models: [],
          modes: [{ id: "bad", label: "Bad", permissionTier: "unrestricted" }],
        },
      }).success,
    ).toBe(false);
  });
});

describe("Fast ProviderEvent and JSON validator equivalence", () => {
  const sampleEvents: unknown[] = [
    {
      type: "catalog",
      requestId: "req-1",
      extraTop: true,
      catalog: {
        models: [
          {
            id: "m1",
            label: "Model 1",
            aliases: ["fast"],
            isSelectable: true,
            description: "desc",
            isDefault: true,
            metadata: { tier: 1, tags: ["a", "b"] },
            contextWindowMaxTokens: 200000,
            thinkingOptions: [{ id: "low", label: "Low", isDefault: true, extraOpt: 1 }],
            defaultThinkingOptionId: "low",
            extraModel: "strip-me",
          },
        ],
        modes: [
          {
            id: "code",
            label: "Code",
            description: "Coding",
            icon: "wrench",
            colorTier: "safe",
            permissionTier: "planning",
            isUnattended: false,
            extraMode: 9,
          },
        ],
        thinkingOptions: [{ id: "high", label: "High", metadata: { budget: 1024 } }],
        defaultModel: "m1",
        defaultMode: "code",
        defaultThinkingOption: "low",
        extraCatalog: "strip",
      },
    },
    {
      type: "sessions",
      requestId: "req-2",
      sessions: [
        {
          persistence: { version: 1, data: { sessionId: "s-1" }, extraPersist: 1 },
          cwd: "/workspace",
          title: "Session",
          description: "desc",
          updatedAt: "2026-01-01T00:00:00Z",
          extraSession: true,
        },
      ],
    },
    { type: "request.completed", requestId: "req-3", extra: 1 },
    {
      type: "request.failed",
      requestId: "req-4",
      error: { message: "boom", code: "E_FAIL", diagnostic: "stack", extraErr: true },
    },
    {
      type: "session.opened",
      requestId: "req-5",
      sessionId: "s-1",
      parentSessionId: "s-0",
      toolCallId: "tc-0",
      capabilities: ["prompt.message", "session.metrics"],
      restoration: "parent",
      persistence: { version: 0, data: null },
      title: "Opened",
      description: undefined,
      cwd: "/workspace",
      extra: "strip",
    },
    { type: "session.ready", sessionId: "s-1", requestId: undefined, extra: 1 },
    { type: "session.can_stop_runtime", requestId: "req-6", sessionId: "s-1", canStop: true },
    { type: "session.closed", sessionId: "s-1", error: { message: "closed" } },
    { type: "session.runtime_failed", sessionId: "s-1", error: { message: "crash" } },
    { type: "session.persistence", sessionId: "s-1", persistence: { version: 2, data: [1, 2] } },
    {
      type: "session.prompt_result",
      sessionId: "s-1",
      clientMessageId: "cm-1",
      result: { type: "turn", turnId: "t-1", extra: 1 },
    },
    {
      type: "session.prompt_result",
      sessionId: "s-1",
      clientMessageId: "cm-2",
      result: { type: "steer", turnId: "t-2" },
    },
    {
      type: "session.prompt_result",
      sessionId: "s-1",
      clientMessageId: "cm-3",
      result: { type: "completed", extra: true },
    },
    {
      type: "session.prompt_result",
      sessionId: "s-1",
      clientMessageId: "cm-4",
      result: { type: "failed", error: { message: "no" } },
    },
    {
      type: "session.turn",
      sessionId: "s-1",
      turnId: "t-1",
      state: "completed",
      metrics: [{ label: "Cost", value: "$0.01", tone: "ok", extraMetric: 1 }],
    },
    {
      type: "session.usage",
      sessionId: "s-1",
      turnId: "t-1",
      usage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 50,
        totalCostUsd: 0.002,
        contextWindowMaxTokens: 200000,
        contextWindowUsedTokens: 150,
        extraUsage: 99,
      },
    },
    {
      type: "session.metrics",
      sessionId: "s-1",
      metrics: [{ label: "Model", value: "x" }],
    },
    {
      type: "session.config",
      sessionId: "s-1",
      config: {
        model: "m1",
        mode: "code",
        thinkingOption: "low",
        models: [],
        modes: [],
        thinkingOptions: [],
        controls: [
          { type: "toggle", key: "k1", label: "K1", defaultValue: true, extra: 1 },
          {
            type: "select",
            key: "k2",
            label: "K2",
            choices: [{ value: "a", label: "A", description: "d", extra: 1 }],
          },
        ],
        providerOptions: { fast: true },
        settings: [
          { type: "toggle", id: "st1", label: "S1", value: false },
          {
            type: "select",
            id: "st2",
            label: "S2",
            value: null,
            options: [{ label: "O1", value: "o1", extra: 1 }],
          },
        ],
      },
    },
    {
      type: "session.commands",
      sessionId: "s-1",
      commands: [{ name: "review", description: "Review", argumentHint: "[ref]", kind: "command" }],
    },
    {
      type: "session.permission",
      sessionId: "s-1",
      request: {
        id: "perm-1",
        name: "shell",
        mcp: { server: "srv", tool: "run", extraMcp: 1 },
        kind: "tool",
        title: "Run command",
        description: "desc",
        input: { command: "ls" },
        detail: { type: "shell", command: "ls", cwd: "/tmp", exitCode: 0, extraDetail: 1 },
        suggestions: [{ allow: true }],
        actions: [
          {
            id: "a1",
            label: "Allow",
            behavior: "allow",
            variant: "primary",
            intent: "implement",
            extraAction: 1,
          },
        ],
        metadata: { source: "acp" },
        extraReq: true,
      },
    },
    { type: "session.permission_resolved", sessionId: "s-1", permissionId: "perm-1" },
    {
      type: "session.notice",
      sessionId: "s-1",
      notice: { id: "n-1", severity: "warning", title: "Heads up", dismissed: false },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      timestamp: "2026-01-01T00:00:00Z",
      item: {
        id: "i-1",
        type: "user_message",
        text: "hi",
        messageId: "m-1",
        clientMessageId: "c-1",
        revertToken: { rev: 1 },
        extra: 1,
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: { id: "i-2", type: "assistant_message", text: "hello", messageId: "m-2" },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: { id: "i-3", type: "reasoning", text: "thinking..." },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-4",
        type: "tool_call",
        callId: "c-1",
        name: "Read",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "a.ts", content: "x", offset: 1, limit: 10 },
        metadata: { bytes: 1 },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-5",
        type: "tool_call",
        callId: "c-2",
        name: "Edit",
        status: "failed",
        error: { message: "conflict" },
        detail: { type: "edit", filePath: "a.ts", oldString: "a", newString: "b" },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-6",
        type: "tool_call",
        callId: "c-3",
        name: "Search",
        status: "running",
        error: null,
        detail: {
          type: "search",
          query: "foo",
          toolName: "grep",
          filePaths: ["a.ts"],
          webResults: [{ title: "T", url: "https://example.com", extra: 1 }],
          annotations: ["ann"],
          numFiles: 1,
          numMatches: 2,
          durationMs: 5,
          durationSeconds: 0.005,
          truncated: false,
          mode: "content",
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-7",
        type: "tool_call",
        callId: "c-4",
        name: "Fetch",
        status: "canceled",
        error: null,
        detail: {
          type: "fetch",
          url: "https://example.com",
          code: 200,
          codeText: "OK",
          bytes: 128,
          durationMs: 12,
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-8",
        type: "tool_call",
        callId: "c-5",
        name: "Setup",
        status: "completed",
        error: null,
        detail: {
          type: "worktree_setup",
          worktreePath: "/wt",
          branchName: "feat",
          log: "ok",
          commands: [
            {
              index: 1,
              command: "npm i",
              cwd: "/wt",
              log: "done",
              status: "completed",
              exitCode: 0,
              durationMs: 100,
            },
          ],
          truncated: false,
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-9",
        type: "tool_call",
        callId: "c-6",
        name: "Agent",
        status: "completed",
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "explore",
          description: "search",
          childSessionId: "child-1",
          log: "ok",
          actions: [{ index: 1, toolName: "Read", summary: "read file" }],
        },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-10",
        type: "tool_call",
        callId: "c-7",
        name: "Plain",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "L", text: "T", icon: "sparkles" },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-11",
        type: "tool_call",
        callId: "c-8",
        name: "Plan",
        status: "completed",
        error: null,
        detail: { type: "plan", text: "1. do thing" },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-12",
        type: "tool_call",
        callId: "c-9",
        name: "Write",
        status: "completed",
        error: null,
        detail: { type: "write", filePath: "b.ts", content: "hi" },
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-13",
        type: "todo",
        items: [{ text: "task", completed: false, id: "td-1", status: "in_progress" }],
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: { id: "i-14", type: "error", message: "err" },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: { id: "i-15", type: "notification", level: "info", message: "note" },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-16",
        type: "compaction",
        status: "completed",
        trigger: "auto",
        preTokens: 120000,
      },
    },
    {
      type: "timeline.item",
      sessionId: "s-1",
      item: {
        id: "i-17",
        type: "plugin",
        pluginId: "p-1",
        kind: "card",
        version: 1,
        data: { a: 1 },
      },
    },
  ];

  it("matches ProviderEventSchema.parse across all event variants and strips unknown keys", () => {
    for (const event of sampleEvents) {
      const expected = ProviderEventSchema.parse(event);
      const parsed = parseProviderEvent(event);
      const strict = parseStrictProviderEvent(event);
      expect(parsed).toEqual(expected);
      expect(strict).toEqual(expected);
      expect(Object.keys(parsed!).sort()).toEqual(Object.keys(expected).sort());
    }
  });

  it("preserves exact ZodError issues on malformed events", () => {
    const malformed: unknown[] = [
      null,
      42,
      { type: "session.usage", sessionId: "s-1", usage: { totalCostUsd: Number.NaN } },
      { type: "session.usage", sessionId: "", usage: {} },
      {
        type: "timeline.item",
        sessionId: "s-1",
        item: {
          id: "i-1",
          type: "tool_call",
          callId: "c-1",
          name: "Bash",
          status: "completed",
          error: "should-be-null",
          detail: { type: "shell", command: "ls" },
        },
      },
      {
        type: "session.persistence",
        sessionId: "s-1",
        persistence: { version: -1, data: {} },
      },
    ];
    for (const bad of malformed) {
      const zodRes = ProviderEventSchema.safeParse(bad);
      expect(zodRes.success).toBe(false);
      let caught: unknown;
      try {
        parseStrictProviderEvent(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(z.ZodError);
      expect((caught as z.ZodError).issues).toEqual(zodRes.error!.issues);
    }
  });

  it("matches z.json().safeParse across valid and invalid JSON values", () => {
    const zodJson = z.json();
    const validCases: unknown[] = [
      "hello",
      "",
      0,
      -0,
      42.5,
      true,
      false,
      null,
      [],
      [1, "a", null, true, { nested: [false] }],
      {},
      { a: 1, b: [null, { c: "d" }] },
      Object.assign(Object.create(null), { nullProto: true }),
    ];

    for (const val of validCases) {
      const zodRes = zodJson.safeParse(val);
      expect(zodRes.success).toBe(true);
      expect(isJsonValue(val)).toBe(true);
      const out = jsonValue(val);
      expect(out).toEqual(zodRes.data);
      // Zero-clone check for objects and arrays
      if (typeof val === "object" && val !== null) {
        expect(out).toBe(val);
      }
    }

    class CustomClass {
      a = 1;
    }
    const sparseArray: unknown[] = [1];
    sparseArray[2] = 3;
    const invalidCases: unknown[] = [
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      () => {},
      Symbol("s"),
      1n,
      new Date(),
      /abc/,
      new Map(),
      new Set(),
      new CustomClass(),
      [undefined],
      sparseArray,
      { a: undefined },
      { a: Number.NaN },
      { a: () => {} },
      { [Symbol("k")]: 1, a: 2 },
    ];

    for (const val of invalidCases) {
      expect(zodJson.safeParse(val).success).toBe(false);
      expect(isJsonValue(val)).toBe(false);
      expect(() => jsonValue(val)).toThrow(z.ZodError);
    }

    // __proto__ own key falls back to Zod and matches exact stripped output
    const protoObj = JSON.parse('{"__proto__": 1, "ok": true}') as unknown;
    expect(jsonValue(protoObj)).toEqual(zodJson.parse(protoObj));

    // Circular reference falls back to Zod cleanly without hanging
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(isJsonValue(circular)).toBe(false);
    expect(jsonValue(circular)).toEqual(zodJson.parse(circular));

    // jsonRecord semantics
    const plainRec = { command: "ls", args: ["-la"] };
    expect(jsonRecord(plainRec)).toBe(plainRec);
    expect(jsonRecord(undefined)).toEqual({});
    expect(jsonRecord(null)).toEqual({});
    expect(jsonRecord([1, 2])).toEqual({});
    expect(jsonRecord("str")).toEqual({});
    expect(jsonRecord(42)).toEqual({});
    expect(() => jsonRecord({ bad: undefined })).toThrow(z.ZodError);
  });
});
