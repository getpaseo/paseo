import {
  PROVIDER_CAPABILITIES,
  ProviderEventSchema,
  ProviderInputSchema,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderRegistration,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import contribute from "./index.server.js";
import {
  buildStudioTaskPayload,
  parseHttpResponseBody,
  parseScriptOutput,
  writeHttpFiles,
} from "./server/adapters.js";
import { readBreezeblueCredentials } from "./server/adapters.js";
import { createStudioProvider, readStudioAgents } from "./server/provider.js";

const BRIEF_WAV = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
  0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x44, 0xac, 0x00, 0x00, 0x88, 0x58, 0x01, 0x00,
  0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61,
]);

const roots: string[] = [];
const servers: Server[] = [];
const connections: ProviderConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

class StudioHarness {
  readonly events: ProviderEvent[] = [];
  private cursor = 0;

  private constructor(
    readonly root: string,
    readonly connection: ProviderConnection,
  ) {
    connection.onEvent((event) => this.events.push(ProviderEventSchema.parse(event)));
  }

  static async create(root: string): Promise<StudioHarness> {
    const provider = createStudioProvider({ home: root, env: { PASEO_HOME: root } });
    return StudioHarness.connect(provider, root);
  }

  static async connect(provider: ProviderRegistration, root: string): Promise<StudioHarness> {
    const connection = await provider.connect({
      versions: [1],
      capabilities: PROVIDER_CAPABILITIES,
    });
    connections.push(connection);
    return new StudioHarness(root, connection);
  }

  async send(input: ProviderInput): Promise<void> {
    await this.connection.send(ProviderInputSchema.parse(input));
  }

  async open(
    config: Partial<ProviderSessionConfig> = {},
    sessionId = "studio-session",
  ): Promise<ProviderEvent> {
    await this.send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      config: {
        cwd: this.root,
        env: {},
        mcpServers: {},
        settings: {},
        persist: false,
        ...config,
      },
      history: "skip",
    });
    return this.next((event) => event.type === "session.ready" && event.sessionId === sessionId);
  }

  async prompt(
    text: string,
    sessionId = "studio-session",
    taskId = `task-${this.events.length}`,
  ): Promise<void> {
    await this.send({
      type: "session.prompt",
      sessionId,
      prompt: {
        clientMessageId: taskId,
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text }] },
      },
    });
    await this.next(
      (event) =>
        event.type === "session.prompt_result" &&
        event.clientMessageId === taskId &&
        event.result.type === "turn",
    );
  }

  async catalog(): Promise<Extract<ProviderEvent, { type: "catalog" }>["catalog"]> {
    const requestId = `catalog-${this.events.length}`;
    await this.send({ type: "catalog", requestId });
    const event = await this.next(
      (candidate) => candidate.type === "catalog" && candidate.requestId === requestId,
    );
    if (event.type !== "catalog") throw new Error("Expected catalog");
    return event.catalog;
  }

  async next(predicate: (event: ProviderEvent) => boolean): Promise<ProviderEvent> {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      for (let index = this.cursor; index < this.events.length; index += 1) {
        const event = this.events[index];
        if (event && predicate(event)) {
          this.cursor = index + 1;
          return event;
        }
      }
      await realDelay(5);
    }
    throw new Error(`Timed out waiting for event; received ${JSON.stringify(this.events)}`);
  }
}

async function writeScript(
  root: string,
  name: string,
  source: string,
): Promise<{ command: string; args: string[] }> {
  const script = join(root, name);
  await writeFile(script, source, "utf8");
  return { command: process.execPath, args: [script] };
}

async function trackServer(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  return address.port;
}

async function writeAgents(root: string, agents: unknown[]): Promise<void> {
  await writeFile(join(root, "studio-agents.json"), JSON.stringify({ agents }), "utf8");
}

