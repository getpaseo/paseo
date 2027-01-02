import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "../acp.js";
import type { PluginAttachments, SavePluginImageInput } from "../attachments.js";
import type { ProviderEvent } from "../provider.js";

function createInMemoryAcpConnector(
  onPrompt: (peer: {
    notify: (update: Record<string, unknown>) => void;
  }) => Promise<{ stopReason: string }> | { stopReason: string },
) {
  return () => {
    let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
    const readable = new ReadableStream<AcpStreamMessage>({
      start(next) {
        controller = next;
      },
    });
    const send = (message: AcpStreamMessage) => {
      controller.enqueue(message);
    };
    const notify = (update: Record<string, unknown>) => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "native-1", update },
      });
    };
    const writable = new WritableStream<AcpStreamMessage>({
      write(message) {
        if (!("method" in message) || !("id" in message) || message.id === null) return;
        if (message.method === "initialize") {
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: { protocolVersion: 1 },
          });
          return;
        }
        if (message.method === "session/new") {
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: { sessionId: "native-1" },
          });
          return;
        }
        if (message.method === "session/prompt") {
          const requestId = message.id;
          void Promise.resolve(onPrompt({ notify })).then((result) => {
            send({ jsonrpc: "2.0", id: requestId, result });
            return undefined;
          });
        }
      },
    });
    return { readable, writable };
  };
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_BASE64 = Buffer.from(PNG_BYTES).toString("base64");
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x01, 0x02, 0x03, 0x04]);
const WEBP_BASE64 = Buffer.from(WEBP_BYTES).toString("base64");

async function runSinglePrompt(options: {
  attachments?: PluginAttachments;
  onPrompt: Parameters<typeof createInMemoryAcpConnector>[0];
}): Promise<ProviderEvent[]> {
  const provider = runAcpProvider({
    id: "acp-image-test",
    label: "ACP Image Test",
    connector: createInMemoryAcpConnector(options.onPrompt),
  });
  const connection = await provider.connect({
    versions: [1],
    capabilities: ["prompt.message"],
    attachments: options.attachments,
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "sess-1",
      config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);

    await connection.send({
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "capture" }] },
      },
    });
    await expect
      .poll(() =>
        events.some((event) => event.type === "session.turn" && event.state === "completed"),
      )
      .toBe(true);
    return events;
  } finally {
    await connection.close();
  }
}

