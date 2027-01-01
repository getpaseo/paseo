import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";

import { afterEach, describe, expect, test } from "vitest";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { spawnProcess } from "../../utils/spawn.js";
import { terminateWithTreeKill } from "../../utils/tree-kill.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

// Runs one real `codex app-server` over WebSocket. Every Paseo session reaches it through a
// command that forwards stdio, so the server and its loaded threads outlive a session.
// A local Responses endpoint stands in for the model, so no login is needed.

const FORWARD_STDIO = `
import { createInterface } from "node:readline";
const [url, command] = process.argv.slice(2);
if (command !== "app-server") process.exit(1);
const socket = new WebSocket(url);
const opened = new Promise((resolve) => socket.addEventListener("open", resolve));
socket.addEventListener("message", (event) => process.stdout.write(event.data + "\\n"));
socket.addEventListener("close", () => process.exit(0));
const input = createInterface({ input: process.stdin });
input.on("line", async (line) => {
  await opened;
  socket.send(line);
});
input.on("close", () => socket.close());
`;

function answer(turn: number): string {
  const id = `resp-${turn}`;
  return [
    { type: "response.created", response: { id } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: `msg-${turn}`,
        content: [{ type: "output_text", text: `answer ${turn}` }],
      },
    },
    {
      type: "response.completed",
      response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
    },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

function sseEvent(type: string, data: unknown): string {
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

interface RpcNotification {
  method: string;
  params: Record<string, unknown>;
}

function makeExternalRpcClient(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const notifications: RpcNotification[] = [];
  const waiters: Array<{
    pred: (m: RpcNotification) => boolean;
    resolve: (m: RpcNotification) => void;
    timer: NodeJS.Timeout;
  }> = [];
  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (err) => reject(new Error(String(err))), { once: true });
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data)) as {
      id?: number;
      result?: unknown;
      error?: { code?: number; message?: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) {
      const note = { method: msg.method, params: msg.params ?? {} };
      notifications.push(note);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i]!.pred(note)) {
          const waiter = waiters.splice(i, 1)[0]!;
          clearTimeout(waiter.timer);
          waiter.resolve(note);
        }
      }
    }
  });

  function removeWaiter(resolve: (m: RpcNotification) => void): void {
    const idx = waiters.findIndex((w) => w.resolve === resolve);
    if (idx >= 0) waiters.splice(idx, 1);
  }

  return {
    connect: () => opened,
    request(method: string, params: unknown): Promise<Record<string, unknown>> {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, 10_000);
        pending.set(id, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve((v ?? {}) as Record<string, unknown>);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
        });
      });
    },
    notify(method: string, params: unknown) {
      ws.send(JSON.stringify({ method, params }));
    },
    waitFor(pred: (m: RpcNotification) => boolean, label: string, timeoutMs = 10_000) {
      const existing = notifications.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<RpcNotification>((resolve, reject) => {
        const timer = setTimeout(() => {
          removeWaiter(resolve);
          reject(new Error(`Timed out waiting for: ${label}`));
        }, timeoutMs);
        waiters.push({ pred, resolve, timer });
      });
    },
    close: () => ws.close(),
  };
}

async function streamControlledTurn(
  res: ServerResponse,
  id: string,
  msgId: string,
  onFirstDelta: () => void,
  delta2Gate: Promise<void>,
): Promise<void> {
  res.write(sseEvent("response.created", { type: "response.created", response: { id } }));
  res.write(
    sseEvent("response.output_item.added", {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", role: "assistant", id: msgId, content: [] },
    }),
  );
  res.write(
    sseEvent("response.content_part.added", {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    }),
  );
  res.write(
    sseEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: msgId,
      delta: "before-attach ",
    }),
  );
  onFirstDelta();
  await delta2Gate;
  if (res.writableEnded || res.destroyed) return;
  res.write(
    sseEvent("response.output_text.delta", {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: msgId,
      delta: "live-delta-after-attach",
    }),
  );
  await new Promise<void>((resolve) => res.once("close", resolve));
}

async function startControlledResponsesServer(onFirstDelta: () => void, delta2Gate: Promise<void>) {
  let requests = 0;
  let turn2Res: ServerResponse | null = null;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.statusCode = 404;
        res.end();
        return;
      }
      requests += 1;
      res.setHeader("content-type", "text/event-stream");
      res.flushHeaders();
      if (requests !== 2) {
        res.end(answer(requests));
        return;
      }
      turn2Res = res;
      void streamControlledTurn(
        res,
        `resp-${requests}`,
        `msg-${requests}`,
        onFirstDelta,
        delta2Gate,
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no server address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    async close() {
      turn2Res?.destroy();
      server.close();
      await once(server, "close");
    },
  };
}