describe("studio-provider registration", () => {
  test("registers an in-process provider without an external command", () => {
    let registered: ProviderRegistration | undefined;
    const context = {
      registerProvider(provider: ProviderRegistration) {
        registered = provider;
      },
    };
    contribute(context);
    expect(registered).toMatchObject({ id: "studio-provider", label: "Studio" });
    expect(registered?.command).toBeUndefined();
  });

  test("exposes the built-in lightweight models when no agents file exists", async () => {
    const root = await createRoot("studio-provider-test-");
    const harness = await StudioHarness.create(root);
    const catalog = await harness.catalog();
    expect(catalog.models.map((model) => model.id)).toEqual([
      "studio:script-runner",
      "studio:http-agent",
      "studio:breezeblue-tts",
    ]);
    expect(catalog.defaultModel).toBe("studio:script-runner");
  });

  test("adds custom studio agents without dropping the built-ins", async () => {
    const root = await createRoot("studio-provider-test-");
    await writeAgents(root, [
      {
        id: "narrator",
        label: "Narrator",
        description: "Writes copy",
        adapter: "http-agent",
        endpoint: "https://example.test/narrator",
      },
    ]);
    const agents = await readStudioAgents({ home: root, env: {} });
    expect(agents.map((agent) => agent.id)).toEqual([
      "script-runner",
      "http-agent",
      "breezeblue-tts",
      "narrator",
    ]);
  });

  test("rejects a malformed agents file", async () => {
    const root = await createRoot("studio-provider-test-");
    await writeAgents(root, [{ id: "" }]);
    await expect(readStudioAgents({ home: root, env: {} })).rejects.toThrow(
      "Invalid studio-agents.json",
    );
  });
});

describe("studio-provider script-runner", () => {
  test("passes task JSON via env and parses structured output", async () => {
    const root = await createRoot("studio-script-");
    const script = await writeScript(
      root,
      "answer.mjs",
      `const payload = JSON.parse(process.env.PASEO_STUDIO_TASK_JSON);
       process.stdout.write(JSON.stringify({
         status: "completed",
         summary: "Rendered " + payload.input.text,
         artifacts: ["assets/out.txt"],
       }));`,
    );
    const harness = await StudioHarness.create(root);
    await harness.open({
      providerOptions: { command: script.command, args: script.args },
    });
    await harness.prompt("hello");
    const completed = await harness.next(
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    expect(completed).toMatchObject({ state: "completed" });
    const assistant = harness.events.find(
      (event) => event.type === "timeline.item" && event.item.type === "assistant_message",
    );
    expect(assistant).toMatchObject({
      item: { type: "assistant_message", text: "Rendered hello" },
    });
  });

  test("several turns in one session each complete with a distinct turn id", async () => {
    const root = await createRoot("studio-script-");
    const script = await writeScript(root, "echo.mjs", `process.stdout.write("done");`);
    const harness = await StudioHarness.create(root);
    await harness.open({
      providerOptions: { command: script.command, args: script.args },
    });
    await harness.prompt("first");
    const first = await harness.next(
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    await harness.prompt("second");
    const second = await harness.next(
      (event) => event.type === "session.turn" && event.state === "completed",
    );
    if (first.type !== "session.turn" || second.type !== "session.turn") {
      throw new Error("Expected turn events");
    }
    expect(second.turnId).not.toBe(first.turnId);
  });

  test("reports a failed structured result as a failed turn", async () => {
    const root = await createRoot("studio-script-");
    const script = await writeScript(
      root,
      "fail.mjs",
      `process.stdout.write(JSON.stringify({ status: "failed", summary: "bad", error: "boom" }));`,
    );
    const harness = await StudioHarness.create(root);
    await harness.open({
      providerOptions: { command: script.command, args: script.args },
    });
    await harness.prompt("x");
    const failed = await harness.next(
      (event) => event.type === "session.turn" && event.state === "failed",
    );
    expect(failed).toMatchObject({ error: { message: "boom" } });
  });
});

describe("studio-provider http-agent", () => {
  test("posts the task, writes returned assets, and emits completion", async () => {
    const root = await createRoot("studio-http-");
    const received: unknown[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          status: "completed",
          text: "Spoken copy",
          files: [{ path: "assets/copy.txt", data: "hello copy" }],
        }),
      );
    });
    const port = await trackServer(server);
    await writeAgents(root, [
      {
        id: "tts",
        label: "TTS",
        description: "Turns copy into speech",
        adapter: "http-agent",
        endpoint: `http://127.0.0.1:${port}`,
      },
    ]);
    const harness = await StudioHarness.create(root);
    await harness.open({ model: "studio:tts" });
    await harness.prompt("Hello", "studio-session", "tts-task");
    await harness.next((event) => event.type === "session.turn" && event.state === "completed");
    expect(received[0]).toMatchObject({ taskId: "tts-task", input: { text: "Hello" } });
    await expect(readFile(join(root, "assets/copy.txt"), "utf8")).resolves.toBe("hello copy");
  });

  test("rejects files that escape the workspace", async () => {
    const root = await createRoot("studio-http-");
    await expect(writeHttpFiles(root, [{ path: "../escape.txt", data: "no" }])).rejects.toThrow(
      "unsafe file path",
    );
  });

  test("fails a turn when the endpoint reports failure", async () => {
    const root = await createRoot("studio-http-");
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ status: "failed", summary: "service unavailable" }));
    });
    const port = await trackServer(server);
    await writeAgents(root, [
      {
        id: "image",
        label: "Image",
        description: "Generates images",
        adapter: "http-agent",
        endpoint: `http://127.0.0.1:${port}`,
      },
    ]);
    const harness = await StudioHarness.create(root);
    await harness.open({ model: "studio:image" });
    await harness.prompt("draw");
    const failed = await harness.next(
      (event) => event.type === "session.turn" && event.state === "failed",
    );
    expect(failed).toMatchObject({ error: { message: "service unavailable" } });
  });
});

