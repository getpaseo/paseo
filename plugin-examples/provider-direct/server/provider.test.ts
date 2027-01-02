import { inflateSync } from "node:zlib";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import { createDirectExampleProvider } from "./provider.js";

function hasCompletedTurn(events: readonly ProviderEvent[]): boolean {
  return events.some((event) => event.type === "session.turn" && event.state === "completed");
}

function hasFailedTurn(events: readonly ProviderEvent[]): boolean {
  return events.some((event) => event.type === "session.turn" && event.state === "failed");
}

describe("direct provider example", () => {
  it("fails steering when no turn is active without creating a turn", async () => {
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: ["prompt.command", "prompt.message", "prompt.steer"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "session-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });
    const turnEventsBefore = events.filter((event) => event.type === "session.turn").length;

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "command", name: "reset", arguments: "" },
      },
    });

    expect(events).toContainEqual({
      type: "session.prompt_result",
      sessionId: "session-1",
      clientMessageId: "steer-1",
      result: { type: "failed", error: { message: "There is no active turn to steer" } },
    });
    expect(events.filter((event) => event.type === "session.turn")).toHaveLength(turnEventsBefore);
    expect(events).not.toContainEqual(expect.objectContaining({ type: "session.notice" }));
    await connection.close();
  });

  it("demonstrates option controls, commands, persistence, and provider-rendered timeline items", async () => {
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "session.configure",
        "session.metrics",
        "session.persistence",
        "session.subsession",
        "timeline.plugin",
      ],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-complete",
      sessionId: "session-complete",
      config: {
        cwd: "/repo",
        env: { EXAMPLE: "1" },
        systemPrompt: "Be useful",
        mcpServers: {},
        model: "example-1",
        mode: "build",
        settings: {},
        providerOptions: { concise: true, voice: "calm", privateValue: 1 },
        persist: true,
      },
      history: "skip",
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.config",
        config: expect.objectContaining({
          controls: [
            expect.objectContaining({ key: "concise", icon: "Zap" }),
            expect.objectContaining({ key: "voice", icon: "Mic", defaultValue: "calm" }),
          ],
          providerOptions: { concise: true, voice: "calm" },
        }),
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "session.commands" }));

    await connection.send({
      type: "session.configure",
      requestId: "configure-complete",
      sessionId: "session-complete",
      changes: { providerOptions: { voice: "direct", concise: null } },
    });
    expect(events.findLast((event) => event.type === "session.config")).toMatchObject({
      config: { providerOptions: { voice: "direct" } },
    });
    await connection.send({
      type: "session.configure",
      requestId: "configure-refused",
      sessionId: "session-complete",
      changes: { model: "other-model", providerOptions: { voice: "loud" } },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "configure-refused" }),
    );
    // A refused request changes nothing, the model it named included.
    await connection.send({
      type: "session.configure",
      requestId: "configure-after-refused",
      sessionId: "session-complete",
      changes: {},
    });
    expect(events.findLast((event) => event.type === "session.config")).not.toMatchObject({
      config: { model: "other-model" },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "session-complete",
      prompt: {
        clientMessageId: "command-1",
        delivery: "auto",
        input: { type: "command", name: "reset", arguments: "" },
      },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "session-complete",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "command-1",
        result: { type: "completed" },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({ type: "user_message", clientMessageId: "message-1" }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        sessionId: "session-complete",
        item: expect.objectContaining({ type: "plugin", kind: "provider-result" }),
      }),
    );
    const child = events.find(
      (event): event is Extract<ProviderEvent, { type: "session.opened" }> =>
        event.type === "session.opened" && event.parentSessionId === "session-complete",
    );
    expect(child?.sessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        sessionId: child?.sessionId,
        item: expect.objectContaining({ type: "plugin", kind: "provider-result" }),
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "session.persistence" }));
    expect(events).toContainEqual({
      type: "session.turn",
      sessionId: "session-complete",
      turnId: "turn-1",
      state: "completed",
      metrics: [
        { label: "Model", value: "example-1" },
        { label: "Reply", value: "11 characters" },
      ],
    });
    expect(events).toContainEqual({
      type: "session.metrics",
      sessionId: "session-complete",
      metrics: [{ label: "Turns", value: "1" }],
    });
    await connection.close();
  });

  it("keeps session metrics from a Paseo that does not offer them", async () => {
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-older",
      sessionId: "session-older",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });

    await connection.send({
      type: "session.prompt",
      sessionId: "session-older",
      prompt: {
        clientMessageId: "message-older",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.turn", state: "completed" }),
    );
    expect(events.filter((event) => event.type === "session.metrics")).toEqual([]);
    await connection.close();
  });

  it("saves valid PNG bytes through request.attachments and attaches them to a tool_call", async () => {
    const savedCalls: Array<{ data: Uint8Array; mimeType: string }> = [];
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      attachments: {
        async saveImage(input) {
          savedCalls.push({ data: new Uint8Array(input.data), mimeType: input.mimeType });
          return { path: "/tmp/paseo-attachments/example.png", mimeType: input.mimeType };
        },
      },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-preview",
      sessionId: "session-preview",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });

    await connection.send({
      type: "session.prompt",
      sessionId: "session-preview",
      prompt: {
        clientMessageId: "cmd-preview",
        delivery: "auto",
        input: { type: "command", name: "preview", arguments: "" },
      },
    });
    await expect.poll(() => hasCompletedTurn(events), { timeout: 10_000 }).toBe(true);

    expect(savedCalls).toHaveLength(1);
    const savedPng = Buffer.from(savedCalls[0]!.data);
    expect(savedCalls[0]!.mimeType).toBe("image/png");
    expect([...savedPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(savedPng.subarray(12, 16).toString("ascii")).toBe("IHDR");
    const idatLength = savedPng.readUInt32BE(33);
    expect(savedPng.subarray(37, 41).toString("ascii")).toBe("IDAT");
    expect([...inflateSync(savedPng.subarray(41, 41 + idatLength))]).toEqual([0, 0, 0, 0, 0]);
    const iendOffset = 41 + idatLength + 4;
    expect(savedPng.subarray(iendOffset + 4, iendOffset + 8).toString("ascii")).toBe("IEND");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        sessionId: "session-preview",
        item: expect.objectContaining({
          type: "tool_call",
          name: "capture_preview",
          status: "completed",
          images: [
            {
              source: "/tmp/paseo-attachments/example.png",
              mimeType: "image/png",
              alt: "Example preview",
            },
          ],
        }),
      }),
    );
    await connection.close();
  });

  it("finishes the preview turn as failed when request.attachments.saveImage rejects", async () => {
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.command"],
      attachments: {
        async saveImage() {
          throw new Error("storage unavailable");
        },
      },
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-preview-fail",
      sessionId: "session-preview-fail",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip",
    });

    await connection.send({
      type: "session.prompt",
      sessionId: "session-preview-fail",
      prompt: {
        clientMessageId: "cmd-preview-fail",
        delivery: "auto",
        input: { type: "command", name: "preview", arguments: "" },
      },
    });
    await expect.poll(() => hasFailedTurn(events), { timeout: 10_000 }).toBe(true);

    expect(events).toContainEqual({
      type: "session.turn",
      sessionId: "session-preview-fail",
      turnId: "turn-1",
      state: "failed",
      error: { message: "storage unavailable" },
    });
    await connection.close();
  });

  it("rejects calls after the example connection closes", async () => {
    const connection = await createDirectExampleProvider().connect({
      versions: [1],
      capabilities: ["prompt.message"],
    });

    await connection.close();

    await expect(
      connection.send({ type: "catalog", requestId: "catalog-after-close" }),
    ).rejects.toThrow("Provider connection is closed");
    await expect(
      connection.send({
        type: "session.open",
        requestId: "open-after-close",
        sessionId: "closed-session",
        config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: false },
        history: "skip",
      }),
    ).rejects.toThrow("Provider connection is closed");
  });
});
