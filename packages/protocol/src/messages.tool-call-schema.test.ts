import { describe, expect, it } from "vitest";

import {
  AgentPermissionRequestPayloadSchema,
  AgentTimelineItemPayloadSchema,
  ToolCallImageSchema,
  ToolCallTimelineItemPayloadSchema,
} from "./messages.js";
import { validateWSOutboundMessage } from "./validation/ws-outbound.js";

function canonicalBase() {
  return {
    type: "tool_call" as const,
    callId: "call_123",
    name: "shell",
    detail: {
      type: "shell" as const,
      command: "pwd",
    },
  };
}

describe("shared messages tool_call schema", () => {
  it("parses each status-discriminated tool_call variant at runtime", () => {
    const running = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "running",
      error: null,
    });

    const completed = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "completed",
      error: null,
    });

    const failed = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "failed",
      error: { message: "command failed" },
    });

    const canceled = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "canceled",
      error: null,
    });

    expect(running.type).toBe("tool_call");
    expect(completed.type).toBe("tool_call");
    expect(failed.type).toBe("tool_call");
    expect(canceled.type).toBe("tool_call");
  });

  it("rejects non-recoverable invalid tool_call payloads", () => {
    const missingCallId = AgentTimelineItemPayloadSchema.safeParse({
      type: "tool_call",
      name: "shell",
      status: "running",
      detail: {
        type: "shell",
        command: "pwd",
      },
      error: null,
    });

    const unknownStatus = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "mystery_status",
      error: null,
    });

    expect(missingCallId.success).toBe(false);
    expect(unknownStatus.success).toBe(false);
  });

  it("ignores unknown top-level fields on tool_call payloads", () => {
    // Non-strict protocol: extra top-level keys are stripped, not rejected.
    const parsed = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "running",
      error: null,
      input: { command: "pwd" },
      output: { exitCode: 0 },
    });

    expect(parsed.success).toBe(true);
  });

  it("rejects legacy status/error combinations without normalization", () => {
    const completedWithError = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "completed",
      error: { message: "unexpected" },
    });

    const failedWithoutError = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "failed",
      error: null,
    });

    const missingDetail = AgentTimelineItemPayloadSchema.safeParse({
      type: "tool_call",
      callId: "call_missing_detail",
      name: "shell",
      status: "running",
      error: null,
    });

    const legacyStatus = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "inProgress",
      error: null,
    });

    expect(completedWithError.success).toBe(false);
    expect(failedWithoutError.success).toBe(false);
    expect(missingDetail.success).toBe(false);
    expect(legacyStatus.success).toBe(false);
  });

  it("parses canonical sub_agent detail payload", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "tool_call",
      callId: "call_sub_agent_1",
      name: "Task",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        log: "[Read] README.md\n[Bash] ls",
      },
    });

    expect(parsed.type).toBe("tool_call");
    if (parsed.type === "tool_call") {
      expect(parsed.detail.type).toBe("sub_agent");
      if (parsed.detail.type === "sub_agent") {
        expect(parsed.detail.subAgentType).toBe("Explore");
      }
    }
  });

  it("parses sub_agent detail without structured actions", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "tool_call",
      callId: "call_sub_agent_legacy",
      name: "Task",
      status: "running",
      error: null,
      detail: {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repository structure",
        log: "[Read] README.md",
      },
    });

    expect(parsed.type).toBe("tool_call");
    if (parsed.type === "tool_call") {
      expect(parsed.detail.type).toBe("sub_agent");
      if (parsed.detail.type === "sub_agent") {
        expect(parsed.detail.log).toBe("[Read] README.md");
      }
    }
  });

  it("parses plain_text detail with icon and rejects unknown icon names", () => {
    const parsed = AgentTimelineItemPayloadSchema.parse({
      type: "tool_call",
      callId: "call_plain_text_1",
      name: "task_notification",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "Background task completed",
        icon: "wrench",
      },
    });

    expect(parsed.type).toBe("tool_call");
    if (parsed.type === "tool_call") {
      expect(parsed.detail.type).toBe("plain_text");
      if (parsed.detail.type === "plain_text") {
        expect(parsed.detail.icon).toBe("wrench");
      }
    }

    const invalid = AgentTimelineItemPayloadSchema.safeParse({
      type: "tool_call",
      callId: "call_plain_text_invalid",
      name: "task_notification",
      status: "completed",
      error: null,
      detail: {
        type: "plain_text",
        label: "Background task completed",
        icon: "laser",
      },
    });

    expect(invalid.success).toBe(false);
  });

  it("exports ToolCallTimelineItemPayloadSchema with parity to AgentTimelineItemPayloadSchema", () => {
    const valid = {
      ...canonicalBase(),
      status: "completed" as const,
      error: null,
      extraTopLevel: "strip-me",
    };
    const nonToolCall = {
      type: "assistant_message",
      text: "not a tool call",
    };
    const malformedSearch = {
      type: "tool_call",
      callId: "call_search_bad",
      name: "search",
      status: "completed",
      error: null,
      detail: {
        type: "search",
        query: "foo",
        filePaths: "not-an-array",
      },
    };

    expect(ToolCallTimelineItemPayloadSchema.parse(valid)).toEqual(
      AgentTimelineItemPayloadSchema.parse(valid),
    );
    expect(ToolCallTimelineItemPayloadSchema.safeParse(nonToolCall).success).toBe(false);
    expect(ToolCallTimelineItemPayloadSchema.safeParse(malformedSearch).success).toBe(false);
  });
});

