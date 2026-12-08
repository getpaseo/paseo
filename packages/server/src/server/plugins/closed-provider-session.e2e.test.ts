import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { resolveDaemonVersion } from "../daemon-version.js";

const PROVIDER_ID = "closing-provider";
const PLUGIN_ID = "closing-provider-plugin";

// How the provider ends the session that ran the first turn.
type CloseMode =
  // The first turn completes, then the provider closes the session on its own.
  | "after-turn"
  // The first turn fails and the provider closes the session with the failure.
  | "after-failed-turn"
  // The provider answers the second prompt by closing the session.
  | "on-next-prompt";

async function createClosingProviderPlugin(root: string, mode: CloseMode): Promise<string> {
  const directory = path.join(root, "plugin");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import type {
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

const CAPABILITIES = ["prompt.message", "session.persistence"];
const MODE = ${JSON.stringify(mode)};

const provider: ProviderRegistration = {
  id: ${JSON.stringify(PROVIDER_ID)},
  label: "Closing provider",
  async connect() {
    let listener: ((event: ProviderEvent) => void) | null = null;
    const emit = (event: ProviderEvent) => listener?.(event);
    let turn = 0;
    const closed = new Set<string>();
    return {
      version: 1,
      capabilities: CAPABILITIES,
      async send(input: ProviderInput) {
        if (input.type === "catalog") {
          emit({
            type: "catalog",
            requestId: input.requestId,
            catalog: {
              models: [{ id: "closing-model", label: "Closing model" }],
              modes: [],
              thinkingOptions: [],
              defaultModel: "closing-model",
            },
          });
          return;
        }
        if (input.type === "session.open") {
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: CAPABILITIES,
            restoration: "core",
            persistence: { version: 1, data: { token: "root" } },
            cwd: input.config.cwd,
          });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return;
        }
        if (input.type === "session.prompt") {
          turn += 1;
          if (MODE === "on-next-prompt" && turn === 2) {
            closed.add(input.sessionId);
            emit({ type: "session.closed", sessionId: input.sessionId });
            return;
          }
          const turnId = "turn-" + turn;
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "turn", turnId },
          });
          emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
          if (MODE === "after-failed-turn" && turn === 1) {
            emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "failed", error: { message: "Provider turn failed" } });
            emit({ type: "session.closed", sessionId: input.sessionId, error: { message: "Provider turn failed" } });
            return;
          }
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: { type: "assistant_message", id: "answer-" + turn, text: "Done " + turn },
          });
          emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
          if (MODE === "after-turn" && turn === 1) {
            emit({ type: "session.closed", sessionId: input.sessionId });
          }
          return;
        }
        if (input.type === "session.close") {
          if (!closed.has(input.sessionId)) emit({ type: "session.closed", sessionId: input.sessionId });
        }
        if ("requestId" in input) {
          emit({ type: "request.completed", requestId: input.requestId });
        }
      },
      onEvent(next: (event: ProviderEvent) => void) {
        listener = next;
        return () => {
          if (listener === next) listener = null;
        };
      },
      async close() {},
    };
  },
};

export default function contribute(server: { registerProvider(p: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => undefined;
}`,
  );
  return directory;
}

test.each<CloseMode>(["after-turn", "after-failed-turn", "on-next-prompt"])(
  "an agent whose provider session closed (%s) runs its next prompt",
  async (mode) => {
    const root = await mkdtemp(path.join(tmpdir(), "plugin-provider-closed-session-"));
    onTestFinished(() =>
      rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );
    const pluginDirectory = await createClosingProviderPlugin(root, mode);
    const workspace = path.join(root, "workspace");
    await mkdir(workspace, { recursive: true });

    const daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(root, "daemon"),
      staticDir: path.join(root, "static"),
      pluginsEnabled: true,
      plugins: {
        [PLUGIN_ID]: { source: "directory", path: pluginDirectory, enabled: true },
      },
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.9.1",
    });
    onTestFinished(async () => {
      await client.close();
      await daemon.close();
    });
    await client.connect();
    await client.fetchAgents({ subscribe: {} });

    const agent = await client.createAgent({
      provider: PROVIDER_ID,
      model: "closing-model",
      cwd: workspace,
      title: "Closing provider agent",
    });
    await client.sendMessage(agent.id, "first");
    await client.waitForFinish(agent.id, 30_000);

    // Before the fix, reopening tried to close the session the provider had already
    // closed, failed, and rejected this send with "Provider session <id> is stale".
    await client.sendMessage(agent.id, "second");
    expect((await client.waitForFinish(agent.id, 30_000)).status).toBe("idle");

    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    const text = JSON.stringify(timeline.entries);
    // In on-next-prompt the provider closed the session on prompt 2, so the reopened
    // session answers the retried prompt as its third.
    expect(text).toContain(mode === "on-next-prompt" ? "Done 3" : "Done 2");
    expect(text).not.toMatch(/Provider session \S+ (closed|is stale)/);
  },
  60_000,
);

// How the provider answers `session.close`, read from the control file on every close.
type CloseBehavior = "ok" | "fail" | "fail-and-crash";

async function createFlakyCloseProviderPlugin(root: string): Promise<string> {
  const directory = path.join(root, "flaky-plugin");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { appendFileSync, readFileSync } from "node:fs";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

const CAPABILITIES = ["prompt.message", "session.persistence"];
const CALLS = ${JSON.stringify(path.join(root, "calls.log"))};
const CONTROL = ${JSON.stringify(path.join(root, "close-behavior"))};
const log = (call: string) => appendFileSync(CALLS, call + "\\n");

const provider: ProviderRegistration = {
  id: ${JSON.stringify(PROVIDER_ID)},
  label: "Flaky close provider",
  async connect() {
    let listener: ((event: ProviderEvent) => void) | null = null;
    const emit = (event: ProviderEvent) => listener?.(event);
    let turn = 0;
    return {
      version: 1,
      capabilities: CAPABILITIES,
      async send(input: ProviderInput) {
        if (input.type === "catalog") {
          emit({
            type: "catalog",
            requestId: input.requestId,
            catalog: {
              models: [{ id: "closing-model", label: "Closing model" }],
              modes: [],
              thinkingOptions: [],
              defaultModel: "closing-model",
            },
          });
          return;
        }
        if (input.type === "session.open") {
          log("open");
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: CAPABILITIES,
            restoration: "core",
            persistence: { version: 1, data: { token: "root" } },
            cwd: input.config.cwd,
          });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return;
        }
        if (input.type === "session.prompt") {
          log("prompt");
          turn += 1;
          const turnId = "turn-" + turn;
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "turn", turnId },
          });
          emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: { type: "assistant_message", id: "answer-" + process.pid + "-" + turn, text: "Done " + readFileSync(CALLS, "utf8").split("\\n").filter((call) => call === "prompt").length },
          });
          emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
          return;
        }
        if (input.type === "session.close") {
          log("close");
          const behavior = readFileSync(CONTROL, "utf8").trim();
          if (behavior !== "ok") {
            emit({ type: "request.failed", requestId: input.requestId, error: { message: "Simulated close failure" } });
            if (behavior === "fail-and-crash") setTimeout(() => process.exit(1), 50);
            return;
          }
          emit({ type: "session.closed", sessionId: input.sessionId });
        }
        if ("requestId" in input) {
          emit({ type: "request.completed", requestId: input.requestId });
        }
      },
      onEvent(next: (event: ProviderEvent) => void) {
        listener = next;
        return () => {
          if (listener === next) listener = null;
        };
      },
      async close() {},
    };
  },
};

export default function contribute(server: { registerProvider(p: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => undefined;
}`,
  );
  return directory;
}

