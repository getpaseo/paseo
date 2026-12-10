import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { spawnProcess } from "../../../utils/spawn.js";
import { withTimeout } from "../../../utils/promise-timeout.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import { CodexAppServerClient } from "./codex/app-server-transport.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../../test-utils/paseo-daemon.js";

// Runs the real `codex` binary against a local Responses endpoint standing in
// for a custom provider's OPENAI_BASE_URL, so no login is needed.

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

function finalAnswer(): string {
  return sse([
    { type: "response.created", response: { id: "resp-1" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: "msg-1",
        content: [{ type: "output_text", text: "done" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp-1",
        usage: {
          input_tokens: 0,
          input_tokens_details: null,
          output_tokens: 0,
          output_tokens_details: null,
          total_tokens: 0,
        },
      },
    },
  ]);
}

async function startResponsesEndpoint(): Promise<{
  baseUrl: string;
  server: Server;
  requestCount: () => number;
  lastRequest: () => unknown;
}> {
  let requests = 0;
  let lastRequest: unknown;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.statusCode = 404;
        res.end();
        return;
      }
      requests += 1;
      lastRequest = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader("content-type", "text/event-stream");
      res.end(finalAnswer());
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    server,
    requestCount: () => requests,
    lastRequest: () => lastRequest,
  };
}

async function closeServer(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

describe("Codex custom provider import list", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  test.each([
    { providerId: "my-codex", seedLegacy: false, seedBuiltin: false },
    { providerId: "ollama", seedLegacy: false, seedBuiltin: false },
    { providerId: "my-codex", seedLegacy: true, seedBuiltin: false },
    { providerId: "ollama", seedLegacy: false, seedBuiltin: true },
  ])(
    "lists and imports sessions for $providerId (legacy: $seedLegacy, native: $seedBuiltin)",
    async ({ providerId, seedLegacy, seedBuiltin }) => {
      const codexHome = mkdtempSync(path.join(os.tmpdir(), "codex-custom-import-home-"));
      const cwd = mkdtempSync(path.join(os.tmpdir(), "codex-custom-import-cwd-"));
      cleanups.push(() => rmSync(codexHome, { recursive: true, force: true }));
      cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
      const { baseUrl, server, requestCount } = await startResponsesEndpoint();
      cleanups.push(() => closeServer(server));

      const logger = createTestLogger();
      if (seedLegacy || seedBuiltin) {
        // Seed an old custom session or a native built-in session with real Codex.
        const environment = {
          ...process.env,
          CODEX_HOME: codexHome,
          CODEX_OSS_BASE_URL: baseUrl,
          OPENAI_API_KEY: "test-key",
        };
        const legacy = new CodexAppServerAgentSession(
          { provider: "codex", cwd, model: "mock-model" },
          null,
          logger,
          async () =>
            spawnProcess("codex", ["app-server"], { cwd, env: environment, stdio: "pipe" }),
          {
            environment,
            customCodexConfig: {
              model_provider: providerId,
              model_providers: seedBuiltin
                ? {}
                : {
                    [providerId]: {
                      name: "My Codex",
                      base_url: baseUrl,
                      wire_api: "responses",
                      env_key: "OPENAI_API_KEY",
                      requires_openai_auth: false,
                    },
                  },
            },
          },
        );
        try {
          await legacy.run("hello from the legacy provider");
        } finally {
          await legacy.close();
        }
      }
      const customCodex = new CodexAppServerAgentClient(
        logger,
        { env: { CODEX_HOME: codexHome, OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: "test-key" } },
        { customProvider: { id: providerId, label: "My Codex", extends: "codex" } },
      );
      const stockCodex = new CodexAppServerAgentClient(logger, { env: { CODEX_HOME: codexHome } });

      const session = await customCodex.createSession({
        provider: "codex",
        cwd,
        model: "mock-model",
      });
      try {
        await session.run("hello from the custom provider");
      } finally {
        await session.close();
      }

      const customSessions = await customCodex.listImportableSessions({ cwd });
      const stockSessions = await stockCodex.listImportableSessions({ cwd });

      expect(customSessions.map((entry) => entry.firstPromptPreview).sort()).toEqual(
        seedLegacy
          ? ["hello from the custom provider", "hello from the legacy provider"]
          : ["hello from the custom provider"],
      );
      expect(stockSessions).toEqual([]);

      const config = { provider: "codex", cwd, model: "mock-model" };
      const sessionToImport = seedLegacy
        ? customSessions.find(
            (entry) => entry.firstPromptPreview === "hello from the legacy provider",
          )!
        : customSessions[0];
      const imported = await customCodex.importSession(
        { providerHandleId: sessionToImport.providerHandleId, cwd },
        { config, storedConfig: config },
      );
      const requestsBeforeImportedTurn = requestCount();
      await imported.session.close();
      const writer = await customCodex.resumeSession(
        imported.persistence,
        imported.config,
        undefined,
        { importAccess: "handoff" },
      );
      try {
        await writer.run("hello again after import");
      } finally {
        await writer.close();
      }
      expect(requestCount()).toBeGreaterThan(requestsBeforeImportedTurn);
    },
    120_000,
  );
});

