import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { isolatePaseoHome } from "../../../test-utils/isolated-paseo-home.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentStreamEvent, ToolCallTimelineItem } from "../agent-sdk-types.js";
import { ACPAgentSession } from "./acp-agent.js";
import { materializeToolCallImages } from "./provider-image-output.js";

isolatePaseoHome();

const ONE_BY_ONE_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X1r0AAAAASUVORK5CYII=",
  "base64",
);
const ONE_BY_ONE_PNG_BASE64 = ONE_BY_ONE_PNG_BYTES.toString("base64");
const SECOND_PNG_BYTES = Buffer.from("second-raster-image-payload");
const SECOND_PNG_BASE64 = SECOND_PNG_BYTES.toString("base64");
const MATERIALIZED_PNG_PATH_PATTERN =
  /paseo-attachments(?:-[^\\/]+)?[\\/](?:[^\\/]+[\\/])?[0-9a-f]{64}\.png$/;

function createInProcessSession(
  sessionId = "root-1",
  options: { materializeImages?: typeof materializeToolCallImages } = {},
): ACPAgentSession {
  const session = new ACPAgentSession(
    { provider: "generic-acp", cwd: process.cwd() },
    {
      provider: "generic-acp",
      logger: createTestLogger(),
      defaultCommand: ["unused"],
      defaultModes: [],
      waitForInitialCommands: false,
      materializeImages: options.materializeImages,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
    },
  );
  const internals = session as unknown as {
    sessionId: string;
    subagents: { open(id: string, cwd: string): void };
  };
  internals.sessionId = sessionId;
  internals.subagents.open(sessionId, process.cwd());
  return session;
}

