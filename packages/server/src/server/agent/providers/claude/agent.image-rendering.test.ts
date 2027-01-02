import { existsSync, readFileSync, rmSync } from "node:fs";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";

import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallTimelineItem,
} from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";

isolatePaseoHome();

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1r0AAAAASUVORK5CYII=";
const SECOND_PNG_BYTES = Buffer.from("claude-second-mcp-screenshot");
const SECOND_PNG_BASE64 = SECOND_PNG_BYTES.toString("base64");
const MATERIALIZED_PNG_PATH_PATTERN =
  /paseo-attachments(?:-[^\\/]+)?[\\/](?:[^\\/]+[\\/])?[0-9a-f]{64}\.png$/;

interface ClaudeImageTestSession {
  translateMessageToEvents(message: SDKMessage): Promise<AgentStreamEvent[]>;
  convertHistoryEntry(entry: unknown): Promise<AgentTimelineItem[]>;
}

async function createSession(logger = createTestLogger()): Promise<ClaudeImageTestSession> {
  const client = new ClaudeAgentClient({
    logger,
    resolveBinary: async () => "/test/claude/bin",
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  return session as unknown as ClaudeImageTestSession;
}

function readToolUseMessage(callId: string, filePath: string): SDKMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: callId,
          name: "Read",
          input: { file_path: filePath },
        },
      ],
    },
    uuid: `assistant-${callId}`,
    session_id: "session-1",
  } as unknown as SDKMessage;
}

function imageToolResultUserMessage(
  options: {
    callId?: string;
    toolName?: string;
    isError?: boolean;
    content?: unknown[];
  } = {},
): SDKMessage {
  return {
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: options.callId ?? "toolu_read_png",
          tool_name: options.toolName ?? "Read",
          ...(options.isError ? { is_error: true } : {}),
          content: options.content ?? [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: ONE_BY_ONE_PNG_BASE64,
              },
            },
          ],
        },
      ],
    },
    uuid: "user-image-result-1",
    session_id: "session-1",
  } as unknown as SDKMessage;
}