async function startFlakyCloseAgent() {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-provider-flaky-close-"));
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const control = path.join(root, "close-behavior");
  await writeFile(control, "ok");
  await writeFile(path.join(root, "calls.log"), "");
  const pluginDirectory = await createFlakyCloseProviderPlugin(root);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: pluginDirectory, enabled: true } },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.9.1",
  });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const agent = await client.createAgent({
    provider: PROVIDER_ID,
    model: "closing-model",
    cwd: workspace,
    title: "Flaky close agent",
  });
  await client.sendMessage(agent.id, "first");
  await client.waitForFinish(agent.id, 30_000);
  return {
    agent,
    client,
    agentManager: daemon.daemon.agentManager,
    setCloseBehavior: (behavior: CloseBehavior) => writeFile(control, behavior),
    calls: async () =>
      (await readFile(path.join(root, "calls.log"), "utf8")).split("\n").filter(Boolean),
    timelineText: async (id: string) =>
      JSON.stringify(
        (
          await client.fetchAgentTimeline(id, {
            direction: "tail",
            limit: 0,
            projection: "canonical",
          })
        ).entries,
      ),
  };
}

test("a prompt after a failed close that later succeeds reopens the session instead of wedging", async () => {
  const h = await startFlakyCloseAgent();
  await h.setCloseBehavior("fail");
  await expect(h.agentManager.closeAgent(h.agent.id)).rejects.toThrow("Simulated close failure");

  // The old process has since gone, so the retried close now succeeds.
  await h.setCloseBehavior("ok");
  await h.client.sendMessage(h.agent.id, "second");
  expect((await h.client.waitForFinish(h.agent.id, 30_000)).status).toBe("idle");

  expect(await h.calls()).toEqual(["open", "prompt", "close", "close", "open", "prompt"]);
  const text = await h.timelineText(h.agent.id);
  expect(text).toContain("Done 2");
  expect(text).not.toContain("Unknown provider session");
}, 60_000);

test("a close that keeps failing is retried by reload and never opens a second session", async () => {
  const h = await startFlakyCloseAgent();
  await h.setCloseBehavior("fail");
  await expect(h.agentManager.closeAgent(h.agent.id)).rejects.toThrow("Simulated close failure");

  await expect(h.agentManager.reloadAgentSession(h.agent.id)).rejects.toThrow(
    "Simulated close failure",
  );
  expect(await h.calls()).toEqual(["open", "prompt", "close", "close"]);

  await h.setCloseBehavior("ok");
  await h.agentManager.reloadAgentSession(h.agent.id);
  expect(await h.calls()).toEqual(["open", "prompt", "close", "close", "close", "open"]);
}, 60_000);

test("an agent whose close failed recovers when its plugin crashes and reloads", async () => {
  const h = await startFlakyCloseAgent();
  await h.setCloseBehavior("fail-and-crash");
  await expect(h.agentManager.closeAgent(h.agent.id)).rejects.toThrow("Simulated close failure");

  await h.setCloseBehavior("ok");
  await h.client.reloadPlugin(PLUGIN_ID);
  await h.client.sendMessage(h.agent.id, "second");
  expect((await h.client.waitForFinish(h.agent.id, 30_000)).status).toBe("idle");

  const text = await h.timelineText(h.agent.id);
  expect(text).toContain("Done 2");
  expect(text).not.toContain("Unknown provider session");
}, 60_000);