async function seedNativePlanThread(cwd: string, env: NodeJS.ProcessEnv) {
  const child = await spawnProcess("codex", ["app-server"], { cwd, env, stdio: "pipe" });
  const seed = new CodexAppServerClient(child, createTestLogger());
  try {
    await seed.request("initialize", {
      clientInfo: { name: "import-test", version: "1" },
      capabilities: { experimentalApi: true },
    });
    seed.notify("initialized");
    const { thread } = z.object({ thread: z.object({ id: z.string() }) }).parse(
      await seed.request("thread/start", {
        cwd,
        model: "gpt-5.4",
        config: { model_reasoning_effort: "high" },
      }),
    );
    const completed = Promise.withResolvers<unknown>();
    seed.setNotificationHandler((method, params) => {
      if (method === "turn/completed") completed.resolve(params);
    });
    await seed.request("turn/start", {
      threadId: thread.id,
      input: [{ type: "text", text: "Reply done." }],
      collaborationMode: {
        mode: "plan",
        settings: { model: "gpt-5.4", reasoning_effort: "high", developer_instructions: null },
      },
    });
    expect(
      await withTimeout(completed.promise, 15_000, "Native Codex turn did not finish"),
    ).toMatchObject({ turn: { status: "completed" } });
    return { sessionId: thread.id, owner: seed };
  } catch (error) {
    await seed.dispose();
    throw error;
  }
}

test("import preserves the Codex thread model, reasoning effort, and Plan mode", async () => {
  const artifacts = fileURLToPath(new URL("../../../../../../.artifacts/", import.meta.url));
  mkdirSync(artifacts, { recursive: true });
  const cwd = mkdtempSync(path.join(artifacts, "codex-import-settings-"));
  const endpoint = await startResponsesEndpoint();
  let owner: CodexAppServerClient | undefined;
  try {
    writeFileSync(
      path.join(cwd, "config.toml"),
      [
        'model = "gpt-5.4-mini"',
        'model_reasoning_effort = "low"',
        'model_provider = "fixture"',
        "[model_providers.fixture]",
        'name = "Fixture"',
        'wire_api = "responses"',
        'base_url = "' + endpoint.baseUrl + '"',
      ].join("\n"),
    );
    const env = { ...process.env, CODEX_HOME: cwd };
    const seeded = await seedNativePlanThread(cwd, env);
    const { sessionId } = seeded;
    owner = seeded.owner;
    const expectedRequest = { model: "gpt-5.4", reasoning: { effort: "high" } };
    expect(endpoint.lastRequest()).toMatchObject(expectedRequest);
    const daemon = await createTestPaseoDaemon({
      agentClients: {},
      providerOverrides: { codex: { env: { CODEX_HOME: cwd }, options: { service_tier: "fast" } } },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const agent = await client.importAgent({ provider: "codex", sessionId, cwd });
      // Reopening a tab or archiving its Paseo record must not claim or archive the terminal session.
      await daemon.daemon.agentManager.archiveSnapshot(agent.id, new Date().toISOString());
      await daemon.daemon.agentManager.unarchiveSnapshot(agent.id);
      await client.listCommands(agent.id);
      const previousRequests = endpoint.requestCount();
      const retry = { messageId: crypto.randomUUID() };
      try {
        await expect(client.sendAgentMessage(agent.id, "Reply done again.", retry)).rejects.toThrow(
          /close it there/i,
        );
        expect(endpoint.requestCount()).toBe(previousRequests);
        const completed = Promise.withResolvers<void>();
        owner.setNotificationHandler((method) => {
          if (method === "turn/completed") completed.resolve();
        });
        await owner.request("turn/start", {
          threadId: sessionId,
          input: [{ type: "text", text: "Continue in the terminal." }],
        });
        await withTimeout(
          completed.promise,
          15_000,
          "The terminal lost control of its conversation",
        );
        expect(endpoint.lastRequest()).toMatchObject(expectedRequest);
      } finally {
        await owner.dispose();
        owner = undefined;
      }
      const beforeHandoff = endpoint.requestCount();
      await client.sendAgentMessage(agent.id, "Reply done again.", retry);
      expect(await client.waitForFinish(agent.id, 30_000)).toMatchObject({ status: "idle" });
      expect(endpoint.requestCount()).toBe(beforeHandoff + 1);
      expect(endpoint.lastRequest()).toMatchObject(expectedRequest);
      expect((await client.fetchAgent(agent.id)).agent).toMatchObject({
        model: "gpt-5.4",
        thinkingOptionId: "high",
        runtimeInfo: { extra: { collaborationMode: "Plan" } },
        options: { plan_mode: true, service_tier: "default" },
      });
      await client.setAgentOptions(agent.id, { plan_mode: false });
      expect(await client.fetchAgent(agent.id)).toMatchObject({
        agent: {
          model: "gpt-5.4",
          thinkingOptionId: "high",
          runtimeInfo: { extra: { collaborationMode: "Default" } },
          options: { plan_mode: false, service_tier: "default" },
        },
      });
    } finally {
      await client.close();
      await daemon.close();
    }
  } finally {
    await owner?.dispose();
    await closeServer(endpoint.server);
    await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