describe("MCP tool identity on the wire", () => {
  const mcp = { server: "test_mcp", tool: "echo_ping" };

  it("keeps it on tool calls and permission requests", () => {
    const item = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      mcp,
      status: "completed",
      error: null,
    });
    const request = AgentPermissionRequestPayloadSchema.parse({
      id: "permission-1",
      provider: "claude",
      name: "mcp__test_mcp__echo_ping",
      kind: "tool",
      mcp,
    });

    expect(item).toMatchObject({ mcp });
    expect(request).toMatchObject({ mcp });
  });
});

describe("tool_call images on the wire", () => {
  it("parses tool_call items with images across statuses and optional fields", () => {
    const images = [
      { source: "/workspace/screenshot.png", mimeType: "image/png", alt: "Homepage" },
      { source: "https://example.com/chart.webp" },
    ];

    for (const variant of [
      { status: "running" as const, error: null },
      { status: "completed" as const, error: null },
      { status: "failed" as const, error: { message: "failed after capture" } },
      { status: "canceled" as const, error: null },
    ]) {
      const parsed = AgentTimelineItemPayloadSchema.parse({
        ...canonicalBase(),
        ...variant,
        images,
      });
      expect(parsed.type).toBe("tool_call");
      if (parsed.type === "tool_call") {
        expect(parsed.images).toEqual(images);
      }
    }
  });

  it("omits images cleanly for older daemons and strips unknown keys inside image entries", () => {
    const withoutImages = ToolCallTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "completed",
      error: null,
    });
    expect(withoutImages.images).toBeUndefined();

    const withExtraImageKey = ToolCallImageSchema.parse({
      source: "/workspace/shot.png",
      mimeType: "image/png",
      futureField: 123,
    });
    expect(withExtraImageKey).toEqual({
      source: "/workspace/shot.png",
      mimeType: "image/png",
    });
  });

  it("rejects malformed tool_call images entries", () => {
    expect(
      ToolCallTimelineItemPayloadSchema.safeParse({
        ...canonicalBase(),
        status: "completed",
        error: null,
        images: [{ mimeType: "image/png" }],
      }).success,
    ).toBe(false);

    expect(
      ToolCallTimelineItemPayloadSchema.safeParse({
        ...canonicalBase(),
        status: "completed",
        error: null,
        images: "not-an-array",
      }).success,
    ).toBe(false);
  });

  it("validates tool_call images through the zod-aot outbound WebSocket validator", () => {
    const message = {
      type: "session" as const,
      message: {
        type: "agent_stream" as const,
        payload: {
          agentId: "agent-1",
          timestamp: "2027-01-02T08:00:00.000Z",
          event: {
            type: "timeline" as const,
            provider: "claude",
            item: {
              ...canonicalBase(),
              status: "completed" as const,
              error: null,
              images: [
                {
                  source: "/home/user/.paseo/paseo-attachments/deadbeef.png",
                  mimeType: "image/png",
                  alt: "Browser capture",
                },
              ],
            },
          },
        },
      },
    };

    const result = validateWSOutboundMessage(message);
    expect(result.success).toBe(true);
    if (
      result.success &&
      result.data.type === "session" &&
      result.data.message.type === "agent_stream" &&
      result.data.message.payload.event.type === "timeline" &&
      result.data.message.payload.event.item.type === "tool_call"
    ) {
      expect(result.data.message.payload.event.item.images).toEqual([
        {
          source: "/home/user/.paseo/paseo-attachments/deadbeef.png",
          mimeType: "image/png",
          alt: "Browser capture",
        },
      ]);
    }
  });
});