function collectToolCalls(events: AgentStreamEvent[]): ToolCallTimelineItem[] {
  return events
    .filter(
      (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
        event.type === "timeline",
    )
    .map((event) => event.item)
    .filter((item): item is ToolCallTimelineItem => item.type === "tool_call");
}

function collectSubagentToolCalls(events: AgentStreamEvent[]): ToolCallTimelineItem[] {
  return events
    .filter(
      (event): event is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
        event.type === "provider_subagent" && event.event.type === "timeline",
    )
    .map((event) => (event.event as { type: "timeline"; item: { type: string } }).item)
    .filter((item): item is ToolCallTimelineItem => item.type === "tool_call");
}

describe("Built-in ACP tool_call.images", () => {
  test("extracts ContentBlock::Image and raster BlobResourceContents for root and subagent sessions without injecting [image]", async () => {
    const session = createInProcessSession("root-1");
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    // Root tool call with ContentBlock::Image + text
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "root-img-1",
        title: "browser_screenshot",
        kind: "other",
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: "Captured screenshot." } },
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
        ],
      },
    });

    // Root tool call with raster BlobResourceContents (MIME inferred from uri)
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "root-blob-1",
        title: "read_blob",
        kind: "other",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "resource",
              resource: {
                uri: "file:///workspace/diagram.png",
                blob: SECOND_PNG_BASE64,
              },
            },
          },
        ],
      },
    });

    // Register subagent and emit both Image and BlobResourceContents tool calls inside it
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-1",
        title: "Inspector",
        state: { state: "running" },
      } as never,
    });
    await session.sessionUpdate({
      sessionId: "child-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "child-img-1",
        title: "capture",
        kind: "other",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
          {
            type: "content",
            content: {
              type: "resource",
              resource: {
                uri: "file:///workspace/child.png",
                mimeType: "image/png",
                blob: SECOND_PNG_BASE64,
              },
            },
          },
        ],
      },
    });

    const rootToolCalls = collectToolCalls(events);
    expect(rootToolCalls).toHaveLength(2);

    const imgCall = rootToolCalls[0]!;
    expect(imgCall.detail).toEqual({
      type: "plain_text",
      label: "browser_screenshot",
      text: "Captured screenshot.",
      icon: "wrench",
    });
    expect(imgCall.images).toEqual([
      { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
    ]);
    expect(readFileSync(imgCall.images![0]!.source).equals(ONE_BY_ONE_PNG_BYTES)).toBe(true);

    const blobCall = rootToolCalls[1]!;
    expect(blobCall.detail).toEqual({ type: "unknown", input: null, output: null });
    expect(blobCall.images).toEqual([
      { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
    ]);
    expect(readFileSync(blobCall.images![0]!.source).equals(SECOND_PNG_BYTES)).toBe(true);

    const childToolCalls = collectSubagentToolCalls(events);
    expect(childToolCalls).toHaveLength(1);
    expect(childToolCalls[0]!.detail).toEqual({ type: "unknown", input: null, output: null });
    expect(childToolCalls[0]!.images).toHaveLength(2);
    expect(readFileSync(childToolCalls[0]!.images![0]!.source).equals(ONE_BY_ONE_PNG_BYTES)).toBe(
      true,
    );
    expect(readFileSync(childToolCalls[0]!.images![1]!.source).equals(SECOND_PNG_BYTES)).toBe(true);
  });

  test("strips mirrored image blocks from rawOutput fallback while preserving unrelated structured output", async () => {
    const session = createInProcessSession("root-1");
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "mirrored-raw-1",
        title: "browser_screenshot",
        kind: "other",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
        ],
        rawOutput: {
          content: [{ type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" }],
          structuredContent: { ok: true, width: 1, height: 1 },
        },
      },
    });

    const [call] = collectToolCalls(events);
    expect(call?.detail).toEqual({
      type: "unknown",
      input: null,
      output: { structuredContent: { ok: true, width: 1, height: 1 } },
    });
    expect(call?.images).toEqual([
      { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
    ]);
  });

  test("attributes a child permission request that arrives behind a pending root image update and child registration", async () => {
    let releaseFirstImage!: () => void;
    const firstImageGate = new Promise<void>((resolve) => {
      releaseFirstImage = resolve;
    });
    let materializeStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      materializeStarted = resolve;
    });
    const session = createInProcessSession("root-1", {
      materializeImages: async (rawImages, options) => {
        materializeStarted();
        await firstImageGate;
        return materializeToolCallImages(rawImages, options);
      },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const rootImageUpdate = session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "root-slow-img",
        title: "capture",
        kind: "other",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
        ],
      },
    });
    await startedPromise;

    const childRegisterUpdate = session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "subagent_update",
        sessionId: "child-queued",
        title: "Queued Scout",
        state: { state: "running" },
      } as never,
    });

    // Child asks for permission before the root image and queued registration finish.
    const permissionPromise = session.requestPermission({
      sessionId: "child-queued",
      toolCall: { toolCallId: "child-perm-call", title: "Run check", status: "pending" },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
    });

    releaseFirstImage();
    await Promise.all([rootImageUpdate, childRegisterUpdate]);

    const findPermissionEvent = () =>
      events.find(
        (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
          event.type === "permission_requested",
      );
    await vi.waitFor(() => {
      expect(findPermissionEvent()).toBeDefined();
    });
    const permissionEvent = findPermissionEvent()!;
    expect(permissionEvent.request).toMatchObject({
      title: "Queued Scout: Run check",
      description: "Queued Scout",
      metadata: expect.objectContaining({
        childSessionId: "child-queued",
        childTitle: "Queued Scout",
      }),
    });

    await session.respondToPermission(permissionEvent.request.id, { behavior: "allow" });
    await permissionPromise;
  });

  test("deduplicates unchanged content across tool_call_update frames without re-materializing and emits images: [] when cleared", async () => {
    let materializeCount = 0;
    const session = createInProcessSession("root-1", {
      materializeImages: async (rawImages, options) => {
        materializeCount += 1;
        return materializeToolCallImages(rawImages, options);
      },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    // Frame 1: initial image content materializes once
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "dedup-1",
        title: "screenshot",
        kind: "other",
        status: "in_progress",
        content: [
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
        ],
      },
    });
    const firstCall = collectToolCalls(events)[0]!;
    expect(materializeCount).toBe(1);

    // Frame 2: status-only update (content omitted) reuses cached ToolCallImage[] without saving
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "dedup-1",
        status: "completed",
      },
    });
    expect(materializeCount).toBe(1);

    // Frame 3: repeated update with identical content digest skips re-materialization
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "dedup-1",
        content: [
          {
            type: "content",
            content: { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          },
        ],
      },
    });
    expect(materializeCount).toBe(1);

    // Frame 4: updated content with different image bytes re-materializes once
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "dedup-1",
        content: [
          {
            type: "content",
            content: { type: "image", data: SECOND_PNG_BASE64, mimeType: "image/png" },
          },
        ],
      },
    });
    expect(materializeCount).toBe(2);

    // Frame 5: updated content removes the image -> emits explicit images: [] to clear
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "dedup-1",
        content: [{ type: "content", content: { type: "text", text: "Image cleared" } }],
      },
    });
    expect(materializeCount).toBe(2);

    const calls = collectToolCalls(events);
    expect(calls).toHaveLength(5);
    expect(calls[1]!.images).toEqual(firstCall.images);
    expect(calls[2]!.images).toEqual(firstCall.images);
    expect(calls[3]!.images).not.toEqual(firstCall.images);
    expect(calls[4]!.images).toEqual([]);
  });

  test("attaches path-only completed raster reads and strips Gemini synthetic 'Read image file: ...' status line, while keeping .svg as XML text", async () => {
    const session = createInProcessSession("root-1");
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    // In-progress raster read -> no image attached yet
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "gemini-read-png",
        title: "Read screenshot.png",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/screenshot.png" }],
      },
    });

    // Completed raster read with Gemini synthetic status text -> attaches path and strips status line
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "gemini-read-png",
        status: "completed",
        content: [
          {
            type: "content",
            content: { type: "text", text: "Read image file: screenshot.png" },
          },
        ],
      },
    });

    // Completed .svg read -> stays plain XML text with zero image attachment
    await session.sessionUpdate({
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "gemini-read-svg",
        title: "Read icon.svg",
        kind: "read",
        status: "completed",
        locations: [{ path: "/repo/icon.svg" }],
        content: [
          {
            type: "content",
            content: { type: "text", text: "<svg><circle r='4'/></svg>" },
          },
        ],
      },
    });

    const calls = collectToolCalls(events);
    expect(calls).toHaveLength(3);

    expect(calls[0]!.status).toBe("running");
    expect(calls[0]!.images).toBeUndefined();

    expect(calls[1]).toMatchObject({
      callId: "gemini-read-png",
      status: "completed",
      detail: {
        type: "read",
        filePath: "/repo/screenshot.png",
        content: undefined,
      },
      images: [{ source: "/repo/screenshot.png" }],
    });

    expect(calls[2]).toMatchObject({
      callId: "gemini-read-svg",
      status: "completed",
      detail: {
        type: "read",
        filePath: "/repo/icon.svg",
        content: "<svg><circle r='4'/></svg>",
      },
    });
    expect(calls[2]!.images).toBeUndefined();
  });

  test("preserves strict FIFO wire ordering across async image materialization before turn_completed and before finishing session/load replay", async () => {
    const dir = await createTempDir("paseo-acp-img-fifo-");
    const scriptPath = path.join(dir, "peer.mjs");
    // 2 MiB payload guarantees async hashing + staging file I/O while subsequent notifications
    // and the RPC response are already buffered on stdout.
    const largeBase64 = Buffer.alloc(2 * 1024 * 1024, 0x5a).toString("base64");
    await writeFile(
      scriptPath,
      `
import { createInterface } from "node:readline";
const largeBase64 = ${JSON.stringify(largeBase64)};
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    write({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "fifo-session" } });
    return;
  }
  if (msg.method === "session/prompt") {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fifo-session",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "fifo-live-img",
          title: "capture",
          kind: "other",
          status: "completed",
          content: [
            { type: "content", content: { type: "image", data: largeBase64, mimeType: "image/png" } },
          ],
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "fifo-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "After live image" },
        },
      },
    });
    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.method === "session/load") {
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "fifo-replay-img",
          title: "capture",
          kind: "other",
          status: "completed",
          content: [
            { type: "content", content: { type: "image", data: largeBase64, mimeType: "image/png" } },
          ],
        },
      },
    });
    write({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "After replayed image" },
        },
      },
    });
    write({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      "utf8",
    );

    const liveSession = new ACPAgentSession(
      { provider: "generic-acp", cwd: dir },
      {
        provider: "generic-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        waitForInitialCommands: false,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
      },
    );

    const resumedSession = new ACPAgentSession(
      { provider: "generic-acp", cwd: dir },
      {
        provider: "generic-acp",
        logger: createTestLogger(),
        defaultCommand: [process.execPath, scriptPath],
        defaultModes: [],
        waitForInitialCommands: false,
        handle: { provider: "generic-acp", sessionId: "fifo-session" },
        resumePurpose: "history",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
      },
    );

    try {
      // 1. Live turn FIFO ordering before turn_completed
      const liveEvents: AgentStreamEvent[] = [];
      liveSession.subscribe((event) => liveEvents.push(event));
      await liveSession.initializeNewSession();
      await liveSession.startTurn("capture");
      const hasTurnCompleted = () => liveEvents.some((event) => event.type === "turn_completed");
      await vi.waitFor(() => {
        expect(hasTurnCompleted()).toBe(true);
      });

      const toolIndex = liveEvents.findIndex(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "fifo-live-img",
      );
      const textIndex = liveEvents.findIndex(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "assistant_message" &&
          event.item.text === "After live image",
      );
      const completedIndex = liveEvents.findIndex((event) => event.type === "turn_completed");
      expect(toolIndex).toBeGreaterThanOrEqual(0);
      expect(textIndex).toBeGreaterThan(toolIndex);
      expect(completedIndex).toBeGreaterThan(textIndex);

      const liveToolEvent = liveEvents[toolIndex];
      if (liveToolEvent?.type !== "timeline" || liveToolEvent.item.type !== "tool_call") {
        throw new Error("Expected live tool_call event");
      }
      expect(liveToolEvent.item.images).toHaveLength(1);
      expect(existsSync(liveToolEvent.item.images![0]!.source)).toBe(true);

      // 2. History replay FIFO ordering before session/load finishes
      await resumedSession.initializeResumedSession();
      const historyEvents = await Array.fromAsync(resumedSession.streamHistory());
      const replayedItems = historyEvents
        .filter(
          (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
            event.type === "timeline",
        )
        .map((event) => event.item);
      expect(replayedItems).toHaveLength(2);
      expect(replayedItems[0]).toMatchObject({
        type: "tool_call",
        callId: "fifo-replay-img",
        status: "completed",
        images: [
          { source: expect.stringMatching(MATERIALIZED_PNG_PATH_PATTERN), mimeType: "image/png" },
        ],
      });
      expect(replayedItems[1]).toMatchObject({
        type: "assistant_message",
        text: "After replayed image",
      });
    } finally {
      await liveSession.close();
      await resumedSession.close();
      await removeTempDir(dir);
    }
  }, 15_000);
});
