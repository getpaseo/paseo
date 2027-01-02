import { readFileSync, readdirSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { PluginAgentClientRegistry } from "../agent/plugin-provider.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTempDir, createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";
import { createPluginWorker, type PluginWorkerChannel } from "./plugin-process.js";
import type { PluginProcessMessage, PluginProcessRequest } from "./plugin-process-protocol.js";
import { PluginRuntime } from "./runtime.js";
import { createTestSessionHost } from "./test-fixtures/test-session-host.js";

const originalPaseoHome = process.env.PASEO_HOME;
const tempDirs: string[] = [];

function hasCompletedTurn(events: readonly AgentStreamEvent[]): boolean {
  return events.some((event) => event.type === "turn_completed");
}

function hasReadyMessage(messages: readonly PluginProcessMessage[]): boolean {
  return messages.some((message) => message.type === "ready");
}

beforeEach(() => {
  const home = createTempDirSync("paseo-plugin-attachments-home-");
  tempDirs.push(home);
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (originalPaseoHome === undefined) {
    delete process.env.PASEO_HOME;
  } else {
    process.env.PASEO_HOME = originalPaseoHome;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => removeTempDir(dir)));
});

async function writeAttachmentsPlugin(pluginId: string): Promise<string> {
  const dir = await createTempDir(`paseo-${pluginId}-`);
  tempDirs.push(dir);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({
      id: pluginId,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(dir, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const saveRpc = defineRpc({
  name: "save",
  input: z.object({ bytes: z.array(z.number()), mimeType: z.string() }),
  output: z.object({ path: z.string(), mimeType: z.string() }),
});

export default function contribute(server: PluginServerContext) {
  server.handle(saveRpc, async (input) => {
    return await server.attachments.saveImage({
      data: new Uint8Array(input.bytes),
      mimeType: input.mimeType,
    });
  });

  server.registerProvider({
    id: "img-worker-provider",
    label: "Image Worker Provider",
    async connect(request) {
      const listeners = new Set<(event: ProviderEvent) => void>();
      const emit = (event: ProviderEvent) => {
        for (const listener of listeners) listener(event);
      };
      return {
        version: 1,
        capabilities: ["prompt.message"],
        async send(input) {
          if (input.type === "session.open") {
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities: ["prompt.message"],
              restoration: "core",
              cwd: input.config.cwd,
            });
            emit({
              type: "session.ready",
              requestId: input.requestId,
              sessionId: input.sessionId,
            });
            return;
          }
          if (input.type === "session.prompt") {
            const turnId = "turn-1";
            emit({
              type: "session.prompt_result",
              sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId,
              result: { type: "turn", turnId },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
            const saved = await request.attachments!.saveImage({
              data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]),
              mimeType: "image/png",
            });
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: {
                type: "tool_call",
                id: "tc-1",
                callId: "tc-1",
                name: "screenshot",
                status: "completed",
                error: null,
                detail: { type: "read", filePath: saved.path },
                images: [{ source: saved.path, mimeType: saved.mimeType, alt: "Worker shot" }],
              },
            });
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
            return;
          }
          if (input.type === "session.close") {
            emit({ type: "session.closed", sessionId: input.sessionId });
            emit({ type: "request.completed", requestId: input.requestId });
            return;
          }
        },
        onEvent(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close() {
          listeners.clear();
        },
      };
    },
  });

  return () => undefined;
}
`,
  );
  return dir;
}

describe("plugin binary attachments.saveImage IPC", () => {
  it("transfers Uint8Array bytes over forked worker IPC for RPC and providers, writes 0600 deduped files, and rejects SVG/empty", async () => {
    const version = resolveDaemonVersion(import.meta.url);
    const dataDir = await createTempDir("paseo-plugin-data-");
    tempDirs.push(dataDir);
    const logger = pino({ level: "silent" });
    const runtime = new PluginRuntime(logger, version, {
      sessionHost: createTestSessionHost(version),
      dataDirectory: dataDir,
    });
    const adapters = new PluginAgentClientRegistry(logger);

    try {
      const pluginDir = await writeAttachmentsPlugin("img-ipc-plugin");
      await runtime.startPlugin("img-ipc-plugin", pluginDir);

      // 1. Server RPC using server.attachments.saveImage over forked worker binary IPC.
      const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      const first = (await runtime.invoke("img-ipc-plugin", "save", {
        bytes,
        mimeType: "IMAGE/PNG",
      })) as { path: string; mimeType: string };
      expect(first.mimeType).toBe("image/png");
      expect(readFileSync(first.path).equals(Buffer.from(bytes))).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(first.path).mode & 0o777).toBe(0o600);
        expect(statSync(path.dirname(first.path)).mode & 0o777).toBe(0o700);
      }

      // Identical bytes deduplicate without writing a second file.
      const second = (await runtime.invoke("img-ipc-plugin", "save", {
        bytes,
        mimeType: "image/png",
      })) as { path: string; mimeType: string };
      expect(second).toEqual(first);
      expect(readdirSync(path.dirname(first.path))).toHaveLength(1);

      // SVG and empty payloads reject cleanly over IPC.
      await expect(
        runtime.invoke("img-ipc-plugin", "save", {
          bytes: [0x3c, 0x73, 0x76, 0x67, 0x2f, 0x3e],
          mimeType: "image/svg+xml",
        }),
      ).rejects.toThrow(/unsupported image mime type/i);
      await expect(
        runtime.invoke("img-ipc-plugin", "save", {
          bytes: [],
          mimeType: "image/png",
        }),
      ).rejects.toThrow(/empty/i);

      // 2. Worker-backed provider using request.attachments.saveImage and emitting tool_call.images.
      const [metadata] = runtime.getProviderRegistrations("img-ipc-plugin");
      expect(metadata).toBeDefined();
      adapters.replace([
        {
          id: metadata!.id,
          label: metadata!.label,
          connect: (request) => runtime.connectProvider("img-ipc-plugin", metadata!.id, request),
        },
      ]);
      const client = adapters.clients()[metadata!.id]!;
      const session = await client.createSession({ provider: metadata!.id, cwd: pluginDir });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      await session.startTurn("take shot", { clientMessageId: "worker-img-1" });
      await expect.poll(() => hasCompletedTurn(events), { timeout: 10_000 }).toBe(true);

      const toolEvent = events.find(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "tc-1",
      );
      expect(toolEvent).toBeDefined();
      if (toolEvent?.type === "timeline" && toolEvent.item.type === "tool_call") {
        expect(toolEvent.item.images).toEqual([
          {
            source: expect.stringContaining("paseo-attachments"),
            mimeType: "image/png",
            alt: "Worker shot",
          },
        ]);
        expect(
          readFileSync(toolEvent.item.images![0]!.source).equals(
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]),
          ),
        ).toBe(true);
      }
      await session.close();
    } finally {
      await adapters.shutdown();
      await runtime.stopAll();
    }
  }, 60_000);

  it("rejects in-flight attachment.save_image requests on worker stop() and rejects non-Uint8Array inputs", async () => {
    const sent: PluginProcessMessage[] = [];
    const handlers = new Set<(message: PluginProcessRequest) => void>();
    const deliverToWorker = (message: PluginProcessRequest) => {
      for (const handler of handlers) handler(message);
    };
    const channel: PluginWorkerChannel = {
      send(message, callback) {
        sent.push(message);
        callback?.();
        // Answer the worker's initial daemon hello so contribute() runs.
        if (message.type === "paseo_frame" && typeof message.data === "string") {
          const parsed = JSON.parse(message.data) as { type?: string };
          if (parsed.type === "hello") {
            queueMicrotask(() => {
              deliverToWorker({
                type: "paseo_frame",
                isBinary: false,
                data: JSON.stringify({
                  type: "session",
                  message: {
                    type: "status",
                    payload: {
                      status: "server_info",
                      serverId: "test-server",
                      hostname: "test-host",
                      version: resolveDaemonVersion(import.meta.url),
                      features: {},
                    },
                  },
                }),
              });
            });
          }
        }
      },
      onMessage(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      disconnect() {},
    };

    let attachmentsHandle:
      | Parameters<Parameters<typeof createPluginWorker>[0]["contribute"]>[0]["attachments"]
      | undefined;

    const worker = createPluginWorker({
      channel,
      contribute(server) {
        attachmentsHandle = server.attachments;
        return () => undefined;
      },
    });

    const dataDir = await createTempDir("paseo-worker-stop-");
    tempDirs.push(dataDir);
    deliverToWorker({
      type: "initialize",
      pluginId: "stop-test",
      bundle: "",
      appVersion: resolveDaemonVersion(import.meta.url),
      pluginDirectory: dataDir,
      dataDir,
      host: { id: "test-server", label: "test-host" },
    });

    await expect.poll(() => hasReadyMessage(sent), { timeout: 10_000 }).toBe(true);
    expect(attachmentsHandle).toBeDefined();

    // Non-Uint8Array input rejects before crossing IPC.
    await expect(
      attachmentsHandle!.saveImage({
        data: "not-bytes" as unknown as Uint8Array,
        mimeType: "image/png",
      }),
    ).rejects.toThrow(/Uint8Array/i);

    // Start an attachment save that receives no reply, then stop the worker.
    const pendingSave = attachmentsHandle!.saveImage({
      data: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    });
    const saveMessage = sent.find((message) => message.type === "attachment.save_image");
    expect(saveMessage).toBeDefined();
    if (saveMessage?.type === "attachment.save_image") {
      expect(saveMessage.data).toBeInstanceOf(Uint8Array);
      expect(Array.from(saveMessage.data)).toEqual([1, 2, 3]);
      expect(saveMessage.mimeType).toBe("image/png");
    }

    await worker.shutdown();
    await expect(pendingSave).rejects.toThrow("Plugin is stopping");
    await expect(
      attachmentsHandle!.saveImage({
        data: new Uint8Array([4, 5, 6]),
        mimeType: "image/png",
      }),
    ).rejects.toThrow("Plugin is stopping");
  });
});