describe("studio-provider interrupts, config, and helpers", () => {
  test("aborts a running script turn on session.interrupt", async () => {
    const root = await createRoot("studio-interrupt-");
    const script = await writeScript(root, "slow.mjs", `setTimeout(() => {}, 60_000);`);
    const harness = await StudioHarness.create(root);
    await harness.open({
      providerOptions: { command: script.command, args: script.args, timeoutMs: 60_000 },
    });
    await harness.prompt("slow");
    await harness.next((event) => event.type === "session.turn" && event.state === "started");
    await harness.send({
      type: "session.interrupt",
      requestId: "interrupt",
      sessionId: "studio-session",
    });
    const canceled = await harness.next(
      (event) => event.type === "session.turn" && event.state === "canceled",
    );
    expect(canceled).toMatchObject({ state: "canceled" });
  });

  test("switches model on session.configure", async () => {
    const root = await createRoot("studio-configure-");
    await writeAgents(root, [
      {
        id: "copy",
        label: "Copy",
        description: "Writes marketing copy",
        adapter: "http-agent",
        endpoint: "https://example.test/copy",
      },
    ]);
    const harness = await StudioHarness.create(root);
    await harness.open();
    await harness.send({
      type: "session.configure",
      requestId: "configure",
      sessionId: "studio-session",
      changes: { model: "studio:copy" },
    });
    const configured = await harness.next(
      (event) =>
        event.type === "session.config" &&
        event.sessionId === "studio-session" &&
        event.config.model === "studio:copy",
    );
    if (configured.type !== "session.config") throw new Error("Expected config");
    expect(configured.config.models.map((model) => model.id)).toContain("studio:copy");
  });

  test("resolves a malformed or missing model id back to the default studio agent", async () => {
    const root = await createRoot("studio-default-");
    const harness = await StudioHarness.create(root);
    const ready = await harness.open({ model: "studio:does-not-exist" });
    expect(ready).toMatchObject({ type: "session.ready" });
    const config = harness.events.find(
      (event) => event.type === "session.config" && event.sessionId === "studio-session",
    );
    if (config?.type !== "session.config") throw new Error("Expected config");
    expect(config.config.model).toBe("studio:script-runner");
  });

  test("builds the task payload without undefined JSON values", () => {
    const payload = buildStudioTaskPayload({
      sessionId: "s",
      turnId: "t",
      taskId: "task",
      cwd: "/repo",
      input: { type: "command", name: "render", arguments: "{}" },
      options: {},
      env: {},
      signal: new AbortController().signal,
      emitStatus: vi.fn(),
    });
    expect(payload).toMatchObject({
      version: 1,
      sessionId: "s",
      turnId: "t",
      taskId: "task",
      cwd: "/repo",
      input: { type: "command", name: "render" },
      systemPrompt: null,
    });
    expect(JSON.stringify(payload)).not.toContain("undefined");
  });

  test("parses plain script stdout when no structured JSON is emitted", () => {
    expect(parseScriptOutput("plain summary\n", "")).toEqual({
      status: "completed",
      summary: "plain summary",
    });
    expect(() => parseScriptOutput("", "")).toThrow("no output");
  });

  test("rejects malformed HTTP JSON", () => {
    expect(() => parseHttpResponseBody({ status: "weird" })).toThrow("invalid JSON");
  });
});