describe("ACP tool call image extraction", () => {
  it("extracts ContentBlock::Image and raster BlobResourceContents, skips SVG, and preserves FIFO order", async () => {
    const savedInputs: SavePluginImageInput[] = [];
    let releaseFirstSave!: () => void;
    const firstSaveGate = new Promise<void>((resolve) => {
      releaseFirstSave = resolve;
    });
    let saveCount = 0;

    const attachments: PluginAttachments = {
      async saveImage(input) {
        savedInputs.push({ data: new Uint8Array(input.data), mimeType: input.mimeType });
        saveCount += 1;
        if (saveCount === 1) {
          await firstSaveGate;
        }
        return {
          path: `/tmp/paseo-attachments/img-${saveCount}.${input.mimeType === "image/webp" ? "webp" : "png"}`,
          mimeType: input.mimeType,
        };
      },
    };

    const events = await runSinglePrompt({
      attachments,
      onPrompt: ({ notify }) => {
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Screenshot",
          kind: "execute",
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "image", data: PNG_BASE64, mimeType: "image/png" },
            },
            {
              type: "content",
              content: {
                type: "resource",
                resource: {
                  uri: "file:///tmp/frame.webp",
                  blob: WEBP_BASE64,
                },
              },
            },
            {
              type: "content",
              content: {
                type: "image",
                data: Buffer.from("<svg/>").toString("base64"),
                mimeType: "image/svg+xml",
              },
            },
            {
              type: "content",
              content: {
                type: "resource",
                resource: {
                  uri: "file:///tmp/logo.svg",
                  blob: Buffer.from("<svg/>").toString("base64"),
                  mimeType: "image/svg+xml",
                },
              },
            },
          ],
        });
        notify({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Captured both images." },
        });
        // Release the async save after subsequent updates are already queued on notificationLane.
        queueMicrotask(releaseFirstSave);
        return { stopReason: "end_turn" };
      },
    });

    expect(savedInputs).toHaveLength(2);
    expect(Array.from(savedInputs[0]!.data)).toEqual(Array.from(PNG_BYTES));
    expect(savedInputs[0]!.mimeType).toBe("image/png");
    expect(Array.from(savedInputs[1]!.data)).toEqual(Array.from(WEBP_BYTES));
    expect(savedInputs[1]!.mimeType).toBe("image/webp");

    const timelineEvents = events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item",
    );
    const toolIndex = timelineEvents.findIndex(
      (event) => event.item.type === "tool_call" && event.item.callId === "call-1",
    );
    const assistantIndex = timelineEvents.findIndex(
      (event) => event.item.type === "assistant_message",
    );
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(assistantIndex).toBeGreaterThan(toolIndex);
    expect(timelineEvents[toolIndex]?.item).toMatchObject({
      type: "tool_call",
      callId: "call-1",
      status: "completed",
      images: [
        { source: "/tmp/paseo-attachments/img-1.png", mimeType: "image/png" },
        { source: "/tmp/paseo-attachments/img-2.webp", mimeType: "image/webp" },
      ],
    });
  });

  it("deduplicates unchanged image updates without re-saving or re-emitting duplicate rows", async () => {
    const saveImage = vi.fn(async (input: SavePluginImageInput) => ({
      path: "/tmp/paseo-attachments/dedup.png",
      mimeType: input.mimeType,
    }));

    const events = await runSinglePrompt({
      attachments: { saveImage },
      onPrompt: ({ notify }) => {
        const imageContent = [
          {
            type: "content",
            content: { type: "image", data: PNG_BASE64, mimeType: "image/png" },
          },
        ];
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "call-dedup",
          title: "Capture",
          status: "in_progress",
          content: imageContent,
        });
        // Identical unchanged update: must neither re-save nor re-emit.
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-dedup",
          status: "in_progress",
          content: imageContent,
        });
        // Status change with unchanged content: must reuse saved image without re-saving.
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-dedup",
          status: "completed",
          content: imageContent,
        });
        // Repeated identical completed update: must neither re-save nor re-emit.
        notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "call-dedup",
          status: "completed",
        });
        return { stopReason: "end_turn" };
      },
    });

    expect(saveImage).toHaveBeenCalledTimes(1);
    const toolRows = events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.callId === "call-dedup",
    );
    expect(toolRows).toHaveLength(2);
    expect(toolRows[0]?.item).toMatchObject({
      status: "running",
      images: [{ source: "/tmp/paseo-attachments/dedup.png", mimeType: "image/png" }],
    });
    expect(toolRows[1]?.item).toMatchObject({
      status: "completed",
      images: [{ source: "/tmp/paseo-attachments/dedup.png", mimeType: "image/png" }],
    });
  });

  it("recovers cleanly when saveImage fails without failing the tool call or dropping sibling images", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let calls = 0;
    const attachments: PluginAttachments = {
      async saveImage(input) {
        calls += 1;
        if (calls === 1) {
          throw new Error("disk full");
        }
        return { path: "/tmp/paseo-attachments/second.webp", mimeType: input.mimeType };
      },
    };

    try {
      const events = await runSinglePrompt({
        attachments,
        onPrompt: ({ notify }) => {
          notify({
            sessionUpdate: "tool_call",
            toolCallId: "call-recover",
            title: "Capture",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "image", data: PNG_BASE64, mimeType: "image/png" },
              },
              {
                type: "content",
                content: { type: "image", data: WEBP_BASE64, mimeType: "image/webp" },
              },
            ],
          });
          return { stopReason: "end_turn" };
        },
      });

      const toolRow = events.find(
        (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          event.item.callId === "call-recover",
      );
      expect(toolRow?.item).toMatchObject({
        type: "tool_call",
        callId: "call-recover",
        status: "completed",
        error: null,
        images: [{ source: "/tmp/paseo-attachments/second.webp", mimeType: "image/webp" }],
      });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    } finally {
      errorSpy.mockRestore();
    }
  });
});