function timelineItemsOf(events: AgentStreamEvent[]): AgentTimelineItem[] {
  return events
    .filter(
      (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
        event.type === "timeline",
    )
    .map((event) => event.item);
}

function toolCallsOf(items: AgentTimelineItem[]): ToolCallTimelineItem[] {
  return items.filter((item): item is ToolCallTimelineItem => item.type === "tool_call");
}

function assistantMessagesOf(items: AgentTimelineItem[]): AgentTimelineItem[] {
  return items.filter((item) => item.type === "assistant_message");
}

describe("Claude tool_result tool_call.images", () => {
  test("attaches materialized image on live Read tool_call with no [image] placeholder and no standalone assistant_message", async () => {
    const session = await createSession();
    await session.translateMessageToEvents(
      readToolUseMessage("toolu_read_png", "/workspace/shot.png"),
    );

    const events = await session.translateMessageToEvents(imageToolResultUserMessage());
    const items = timelineItemsOf(events);
    expect(assistantMessagesOf(items)).toEqual([]);

    const [toolCall] = toolCallsOf(items);
    expect(toolCall).toMatchObject({
      type: "tool_call",
      callId: "toolu_read_png",
      name: "Read",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "/workspace/shot.png" },
      images: [
        { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
      ],
    });
    expect(toolCall?.detail.type === "read" ? toolCall.detail.content : undefined).toBeUndefined();

    const source = toolCall!.images![0]!.source;
    try {
      expect(existsSync(source)).toBe(true);
      expect(JSON.stringify(events)).not.toContain(ONE_BY_ONE_PNG_BASE64);
      expect(JSON.stringify(events)).not.toContain("[image]");
    } finally {
      rmSync(source, { force: true });
    }
  });

  test("attaches materialized images through JSONL history replay with zero standalone assistant_message", async () => {
    const session = await createSession();
    await session.convertHistoryEntry({
      type: "assistant",
      uuid: "assistant-read-history",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_history_png",
            name: "Read",
            input: { file_path: "/workspace/history.png" },
          },
        ],
      },
    });

    const items = await session.convertHistoryEntry({
      type: "user",
      uuid: "user-image-result-1",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_history_png",
            tool_name: "Read",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: ONE_BY_ONE_PNG_BASE64,
                },
              },
            ],
          },
        ],
      },
    });

    expect(assistantMessagesOf(items)).toEqual([]);
    const [toolCall] = toolCallsOf(items);
    expect(toolCall).toMatchObject({
      type: "tool_call",
      callId: "toolu_history_png",
      name: "Read",
      status: "completed",
      detail: { type: "read", filePath: "/workspace/history.png" },
      images: [
        { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
      ],
    });
    const source = toolCall!.images![0]!.source;
    try {
      expect(existsSync(source)).toBe(true);
      expect(JSON.stringify(items)).not.toContain(ONE_BY_ONE_PNG_BASE64);
      expect(JSON.stringify(items)).not.toContain("[image]");
    } finally {
      rmSync(source, { force: true });
    }
  });

  test("attaches multi-image MCP tool results onto tool_call.images while preserving real text and omitting [image]", async () => {
    const session = await createSession();
    await session.translateMessageToEvents({
      type: "assistant",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_mcp_shot",
            name: "mcp__paseo__browser_screenshot",
            input: { browserId: "b-1" },
          },
        ],
      },
      uuid: "assistant-mcp-1",
      session_id: "session-1",
    } as unknown as SDKMessage);

    const events = await session.translateMessageToEvents(
      imageToolResultUserMessage({
        callId: "toolu_mcp_shot",
        toolName: "mcp__paseo__browser_screenshot",
        content: [
          { type: "text", text: "Captured browser screenshot (1x1)." },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: ONE_BY_ONE_PNG_BASE64 },
          },
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: SECOND_PNG_BASE64 },
          },
        ],
      }),
    );

    const items = timelineItemsOf(events);
    expect(assistantMessagesOf(items)).toEqual([]);
    const [toolCall] = toolCallsOf(items);
    expect(toolCall).toMatchObject({
      callId: "toolu_mcp_shot",
      mcp: { server: "paseo", tool: "browser_screenshot" },
      status: "completed",
      detail: {
        type: "unknown",
        input: { browserId: "b-1" },
        output: { output: "Captured browser screenshot (1x1)." },
      },
    });
    expect(toolCall?.images).toHaveLength(2);
    const sources = toolCall!.images!.map((image) => image.source);
    try {
      expect(existsSync(sources[0]!)).toBe(true);
      expect(readFileSync(sources[1]!).equals(SECOND_PNG_BYTES)).toBe(true);
      expect(JSON.stringify(events)).not.toContain(ONE_BY_ONE_PNG_BASE64);
      expect(JSON.stringify(events)).not.toContain(SECOND_PNG_BASE64);
      expect(JSON.stringify(events)).not.toContain("[image]");
    } finally {
      for (const source of sources) {
        rmSync(source, { force: true });
      }
    }
  });

  test("keeps base64 out of an errored tool_result and attaches image to the failed tool_call", async () => {
    const session = await createSession();

    const events = await session.translateMessageToEvents(
      imageToolResultUserMessage({ isError: true }),
    );
    const items = timelineItemsOf(events);
    expect(assistantMessagesOf(items)).toEqual([]);

    const [toolCall] = toolCallsOf(items);
    expect(toolCall?.status).toBe("failed");
    expect(toolCall?.images).toHaveLength(1);
    const source = toolCall!.images![0]!.source;
    try {
      expect(existsSync(source)).toBe(true);
      expect(JSON.stringify(events)).not.toContain(ONE_BY_ONE_PNG_BASE64);
      expect(JSON.stringify(events)).not.toContain("[image]");
    } finally {
      rmSync(source, { force: true });
    }
  });

  test("keeps .svg Read results as plain XML text with zero image attachment", async () => {
    const session = await createSession();
    await session.translateMessageToEvents(
      readToolUseMessage("toolu_read_svg", "/workspace/icon.svg"),
    );

    const events = await session.translateMessageToEvents(
      imageToolResultUserMessage({
        callId: "toolu_read_svg",
        toolName: "Read",
        content: [{ type: "text", text: "<svg><rect width='10' height='10'/></svg>" }],
      }),
    );

    const items = timelineItemsOf(events);
    expect(assistantMessagesOf(items)).toEqual([]);
    const [toolCall] = toolCallsOf(items);
    expect(toolCall).toMatchObject({
      callId: "toolu_read_svg",
      name: "Read",
      status: "completed",
      detail: {
        type: "read",
        filePath: "/workspace/icon.svg",
        content: "<svg><rect width='10' height='10'/></svg>",
      },
    });
    expect(toolCall?.images).toBeUndefined();
  });

  test("falls back to tool input file_path when inline image materialization fails", async () => {
    const session = await createSession();
    await session.translateMessageToEvents(
      readToolUseMessage("toolu_bad_png", "/workspace/fallback-shot.png"),
    );

    const events = await session.translateMessageToEvents(
      imageToolResultUserMessage({
        callId: "toolu_bad_png",
        toolName: "Read",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              // Non-base64 characters decode to 0 bytes, triggering real materialization failure.
              data: "!!!",
            },
          },
        ],
      }),
    );

    const items = timelineItemsOf(events);
    expect(assistantMessagesOf(items)).toEqual([]);
    const [toolCall] = toolCallsOf(items);
    expect(toolCall).toMatchObject({
      callId: "toolu_bad_png",
      name: "Read",
      status: "completed",
      detail: { type: "read", filePath: "/workspace/fallback-shot.png" },
      images: [{ source: "/workspace/fallback-shot.png", mimeType: "image/png" }],
    });
    expect(JSON.stringify(events)).not.toContain("[image]");
  });
});