describe("studio-provider breezeblue-tts", () => {
  test("reads daemon.breezeblue from config.json with the BREEZE_API_KEY override", async () => {
    const root = await createRoot("studio-breeze-config-");
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: {
          breezeblue: {
            apiKey: "saved-key",
            defaultVoiceId: "voice-1",
            baseUrl: "https://proxy.example",
          },
        },
      }),
    );
    await expect(readBreezeblueCredentials(root, {})).resolves.toEqual({
      apiKey: "saved-key",
      defaultVoiceId: "voice-1",
      baseUrl: "https://proxy.example",
    });
    await expect(
      readBreezeblueCredentials(root, { BREEZE_API_KEY: "env-key" }),
    ).resolves.toMatchObject({ apiKey: "env-key" });
    const empty = await createRoot("studio-breeze-empty-");
    await expect(readBreezeblueCredentials(empty, {})).resolves.toEqual({
      baseUrl: "https://api.breeze.blue",
    });
  });

  test("synthesizes the message to outPath inside cwd and returns audio and caption artifacts", async () => {
    const root = await createRoot("studio-breeze-");
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { breezeblue: { apiKey: "saved-key", defaultVoiceId: "voice-1" } },
      }),
    );
    const received: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      received.push({
        url: request.url ?? "",
        headers: request.headers as Record<string, string>,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          audio_base64: BRIEF_WAV.toString("base64"),
          content_type: "audio/wav",
          word_timestamps: [
            { index: 0, word: "Hello", start: 0, end: 0.4 },
            { index: 1, word: "world.", start: 0.4, end: 0.9 },
          ],
        }),
      );
    });
    const port = await trackServer(server);
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: {
          breezeblue: {
            apiKey: "saved-key",
            defaultVoiceId: "voice-1",
            baseUrl: `http://127.0.0.1:${port}`,
          },
        },
      }),
    );

    const provider = createStudioProvider({ home: root, env: { PASEO_HOME: root } });
    const harness = await StudioHarness.connect(provider, root);
    await harness.open({ model: "studio:breezeblue-tts" });
    await harness.prompt("Hello world.", "studio-session", "tts-task");
    const completed = await harness.next(
      (event) =>
        event.type === "session.turn" && (event.state === "completed" || event.state === "failed"),
    );
    expect(completed).toMatchObject({ state: "completed" });

    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe("/v1/text-to-speech/voice-1/with-timestamps?output_format=mp3");
    expect(received[0]?.headers["xi-api-key"]).toBe("saved-key");
    expect(received[0]?.body).toEqual({
      text: "Hello world.",
      model_id: "breeze-tts-2-multilingual",
    });

    const files = (await readdir(join(root, "audio"))).sort();
    expect(files).toHaveLength(3);
    const audioFile = files.find((name) => name.endsWith(".mp3"));
    expect(audioFile).toBeDefined();
    const base = join(root, "audio", (audioFile as string).slice(0, -".mp3".length));
    expect([...readFileSync(`${base}.mp3`)]).toEqual([...BRIEF_WAV]);
    const timestamps = JSON.parse(readFileSync(`${base}.timestamps.json`, "utf8"));
    expect(timestamps).toMatchObject({
      sr: 44_100,
      total: 0.9,
      sentences: [expect.objectContaining({ text: "Hello world.", start: 0, end: 0.9, ok: true })],
    });
    expect(JSON.parse(readFileSync(`${base}.timing.json`, "utf8"))).toEqual({
      total: 0.9,
      sentences: [{ text: "Hello world.", start: 0, end: 0.9 }],
    });
    expect(JSON.stringify(harness.events)).not.toContain("saved-key");
  });

  test("fails the turn with a settings pointer when no API key is configured", async () => {
    const root = await createRoot("studio-breeze-keyless-");
    const harness = await StudioHarness.create(root);
    await harness.open({ model: "studio:breezeblue-tts" });
    await harness.prompt("Hello world.");
    const failed = await harness.next(
      (event) => event.type === "session.turn" && event.state === "failed",
    );
    expect(failed).toMatchObject({
      error: { message: expect.stringContaining("Settings → Tools → Breezeblue TTS") },
    });
  });

  test("rejects an outPath that escapes the workspace", async () => {
    const root = await createRoot("studio-breeze-escape-");
    await writeFile(
      join(root, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { breezeblue: { apiKey: "key", defaultVoiceId: "v" } },
      }),
    );
    const harness = await StudioHarness.create(root);
    await harness.open({
      model: "studio:breezeblue-tts",
      providerOptions: { outPath: "../escape.mp3" },
    });
    await harness.prompt("Hello world.");
    const failed = await harness.next(
      (event) => event.type === "session.turn" && event.state === "failed",
    );
    expect(failed).toMatchObject({
      error: { message: expect.stringContaining("unsafe file path") },
    });
  });
});