describe("Codex shared app-server", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  async function startResponsesEndpoint(): Promise<string> {
    let requests = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          res.statusCode = 404;
          res.end();
          return;
        }
        requests += 1;
        res.setHeader("content-type", "text/event-stream");
        res.end(answer(requests));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanups.push(async () => {
      server.close();
      await once(server, "close");
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no server address");
    return `http://127.0.0.1:${address.port}/v1`;
  }

  async function startSharedAppServer(codexHome: string): Promise<string> {
    const child = spawnProcess("codex", ["app-server", "--listen", "ws://127.0.0.1:0"], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["ignore", "ignore", "pipe"],
    });
    cleanups.push(async () => {
      await terminateWithTreeKill(child, { gracefulTimeoutMs: 2_000, forceTimeoutMs: 2_000 });
    });
    for await (const line of createInterface({ input: child.stderr! })) {
      const url = /ws:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
      if (url) {
        child.stderr!.resume();
        return url;
      }
    }
    throw new Error("codex app-server did not report its address");
  }

  async function startAgent() {
    const root = await createTempDir("codex-shared-app-server-");
    const codexHome = path.join(root, "codex-home");
    mkdirSync(codexHome);
    const cwd = path.join(root, "project");
    mkdirSync(cwd);
    const bridge = path.join(root, "forward-stdio.mjs");
    writeFileSync(bridge, FORWARD_STDIO);
    const baseUrl = await startResponsesEndpoint();
    writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'model_provider = "local"',
        "[model_providers.local]",
        'name = "local"',
        `base_url = "${baseUrl}"`,
        'wire_api = "responses"',
        "requires_openai_auth = false",
      ].join("\n"),
    );
    const url = await startSharedAppServer(codexHome);

    const daemon = await createTestPaseoDaemon({
      logger: createTestLogger(),
      pluginsEnabled: false,
      providerOverrides: {
        "shared-codex": {
          extends: "codex",
          label: "Shared Codex",
          command: [process.execPath, bridge, url],
          env: { CODEX_HOME: codexHome },
        },
      },
    });
    cleanups.push(() => daemon.close());
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    cleanups.push(() => client.close());
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const agent = await client.createAgent({
      config: { provider: "shared-codex", cwd, model: "mock-model", modeId: "full-access" },
    });
    return { client, manager: daemon.daemon.agentManager, agentId: agent.id };
  }

  test("a reloaded agent receives its next answer", async () => {
    const { client, manager, agentId } = await startAgent();
    expect((await manager.runAgent(agentId, "first")).finalText).toBe("answer 1");

    await client.refreshAgent(agentId);

    expect((await manager.runAgent(agentId, "second")).finalText).toBe("answer 2");
    expect((await client.fetchAgent({ agentId }))?.agent.status).toBe("idle");
    expect((await manager.runAgent(agentId, "third")).finalText).toBe("answer 3");
  }, 60_000);

  test("attaching mid-turn restores running status and lets Paseo interrupt the active turn", async () => {
    const root = await createTempDir("codex-shared-active-turn-");
    const paseoHomeRoot = await createTempDir("paseo-home-active-turn-");
    const codexHome = path.join(root, "codex-home");
    const cwd = path.join(root, "project");
    mkdirSync(codexHome);
    mkdirSync(cwd);
    const bridge = path.join(root, "forward-stdio.mjs");
    writeFileSync(bridge, FORWARD_STDIO);

    let firstDeltaSent!: () => void;
    const turn2Started = new Promise<void>((resolve) => {
      firstDeltaSent = resolve;
    });
    let releaseDelta2!: () => void;
    const delta2Gate = new Promise<void>((resolve) => {
      releaseDelta2 = resolve;
    });
    const mockServer = await startControlledResponsesServer(firstDeltaSent, delta2Gate);
    cleanups.push(() => mockServer.close());

    writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'model_provider = "local"',
        "[model_providers.local]",
        'name = "local"',
        `base_url = "${mockServer.baseUrl}"`,
        'wire_api = "responses"',
        "requires_openai_auth = false",
      ].join("\n"),
    );
    const url = await startSharedAppServer(codexHome);
    const providerOverrides = {
      "shared-codex": {
        extends: "codex",
        label: "Shared Codex",
        command: [process.execPath, bridge, url],
        env: { CODEX_HOME: codexHome },
      },
    };

    const daemon1 = await createTestPaseoDaemon({
      logger: createTestLogger(),
      pluginsEnabled: false,
      paseoHomeRoot,
      cleanup: false,
      providerOverrides,
    });
    const client1 = new DaemonClient({ url: `ws://127.0.0.1:${daemon1.port}/ws` });
    await client1.connect();
    await client1.fetchAgents({ subscribe: {} });
    const created = await client1.createAgent({
      config: { provider: "shared-codex", cwd, model: "mock-model", modeId: "full-access" },
    });
    const agentId = created.id;
    expect((await daemon1.daemon.agentManager.runAgent(agentId, "first")).finalText).toBe(
      "answer 1",
    );
    const threadId = (await client1.fetchAgent({ agentId }))?.agent.persistence?.sessionId;
    if (!threadId) throw new Error("missing threadId");
    await client1.close();
    await daemon1.close();

    const externalClient = makeExternalRpcClient(url);
    cleanups.push(() => externalClient.close());
    await externalClient.connect();
    await externalClient.request("initialize", {
      clientInfo: { name: "external-client", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    externalClient.notify("initialized", {});
    await externalClient.request("thread/resume", { threadId, cwd, excludeTurns: true });
    await externalClient.request("turn/start", {
      threadId,
      input: [{ type: "text", text: "second long turn" }],
    });
    await externalClient.waitFor((m) => m.method === "turn/started", "external turn/started");
    await turn2Started;
    await externalClient.waitFor(
      (m) => m.method === "item/agentMessage/delta",
      "external first delta",
    );

    const daemon2 = await createTestPaseoDaemon({
      logger: createTestLogger(),
      pluginsEnabled: false,
      paseoHomeRoot,
      providerOverrides,
    });
    cleanups.push(() => daemon2.close());
    const client2 = new DaemonClient({ url: `ws://127.0.0.1:${daemon2.port}/ws` });
    cleanups.push(() => client2.close());
    await client2.connect();
    await client2.fetchAgents({ subscribe: {} });

    const manager2 = daemon2.daemon.agentManager;
    const receivedTexts: string[] = [];
    const unsubscribe = manager2.subscribe(
      (ev) => {
        if (
          ev.type === "agent_stream" &&
          ev.event.type === "timeline" &&
          ev.event.item.type === "assistant_message"
        ) {
          receivedTexts.push(ev.event.item.text);
        }
      },
      { agentId },
    );
    cleanups.push(unsubscribe);

    await client2.refreshAgent(agentId);

    // Wait briefly for the async stream event queue to drain into agent.status
    const statusDeadline = Date.now() + 2_000;
    let statusAfterAttach = (await client2.fetchAgent({ agentId }))?.agent.status;
    while (statusAfterAttach !== "running" && Date.now() < statusDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      statusAfterAttach = (await client2.fetchAgent({ agentId }))?.agent.status;
    }
    expect(statusAfterAttach).toBe("running");

    releaseDelta2();
    const deltaDeadline = Date.now() + 5_000;
    while (
      !receivedTexts.some((t) => t.includes("live-delta-after-attach")) &&
      Date.now() < deltaDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(receivedTexts.some((t) => t.includes("live-delta-after-attach"))).toBe(true);

    const cancelResult = await manager2.cancelAgentRun(agentId);
    expect(cancelResult.status).toBe("settled");
    const completed = await externalClient.waitFor(
      (m) => m.method === "turn/completed",
      "external turn/completed",
      5_000,
    );
    expect((completed.params.turn as { status?: string } | undefined)?.status).toBe("interrupted");
    expect((await client2.fetchAgent({ agentId }))?.agent.status).toBe("idle");

    const readAfterInterrupt = await externalClient.request("thread/read", {
      threadId,
      includeTurns: true,
    });
    const turns = (readAfterInterrupt.thread as { turns?: unknown[] } | undefined)?.turns ?? [];
    expect(turns).toHaveLength(2);

    expect((await manager2.runAgent(agentId, "third")).finalText).toBe("answer 3");
    expect((await client2.fetchAgent({ agentId }))?.agent.status).toBe("idle");
  }, 60_000);
});
