import { describe, expect, it } from "vitest";

import {
  AgentPermissionRequestPayloadSchema,
  AgentTimelineItemPayloadSchema,
  ToolCallTimelineItemPayloadSchema,
} from "./messages.js";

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

  it("parses tool_call items with and without optional images and ignores unknown image keys", () => {
    const withImages = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "completed",
      error: null,
      images: [
        { source: "/tmp/paseo-attachments/a.png", mimeType: "image/png", alt: "Screenshot" },
        { source: "https://example.com/chart.webp", extraField: "ignored" },
      ],
    });

    expect(withImages).toMatchObject({
      type: "tool_call",
      images: [
        { source: "/tmp/paseo-attachments/a.png", mimeType: "image/png", alt: "Screenshot" },
        { source: "https://example.com/chart.webp" },
      ],
    });

    const withoutImages = AgentTimelineItemPayloadSchema.parse({
      ...canonicalBase(),
      status: "completed",
      error: null,
    });
    expect(withoutImages.type).toBe("tool_call");
    if (withoutImages.type === "tool_call") {
      expect(withoutImages.images).toBeUndefined();
    }

    const malformedImage = AgentTimelineItemPayloadSchema.safeParse({
      ...canonicalBase(),
      status: "completed",
      error: null,
      images: [{ mimeType: "image/png" }],
    });
    expect(malformedImage.success).toBe(false);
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
