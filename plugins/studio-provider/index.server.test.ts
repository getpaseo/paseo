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
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { createStudioProvider, readStudioAgents } from "./server/provider.js";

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
    expect(agents.map((agent) => agent.id)).toEqual(["script-runner", "http-agent", "narrator"]);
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
