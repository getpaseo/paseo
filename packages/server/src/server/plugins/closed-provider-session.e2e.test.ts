import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { sendPreparedPromptToAgent } from "../agent/agent-prompt.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { withTimeout } from "../../utils/promise-timeout.js";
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

type FaultDetection = "daemon-detected" | "worker-detected";

async function createClosingProviderPlugin(
  root: string,
  mode: CloseMode | FaultDetection | "native-recovery" | "hung-native-archive-close",
): Promise<string> {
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
    `import { existsSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

const MODE = ${JSON.stringify(mode)};
const CONTROL_DIR = ${JSON.stringify(root)};
const CAPABILITIES = ["prompt.message", "session.persistence"];
const RETRY_DURING_CLOSE = MODE === "daemon-detected" || MODE === "worker-detected";
const HUNG_ARCHIVE_CLOSE = MODE === "hung-native-archive-close";
if (MODE === "native-recovery" || HUNG_ARCHIVE_CLOSE) {
  CAPABILITIES.push("session.archive", "session.unarchive", "request.cancel");
}

function hasFlag(name: string) {
  return existsSync(join(CONTROL_DIR, name));
}

async function waitForRelease(name: string) {
  while (!hasFlag(name)) await new Promise((resolve) => setTimeout(resolve, 10));
}

let generation = 0;
let heldCloseTurn = 0;
async function recordHeldClose(value: string) {
  if (!RETRY_DURING_CLOSE) return;
  await appendFile(join(CONTROL_DIR, "held-close-events"), value + String.fromCharCode(10));
}

const provider: ProviderRegistration = {
  id: ${JSON.stringify(PROVIDER_ID)},
  label: "Closing provider",
  async connect() {
    const current = ++generation;
    if (MODE === "native-recovery") await appendFile(join(CONTROL_DIR, "native-connections"), "x");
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
        if (input.type === "session.archive" || input.type === "session.unarchive") {
          const token = input.persistence.data.token;
          if (input.type === "session.archive" && HUNG_ARCHIVE_CLOSE) {
            await writeFile(join(CONTROL_DIR, "archive-starts"), String(process.pid));
            void waitForRelease("fail-connection").then(() => {
              emit({ type: "session.ready", sessionId: 7 } as unknown as ProviderEvent);
            });
            return;
          }
          if (input.type === "session.archive" && hasFlag("fail-archive")) {
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: "Simulated provider disconnect" },
            });
            return;
          }
          if (input.type === "session.archive" && hasFlag("hold-archive")) {
            await appendFile(join(CONTROL_DIR, "archive-starts"), Date.now() + ":" + token + String.fromCharCode(10));
            await waitForRelease("release-archive");
          }
          await appendFile(join(CONTROL_DIR, "native-events"), input.type + ":" + token + String.fromCharCode(10));
          emit({ type: "request.completed", requestId: input.requestId });
          return;
        }
        if (input.type === "session.open") {
          await recordHeldClose(current + ":open");
          if (MODE === "native-recovery" && input.persistence) {
            await appendFile(join(CONTROL_DIR, "native-events"), "session.open:" + input.persistence.data.token + String.fromCharCode(10));
          }
          if (input.persistence && hasFlag("hold-open")) {
            await writeFile(join(CONTROL_DIR, "open-blocked"), "");
            await waitForRelease("release-open");
          }
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: CAPABILITIES,
            restoration: "core",
            persistence: input.persistence ?? { version: 1, data: { token: input.sessionId } },
            cwd: input.config.cwd,
          });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return;
        }
        if (input.type === "session.prompt") {
          turn = RETRY_DURING_CLOSE ? ++heldCloseTurn : turn + 1;
          await recordHeldClose(current + ":prompt:" + turn);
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
          if (RETRY_DURING_CLOSE && turn === 1) {
            void waitForRelease("fail-connection").then(() => {
              if (MODE === "worker-detected") {
                emit({ type: "session.ready", sessionId: 7 } as unknown as ProviderEvent);
              } else {
                emit({
                  type: "timeline.item", sessionId: input.sessionId,
                  item: { type: "plugin", id: "spoof", pluginId: "another-plugin", kind: "review", version: 1, data: {} },
                });
              }
            });
          }
          return;
        }
        if (input.type === "session.close") {
          await recordHeldClose(current + ":session.close");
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
      async close() {
        if (current !== 1 || (!RETRY_DURING_CLOSE && !HUNG_ARCHIVE_CLOSE)) return;
        if (HUNG_ARCHIVE_CLOSE) await writeFile(join(CONTROL_DIR, "close-started"), "");
        await recordHeldClose(current + ":closing");
        await waitForRelease("release-connection");
        await recordHeldClose(current + ":retired");
      },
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

test.each<FaultDetection>(["daemon-detected", "worker-detected"])(
  "the first managed prompt retry waits for the old provider connection to retire after a %s fault",
  async (detection) => {
    const root = await mkdtemp(path.join(tmpdir(), "plugin-provider-held-session-close-"));
    const flag = (name: string) => path.join(root, name);
    const events = async () =>
      (await readFile(flag("held-close-events"), "utf8")).trim().split("\n");
    const pluginDirectory = await createClosingProviderPlugin(root, detection);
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
    let sending: ReturnType<typeof client.sendMessage> | undefined;
    try {
      await client.connect();
      const agent = await client.createAgent({
        provider: PROVIDER_ID,
        model: "closing-model",
        cwd: workspace,
        title: "Connection retirement",
      });
      await client.sendMessage(agent.id, "first");
      expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
      await writeFile(flag("fail-connection"), "");
      await expect.poll(events).toEqual(["1:open", "1:prompt:1", "1:closing"]);

      const reload = vi.spyOn(daemon.daemon.agentManager, "reloadAgentSession");
      sending = client.sendMessage(agent.id, "second");
      void sending.catch(() => undefined);
      await expect.poll(() => reload.mock.calls).toEqual([[agent.id]]);
      expect(await events()).toEqual(["1:open", "1:prompt:1", "1:closing"]);

      await writeFile(flag("release-connection"), "");
      await sending;
      expect((await client.waitForFinish(agent.id, 10_000)).status).toBe("idle");
      expect(await events()).toEqual([
        "1:open",
        "1:prompt:1",
        "1:closing",
        "1:retired",
        "2:open",
        "2:prompt:2",
      ]);
      const timeline = await client.fetchAgentTimeline(agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      const text = JSON.stringify(timeline.entries);
      expect(text).toContain("Done 2");
      expect(text).not.toContain("Unknown provider session");
      expect(text).not.toContain("Provider connection is closing");
    } finally {
      await Promise.all([
        writeFile(flag("fail-connection"), ""),
        writeFile(flag("release-connection"), ""),
      ]);
      await Promise.allSettled([sending]);
      await client.close();
      await daemon.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
  40_000,
);

test("daemon shutdown terminates a worker whose hung connection close holds a native archive fence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-provider-hung-native-close-"));
  const flag = (name: string) => path.join(root, name);
  const logger = createTestLogger();
  const pluginDirectory = await createClosingProviderPlugin(root, "hung-native-archive-close");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    pluginsEnabled: true,
    plugins: {
      [PLUGIN_ID]: { source: "directory", path: pluginDirectory, enabled: true },
    },
    agentRescueTimeouts: { nativeArchiveSessionMs: 1_000 },
    logger,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.9.1",
  });
  const { agentManager, agentStorage } = daemon.daemon;
  let closing: Promise<void> | undefined;
  try {
    await client.connect();
    const { id } = await client.createAgent({
      provider: PROVIDER_ID,
      model: "closing-model",
      cwd: workspace,
    });
    const { archivedAt } = await agentManager.archiveAgent(id);
    const workerPid = Number(await readFile(flag("archive-starts"), "utf8"));
    expect(workerPid).toBeGreaterThan(0);
    await writeFile(flag("fail-connection"), "");
    await expect.poll(() => existsSync(flag("close-started"))).toBe(true);
    await expect(agentManager.unarchiveSnapshot(id)).rejects.toThrow(
      /Timed out (restoring native session|waiting for pending native archive)/,
    );
    expect(existsSync(flag("native-events"))).toBe(false);
    expect(await agentStorage.get(id)).toMatchObject({ archivedAt });

    await client.close();
    const stop = vi.spyOn(daemon.daemon, "stop");
    const startedAt = performance.now();
    closing = daemon.close();
    await withTimeout({ promise: closing, timeoutMs: 15_000, label: "stop test daemon" });
    expect(performance.now() - startedAt).toBeLessThan(15_000);
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(stop.mock.results[0]!.value).resolves.toBeUndefined();
    expect(existsSync(flag("release-connection"))).toBe(false);
    expect(() => process.kill(workerPid, 0)).toThrow("ESRCH");
  } finally {
    // Let a failing assertion clean up even if it leaves the worker close blocked.
    await writeFile(flag("release-connection"), "");
    await client.close();
    await (closing ?? daemon.close());
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 45_000);

test("startup serves workspaces with eight pending native archives and fences later restore", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "plugin-provider-native-recovery-"));
  const flag = (name: string) => path.join(root, name);
  const logger = createTestLogger();
  const pluginDirectory = await createClosingProviderPlugin(root, "native-recovery");
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const options = {
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    cleanup: false,
    pluginsEnabled: true,
    plugins: {
      [PLUGIN_ID]: { source: "directory" as const, path: pluginDirectory, enabled: true },
    },
    agentRescueTimeouts: { nativeArchiveSessionMs: 500 },
  };
  const connect = async (daemon: TestPaseoDaemon) => {
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.9.1",
    });
    onTestFinished(() => client.close());
    await client.connect();
    return client;
  };

  let first: TestPaseoDaemon | undefined;
  let restarting: Promise<TestPaseoDaemon> | undefined;
  let sending: Promise<unknown> | undefined;
  try {
    first = await createTestPaseoDaemon(options);
    const client = await connect(first);
    const { agentManager, agentStorage } = first.daemon;
    const archived = [];
    for (let index = 0; index < 8; index++) {
      const { id } = await client.createAgent({
        provider: PROVIDER_ID,
        model: "closing-model",
        cwd: workspace,
      });
      const { archivedAt } = await agentManager.archiveAgent(id);
      const record = (await agentStorage.get(id))!;
      const { data } = JSON.parse(record.persistence!.sessionId.slice("plugin:".length));
      archived.push({ id, archivedAt, token: data.token as string });
    }
    const { id, archivedAt } = archived[0]!;
    for (const agent of archived.slice(1)) {
      const record = (await agentStorage.get(agent.id))!;
      await agentStorage.upsert({ ...record, pendingNativeRestore: true });
    }
    await writeFile(flag("hold-open"), "");
    await writeFile(flag("fail-archive"), "");

    sending = sendPreparedPromptToAgent({
      agentManager,
      agentStorage,
      agentId: id,
      prompt: "Interrupted restore",
      logger,
    });
    const rejectedSend = expect(sending).rejects.toThrow("Agent manager is shutting down");
    void rejectedSend.catch(() => undefined);
    await expect.poll(() => existsSync(flag("open-blocked"))).toBe(true);
    const storagePath = first.config.agentStoragePath;
    const readStored = async (agentId: string) =>
      new AgentStorage(storagePath, logger).get(agentId);
    expect(await readStored(id)).toMatchObject({ archivedAt, pendingNativeRestore: true });
    agentManager.prepareForShutdown();
    await writeFile(flag("release-open"), "");
    await rejectedSend;
    await client.close();
    await first.close();
    first = undefined;
    for (const agent of archived) {
      expect(await readStored(agent.id)).toMatchObject({
        archivedAt: agent.archivedAt,
        pendingNativeRestore: true,
      });
    }

    await rm(flag("hold-open"));
    await rm(flag("fail-archive"));
    await writeFile(flag("native-events"), "");
    await writeFile(flag("archive-starts"), "");
    await writeFile(flag("hold-archive"), "");
    restarting = createTestPaseoDaemon(options);
    const next = await withTimeout(restarting, 10_000, "Daemon startup waited for native archive");
    const nextClient = await connect(next);
    expect((await nextClient.fetchWorkspaces()).entries).toBeInstanceOf(Array);
    const workspaceReadyAt = Date.now();

    await next.daemon.agentManager.flush();
    const connectionsBeforeReplacement = (await readFile(flag("native-connections"), "utf8"))
      .length;
    const { config } = await nextClient.patchDaemonConfig({
      providers: { [PROVIDER_ID]: { label: "Renamed Closing Provider" } },
    });
    expect(config.providers?.[PROVIDER_ID]?.label).toBe("Renamed Closing Provider");
    const started = (await readFile(flag("archive-starts"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => {
        const [startedAt, token] = line.split(":");
        return { startedAt: Number(startedAt), token };
      });
    expect(started).toHaveLength(4);
    // Measure the readiness cost of recovery separately from daemon and plugin initialization.
    expect(workspaceReadyAt - Math.min(...started.map((entry) => entry.startedAt))).toBeLessThan(
      1_000,
    );
    for (const agent of archived) {
      expect(await readStored(agent.id)).toMatchObject({
        archivedAt: agent.archivedAt,
        pendingNativeRestore: true,
      });
    }
    const target = archived.find((agent) => agent.token === started[0]?.token)!;
    expect(target).toBeDefined();
    await expect(next.daemon.agentManager.unarchiveSnapshot(target.id)).rejects.toThrow(
      /Timed out (restoring native session|waiting for pending native archive)/,
    );
    expect((await readFile(flag("native-connections"), "utf8")).length).toBeGreaterThan(
      connectionsBeforeReplacement,
    );
    expect(await readFile(flag("native-events"), "utf8")).toBe("");
    expect(await readStored(target.id)).toMatchObject({
      archivedAt: target.archivedAt,
      pendingNativeRestore: true,
    });

    const targetEvents = async () =>
      (await readFile(flag("native-events"), "utf8"))
        .split("\n")
        .filter((event) => event.endsWith(":" + target.token))
        .map((event) => event.split(":")[0]);
    await writeFile(flag("release-archive"), "");
    await expect.poll(targetEvents).toEqual(["session.archive"]);
    await expect(next.daemon.agentManager.unarchiveSnapshot(target.id)).resolves.toBe(true);
    await nextClient.sendMessage(target.id, "Restore after native archive");
    expect((await nextClient.waitForFinish(target.id, 10_000)).status).toBe("idle");
    expect(await readStored(target.id)).toMatchObject({ archivedAt: null });
    expect((await readStored(target.id))?.pendingNativeRestore).toBeUndefined();
    expect(await targetEvents()).toEqual(["session.archive", "session.unarchive", "session.open"]);
    await nextClient.close();
  } finally {
    await writeFile(flag("release-open"), "");
    await writeFile(flag("release-archive"), "");
    await Promise.allSettled([sending]);
    await first?.close();
    const next = await restarting?.catch(() => undefined);
    await next?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 40_000);
