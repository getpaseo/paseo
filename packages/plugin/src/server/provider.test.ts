import { describe, expect, it } from "vitest";
import { findStrictObjectPaths } from "@getpaseo/protocol/validation/wire-schema-audit";
import {
  ProviderEventSchema,
  ProviderInputSchema,
  negotiateProviderCapabilities,
  parseProviderEvent,
  parseProviderInput,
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
    const nonTurnPermission: ProviderEvent = {
      type: "session.permission",
      sessionId: "session-1",
      turnId: null,
      request: { id: "permission-child", name: "Bash", kind: "tool" },
    };
    const turnPermission: ProviderEvent = {
      type: "session.permission",
      sessionId: "session-1",
      turnId: "turn-1",
      request: { id: "permission-root", name: "Bash", kind: "tool" },
    };

    expect(ProviderEventSchema.parse(row)).toEqual(row);
    expect(ProviderEventSchema.parse(permission)).toEqual(permission);
    expect(ProviderEventSchema.parse(nonTurnPermission)).toEqual(nonTurnPermission);
    expect(ProviderEventSchema.parse(turnPermission)).toEqual(turnPermission);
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

  it("preserves tool_call images across path, url, and inline variants and skips unknown future variants", () => {
    const row: ProviderEvent = {
      type: "timeline.item",
      sessionId: "session-1",
      item: {
        id: "call-img-1",
        type: "tool_call",
        callId: "call-img-1",
        name: "capture",
        detail: { type: "read", filePath: "/workspace/shot.png" },
        images: [
          { type: "path", path: "/workspace/shot.png", mimeType: "image/png", alt: "Shot" },
          { type: "url", url: "https://example.com/chart.webp", alt: "Chart" },
          { type: "inline", data: "YWJj", mimeType: "image/avif", alt: "Inline" },
        ],
        status: "completed",
        error: null,
      },
    };
    expect(ProviderEventSchema.parse(row)).toEqual(row);

    const parsedWithFutureVariant = parseProviderEvent({
      type: "timeline.item",
      sessionId: "session-1",
      item: {
        id: "call-img-2",
        type: "tool_call",
        callId: "call-img-2",
        name: "capture",
        detail: { type: "read", filePath: "/workspace/shot.png" },
        images: [
          { type: "path", path: "/workspace/shot.png", futureField: true },
          { type: "blob_handle", id: "blob-1" },
        ],
        status: "completed",
        error: null,
      },
    });
    expect(parsedWithFutureVariant).toEqual({
      type: "timeline.item",
      sessionId: "session-1",
      item: {
        id: "call-img-2",
        type: "tool_call",
        callId: "call-img-2",
        name: "capture",
        detail: { type: "read", filePath: "/workspace/shot.png" },
        images: [{ type: "path", path: "/workspace/shot.png" }],
        status: "completed",
        error: null,
      },
    });

    expect(
      ProviderEventSchema.safeParse({
        type: "timeline.item",
        sessionId: "session-1",
        item: {
          id: "call-img-bad",
          type: "tool_call",
          callId: "call-img-bad",
          name: "capture",
          detail: { type: "read", filePath: "/workspace/shot.png" },
          images: [{ type: "inline", data: "YWJj" }],
          status: "completed",
          error: null,
        },
      }).success,
    ).toBe(false);
  });
});
