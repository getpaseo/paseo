import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";

import { afterEach, describe, expect, test } from "vitest";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { spawnProcess } from "../../utils/spawn.js";
import { terminateWithTreeKill } from "../../utils/tree-kill.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

// Runs one real `codex app-server` over WebSocket, so the server and its loaded threads outlive
// a session. Paseo reaches it either through a command that forwards stdio or directly through
// PASEO_CODEX_APP_SERVER_URL. A local Responses endpoint stands in for the model.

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

  async function startAgent(connection: "stdio-bridge" | "native-endpoint") {
    const root = await createTempDir("codex-shared-app-server-");
    const codexHome = path.join(root, "codex-home");
    mkdirSync(codexHome);
    const cwd = path.join(root, "project");
    mkdirSync(cwd);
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
    const bridge = path.join(root, "forward-stdio.mjs");
    if (connection === "stdio-bridge") writeFileSync(bridge, FORWARD_STDIO);
    const sharedProvider =
      connection === "stdio-bridge"
        ? { command: [process.execPath, bridge, url], env: { CODEX_HOME: codexHome } }
        : { env: { CODEX_HOME: codexHome, PASEO_CODEX_APP_SERVER_URL: url } };

    const daemon = await createTestPaseoDaemon({
      logger: createTestLogger(),
      pluginsEnabled: false,
      providerOverrides: {
        "shared-codex": {
          extends: "codex",
          label: "Shared Codex",
          ...sharedProvider,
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

  test.each(["stdio-bridge", "native-endpoint"] as const)(
    "a reloaded agent receives its next answer through %s",
    async (connection) => {
      const { client, manager, agentId } = await startAgent(connection);
      expect((await manager.runAgent(agentId, "first")).finalText).toBe("answer 1");

      await client.refreshAgent(agentId);

      expect((await manager.runAgent(agentId, "second")).finalText).toBe("answer 2");
      expect((await client.fetchAgent({ agentId }))?.agent.status).toBe("idle");
      expect((await manager.runAgent(agentId, "third")).finalText).toBe("answer 3");
    },
    60_000,
  );
});
