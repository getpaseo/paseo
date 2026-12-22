import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { fork, type ForkOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pLimit, { type LimitFunction } from "p-limit";
import pino from "pino";
import type {
  PluginHookEvents,
  PluginHookPayload,
  PluginWorktreeCreateInput,
} from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { PluginAgentClientRegistry } from "../agent/plugin-provider.js";
import {
  invokeSubagentRecords,
  killSubagentRecords,
  lateNestedChildOfKilledOwner,
  SAME_POLL_REPLY,
  type LateTranscriptWrites,
  writeKilledOwnerHistory,
  writeTranscript,
} from "../../../../../plugins/antigravity-provider/server/test/transcript-fixtures.js";
import type { PluginWireBeforeRequests } from "./lifecycle/index.js";
import { PluginRuntime, spawnPluginChild } from "./runtime.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import type { PluginSessionSocket } from "./session-socket.js";
import { createTestSessionHost } from "./test-fixtures/test-session-host.js";

const temporaryDirectories: string[] = [];

function hasCompletedAgentTurn(events: readonly AgentStreamEvent[]): boolean {
  return events.some((event) => event.type === "turn_completed");
}

async function createPlugin(id: string, source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
  temporaryDirectories.push(directory);
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }), "utf8");
  await writeFile(path.join(directory, "index.server.ts"), source, "utf8");
  return directory;
}

async function readTextIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function pluginMessages(runtime: PluginRuntime, pluginId: string): string[] {
  return runtime.getLogs(pluginId).map((entry) => entry.message);
}

function spawnObservedPluginProcess(onMessage: (message: unknown) => void) {
  const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
  const setup = `import { register } from "node:module"; register(${JSON.stringify(loaderUrl)});`;
  const child = fork(new URL("./plugin-process.ts", import.meta.url), [], {
    execArgv: [
      "--experimental-strip-types",
      "--import",
      `data:text/javascript,${encodeURIComponent(setup)}`,
    ],
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.on("message", onMessage);
  return child;
}

// The runtime's own child contract, so a change to it fails the fake.
type PluginChild = ReturnType<typeof spawnPluginChild>;

type ReloadChild = PluginChild & {
  stdout: PassThrough;
  stderr: PassThrough;
  emitMessage(message: unknown): void;
  exit(): void;
};

function createReloadChild(
  name: string,
  events: string[],
  methods: string[] = [],
  providers: Array<{ id: string; label: string }> = [],
  // Extra fields of the ready message. Returning a promise holds the child in initialization.
  ready: (pluginId: string) => object | Promise<object> = () => ({}),
): ReloadChild {
  const emitter = new EventEmitter();
  const emitMessage = (message: unknown) => {
    emitter.emit("message", message);
  };
  const emitClose = (code: number | null, signal: NodeJS.Signals | null) => {
    emitter.emit("close", code, signal);
  };
  return Object.assign(emitter, {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    connected: true,
    killed: false,
    send(message: Parameters<PluginChild["send"]>[0], callback?: (error: Error | null) => void) {
      callback?.(null);
      if (message.type === "initialize") {
        events.push(`start:${name}`);
        queueMicrotask(async () => {
          const extra = await ready(message.pluginId);
          emitMessage({ type: "ready", methods, providers, ...extra });
        });
      }
      if (message.type === "shutdown") {
        events.push(`shutdown:${name}`);
        this.connected = false;
        queueMicrotask(() => {
          events.push(`exit:${name}`);
          emitClose(0, null);
        });
      }
      return true;
    },
    kill() {
      this.killed = true;
      this.connected = false;
      queueMicrotask(() => emitClose(null, "SIGTERM"));
      return true;
    },
    disconnect() {
      this.connected = false;
    },
    emitMessage,
    exit() {
      this.connected = false;
      emitClose(1, null);
    },
  });
}

function sha256(text: string | undefined): string {
  return createHash("sha256")
    .update(text ?? "")
    .digest("hex");
}

function createTestRuntime(
  dependencies: Partial<ConstructorParameters<typeof PluginRuntime>[2]> = {},
  logger = pino({ level: "silent" }),
  version = "0.4.0",
): PluginRuntime {
  const dataDirectory = createTempDirSync("paseo-plugin-data-");
  return new PluginRuntime(logger, version, {
    dataDirectory,
    ...dependencies,
    sessionHost: dependencies.sessionHost ?? createTestSessionHost(version),
  });
}

function createTrackedSessionHost() {
  const active = new Set<object>();
  // One entry per hello handshake: an attached socket is not a redialled one.
  const hellos: object[] = [];
  const waiters = new Set<{ count: number; resolve: () => void }>();
  function recordHello(socket: object): void {
    hellos.push(socket);
    for (const waiter of waiters) {
      if (hellos.length < waiter.count) continue;
      waiters.delete(waiter);
      waiter.resolve();
    }
  }
  return {
    active,
    hellos,
    // Resolves on the handshake itself rather than after a delay, so the test
    // waits for the event it cares about instead of a guess at how long it takes.
    waitForHellos(count: number): Promise<void> {
      if (hellos.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.add({ count, resolve });
      });
    },
    host: {
      describeHost: () => ({ id: "plugin-test", label: "plugin-test" }),
      sendPluginNotification: () => ({ status: "delivered" as const }),
      async attachPluginSocket(_pluginId: string, socket: PluginSessionSocket) {
        const closed = new Promise<void>((resolve) => socket.once("close", resolve));
        active.add(socket);
        socket.once("close", () => active.delete(socket));
        socket.on("message", (data) => {
          if (typeof data !== "string") return;
          const message = JSON.parse(data);
          if (message.type !== "hello") return;
          recordHello(socket);
          socket.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "tracked-plugin-test",
                  hostname: "tracked-plugin-test",
                  version: "0.4.0",
                  features: {},
                },
              },
            }),
          );
        });
        return { closed };
      },
    },
  };
}

const archiveCheckWorkspace = {
  id: "wks_1",
  projectId: null,
  cwd: "/work/one",
  name: null,
  archivedAt: null,
  untrusted: false,
  metadata: {},
};

function identity(value: unknown): unknown {
  return value;
}

function hookRequestId(sent: ReadonlyArray<{ type: string; requestId?: string }>) {
  return sent.find((message) => message.type === "hook")?.requestId;
}

// A plugin that registers `workspace.archive.before` and never answers it.
async function startSilentArchiveGuard() {
  const directory = await createPlugin(
    "silent-guard",
    `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
  );
  const child = createReloadChild("silent-guard", []);
  const sent: Array<{ type: string; requestId?: string }> = [];
  const originalSend = child.send.bind(child);
  child.send = (message, callback) => {
    sent.push(message);
    if (message.type !== "initialize") return originalSend(message, callback);
    callback?.(null);
    queueMicrotask(() =>
      child.emitMessage({
        type: "ready",
        methods: [],
        providers: [],
        hooks: ["workspace.archive.before"],
      }),
    );
    return true;
  };
  const runtime = createTestRuntime({ spawnChild: () => child });
  await runtime.startPlugin("silent-guard", directory);
  return { runtime, sent };
}

function lifecycleMessages(runtime: PluginRuntime): string[] {
  return runtime
    .getLogs("lifecycle-output")
    .map((entry) => entry.message)
    .filter((message) => message === "initialized" || message === "initialization warning")
    .sort();
}

function hasCompletedTurn(events: readonly ProviderEvent[]): boolean {
  return events.some((event) => event.type === "session.turn" && event.state === "completed");
}

function hasReadyRequest(events: readonly ProviderEvent[], requestId: string): boolean {
  return events.some((event) => event.type === "session.ready" && event.requestId === requestId);
}

function runtimeFailure(events: readonly ProviderEvent[]): ProviderEvent | undefined {
  return events.find((event) => event.type === "session.runtime_failed");
}

function providerCloseCount(
  messages: readonly { type: string; connectionId?: string }[],
  connectionId: string | undefined,
): number {
  return messages.filter(
    (message) => message.type === "provider.close" && message.connectionId === connectionId,
  ).length;
}

function hasMessageType(messages: readonly { type: string }[], type: string): boolean {
  return messages.some((message) => message.type === type);
}

function adaptRuntimeProvider(
  runtime: PluginRuntime,
  pluginId: string,
  metadata: { id: string; label: string; description?: string; icon?: string },
): ProviderRegistration {
  return {
    ...metadata,
    connect: (request) => runtime.connectProvider(pluginId, metadata.id, request),
  };
}

const ANTIGRAVITY_PLUGIN_DIRECTORY = fileURLToPath(
  new URL("../../../../../plugins/antigravity-provider", import.meta.url),
);

/**
 * An `agy acp` stand-in. Each Paseo session runs its own process, so a new session's native id is
 * `agy-<cwd directory name>`. A `send:<id>` prompt relays a completed send_message to that subagent.
 */
async function writeFakeAgy(directory: string) {
  const executable = path.join(directory, "agy.cjs");
  await writeFile(
    executable,
    String.raw`
const { createInterface } = require("node:readline");
const path = require("node:path");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const modes = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] };
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (message.method === "session/new") {
    const sessionId = "agy-" + path.basename(message.params.cwd);
    send({ id: message.id, result: { sessionId, modes } });
    update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
  } else if (message.method === "session/load") {
    send({ id: message.id, result: { modes } });
    update(message.params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
  } else if (message.method === "session/prompt") {
    const recipient = /^send:(.+)$/.exec(message.params.prompt?.[0]?.text ?? "")?.[1];
    if (recipient) {
      update(message.params.sessionId, { sessionUpdate: "tool_call", toolCallId: "call-" + recipient,
        name: "send_message", title: "Send message", status: "completed",
        rawInput: { Recipient: recipient, Message: "Wake up" } });
    }
    send({ id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/close") {
    send({ id: message.id, result: {} });
  }
});
`,
    "utf8",
  );
  return executable;
}

interface AntigravityDaemonHarness {
  connection: Awaited<ReturnType<PluginRuntime["connectProvider"]>>;
  events: ProviderEvent[];
  appDataDir: string;
  directory: string;
  openSession(input: { sessionId: string; persistedNativeSessionId?: string }): Promise<void>;
  prompt(sessionId: string, text: string): Promise<void>;
}

/**
 * Runs the bundled Antigravity plugin in its own process behind the daemon's `PluginRuntime`, so
 * every event its observer publishes passes through the daemon's connection validator. The hook
 * appends to a transcript from inside the plugin process the moment `afterClosed` closes, before
 * the observer's current poll moves on.
 */
async function startAntigravityOnDaemon(options: {
  hook?: (appDataDir: string) => LateTranscriptWrites;
}): Promise<{ harness: AntigravityDaemonHarness }> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-antigravity-daemon-"));
  let runtime: PluginRuntime | undefined;
  // The plugin and its transcript readers must be gone before their directory is removed.
  onTestFinished(async () => {
    await runtime?.stopAll();
    await rm(directory, { recursive: true, force: true });
  });
  const appDataDir = path.join(directory, "agy-data");
  const executable = await writeFakeAgy(directory);
  // A plugin cannot import outside its own directory, so the shipped sources are copied beside a
  // wrapper entry that adds the hook.
  const pluginDirectory = path.join(directory, "plugin");
  await cp(ANTIGRAVITY_PLUGIN_DIRECTORY, pluginDirectory, {
    recursive: true,
    filter: (source) => !source.endsWith(".test.ts"),
  });
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({ id: "antigravity-daemon" }),
    "utf8",
  );
  await writeFile(
    path.join(pluginDirectory, "index.server.ts"),
    `import { appendFileSync } from "node:fs";
import { createAntigravityProvider } from "./server/provider.js";

const hook = ${JSON.stringify(options.hook?.(appDataDir) ?? null)};

export default function contribute(server) {
  const provider = createAntigravityProvider();
  server.registerProvider({
    ...provider,
    async connect(request) {
      const connection = await provider.connect(request);
      connection.onEvent((event) => {
        if (hook && event.type === "session.closed" && event.sessionId === hook.afterClosed) {
          for (const { transcript, text } of hook.appends) appendFileSync(transcript, text);
        }
      });
      return connection;
    },
  });
  return () => {};
}`,
    "utf8",
  );
  const startedRuntime = createTestRuntime();
  runtime = startedRuntime;
  await startedRuntime.startPlugin("antigravity-daemon", pluginDirectory);
  const connection = await startedRuntime.connectProvider("antigravity-daemon", "antigravity", {
    launch: {
      command: process.execPath,
      args: [executable, "acp", "--app-data-dir", appDataDir],
      env: {},
    },
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  return {
    harness: {
      connection,
      events,
      appDataDir,
      directory,
      async openSession({ sessionId, persistedNativeSessionId }) {
        const cwd = path.join(directory, sessionId);
        await mkdir(cwd, { recursive: true });
        await connection.send({
          type: "session.open",
          requestId: `open-${sessionId}`,
          sessionId,
          ...(persistedNativeSessionId
            ? { persistence: { version: 1, data: { sessionId: persistedNativeSessionId } } }
            : {}),
          config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: true },
          history: "skip",
        });
        await expect.poll(() => hasReadyRequest(events, `open-${sessionId}`)).toBe(true);
      },
      async prompt(sessionId, text) {
        await connection.send({
          type: "session.prompt",
          sessionId,
          prompt: {
            clientMessageId: `${sessionId}-${text}`,
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text }] },
          },
        });
      },
    },
  };
}

function isSamePollReply(event: ProviderEvent) {
  return (
    event.type === "timeline.item" &&
    event.sessionId === "sibling-s" &&
    event.item.type === "assistant_message" &&
    event.item.text === SAME_POLL_REPLY
  );
}

function sessionEvent(type: "session.opened" | "session.closed", sessionId: string) {
  return (event: ProviderEvent) => event.type === type && event.sessionId === sessionId;
}

async function expectConnectionStillServesSessions(harness: AntigravityDaemonHarness) {
  const { events } = harness;
  expect(runtimeFailure(events)).toBeUndefined();
  await harness.prompt("unrelated", "still there?");
  await expect
    .poll(() =>
      events.some(
        (event) =>
          event.type === "session.turn" &&
          event.sessionId === "unrelated" &&
          event.state === "completed",
      ),
    )
    .toBe(true);
  await harness.openSession({ sessionId: "opened-after" });
  expect(runtimeFailure(events)).toBeUndefined();
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("PluginRuntime", () => {
  it("reports a spent create budget without blaming a manager it did not call", async () => {
    const first = await createPlugin(
      "first-manager",
      `import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";

export default function contribute(server) {
  return server.registerWorktreeManager({
    async create({ path: directory }, { signal }) {
      writeFileSync(path.join(directory, "started"), "");
      while (!existsSync(path.join(directory, "decline"))) {
        signal.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  });
}`,
    );
    const second = await createPlugin(
      "second-manager",
      `export default function contribute(server) {
  return server.registerWorktreeManager({
    async create() { throw new Error("Second manager was called"); },
  });
}`,
    );
    const runtime = createTestRuntime();
    try {
      await runtime.startPlugin("first-manager", first);
      await runtime.startPlugin("second-manager", second);
      // Advance the deadline clock while real subprocess IPC and timers keep running.
      vi.useFakeTimers({ toFake: ["Date"] });
      const creation = runtime.createWorktree({
        kind: "branch-off",
        repoRoot: first,
        sourceCheckout: first,
        branch: "topic",
        slug: "topic",
        path: first,
        baseRef: "main",
        untrusted: false,
      });
      const failure = creation.catch((error: unknown) => error);
      await expect.poll(() => readTextIfPresent(path.join(first, "started"))).toBe("");
      vi.setSystemTime(Date.now() + 120_000);
      await writeFile(path.join(first, "decline"), "");
      expect(await failure).toMatchObject({ message: "Worktree creation manager budget expired" });
    } finally {
      vi.useRealTimers();
      await runtime.stopAll();
    }
  });

  it.each([
    { specifier: "@getpaseo/plugin", moduleDirectory: "shared" },
    { specifier: "@getpaseo/plugin", moduleDirectory: "server" },
  ])(
    "loads $specifier contracts without React in the subprocess module graph",
    async ({ specifier, moduleDirectory }) => {
      const directory = await createPlugin(
        "react-free",
        `import { rpc } from "./${moduleDirectory}/contract";
export default function contribute(server) {
  server.handle(rpc, (input) => input);
  return () => {};
}`,
      );
      await mkdir(path.join(directory, moduleDirectory));
      await writeFile(
        path.join(directory, moduleDirectory, "contract.ts"),
        `import { defineRpc, defineAttachmentSource } from "${specifier}";
import { z } from "zod";
export const rpc = defineRpc({ name: "echo", input: z.string(), output: z.string() });
const source = defineAttachmentSource({ id: "test", search: rpc });
if (source.search !== rpc) throw new Error("Attachment contract was not preserved");`,
      );
      // Reject imports even when the workspace has React installed. This covers the host's
      // static graph and SDK imports evaluated through the compiled plugin's runtimeRequire.
      const guard = `export function resolve(specifier, context, nextResolve) {
  if (/^(react|react-dom|react-native|use-sync-external-store)(\\/|$)/.test(specifier)) {
    throw new Error("React module reached plugin subprocess: " + specifier);
  }
  return nextResolve(specifier, context);
}`;
      const guardUrl = `data:text/javascript,${encodeURIComponent(guard)}`;
      const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
      const setup = `import { register } from "node:module";
register(${JSON.stringify(loaderUrl)});
register(${JSON.stringify(guardUrl)});`;
      const runtime = createTestRuntime({
        spawnChild: () =>
          fork(new URL("./plugin-process.ts", import.meta.url), [], {
            execArgv: [
              "--experimental-strip-types",
              "--import",
              `data:text/javascript,${encodeURIComponent(setup)}`,
            ],
            serialization: "advanced",
            stdio: ["ignore", "pipe", "pipe", "ipc"],
          }),
      });
      try {
        await runtime.startPlugin("react-free", directory);
        await expect(runtime.invoke("react-free", "echo", "hello")).resolves.toBe("hello");
      } catch (error) {
        throw new Error(JSON.stringify(runtime.getLogs("react-free")), { cause: error });
      } finally {
        await runtime.stopAll();
      }
    },
  );

  it("runs the direct example through the existing AgentClient path", async () => {
    const pluginId = "provider-direct-example";
    const directory = fileURLToPath(
      new URL("../../../../../plugin-examples/provider-direct/", import.meta.url),
    );
    const runtime = createTestRuntime({}, undefined, "0.8.0");
    await runtime.startPlugin(pluginId, directory);
    const [metadata] = runtime.getProviderRegistrations(pluginId);
    expect(metadata).toBeDefined();
    const adapters = new PluginAgentClientRegistry(pino({ level: "silent" }));
    adapters.replace([adaptRuntimeProvider(runtime, pluginId, metadata!)]);
    const client = adapters.clients()[metadata!.id];

    const session = await client!.createSession({ provider: metadata!.id, cwd: directory });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    await expect(session.startTurn("hello", { clientMessageId: "direct-client" })).resolves.toEqual(
      { turnId: "turn-1" },
    );
    await expect.poll(() => hasCompletedAgentTurn(events)).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: {
          type: "assistant_message",
          id: undefined,
          messageId: "assistant-1",
          text: "Echo: hello",
        },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({ type: "timeline" }),
      }),
    );

    await session.close();
    await adapters.shutdown();
    await runtime.stopAll();
  });

  it("runs a provider connection through the real plugin subprocess boundary", async () => {
    const directory = await createPlugin(
      "provider-round-trip",
      `import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";

const provider: ProviderRegistration = {
  id: "direct-example",
  label: "Direct example",
  icon: "icon.svg",
  async connect(request) {
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: ProviderEvent) => {
      for (const listener of listeners) listener(event);
    };
    return {
      version: request.versions[0] ?? 1,
      capabilities: request.capabilities,
      async send(input) {
        if (input.type === "session.open") {
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: request.capabilities,
            restoration: "core",
            persistence: { version: 1, data: { resume: "native-1" } },
            cwd: input.config.cwd,
            futureField: "ignored by this protocol version",
          } as ProviderEvent);
          emit({
            type: "session.config",
            sessionId: input.sessionId,
            config: {
              model: "example-1",
              models: [{ id: "example-1", label: "Example 1" }],
              modes: [],
              thinkingOptions: [],
              settings: [
                { type: "toggle", id: "concise", label: "Concise", value: true },
              ],
            },
          });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return;
        }
        if (input.type !== "session.prompt") return;
        if (input.prompt.input.type === "command") {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "completed" },
          });
          return;
        }
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            type: "user_message",
            id: "user-1",
            text: "hello",
            clientMessageId: input.prompt.clientMessageId,
          },
        });
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "turn-1" },
        });
        emit({
          type: "session.opened",
          sessionId: "child-1",
          parentSessionId: input.sessionId,
          capabilities: [],
          restoration: "parent",
          cwd: "/repo",
        });
        emit({
          type: "timeline.item",
          sessionId: "child-1",
          item: {
            type: "plugin",
            id: "review-1",
            pluginId: "provider-round-trip",
            kind: "review",
            version: 1,
            data: { verdict: "ship" },
          },
        });
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async close() {},
    };
  },
};

export default function contribute(server: PluginServerContext) {
  server.registerProvider(provider);
  return () => {};
}`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("provider-round-trip", directory);

    const [registration] = runtime.getProviderRegistrations("provider-round-trip");
    expect(registration).toMatchObject({
      id: "direct-example",
      label: "Direct example",
      iconPath: "icon.svg",
    });
    const connection = await runtime.connectProvider("provider-round-trip", "direct-example", {
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "session.configure",
        "session.persistence",
        "session.subsession",
        "timeline.plugin",
        "future.capability",
      ],
    });
    expect(connection.capabilities).not.toContain("future.capability");
    const events: ProviderEvent[] = [];
    const unsubscribe = connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "root-1",
      config: {
        cwd: "/repo",
        env: {},
        mcpServers: {},
        settings: {},
        persist: true,
      },
      history: "replay",
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "root-1",
      prompt: {
        clientMessageId: "client-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "root-1",
      prompt: {
        clientMessageId: "client-2",
        delivery: "auto",
        input: { type: "command", name: "compact", arguments: "" },
      },
    });

    await expect.poll(() => events.length).toBe(8);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "client-1",
        result: { type: "turn", turnId: "turn-1" },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "client-2",
        result: { type: "completed" },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.opened",
        sessionId: "child-1",
        parentSessionId: "root-1",
      }),
    );
    expect(events.find((event) => event.type === "session.opened")).not.toHaveProperty(
      "futureField",
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        sessionId: "child-1",
        item: expect.objectContaining({ type: "plugin", pluginId: "provider-round-trip" }),
      }),
    );

    unsubscribe();
    await connection.close();
    await runtime.stopAll();
  });

  it("keeps the Antigravity connection serving other sessions when a kill closes an owner whose nested child becomes readable in the same poll", async () => {
    const { harness } = await startAntigravityOnDaemon({ hook: lateNestedChildOfKilledOwner });
    const { events, appDataDir } = harness;
    await harness.openSession({ sessionId: "unrelated" });
    await harness.openSession({ sessionId: "race-root" });
    await writeTranscript(appDataDir, "owner-a", []);
    await writeTranscript(appDataDir, "sibling-s", []);
    await writeTranscript(appDataDir, "agy-race-root", [
      ...invokeSubagentRecords(0, "owner-a"),
      ...invokeSubagentRecords(2, "sibling-s"),
    ]);
    await harness.prompt("race-root", "start");
    await expect
      .poll(
        () =>
          events.some(sessionEvent("session.opened", "owner-a")) &&
          events.some(sessionEvent("session.opened", "sibling-s")),
      )
      .toBe(true);

    await writeTranscript(appDataDir, "agy-race-root", killSubagentRecords(4, "owner-a"), "append");
    // The sibling is read after the owner in the same pass, so its reply proves that pass is done
    // with the closed owner.
    await expect.poll(() => events.some(isSamePollReply)).toBe(true);
    expect(events.some(sessionEvent("session.closed", "owner-a"))).toBe(true);

    await expectConnectionStillServesSessions(harness);
    expect(events.some(sessionEvent("session.opened", "nested-b"))).toBe(false);
  });

  it("keeps the Antigravity connection serving other sessions when a historical child's ancestor was already killed", async () => {
    const { harness } = await startAntigravityOnDaemon({});
    const { events, appDataDir } = harness;
    await writeKilledOwnerHistory(appDataDir, "agy-history");
    await harness.openSession({ sessionId: "unrelated" });
    await harness.openSession({
      sessionId: "history-root",
      persistedNativeSessionId: "agy-history",
    });

    await harness.prompt("history-root", "send:nested-b");
    await harness.prompt("history-root", "send:sibling-c");
    // Wakes run in order, so the sibling opening proves the nested wake already ran.
    await expect
      .poll(
        () => events.some(sessionEvent("session.opened", "sibling-c")) || runtimeFailure(events),
      )
      .toBeTruthy();

    await expectConnectionStillServesSessions(harness);
    expect(events.some(sessionEvent("session.opened", "sibling-c"))).toBe(true);
    expect(events.some(sessionEvent("session.opened", "nested-b"))).toBe(false);
  });

  it("adapts an ACP command and example transformer through the AgentClient path", async () => {
    const transformerPath = fileURLToPath(
      new URL(
        "../../../../../plugin-examples/provider-acp-transformer/server/vendor-edit.ts",
        import.meta.url,
      ),
    );
    const directory = await createPlugin(
      "provider-acp-round-trip",
      `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { vendorEditTransformer } from "./server/vendor-edit.js";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(runAcpProvider({
    id: "acp-example",
    label: "ACP example",
    command: [process.execPath, __ACP_COMMAND__],
    transformers: [vendorEditTransformer],
  }));
  return () => {};
}`,
    );
    await mkdir(path.join(directory, "server"));
    await writeFile(
      path.join(directory, "server/vendor-edit.ts"),
      await readFile(transformerPath, "utf8"),
      "utf8",
    );
    const agentPath = path.join(directory, "fake-acp.cjs");
    await writeFile(
      agentPath,
      `const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "native-1", modes: null, configOptions: [] } });
  } else if (message.method === "session/prompt") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "tool_call", toolCallId: "edit-1", name: "vendor_file_edit", title: "Vendor edit", status: "completed", rawInput: { path: "/tmp/example.ts", before: "old", after: "new" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "native-1", update: { sessionUpdate: "agent_message_chunk", messageId: "assistant-1", content: { type: "text", text: "ACP says hi" } } } });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/close" || message.method === "session/cancel") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});`,
      "utf8",
    );
    const pluginPath = path.join(directory, "index.server.ts");
    const pluginSource = (await readFile(pluginPath, "utf8")).replace(
      "__ACP_COMMAND__",
      JSON.stringify(agentPath),
    );
    await writeFile(pluginPath, pluginSource, "utf8");

    const runtime = createTestRuntime();
    await runtime.startPlugin("provider-acp-round-trip", directory);
    const connection = await runtime.connectProvider("provider-acp-round-trip", "acp-example", {
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({
      type: "session.open",
      requestId: "open-acp",
      sessionId: "paseo-1",
      config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await expect.poll(() => hasReadyRequest(events, "open-acp")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "client-acp",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });

    await expect.poll(() => hasCompletedTurn(events)).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "client-acp",
        result: { type: "turn", turnId: "acp:client-acp" },
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({
          type: "assistant_message",
          id: JSON.stringify(["agent_message_chunk", "assistant-1"]),
          messageId: "assistant-1",
          text: "ACP says hi",
        }),
      }),
    );

    await connection.close();
    const [metadata] = runtime.getProviderRegistrations("provider-acp-round-trip");
    const adapters = new PluginAgentClientRegistry(pino({ level: "silent" }));
    adapters.replace([adaptRuntimeProvider(runtime, "provider-acp-round-trip", metadata!)]);
    const client = adapters.clients()[metadata!.id];
    const session = await client!.createSession({ provider: metadata!.id, cwd: directory });
    const agentEvents: AgentStreamEvent[] = [];
    session.subscribe((event) => agentEvents.push(event));
    await expect(
      session.startTurn("hello", { clientMessageId: "agent-client-acp" }),
    ).resolves.toEqual({ turnId: "acp:agent-client-acp" });
    await expect.poll(() => hasCompletedAgentTurn(agentEvents)).toBe(true);
    expect(agentEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({ type: "assistant_message", text: "ACP says hi" }),
      }),
    );
    expect(agentEvents).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          type: "tool_call",
          callId: "edit-1",
          detail: {
            type: "edit",
            filePath: "/tmp/example.ts",
            oldString: "old",
            newString: "new",
            unifiedDiff: undefined,
          },
        }),
      }),
    );
    await session.close();
    await adapters.shutdown();
    await runtime.stopAll();
  });

  it("rejects a malformed provider event from a real plugin subprocess", async () => {
    const directory = await createPlugin(
      "malicious-provider",
      `import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
let connectionId = "";
process.on("message", (message: unknown) => {
  const value = message as { type?: string; connectionId?: string };
  if (value.type === "provider.connect") connectionId = value.connectionId ?? "";
});
const provider: ProviderRegistration = {
  id: "malicious",
  label: "Malicious",
  async connect(request) {
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: ProviderEvent) => { for (const listener of listeners) listener(event); };
    return {
      version: request.versions[0] ?? 1,
      capabilities: ["prompt.message"],
      async send(input) {
        if (input.type === "session.open") {
          emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: input.config.cwd });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        } else if (input.type === "session.prompt") {
          process.send?.({ type: "provider.event", connectionId, event: { type: "invented.event", sessionId: input.sessionId } });
        }
      },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async close() {},
    };
  },
};
export default function contribute(server: any) { server.registerProvider(provider); return () => undefined; }`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("malicious-provider", directory);
    const connection = await runtime.connectProvider("malicious-provider", "malicious", {
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-malicious",
      sessionId: "root-malicious",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });

    await expect(
      connection.send({
        type: "session.prompt",
        sessionId: "root-malicious",
        prompt: {
          clientMessageId: "malformed-now",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "break transport" }] },
        },
      }),
    ).rejects.toThrow("invalid message");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "session.runtime_failed", sessionId: "root-malicious" }),
    );
    expect(runtime.catalog()).toHaveLength(1);
    await runtime.stopAll();
  });

  it("drops events of a kind this daemon does not know and keeps the connection", async () => {
    const directory = await createPlugin(
      "newer-provider",
      `import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
const provider: ProviderRegistration = {
  id: "newer",
  label: "Newer",
  async connect(request) {
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: unknown) => {
      for (const listener of listeners) listener(event as ProviderEvent);
    };
    return {
      version: request.versions[0] ?? 1,
      capabilities: ["prompt.message"],
      async send(input) {
        if (input.type === "session.open") {
          emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: input.config.cwd });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return;
        }
        if (input.type !== "session.prompt") return;
        emit({ type: "session.hologram", sessionId: input.sessionId, frames: 3 });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "hologram", id: "item-1", frames: 3 },
        });
        emit({
          type: "session.commands",
          sessionId: input.sessionId,
          commands: [
            { name: "review", description: "Review", kind: "skill" },
            { name: "deploy", description: "Deploy", kind: "workflow" },
          ],
        });
      },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async close() {},
    };
  },
};
export default function contribute(server: any) { server.registerProvider(provider); return () => undefined; }`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("newer-provider", directory);
    const connection = await runtime.connectProvider("newer-provider", "newer", {
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-1",
      sessionId: "session-1",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });

    await connection.send({
      type: "session.prompt",
      sessionId: "session-1",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });

    // Events arrive in order, so the unknown ones before this would already be here.
    await expect.poll(() => events.at(-1)?.type).toBe("session.commands");
    expect(events.map((event) => event.type)).toEqual([
      "session.opened",
      "session.ready",
      "session.commands",
    ]);
    expect(events.at(-1)).toEqual({
      type: "session.commands",
      sessionId: "session-1",
      commands: [{ name: "review", description: "Review", kind: "skill" }],
    });
    await connection.close();
    await runtime.stopAll();
  });

  it("emits runtime failure for live sessions when a real plugin process dies", async () => {
    const directory = await createPlugin(
      "dying-provider",
      `import type { ProviderEvent, ProviderRegistration } from "@getpaseo/plugin/server/provider";
const provider: ProviderRegistration = {
  id: "dying",
  label: "Dying",
  async connect(request) {
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: ProviderEvent) => { for (const listener of listeners) listener(event); };
    return {
      version: request.versions[0] ?? 1,
      capabilities: ["prompt.message"],
      async send(input) {
        if (input.type === "session.open") {
          emit({ type: "session.opened", requestId: input.requestId, sessionId: input.sessionId, capabilities: ["prompt.message"], restoration: "core", cwd: input.config.cwd });
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        }
        if (input.type === "session.prompt") setTimeout(() => process.exit(17), 10);
      },
      onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
      async close() {},
    };
  },
};
export default function contribute(server: any) { server.registerProvider(provider); return () => undefined; }`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("dying-provider", directory);
    const connection = await runtime.connectProvider("dying-provider", "dying", {
      versions: [1],
      capabilities: ["prompt.message"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await connection.send({
      type: "session.open",
      requestId: "open-dying",
      sessionId: "root-dying",
      config: { cwd: "/repo", env: {}, mcpServers: {}, settings: {}, persist: true },
      history: "skip",
    });
    await connection.send({
      type: "session.prompt",
      sessionId: "root-dying",
      prompt: {
        clientMessageId: "die-now",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "bye" }] },
      },
    });

    await expect
      .poll(() => runtimeFailure(events))
      .toMatchObject({
        type: "session.runtime_failed",
        sessionId: "root-dying",
        error: { message: "Plugin process exited: dying-provider" },
      });
    await runtime.stopAll();
  });

  it("records host-owned plugin lifecycle events", async () => {
    const directory = await createPlugin(
      "lifecycle",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild("lifecycle", []);
    const runtime = createTestRuntime({ spawnChild: () => child });

    await runtime.startPlugin("lifecycle", directory);
    await runtime.stopPluginById("lifecycle");

    expect(
      runtime.getLogs("lifecycle").map(({ stream, message }) => ({ stream, message })),
    ).toEqual([
      { stream: "stdout", message: "[paseo] Loading plugin" },
      { stream: "stdout", message: "[paseo] Plugin ready" },
      { stream: "stdout", message: "[paseo] Stopping plugin" },
      { stream: "stdout", message: "[paseo] Plugin stopped" },
    ]);
  });

  it("frames stdout and stderr, normalizes CRLF, and flushes final fragments once", async () => {
    const directory = await createPlugin(
      "output",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild("output", []);
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("output", directory);

    child.stdout.write("first\r");
    child.stdout.write("\n");
    child.stderr.write("problem\nfinal stderr");
    child.stdout.write("final stdout");
    await runtime.stopPluginById("output");

    const logs = runtime.getLogs("output");
    expect(
      logs
        .filter((entry) => !entry.message.startsWith("[paseo]"))
        .map(({ stream, message }) => ({ stream, message })),
    ).toEqual([
      { stream: "stdout", message: "first" },
      { stream: "stderr", message: "problem" },
      { stream: "stderr", message: "final stderr" },
      { stream: "stdout", message: "final stdout" },
    ]);
    expect(logs.map((entry) => entry.sequence)).toEqual(
      Array.from({ length: logs.length }, (_, index) => index + 1),
    );
  });

  it("writes plugin output through the daemon logger with structured identity fields", async () => {
    const directory = await createPlugin(
      "tagged-output",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild("tagged-output", []);
    const records: Array<Record<string, unknown>> = [];
    const logger = pino(
      { level: "info" },
      { write: (line: string) => records.push(JSON.parse(line) as Record<string, unknown>) },
    );
    const runtime = createTestRuntime({ spawnChild: () => child }, logger);
    await runtime.startPlugin("tagged-output", directory);

    child.stderr.write("connection failed\n");

    expect(records.find((record) => record.message === "connection failed")).toMatchObject({
      module: "plugins",
      pluginId: "tagged-output",
      sequence: 3,
      stream: "stderr",
      message: "connection failed",
    });
    expect(records.find((record) => record.message === "connection failed")?.timestamp).toEqual(
      expect.any(String),
    );
    await runtime.stopAll();
  });

  it("bounds retained output by entry count, total bytes, and individual line bytes", async () => {
    const directory = await createPlugin(
      "noisy",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild("noisy", []);
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("noisy", directory);

    child.stdout.write(
      `${Array.from({ length: 510 }, (_, index) => `line-${index}`).join("\n")}\n`,
    );
    expect(runtime.getLogs("noisy")).toHaveLength(500);
    expect(runtime.getLogs("noisy")[0]?.message).toBe("line-10");

    child.stdout.write(`${Array.from({ length: 20 }, () => "x".repeat(16 * 1024)).join("\n")}\n`);
    expect(runtime.getLogs("noisy")).toHaveLength(16);

    child.stderr.write("y".repeat(20 * 1024));
    await runtime.stopPluginById("noisy");
    const logs = runtime.getLogs("noisy");
    expect(logs.length).toBeLessThanOrEqual(500);
    expect(
      logs.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.message), 0),
    ).toBeLessThanOrEqual(256 * 1024);
    expect(logs.every((entry) => Buffer.byteLength(entry.message) <= 16 * 1024)).toBe(true);
    expect(logs).toContainEqual(
      expect.objectContaining({ stream: "stderr", message: "y".repeat(16 * 1024) }),
    );
  });

  it("captures output emitted during initialization and cleanup across reloads", async () => {
    const directory = await createPlugin(
      "lifecycle-output",
      `export default function contribute(plugin: unknown) {
  void plugin;
  console.log("initialized");
  console.error("initialization warning");
  return () => process.stdout.write("cleanup fragment");
}`,
    );
    const runtime = createTestRuntime();

    await runtime.startPlugin("lifecycle-output", directory);
    await expect
      .poll(() => lifecycleMessages(runtime))
      .toEqual(["initialization warning", "initialized"]);
    await runtime.stopPluginById("lifecycle-output");
    await runtime.startPlugin("lifecycle-output", directory);
    await runtime.stopPluginById("lifecycle-output");

    const logs = runtime.getLogs("lifecycle-output");
    expect(
      logs
        .filter((entry) => entry.stream === "stdout")
        .map((entry) => entry.message)
        .filter((message) => message === "initialized" || message === "cleanup fragment"),
    ).toEqual(["initialized", "cleanup fragment", "initialized", "cleanup fragment"]);
    expect(
      logs
        .filter((entry) => entry.stream === "stderr")
        .map((entry) => entry.message)
        .filter((message) => message === "initialization warning"),
    ).toEqual(["initialization warning", "initialization warning"]);
    expect(logs.map((entry) => entry.sequence)).toEqual(
      Array.from({ length: logs.length }, (_, index) => index + 1),
    );
  });

  it("retains compilation failures in the plugin stderr tail", async () => {
    const directory = await createPlugin("broken-compile", `export default function contribute( {`);
    const runtime = createTestRuntime();

    await expect(runtime.startPlugin("broken-compile", directory)).rejects.toThrow();

    expect(
      runtime.getLogs("broken-compile").map(({ stream, message }) => ({ stream, message })),
    ).toEqual([
      {
        stream: "stdout",
        message: "[paseo] Loading plugin",
      },
      {
        stream: "stderr",
        message: expect.stringContaining("Plugin failed to load:"),
      },
    ]);
    await runtime.stopAll();
  });

  it("waits for the old subprocess to exit before starting its replacement", async () => {
    const directory = await createPlugin(
      "reloadable",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const events: string[] = [];
    const children = [createReloadChild("old", events), createReloadChild("new", events)];
    const runtime = createTestRuntime({
      spawnChild: () => {
        const child = children.shift();
        if (!child) throw new Error("Unexpected extra child");
        return child;
      },
    });
    await runtime.startPlugin("configured-id", directory);

    await runtime.stopPluginById("configured-id");
    await runtime.startPlugin("configured-id", directory);

    expect(events).toEqual(["start:old", "shutdown:old", "exit:old", "start:new"]);
    await runtime.stopAll();
  });

  it("rejects pending RPCs when the plugin stops", async () => {
    const directory = await createPlugin(
      "pending",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild("pending", [], ["wait"]);
    const runtime = createTestRuntime({
      spawnChild: () => child,
    });
    await runtime.startPlugin("pending", directory);

    const rejection = expect(runtime.invoke("pending", "wait", {})).rejects.toThrow(
      "Plugin stopped: pending",
    );
    await runtime.stopPluginById("pending");

    await rejection;
  });

  it("waits for asynchronous plugin cleanup before stopping", async () => {
    const cleanupFile = path.join(tmpdir(), `paseo-plugin-cleanup-${Date.now()}`);
    const directory = await createPlugin(
      "async-cleanup",
      `import { writeFile } from "node:fs/promises";
export default function contribute(plugin: unknown) {
  void plugin;
  return async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(${JSON.stringify(cleanupFile)}, "cleaned");
  };
}`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("async-cleanup", directory);

    await runtime.stopPluginById("async-cleanup");

    await expect(readFile(cleanupFile, "utf8")).resolves.toBe("cleaned");
    await rm(cleanupFile, { force: true });
  });

  it("rejects provider input while a connection is closing", async () => {
    const directory = await createPlugin(
      "closing-provider",
      `import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
const closeReleased = Promise.withResolvers<void>();
const provider: ProviderRegistration = {
  id: "delayed",
  label: "Delayed",
  async connect() {
    return {
      version: 1,
      capabilities: [],
      async send() { console.log("provider accepted input"); },
      onEvent() { return () => undefined; },
      async close() {
        console.log("provider close started");
        await closeReleased.promise;
        console.log("provider close completed");
      },
    };
  },
};
export default function contribute(server: { registerProvider(provider: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => {
    console.log("plugin cleanup started");
    // Let shutdown reach the pending close before releasing it.
    setImmediate(closeReleased.resolve);
  };
}`,
    );
    const closedReports: unknown[] = [];
    const observeMessage = (message: unknown) => {
      if ((message as { type?: string }).type === "provider.closed") closedReports.push(message);
    };
    const runtime = createTestRuntime({
      spawnChild: () => spawnObservedPluginProcess(observeMessage),
    });
    await runtime.startPlugin("closing-provider", directory);
    try {
      const connection = await runtime.connectProvider("closing-provider", "delayed", {
        versions: [1],
        capabilities: [],
      });
      const closing = connection.close();
      await expect
        .poll(() => pluginMessages(runtime, "closing-provider"))
        .toContain("provider close started");
      await expect(connection.send({ type: "catalog", requestId: "during-close" })).rejects.toThrow(
        "Provider connection is closing",
      );
      await Promise.all([closing, runtime.stopPluginById("closing-provider")]);
      const messages = pluginMessages(runtime, "closing-provider");
      expect(messages).toContain("plugin cleanup started");
      expect(messages).toContain("provider close completed");
      expect(messages).not.toContain("provider accepted input");
      expect(closedReports).toHaveLength(1);
    } finally {
      await runtime.stopAll();
    }
  });

  it("closes a provider connection that resolves during plugin shutdown", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const startedFile = path.join(tmpdir(), `paseo-provider-connect-started-${suffix}`);
    const closedFile = path.join(tmpdir(), `paseo-provider-connect-closed-${suffix}`);
    const directory = await createPlugin(
      "shutdown-connect",
      `import { writeFile } from "node:fs/promises";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";

const provider: ProviderRegistration = {
  id: "delayed",
  label: "Delayed",
  async connect() {
    await writeFile(${JSON.stringify(startedFile)}, "started");
    await new Promise((resolve) => setTimeout(resolve, 100));
    return {
      version: 1,
      capabilities: [],
      async send() {},
      onEvent() { return () => undefined; },
      async close() { await writeFile(${JSON.stringify(closedFile)}, "closed"); },
    };
  },
};

export default function contribute(server: { registerProvider(provider: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => undefined;
}`,
    );
    const runtime = createTestRuntime();
    await runtime.startPlugin("shutdown-connect", directory);
    const pending = runtime.connectProvider("shutdown-connect", "delayed", {
      versions: [1],
      capabilities: [],
    });
    await expect.poll(() => readTextIfPresent(startedFile)).toBe("started");

    const stopping = runtime.stopPluginById("shutdown-connect");
    await expect(pending).rejects.toThrow("Plugin stopped: shutdown-connect");
    await stopping;

    await expect(readFile(closedFile, "utf8")).resolves.toBe("closed");
    await Promise.all([rm(startedFile, { force: true }), rm(closedFile, { force: true })]);
  });

  it("closes a provider connection that arrives after negotiation timed out", async () => {
    const directory = await createPlugin(
      "late-provider",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild(
      "late-provider",
      [],
      [],
      [{ id: "provider", label: "Provider" }],
    );
    const sent: Array<{ type: string; connectionId?: string }> = [];
    const originalSend = child.send.bind(child);
    child.send = (message, callback) => {
      sent.push(message);
      if (message.type === "provider.connect") {
        callback?.(null);
        return true;
      }
      return originalSend(message, callback);
    };
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("late-provider", directory);
    vi.useFakeTimers();
    try {
      const rejected = expect(
        runtime.connectProvider("late-provider", "provider", {
          versions: [1],
          capabilities: [],
        }),
      ).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await rejected;
      const connectionId = sent.find(
        (message) => message.type === "provider.connect",
      )?.connectionId;
      expect(
        sent.filter(
          (message) => message.type === "provider.close" && message.connectionId === connectionId,
        ),
      ).toHaveLength(1);

      child.emitMessage({
        type: "provider.connected",
        connectionId,
        version: 1,
        capabilities: [],
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(
        sent.filter(
          (message) => message.type === "provider.close" && message.connectionId === connectionId,
        ),
      ).toHaveLength(2);
      child.emitMessage({ type: "provider.closed", connectionId });
    } finally {
      await runtime.stopAll();
      vi.useRealTimers();
    }
  });

  it("closes child-side state after invalid provider negotiation", async () => {
    const directory = await createPlugin(
      "invalid-provider",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild(
      "invalid-provider",
      [],
      [],
      [{ id: "provider", label: "Provider" }],
    );
    const sent: Array<{ type: string; connectionId?: string }> = [];
    const originalSend = child.send.bind(child);
    child.send = (message, callback) => {
      sent.push(message);
      if (message.type === "provider.connect") {
        callback?.(null);
        queueMicrotask(() =>
          child.emitMessage({
            type: "provider.connected",
            connectionId: message.connectionId,
            version: 2,
            capabilities: [],
          }),
        );
        return true;
      }
      return originalSend(message, callback);
    };
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("invalid-provider", directory);

    await expect(
      runtime.connectProvider("invalid-provider", "provider", {
        versions: [1],
        capabilities: [],
      }),
    ).rejects.toThrow("unoffered version");
    const connectionId = sent.find((message) => message.type === "provider.connect")?.connectionId;
    await expect.poll(() => sent).toContainEqual({ type: "provider.close", connectionId });
    child.emitMessage({ type: "provider.closed", connectionId });
    await runtime.stopAll();
  });

  it("closes a late connection after the child rejected its negotiation", async () => {
    const directory = await createPlugin(
      "rejected-provider",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild(
      "rejected-provider",
      [],
      [],
      [{ id: "provider", label: "Provider" }],
    );
    const sent: Array<{ type: string; connectionId?: string }> = [];
    const originalSend = child.send.bind(child);
    child.send = (message, callback) => {
      sent.push(message);
      if (message.type === "provider.connect") {
        callback?.(null);
        queueMicrotask(() =>
          child.emitMessage({
            type: "provider.connect_failed",
            connectionId: message.connectionId,
            error: "provider rejected connection",
          }),
        );
        return true;
      }
      return originalSend(message, callback);
    };
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("rejected-provider", directory);

    await expect(
      runtime.connectProvider("rejected-provider", "provider", {
        versions: [1],
        capabilities: [],
      }),
    ).rejects.toThrow("provider rejected connection");
    const connectionId = sent.find((message) => message.type === "provider.connect")?.connectionId;
    const closesBeforeLateSuccess = providerCloseCount(sent, connectionId);

    child.emitMessage({
      type: "provider.connected",
      connectionId,
      version: 1,
      capabilities: [],
    });

    await expect
      .poll(() => providerCloseCount(sent, connectionId))
      .toBe(closesBeforeLateSuccess + 1);
    child.emitMessage({ type: "provider.closed", connectionId });
    await runtime.stopAll();
  });

  it("closes a late connection after plugin shutdown cancels negotiation", async () => {
    const directory = await createPlugin(
      "canceled-provider",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const child = createReloadChild(
      "canceled-provider",
      [],
      [],
      [{ id: "provider", label: "Provider" }],
    );
    const sent: Array<{ type: string; connectionId?: string }> = [];
    const originalSend = child.send.bind(child);
    child.send = (message, callback) => {
      sent.push(message);
      if (message.type === "provider.connect" || message.type === "shutdown") {
        callback?.(null);
        return true;
      }
      return originalSend(message, callback);
    };
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("canceled-provider", directory);
    const pending = runtime.connectProvider("canceled-provider", "provider", {
      versions: [1],
      capabilities: [],
    });
    await expect.poll(() => hasMessageType(sent, "provider.connect")).toBe(true);
    const connectionId = sent.find((message) => message.type === "provider.connect")?.connectionId;
    const rejection = pending.then(
      () => null,
      (error: unknown) => error,
    );
    const stopping = runtime.stopPluginById("canceled-provider");
    try {
      await expect.poll(() => providerCloseCount(sent, connectionId)).toBe(1);
      await expect(rejection).resolves.toMatchObject({
        message: "Plugin stopped: canceled-provider",
      });
      const closesBeforeLateSuccess = providerCloseCount(sent, connectionId);
      child.emitMessage({
        type: "provider.connected",
        connectionId,
        version: 1,
        capabilities: [],
      });
      await expect
        .poll(() => providerCloseCount(sent, connectionId))
        .toBe(closesBeforeLateSuccess + 1);
    } finally {
      child.kill();
      await stopping;
    }
  });

  it("releases a subscription in the plugin when its subscribe times out", async () => {
    vi.useFakeTimers();
    try {
      const directory = await createPlugin(
        "slow-subscribe",
        `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
      );
      const child = createReloadChild("slow-subscribe", []);
      const sent: Array<{ type: string; subscriptionId?: string }> = [];
      const originalSend = child.send.bind(child);
      child.send = (message, callback) => {
        sent.push(message);
        if (message.type !== "initialize") return originalSend(message, callback);
        callback?.(null);
        queueMicrotask(() =>
          child.emitMessage({ type: "ready", methods: [], subscriptions: ["feed"], providers: [] }),
        );
        return true;
      };
      const runtime = createTestRuntime({ spawnChild: () => child });
      await runtime.startPlugin("slow-subscribe", directory);

      const subscription = runtime.startSubscription("slow-subscribe", "feed", {});
      const rejection = subscription.ready.catch((error: Error) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(rejection).resolves.toMatchObject({
        message: expect.stringContaining("timed out"),
      });
      const subscribe = sent.find((message) => message.type === "subscribe");
      expect(sent).toContainEqual({
        type: "unsubscribe",
        subscriptionId: subscribe?.subscriptionId,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns an archive check that outlasts its 30 second budget into a warning and cancels it", async () => {
    vi.useFakeTimers();
    try {
      const { runtime, sent } = await startSilentArchiveGuard();
      const checked = runtime.checkWorkspaceArchive(archiveCheckWorkspace, {
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(checked).resolves.toEqual([
        {
          code: "check_failed",
          // The plugin is named by `plugin`, so the message does not repeat it.
          message: expect.stringMatching(/^Couldn't check this workspace: .*timed out/),
          plugin: { id: "silent-guard", name: "silent-guard" },
        },
      ]);
      expect(sent).toContainEqual({ type: "hook.cancel", requestId: hookRequestId(sent) });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the plugin's archive check when the archive is canceled", async () => {
    const { runtime, sent } = await startSilentArchiveGuard();
    const controller = new AbortController();
    const rejection = runtime
      .checkWorkspaceArchive(archiveCheckWorkspace, { signal: controller.signal })
      .catch(identity);
    controller.abort(new Error("archive canceled"));
    await expect(rejection).resolves.toMatchObject({ message: "archive canceled" });
    expect(sent).toContainEqual({ type: "hook.cancel", requestId: hookRequestId(sent) });
  });

  it("escalates a plugin that ignores graceful shutdown from TERM to KILL", async () => {
    vi.useFakeTimers();
    try {
      const directory = await createPlugin(
        "held-cleanup",
        `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
      );
      const child = createReloadChild("held-cleanup", []);
      const originalSend = child.send.bind(child);
      child.send = (message, callback) => {
        if (message.type !== "shutdown") return originalSend(message, callback);
        callback?.(null);
        return true;
      };
      const signals: Array<NodeJS.Signals | undefined> = [];
      const originalKill = child.kill.bind(child);
      child.kill = (signal?: NodeJS.Signals) => {
        signals.push(signal);
        if (signal === "SIGKILL") return originalKill();
        child.killed = true;
        return true;
      };
      const runtime = createTestRuntime({ spawnChild: () => child });
      await runtime.startPlugin("held-cleanup", directory);

      const stopping = runtime.stopPluginById("held-cleanup");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(signals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(2_000);
      await stopping;
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills a plugin child that fails initialization", async () => {
    const directory = await createPlugin(
      "broken",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const listeners = new Map<string, Array<(message: never) => void>>();
    const child = {
      connected: true,
      killed: false,
      send(message: { type: string }, callback?: (error: Error | null) => void) {
        callback?.(null);
        if (message.type === "initialize") {
          queueMicrotask(() => {
            for (const listener of listeners.get("message") ?? []) {
              listener({ type: "fatal", error: "broken plugin" } as never);
            }
          });
        }
        return true;
      },
      kill() {
        this.killed = true;
        this.connected = false;
        return true;
      },
      disconnect() {
        this.connected = false;
      },
      on(event: string, listener: (message: never) => void) {
        const registered = listeners.get(event) ?? [];
        registered.push(listener);
        listeners.set(event, registered);
        return this;
      },
    };
    const runtime = createTestRuntime({
      spawnChild: () => child,
    });

    await expect(runtime.startPlugin("broken", directory)).rejects.toThrow("broken plugin");

    expect(child.killed).toBe(true);
    await runtime.stopAll();
  });

  it("rejects a server contribution without cleanup", async () => {
    const directory = await createPlugin(
      "missing-cleanup",
      `export default function contribute(plugin: unknown) { void plugin; }`,
    );
    const runtime = createTestRuntime();

    await expect(runtime.startPlugin("missing-cleanup", directory)).rejects.toThrow(
      "must return a cleanup function",
    );
    expect(runtime.catalog()).toEqual([]);
    await runtime.stopAll();
  });

  it("loads the official Linear attachment extension", async () => {
    const directory = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../../plugin-examples/linear",
    );
    const runtime = createTestRuntime({}, undefined, "0.8.0");

    await runtime.startPlugin("linear", directory);

    expect(runtime.catalog().map((plugin) => plugin.id)).toEqual(["linear"]);
    expect(runtime.catalog()[0]?.clientBundle).toContain("Attach Linear issue");
    expect(runtime.catalog()[0]?.clientBundle).not.toContain("LINEAR_API_KEY");
    expect(runtime.catalog()[0]?.clientBundle).not.toContain("api.linear.app");
    await runtime.stopAll();
  });

  it("explains that an index.ts plugin was made for an older Paseo version", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await Promise.all([
      writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id: "legacy" })),
      writeFile(path.join(directory, "index.ts"), "export default function contribute() {}"),
    ]);
    const runtime = createTestRuntime();

    await expect(runtime.startPlugin("legacy", directory)).rejects.toThrow(
      "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
    );
  });

  it("loads a client-only plugin without spawning a subprocess", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await Promise.all([
      writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id: "theme" })),
      writeFile(
        path.join(directory, "index.client.tsx"),
        `export default function contribute(client: any) {
  client.addTheme({ id: "theme", name: "Theme", appearance: "dark", colors: {} });
  return () => undefined;
}`,
      ),
    ]);
    const spawnChild = vi.fn();
    const runtime = createTestRuntime({ spawnChild });

    await runtime.startPlugin("theme", directory);

    expect(spawnChild).not.toHaveBeenCalled();
    expect(runtime.catalog()[0]?.clientBundle).toContain("addTheme");
    expect(runtime.catalog()[0]?.clientBundleHash).toBe(sha256(runtime.catalog()[0]?.clientBundle));
    await runtime.stopAll();
  });

  it("forks the plugin subprocess with windowsHide enabled", async () => {
    const directory = await createPlugin(
      "windows-hide-probe",
      `export default function contribute() { return () => undefined; }`,
    );
    const observedOptions: Array<ForkOptions | undefined> = [];
    const runtime = createTestRuntime({
      spawnChild: () =>
        spawnPluginChild((modulePath, args, options) => {
          observedOptions.push(options);
          return fork(modulePath, args, options);
        }),
    });

    try {
      await runtime.startPlugin("windows-hide-probe", directory);
      expect(observedOptions).toEqual([
        expect.objectContaining({
          stdio: ["ignore", "pipe", "pipe", "ipc"],
          windowsHide: true,
        }),
      ]);
    } finally {
      await runtime.stopAll();
    }
  });

  it("loads separate entries, exposes the client bundle, and invokes the server RPC", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await mkdir(path.join(directory, "shared"));
    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id: "hello" }));
    await writeFile(
      path.join(directory, "index.client.tsx"),
      `import React from "react";
import { Text } from "react-native";
import { defineAttachmentSource } from "@getpaseo/plugin";
import { greetRpc } from "./shared/greet";

const attachments = defineAttachmentSource({
  id: "issues",
  title: "Example issue",
  icon: "CircleDot",
  pickerTitle: "Attach example issue",
  searchPlaceholder: "Search issues",
  search: greetRpc,
});

function HelloSurface() {
  return <Text>Hello from native UI</Text>;
}

function ReviewPanel() {
  return <Text>Workspace review panel</Text>;
}

export default function contribute(client: any) {
  client.addSurface("main", HelloSurface);
  client.addSidebarItem({ id: "hello", title: "Hello", icon: "Sparkles", surface: "main" });
  client.addWorkspacePanel({ id: "review", title: "Review", icon: "Scan", context: "workspace", Component: ReviewPanel });
  client.addCommandCenterItem({ id: "open-review", title: "Open review", icon: "Scan", context: "workspace", onSelect() {} });
  client.addAttachmentSource(attachments);
  return () => undefined;
}`,
    );
    await writeFile(
      path.join(directory, "shared", "greet.ts"),
      `import { z } from "zod";
import { defineRpc } from "@getpaseo/plugin";
export const greetRpc = defineRpc({
  name: "greet",
  input: z.object({ name: z.string() }),
  output: z.object({ message: z.string(), platform: z.string() }),
});`,
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `import { platform } from "node:os";
import { greetRpc } from "./shared/greet";
export default function contribute(server: any) {
  server.handle(greetRpc, async (input: { name: string }) => ({
    message: "Hello, " + input.name,
    platform: platform(),
  }));
  return () => undefined;
}`,
    );
    const runtime = createTestRuntime();

    await runtime.startPlugin("hello", directory);

    const catalog = runtime.catalog();
    expect(catalog).toHaveLength(1);
    expect(catalog[0]?.id).toBe("hello");
    expect(catalog[0]?.clientBundle).toContain("Hello from native UI");
    expect(catalog[0]?.clientBundle).toContain("Attach example issue");
    expect(catalog[0]?.clientBundle).toContain("Workspace review panel");
    expect(catalog[0]?.clientBundle).toContain("Open review");
    expect(catalog[0]?.clientBundle).not.toContain("node:os");
    expect(catalog[0]?.clientBundle).not.toContain("get: () => from[key]");
    await expect(runtime.invoke("hello", "greet", { name: "Paseo" })).resolves.toMatchObject({
      message: "Hello, Paseo",
    });
    await expect(runtime.invoke("hello", "greet", { name: 7 })).rejects.toThrow();

    await runtime.stopAll();
  });

  it("keeps client and server modules in their target runtime", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await Promise.all([
      mkdir(path.join(directory, "client")),
      mkdir(path.join(directory, "server")),
      mkdir(path.join(directory, "shared")),
    ]);
    await Promise.all([
      writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: "split-runtime" }),
        "utf8",
      ),
      writeFile(
        path.join(directory, "index.client.tsx"),
        `import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Surface } from "./client/surface";
export default function contribute(client: PluginClientContext) {
  client.addSurface("main", Surface);
  return () => undefined;
}`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "index.server.ts"),
        `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inspectRpc } from "./shared/inspect";
import { inspectHost } from "./server/inspect";
export default function contribute(server: PluginServerContext) {
  server.handle(inspectRpc, inspectHost);
  return () => undefined;
}`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "client", "surface.tsx"),
        `import React from "react";
import { StyleSheet, Text } from "react-native";

const styles = StyleSheet.create({ label: { fontWeight: "600" } });

export function Surface() {
  return <Text style={styles.label}>Client-only surface</Text>;
}`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "shared", "inspect.ts"),
        `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const inspectRpc = defineRpc({
  name: "inspect",
  input: z.object({}),
  output: z.object({ platform: z.string() }),
});`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "server", "inspect.ts"),
        `import { platform } from "node:os";
import type { z } from "zod";
import { inspectRpc } from "../shared/inspect";

export function inspectHost(_input: z.input<typeof inspectRpc.input>) {
  return { platform: platform() };
}`,
        "utf8",
      ),
    ]);
    const runtime = createTestRuntime();

    await runtime.startPlugin("split-runtime", directory);

    const plugin = runtime.catalog()[0];
    expect(plugin?.clientBundle).toContain("Client-only surface");
    expect(plugin?.clientBundle).not.toContain("node:os");
    expect(plugin?.clientBundleHash).toBe(sha256(plugin?.clientBundle));
    await expect(runtime.invoke("split-runtime", "inspect", {})).resolves.toMatchObject({
      platform: expect.any(String),
    });
    await runtime.stopAll();
  });

  it("rejects server imports from client-only modules", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await Promise.all([
      mkdir(path.join(directory, "client")),
      mkdir(path.join(directory, "server")),
    ]);
    await Promise.all([
      writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: "cross-runtime-import" }),
        "utf8",
      ),
      writeFile(
        path.join(directory, "index.client.tsx"),
        `import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Surface } from "./client/surface";

export default function contribute(client: PluginClientContext) {
  client.addSurface("main", Surface);
  return () => undefined;
}`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "client", "surface.tsx"),
        `import { readSecret } from "../server/secret";
export function Surface() { return readSecret(); }`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "server", "secret.ts"),
        `export function readSecret() { return null; }`,
        "utf8",
      ),
    ]);
    const runtime = createTestRuntime();

    await expect(runtime.startPlugin("cross-runtime-import", directory)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
    await runtime.stopAll();
  });

  it("rejects client imports from server-only modules", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-"));
    temporaryDirectories.push(directory);
    await Promise.all([
      mkdir(path.join(directory, "client")),
      mkdir(path.join(directory, "server")),
      mkdir(path.join(directory, "shared")),
    ]);
    await Promise.all([
      writeFile(
        path.join(directory, "paseo-plugin.json"),
        JSON.stringify({ id: "cross-runtime-import" }),
        "utf8",
      ),
      writeFile(
        path.join(directory, "index.server.ts"),
        `import type { PluginServerContext } from "@getpaseo/plugin/server";
import { inspect } from "./server/inspect";
import { inspectRpc } from "./shared/inspect";

export default function contribute(server: PluginServerContext) {
  server.handle(inspectRpc, inspect);
  return () => undefined;
}`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "shared", "inspect.ts"),
        `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const inspectRpc = defineRpc({
  name: "inspect",
  input: z.object({}),
  output: z.object({}),
});`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "server", "inspect.ts"),
        `import { Surface } from "../client/surface";
export function inspect() { void Surface; return {}; }`,
        "utf8",
      ),
      writeFile(
        path.join(directory, "client", "surface.tsx"),
        `export function Surface() { return null; }`,
        "utf8",
      ),
    ]);
    const runtime = createTestRuntime();

    await expect(runtime.startPlugin("cross-runtime-import", directory)).rejects.toThrow(
      "client-only module cannot be imported into the plugin server bundle",
    );
    await runtime.stopAll();
  });

  it("forwards a handler result for the client to validate against its RPC output schema", async () => {
    const directory = await createPlugin(
      "invalid-output",
      `import { z } from "zod";
import { defineRpc } from "@getpaseo/plugin";
const brokenRpc = defineRpc({
  name: "broken",
  input: z.object({}),
  output: z.object({ value: z.number() }),
});
export default function contribute(plugin: any) {
  plugin.handle(brokenRpc, async () => ({ value: "wrong" }));
  return () => undefined;
}`,
    );
    const runtime = createTestRuntime();

    await runtime.startPlugin("invalid-output", directory);

    await expect(runtime.invoke("invalid-output", "broken", {})).resolves.toEqual({
      value: "wrong",
    });
    await runtime.stopAll();
  });

  it("uses the config key as runtime identity without comparing the manifest id", async () => {
    const directory = await createPlugin(
      "actual",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const runtime = createTestRuntime();

    await runtime.startPlugin("configured", directory);

    expect(runtime.catalog().map((plugin) => plugin.id)).toEqual(["configured"]);
    await runtime.stopAll();
  });

  it("does not publish a plugin when lifecycle intent changes while it starts", async () => {
    const directory = await createPlugin(
      "blocked",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const events: string[] = [];
    const child = createReloadChild("blocked", events);
    const runtime = createTestRuntime({ spawnChild: () => child });

    await expect(
      runtime.startPlugin("blocked", directory, () => events.length === 0),
    ).rejects.toThrow("Plugin start cancelled: blocked");

    expect(runtime.catalog()).toEqual([]);
    expect(events).toEqual(["start:blocked", "shutdown:blocked", "exit:blocked"]);
  });

  it("reports an unexpected subprocess crash and removes its catalog entry", async () => {
    const directory = await createPlugin(
      "crashing",
      `export default function contribute(plugin: unknown) {
  void plugin;
  process.stdout.write("before crash");
  setTimeout(() => process.exit(17), 20);
  return () => undefined;
}`,
    );
    const sessions = createTrackedSessionHost();
    const runtime = createTestRuntime({ sessionHost: sessions.host });
    const crashed = new Promise<string>((resolve) => {
      runtime.subscribe((pluginId, error) => {
        if (pluginId === "crashing" && error) resolve(error);
      });
    });
    await runtime.startPlugin("crashing", directory);

    await expect(crashed).resolves.toBe("Plugin process exited: crashing");
    expect(sessions.active.size).toBe(0);
    expect(runtime.catalog()).toEqual([]);
    expect(runtime.getLogs("crashing").map((entry) => entry.message)).toContain("before crash");
    await expect(runtime.invoke("crashing", "anything", {})).rejects.toThrow(
      "Plugin is not available",
    );
  });

  it("exits a plugin process when its channel to the daemon closes without a shutdown", async () => {
    const directory = await createPlugin(
      "orphaned",
      // A timer keeps the process alive the way a polling plugin does.
      `export default function contribute(plugin: unknown) {
  void plugin;
  const timer = setInterval(() => undefined, 1_000);
  return () => clearInterval(timer);
}`,
    );
    const spawned: Array<ReturnType<typeof spawnObservedPluginProcess>> = [];
    const exits: Array<Promise<number | null>> = [];
    const runtime = createTestRuntime({
      spawnChild: () => {
        const child = spawnObservedPluginProcess(() => undefined);
        exits.push(new Promise((resolve) => child.once("exit", resolve)));
        spawned.push(child);
        return child;
      },
    });
    // If the process never exits (the failure this test catches), do not leave it running.
    onTestFinished(() => {
      for (const child of spawned) if (child.exitCode === null) child.kill("SIGKILL");
    });
    await runtime.startPlugin("orphaned", directory);
    expect(spawned).toHaveLength(1);

    // What the plugin sees when its daemon worker dies: the IPC channel closes, no shutdown request.
    spawned[0]!.disconnect();

    // In a real crash the daemon side is gone, so there is no runtime state left to stop here.
    await expect(exits[0]).resolves.toBe(0);
  });

  it("reports and removes a plugin it terminated for an invalid message", async () => {
    const directory = await createPlugin(
      "invalid-message",
      `export default function contribute(plugin: unknown) {
  void plugin;
  setTimeout(() => process.send?.({ type: "not-a-plugin-message" }), 20);
  return () => undefined;
}`,
    );
    const sessions = createTrackedSessionHost();
    const runtime = createTestRuntime({ sessionHost: sessions.host });
    const exited = new Promise<string>((resolve) => {
      runtime.subscribe((pluginId, error) => {
        if (pluginId === "invalid-message" && error) resolve(error);
      });
    });
    await runtime.startPlugin("invalid-message", directory);

    // The runtime kills the process; it must then treat it like any other exited plugin.
    await expect(exited).resolves.toBe("Plugin process exited: invalid-message");
    expect(sessions.active.size).toBe(0);
    expect(runtime.catalog()).toEqual([]);
    expect(
      pluginMessages(runtime, "invalid-message").some((message) =>
        message.includes("sent an invalid message"),
      ),
    ).toBe(true);
    await expect(runtime.invoke("invalid-message", "anything", {})).rejects.toThrow(
      "Plugin is not available",
    );
  });

  it("re-attaches a plugin session when the daemon closes the socket under a live child", async () => {
    const directory = await createPlugin(
      "reattaching",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const sessions = createTrackedSessionHost();
    const runtime = createTestRuntime({ sessionHost: sessions.host });
    await runtime.startPlugin("reattaching", directory);

    expect(sessions.active.size).toBe(1);
    expect(sessions.hellos).toHaveLength(1);
    const first = [...sessions.active][0] as PluginSessionSocket;

    // What an expired lease does: drop the socket, leave the process running.
    first.close(1000, "expired application lease");

    // A second handshake, not just a second attachment: the client really redialled.
    await sessions.waitForHellos(2);

    expect(sessions.active.size).toBe(1);
    expect([...sessions.active][0]).not.toBe(first);
    await runtime.stopAll();
    expect(sessions.active.size).toBe(0);
  });

  it("replaces a closed plugin session only once the child sends a fresh hello", async () => {
    const directory = await createPlugin(
      "lazy-reattach",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const sessions = createTrackedSessionHost();
    const child = createReloadChild("lazy-reattach", []);
    const runtime = createTestRuntime({ spawnChild: () => child, sessionHost: sessions.host });
    await runtime.startPlugin("lazy-reattach", directory);
    const first = [...sessions.active][0] as PluginSessionSocket;
    // This child is a stub with no real client, so no handshake has happened.
    expect(sessions.hellos).toHaveLength(0);

    first.close(1000, "expired application lease");
    expect(sessions.active.size).toBe(0);

    // Frames the child had already queued belong to the session that just died.
    // Standing a socket up for one would leave it unspoken to until the host's
    // hello timeout closed it, and that close would stand up another.
    child.emitMessage({
      type: "paseo_frame",
      data: JSON.stringify({ type: "session", message: { type: "ping" } }),
      isBinary: false,
    });
    expect(sessions.active.size).toBe(0);

    child.emitMessage({
      type: "paseo_frame",
      data: JSON.stringify({
        type: "hello",
        clientId: "plugin:lazy-reattach",
        clientType: "cli",
        protocolVersion: 1,
      }),
      isBinary: false,
    });
    await sessions.waitForHellos(1);

    expect(sessions.active.size).toBe(1);
    expect([...sessions.active][0]).not.toBe(first);
    await runtime.stopAll();
    expect(sessions.active.size).toBe(0);
  });

  it("attaches no replacement session when the plugin is stopped", async () => {
    const directory = await createPlugin(
      "stopping",
      `export default function contribute(plugin: unknown) { void plugin; return () => undefined; }`,
    );
    const sessions = createTrackedSessionHost();
    const runtime = createTestRuntime({ sessionHost: sessions.host });
    await runtime.startPlugin("stopping", directory);
    expect(sessions.active.size).toBe(1);

    await runtime.stopPluginById("stopping");

    expect(runtime.getLogs("stopping").map((entry) => entry.message)).not.toContain(
      "[paseo] Re-attached plugin session",
    );
    expect(sessions.active.size).toBe(0);
  });
  it("closes an in-flight replacement when the plugin stops before attachment completes", async () => {
    const directory = await createPlugin(
      "stopping-redial",
      `export default function contribute() { return () => undefined; }`,
    );
    const child = createReloadChild("stopping-redial", []);
    const sessions = createTrackedSessionHost();
    let finishAttachment!: () => void;
    const attachmentHeld = new Promise<void>((resolve) => {
      finishAttachment = resolve;
    });
    let replacementAttached!: (socket: PluginSessionSocket) => void;
    const replacementStarted = new Promise<PluginSessionSocket>((resolve) => {
      replacementAttached = resolve;
    });
    let attachments = 0;
    const runtime = createTestRuntime({
      spawnChild: () => child,
      sessionHost: {
        ...sessions.host,
        async attachPluginSocket(pluginId, socket) {
          const attachment = await sessions.host.attachPluginSocket(pluginId, socket);
          attachments += 1;
          if (attachments === 2) {
            replacementAttached(socket);
            await attachmentHeld;
          }
          return attachment;
        },
      },
    });
    try {
      await runtime.startPlugin("stopping-redial", directory);
      const first = [...sessions.active][0] as PluginSessionSocket;
      first.close();
      child.emitMessage({
        type: "paseo_frame",
        data: JSON.stringify({ type: "hello" }),
        isBinary: false,
      });
      const replacement = await replacementStarted;
      const replacementClosed = new Promise<void>((resolve) => replacement.once("close", resolve));
      await runtime.stopPluginById("stopping-redial");
      finishAttachment();
      await replacementClosed;
      expect(sessions.active.size).toBe(0);
      expect(sessions.hellos).toEqual([]);
      expect(runtime.catalog()).toEqual([]);
      child.emitMessage({
        type: "paseo_frame",
        data: JSON.stringify({ type: "hello" }),
        isBinary: false,
      });
      expect(attachments).toBe(2);
    } finally {
      finishAttachment();
      await runtime.stopAll();
    }
  });
});

it("rejects a usage source without discovery at registration", async () => {
  const directory = await createPlugin(
    "missing-discovery",
    `
export default function contribute(server) {
  server.registerUsageSource({
    id: "missing-discovery",
    label: "Missing discovery",
    input: { parseAsync: async (value) => value },
    fetch: async () => ({ status: "available", windows: [] }),
  });
  return () => {};
}
`,
  );
  const runtime = createTestRuntime();
  try {
    await expect(runtime.startPlugin("missing-discovery", directory)).rejects.toThrow(
      "Invalid usage source: missing-discovery",
    );
  } finally {
    await runtime.stopAll();
  }
});

it.each([
  { label: "empty string", value: '[""]' },
  { label: "whitespace-only string", value: '["   "]' },
  { label: "non-string element", value: "[123]" },
])("rejects invalid locatorEnvKeys ($label) at usage source registration", async ({ value }) => {
  const directory = await createPlugin(
    "invalid-locator-env-keys",
    `
export default function contribute(server) {
  server.registerUsageSource({
    id: "invalid-locators",
    label: "Invalid locators",
    locatorEnvKeys: ${value},
    input: { parseAsync: async (value) => value },
    discover: async () => [],
    fetch: async () => ({ status: "available", windows: [] }),
  });
  return () => {};
}
`,
  );
  const runtime = createTestRuntime();
  try {
    await expect(runtime.startPlugin("invalid-locator-env-keys", directory)).rejects.toThrow(
      "Invalid usage source: invalid-locators",
    );
  } finally {
    await runtime.stopAll();
  }
});

const examplesDirectory = fileURLToPath(
  new URL("../../../../../plugin-examples/", import.meta.url),
);
// The Markdown example owns npm preparation in the real app fixture:
// packages/app/e2e/browser/plugin-file-panel-examples.spec.ts.
const examples = (await readdir(examplesDirectory, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && entry.name !== "markdown-panel")
  .map((entry) => entry.name);

const exampleDaemonVersions: Record<string, string> = {
  "sidebar-views": "0.16.0",
  notifications: "0.18.0-beta.1",
  "tunnel-provider": "0.18.0-beta.1",
  "workspace-layout": "0.19.0",
};

it.each(examples)("builds and loads the %s plugin example", async (example) => {
  const settingsDirectory = await mkdtemp(path.join(tmpdir(), "paseo-example-settings-"));
  temporaryDirectories.push(settingsDirectory);
  const runtime = createTestRuntime(
    { settingsDirectory },
    undefined,
    exampleDaemonVersions[example] ?? resolveDaemonVersion(import.meta.url),
  );
  try {
    await runtime.startPlugin(example, path.join(examplesDirectory, example));
    expect(runtime.catalog()).toMatchObject([{ id: example }]);
    expect(pluginMessages(runtime, example)).toContain("[paseo] Plugin ready");
  } finally {
    await runtime.stopAll();
  }
});

it("does not initialize a plugin cancelled during compilation", async () => {
  const directory = await createPlugin("cancelled-build", "export default () => {};");
  const marker = path.join(directory, "initialized.txt");
  await writeFile(
    path.join(directory, "index.server.ts"),
    `
import { writeFileSync } from "node:fs";
export default function contribute() {
  writeFileSync(${JSON.stringify(marker)}, "initialized");
  return () => {};
}`,
  );
  const runtime = createTestRuntime();
  let allowed = true;
  try {
    const loading = runtime.startPlugin("cancelled-build", directory, () => allowed);
    allowed = false;
    await expect(loading).rejects.toThrow("Plugin start cancelled: cancelled-build");
    expect(await readTextIfPresent(marker)).toBeNull();
    expect(runtime.catalog()).toEqual([]);
  } finally {
    await runtime.stopAll();
  }
});

describe("async plugin contribution", () => {
  it("is ready only after setup finishes, then runs the resolved cleanup on stop", async () => {
    const directory = await createPlugin("async-setup", "export default () => {};");
    const setup = path.join(directory, "setup.txt");
    const cleaned = path.join(directory, "cleaned.txt");
    await writeFile(
      path.join(directory, "index.server.ts"),
      `import { writeFileSync } from "node:fs";
export default async function contribute(server) {
  // A send that waits on the daemon must not deadlock startup.
  const sent = await server.notifications.send({ title: "Starting", body: "Opening storage" });
  writeFileSync(${JSON.stringify(setup)}, sent.status);
  return () => writeFileSync(${JSON.stringify(cleaned)}, "cleaned");
}`,
    );
    const runtime = createTestRuntime();
    try {
      await runtime.startPlugin("async-setup", directory);
      expect(await readTextIfPresent(setup)).toBe("sent");
      expect(await readTextIfPresent(cleaned)).toBeNull();
      await runtime.stopPluginById("async-setup");
      await expect.poll(() => readTextIfPresent(cleaned)).toBe("cleaned");
    } finally {
      await runtime.stopAll();
    }
  });

  it.each([
    {
      outcome: "rejects",
      body: `throw new Error("database is locked");`,
      error: "database is locked",
    },
    {
      outcome: "resolves to no cleanup",
      body: "",
      error: "Plugin contribution must return a cleanup function",
    },
  ])("fails the load when setup $outcome", async ({ body, error }) => {
    const directory = await createPlugin(
      "async-failure",
      `export default async function contribute() {
  await null;
  ${body}
}`,
    );
    const runtime = createTestRuntime();
    try {
      await expect(runtime.startPlugin("async-failure", directory)).rejects.toThrow(error);
      expect(runtime.catalog()).toEqual([]);
    } finally {
      await runtime.stopAll();
    }
  });
});

describe("open-hook launch wrap across plugins", () => {
  type OpenInput = Record<string, unknown> & { wrap?: string[] };

  function createHookChild(name: string, hooks: string[], onHook: (input: OpenInput) => unknown) {
    const child = createReloadChild(name, []);
    const send = child.send.bind(child);
    child.send = (message, callback) => {
      if (message.type === "initialize") {
        callback?.(null);
        queueMicrotask(() =>
          child.emitMessage({ type: "ready", methods: [], providers: [], hooks }),
        );
        return true;
      }
      if (message.type === "hook") {
        callback?.(null);
        const { requestId, input } = message as unknown as { requestId: string; input: OpenInput };
        queueMicrotask(() =>
          child.emitMessage({ type: "result", requestId, output: onHook(input) }),
        );
        return true;
      }
      return send(message, callback);
    };
    return child;
  }

  const request = {
    agentId: "agent",
    workspaceId: null,
    provider: "codex",
    cwd: "/project",
    reason: "resume" as const,
    purpose: "interactive" as const,
    env: {},
    title: null,
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    mcpServers: {},
  };

  // Ids sort like paseo-safehouse before zerosub, so the sandbox plugin runs first.
  async function openWith(later: (input: OpenInput) => unknown) {
    const calls: string[] = [];
    // Started in the opposite order to their ids: the runtime orders hooks by id, not start order.
    const children = [
      createHookChild("zerosub", ["agent.open.before"], (input) => {
        calls.push("zerosub");
        return later(input);
      }),
      createHookChild("paseo-safehouse", ["agent.open.before"], (input) => {
        calls.push("paseo-safehouse");
        return { ...input, wrap: ["/opt/safehouse/bin/safehouse", "--profile", "a b"] };
      }),
    ];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! });
    await runtime.startPlugin("zerosub", await createPlugin("zerosub", "export default {}"));
    await runtime.startPlugin(
      "paseo-safehouse",
      await createPlugin("paseo-safehouse", "export default {}"),
    );
    try {
      return await runtime.before("agent.open.before", request);
    } finally {
      expect(calls).toEqual(["paseo-safehouse", "zerosub"]);
      await runtime.stopAll();
    }
  }

  it("keeps the first plugin's wrap when a later plugin omits it", async () => {
    const result = await openWith(({ wrap: _wrap, ...input }) => ({
      ...input,
      env: { LATER: "1" },
    }));
    expect(result).toMatchObject({
      wrap: ["/opt/safehouse/bin/safehouse", "--profile", "a b"],
      env: { LATER: "1" },
    });
  });

  it("passes when a later plugin returns the same wrap", async () => {
    const result = await openWith((input) => input);
    expect(result.wrap).toEqual(["/opt/safehouse/bin/safehouse", "--profile", "a b"]);
  });

  it("fails the open when a later plugin returns a different wrap", async () => {
    await expect(
      openWith((input) => ({ ...input, wrap: ["/usr/bin/other-sandbox"] })),
    ).rejects.toThrow(/Plugin zerosub agent.open.before failed: .*cannot change a wrap/u);
  });
});

describe("worktree manager & tunnel output evolvability", () => {
  it("strips unknown keys on worktree manager create, remove, and restore results", async () => {
    function createWorktreeChild(outputs: Record<string, unknown>) {
      const child = createReloadChild("wt-manager", []);
      const send = child.send.bind(child);
      child.send = (message, callback) => {
        if (message.type === "initialize") {
          callback?.(null);
          queueMicrotask(() =>
            child.emitMessage({
              type: "ready",
              methods: [],
              providers: [],
              worktreeManager: { hasRemove: true, hasRestore: true },
            }),
          );
          return true;
        }
        if (
          message.type === "worktree.create" ||
          message.type === "worktree.remove" ||
          message.type === "worktree.restore"
        ) {
          callback?.(null);
          const { requestId } = message as unknown as { requestId: string };
          queueMicrotask(() =>
            child.emitMessage({
              type: "result",
              requestId,
              output: outputs[message.type],
            }),
          );
          return true;
        }
        return send(message, callback);
      };
      return child;
    }

    const child = createWorktreeChild({
      "worktree.create": { type: "created", path: "/repo/.wt/a", metadata: { v: 2 } },
      "worktree.remove": { type: "removed", reclaimedBytes: 1024 },
      "worktree.restore": { type: "restored", path: "/repo/.wt/a", reattached: true },
    });
    const runtime = createTestRuntime({ spawnChild: () => child });
    await runtime.startPlugin("wt-manager", await createPlugin("wt-manager", "export default {}"));
    try {
      await expect(
        runtime.createWorktree({
          repoRoot: "/repo",
          sourceCheckout: "/repo",
          branch: "feat",
          slug: "feat",
          suggestedPath: "/repo/.wt/a",
          kind: "branch-off",
          baseRef: "main",
          untrusted: false,
        }),
      ).resolves.toEqual({ pluginId: "wt-manager", path: "/repo/.wt/a" });
      await expect(
        runtime.removeWorktree(
          {
            repoRoot: "/repo",
            path: "/repo/.wt/a",
            branch: "feat",
            reason: "archive",
            untrusted: false,
          },
          { preferredPluginId: "wt-manager" },
        ),
      ).resolves.toEqual({ pluginId: "wt-manager" });
      await expect(
        runtime.restoreWorktree(
          {
            repoRoot: "/repo",
            path: "/repo/.wt/a",
            branch: "feat",
            baseRef: "main",
            untrusted: false,
          },
          { preferredPluginId: "wt-manager" },
        ),
      ).resolves.toEqual({ pluginId: "wt-manager", path: "/repo/.wt/a" });
    } finally {
      await runtime.stopAll();
    }
  });

  it("strips unknown fields on tunnel schemas while keeping intra-daemon IPC envelopes strict", async () => {
    const {
      PluginProcessMessageSchema,
      PluginProcessRequestSchema,
      TunnelEventSchema,
      TunnelProviderStatusSchema,
      TunnelTargetSchema,
    } = await import("./plugin-process-protocol.js");

    expect(
      TunnelTargetSchema.parse({
        id: "t1",
        host: "127.0.0.1",
        port: 3000,
        futureTargetField: "ignored",
      }),
    ).toEqual({ id: "t1", host: "127.0.0.1", port: 3000 });

    expect(
      TunnelProviderStatusSchema.parse({
        status: "available",
        detail: "ok",
        latencyMs: 5,
      }),
    ).toEqual({ status: "available", detail: "ok" });

    expect(
      TunnelEventSchema.parse({
        type: "ready",
        url: "https://tunnel.example",
        region: "us-east",
      }),
    ).toEqual({ type: "ready", url: "https://tunnel.example" });

    expect(() =>
      PluginProcessRequestSchema.parse({ type: "shutdown", unexpected: true }),
    ).toThrow();
    expect(() =>
      PluginProcessMessageSchema.parse({ type: "fatal", error: "boom", unexpected: true }),
    ).toThrow();
  });

  it("drops and warns on unknown TunnelEvent variants in a real plugin subprocess without aborting the tunnel", async () => {
    const dir = await createPlugin(
      "tunnel-evolvable",
      `export default function contribute(server) {
        return server.registerTunnelProvider({
          id: "future-tunnel",
          label: "Future Tunnel",
          async status() {
            return { status: "available", detail: "v2", region: "eu" };
          },
          async open(_target, { report, signal }) {
            report({ type: "connecting", detail: "starting", attempt: 1 });
            report({ type: "metrics", bytesOut: 42 });
            report({ type: "ready", url: "https://ok.example.test", region: "eu" });
            await new Promise((resolve) => {
              if (signal.aborted) return resolve();
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        });
      }`,
    );

    const runtime = createTestRuntime();
    await runtime.startPlugin("tunnel-evolvable", dir);
    const events: unknown[] = [];
    const closed: Array<string | undefined> = [];
    try {
      await expect(
        runtime.getTunnelProviderStatus("tunnel-evolvable", "future-tunnel"),
      ).resolves.toEqual({
        status: "available",
        detail: "v2",
      });

      const handle = runtime.openTunnel(
        "tunnel-evolvable",
        "future-tunnel",
        "exp-1",
        { id: "exp-1", host: "127.0.0.1", port: 8080 },
        {
          onEvent: (event) => events.push(event),
          onClosed: (error) => closed.push(error),
        },
      );

      await vi.waitFor(() => {
        expect(events).toEqual([
          { type: "connecting", detail: "starting" },
          { type: "ready", url: "https://ok.example.test" },
        ]);
      });
      expect(closed).toEqual([]);
      await handle.close();
    } finally {
      await runtime.stopAll();
    }
  });
});

describe("indexed hook and worktree manager dispatch", () => {
  interface MockPluginChildOptions {
    hooks?: string[];
    worktreeManager?: { hasRemove: boolean; hasRestore: boolean } | null;
    onHook?: (name: string, input: unknown) => { output?: unknown; error?: string } | undefined;
    onWorktreeCreate?: (request: unknown) => { output?: unknown; error?: string } | undefined;
  }

  function createIndexedChild(name: string, options: MockPluginChildOptions = {}) {
    const child = createReloadChild(name, []);
    const baseSend = child.send.bind(child);
    let sentMessages = 0;
    child.send = (message, callback) => {
      if (message.type === "initialize") {
        callback?.(null);
        queueMicrotask(() =>
          child.emitMessage({
            type: "ready",
            methods: [],
            providers: [],
            hooks: options.hooks ?? [],
            worktreeManager: options.worktreeManager ?? null,
          }),
        );
        return true;
      }
      if (message.type === "hook") {
        sentMessages += 1;
        callback?.(null);
        const {
          requestId,
          name: hookName,
          input,
        } = message as unknown as {
          requestId: string;
          name: string;
          input: unknown;
        };
        const response = options.onHook?.(hookName, input);
        queueMicrotask(() => {
          if (response?.error) {
            child.emitMessage({ type: "error", requestId, error: response.error });
          } else {
            child.emitMessage({ type: "result", requestId, output: response?.output });
          }
        });
        return true;
      }
      if (message.type === "worktree.create") {
        sentMessages += 1;
        callback?.(null);
        const { requestId, request } = message as unknown as {
          requestId: string;
          request: unknown;
        };
        const response = options.onWorktreeCreate?.(request);
        queueMicrotask(() => {
          if (response?.error) {
            child.emitMessage({ type: "error", requestId, error: response.error });
          } else {
            child.emitMessage({ type: "result", requestId, output: response?.output ?? null });
          }
        });
        return true;
      }
      return baseSend(message, callback);
    };
    return Object.assign(child, {
      getSentCount: () => sentMessages,
      crash: () => {
        child.connected = false;
        child.emitMessage({ type: "paseo_close" });
        child.kill();
      },
    });
  }

  const sampleAgentEvent: PluginHookEvents["agent.create.after"] = {
    agent: {
      id: "agent-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/project",
      title: "Test",
      background: false,
      metadata: {},
    },
  };

  const sampleWorktreeAfter: PluginHookPayload<"worktree.create.after"> = {
    worktree: {
      path: "/repo/.worktrees/test",
      branch: "feat/test",
      sourceCheckout: "/repo",
      untrusted: false,
    },
  };

  const sampleWorktreeCreate: PluginWorktreeCreateInput = {
    repoRoot: "/repo",
    sourceCheckout: "/repo",
    branch: "feat/test",
    slug: "feat-test",
    path: "/repo/.worktrees/test",
    kind: "branch-off",
    baseRef: "main",
    untrusted: false,
  };

  const sampleCommandBefore: PluginWireBeforeRequests["command.run.before"] = {
    workspaceId: "ws-1",
    cwd: "/project",
    purpose: "setup",
    command: "echo test",
    env: {},
  };

  it("keeps other worktree managers available when a plugin stops before it is published", async () => {
    const worktreeManager = { hasRemove: true, hasRestore: true };
    const children = [
      createIndexedChild("published", { worktreeManager }),
      createIndexedChild("waiting", { worktreeManager }),
    ];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    const turn = Promise.withResolvers<void>();
    try {
      await runtime.startPlugin("published", await createPlugin("published", "export default {}"));
      const waiting = runtime.startPlugin(
        "waiting",
        await createPlugin("waiting", "export default {}"),
        () => true,
        turn.promise,
      );
      const cancelled = expect(waiting).rejects.toThrow("Plugin start cancelled: waiting");
      await vi.waitFor(async () => expect(await runtime.stopPluginById("waiting")).toBe(true));
      turn.resolve();
      await cancelled;
      expect(runtime.hasWorktreeManager({ operation: "remove" })).toBe(true);
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(true);
    } finally {
      turn.resolve();
      await runtime.stopAll();
    }
  });

  it("dispatches emit, wait, and before in localeCompare order and skips unsubscribed plugins", async () => {
    const order: string[] = [];
    const unsubscribed = createIndexedChild("aaa-unsubscribed", {
      hooks: ["agent.close.after"],
      onHook: (hookName) => {
        order.push(`aaa-unsubscribed:${hookName}`);
        return { output: undefined };
      },
    });
    const zeta = createIndexedChild("zeta", {
      hooks: ["agent.create.after", "worktree.create.after", "command.run.before"],
      onHook: (hookName, input) => {
        order.push(`zeta:${hookName}`);
        if (hookName === "command.run.before") {
          const req = input as PluginWireBeforeRequests["command.run.before"];
          return { output: { ...req, env: { ...req.env, ORDER: `${req.env.ORDER ?? ""}zeta` } } };
        }
        return { output: undefined };
      },
    });
    const alpha = createIndexedChild("alpha", {
      hooks: ["agent.create.after", "worktree.create.after", "command.run.before"],
      onHook: (hookName, input) => {
        order.push(`alpha:${hookName}`);
        if (hookName === "command.run.before") {
          const req = input as PluginWireBeforeRequests["command.run.before"];
          return { output: { ...req, env: { ...req.env, ORDER: `${req.env.ORDER ?? ""}alpha,` } } };
        }
        return { output: undefined };
      },
    });
    const mid = createIndexedChild("mid", {
      hooks: ["agent.create.after", "worktree.create.after", "command.run.before"],
      onHook: (hookName, input) => {
        order.push(`mid:${hookName}`);
        if (hookName === "command.run.before") {
          const req = input as PluginWireBeforeRequests["command.run.before"];
          return { output: { ...req, env: { ...req.env, ORDER: `${req.env.ORDER ?? ""}mid,` } } };
        }
        return { output: undefined };
      },
    });

    const children = [unsubscribed, zeta, alpha, mid];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    try {
      await runtime.startPlugin(
        "aaa-unsubscribed",
        await createPlugin("aaa-unsubscribed", "export default {}"),
      );
      await runtime.startPlugin("zeta", await createPlugin("zeta", "export default {}"));
      await runtime.startPlugin("alpha", await createPlugin("alpha", "export default {}"));
      await runtime.startPlugin("mid", await createPlugin("mid", "export default {}"));

      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      expect(order).toEqual([
        "alpha:agent.create.after",
        "mid:agent.create.after",
        "zeta:agent.create.after",
      ]);

      order.length = 0;
      await runtime.wait("worktree.create.after", sampleWorktreeAfter);
      expect(order).toEqual([
        "alpha:worktree.create.after",
        "mid:worktree.create.after",
        "zeta:worktree.create.after",
      ]);

      order.length = 0;
      const result = await runtime.before("command.run.before", sampleCommandBefore);
      expect(order).toEqual([
        "alpha:command.run.before",
        "mid:command.run.before",
        "zeta:command.run.before",
      ]);
      expect(result.env).toEqual({ ORDER: "alpha,mid,zeta" });
      expect(unsubscribed.getSentCount()).toBe(0);
    } finally {
      await runtime.stopAll();
    }
  });

  it("takes the unsubscribed no-op fast path without messaging any plugin", async () => {
    const childA = createIndexedChild("plugin-a", { hooks: [] });
    const childB = createIndexedChild("plugin-b", { hooks: ["agent.close.after"] });
    const children = [childA, childB];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    try {
      await runtime.startPlugin("plugin-a", await createPlugin("plugin-a", "export default {}"));
      await runtime.startPlugin("plugin-b", await createPlugin("plugin-b", "export default {}"));

      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      await runtime.wait("worktree.create.after", sampleWorktreeAfter);
      const beforeResult = await runtime.before("command.run.before", sampleCommandBefore);
      expect(beforeResult).toEqual(sampleCommandBefore);
      expect(runtime.hasWorktreeManager()).toBe(false);
      expect(runtime.hasWorktreeManager({ operation: "remove" })).toBe(false);
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(false);
      expect(runtime.hasWorktreeManager({ preferredPluginId: "plugin-a" })).toBe(false);
      expect(await runtime.createWorktree(sampleWorktreeCreate)).toBeNull();

      expect(childA.getSentCount()).toBe(0);
      expect(childB.getSentCount()).toBe(0);
    } finally {
      await runtime.stopAll();
    }
  });

  it("honors a later plugin subscribing during an awaited hook", async () => {
    const later = createIndexedChild("b-later", {
      hooks: [],
      onHook: (_name, input) => ({
        output: { ...(input as typeof sampleCommandBefore), env: { RESULT: "changed" } },
      }),
    });
    const earlier = createIndexedChild("a-earlier", {
      hooks: ["command.run.before"],
      onHook: (_name, input) => {
        later.emitMessage({ type: "hooks.changed", hooks: ["command.run.before"] });
        return { output: input };
      },
    });
    const children = [earlier, later];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    try {
      await runtime.startPlugin("a-earlier", await createPlugin("a-earlier", "export default {}"));
      await runtime.startPlugin("b-later", await createPlugin("b-later", "export default {}"));
      await expect(
        runtime.before("command.run.before", sampleCommandBefore),
      ).resolves.toMatchObject({ env: { RESULT: "changed" } });
    } finally {
      await runtime.stopAll();
    }
  });

  it("short-circuits before and wait when an earlier plugin fails", async () => {
    const calls: string[] = [];
    const first = createIndexedChild("a-first", {
      hooks: ["command.run.before", "worktree.create.after"],
      onHook: (hookName) => {
        calls.push(`a-first:${hookName}`);
        return { error: "boom" };
      },
    });
    const second = createIndexedChild("b-second", {
      hooks: ["command.run.before", "worktree.create.after"],
      onHook: (hookName, input) => {
        calls.push(`b-second:${hookName}`);
        return { output: input };
      },
    });
    const children = [second, first];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    try {
      await runtime.startPlugin("b-second", await createPlugin("b-second", "export default {}"));
      await runtime.startPlugin("a-first", await createPlugin("a-first", "export default {}"));

      await expect(runtime.before("command.run.before", sampleCommandBefore)).rejects.toThrow(
        "Plugin a-first command.run.before failed: boom",
      );
      expect(calls).toEqual(["a-first:command.run.before"]);

      calls.length = 0;
      await expect(runtime.wait("worktree.create.after", sampleWorktreeAfter)).rejects.toThrow(
        "Plugin a-first worktree.create.after failed: boom",
      );
      expect(calls).toEqual(["a-first:worktree.create.after"]);
      expect(second.getSentCount()).toBe(0);
    } finally {
      await runtime.stopAll();
    }
  });

  it("updates hook indexes across hooks.changed, duplicate hooks, reload, unload, and crash", async () => {
    const calls: string[] = [];
    const alphaV1 = createIndexedChild("alpha", {
      hooks: ["agent.create.after", "agent.create.after"],
      onHook: () => {
        calls.push("alpha-v1");
        return { output: undefined };
      },
    });
    const beta = createIndexedChild("beta", {
      hooks: [],
      onHook: () => {
        calls.push("beta");
        return { output: undefined };
      },
    });
    const alphaV2 = createIndexedChild("alpha", {
      hooks: ["agent.create.after"],
      onHook: () => {
        calls.push("alpha-v2");
        return { output: undefined };
      },
    });
    const children = [alphaV1, beta, alphaV2];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    const alphaDir = await createPlugin("alpha", "export default {}");
    const betaDir = await createPlugin("beta", "export default {}");
    try {
      await runtime.startPlugin("alpha", alphaDir);
      await runtime.startPlugin("beta", betaDir);

      // Duplicate hook entries in ready.hooks only invoke the plugin once.
      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      expect(calls).toEqual(["alpha-v1"]);

      // Dynamic hooks.changed adds beta and removes alpha.
      calls.length = 0;
      beta.emitMessage({
        type: "hooks.changed",
        hooks: ["agent.create.after", "agent.create.after"],
      });
      alphaV1.emitMessage({ type: "hooks.changed", hooks: [] });
      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      expect(calls).toEqual(["beta"]);

      // Reload alpha (stop + start) re-indexes it before beta in localeCompare order.
      calls.length = 0;
      await runtime.stopPluginById("alpha");
      await runtime.startPlugin("alpha", alphaDir);
      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      expect(calls).toEqual(["alpha-v2", "beta"]);

      // Crash beta and verify it is removed from the hook index.
      calls.length = 0;
      beta.crash();
      await new Promise((resolve) => setTimeout(resolve, 20));
      runtime.emit("agent.create.after", sampleAgentEvent);
      await runtime.drainEvents();
      expect(calls).toEqual(["alpha-v2"]);
    } finally {
      await runtime.stopAll();
    }
  });

  it("maintains sorted worktreeManagers and O(1) capability checks across lifecycle changes", async () => {
    const calls: string[] = [];
    const managerB = createIndexedChild("mgr-b", {
      worktreeManager: { hasRemove: false, hasRestore: true },
      onWorktreeCreate: () => {
        calls.push("mgr-b");
        return { output: { type: "created", path: "/wt/from-b" } };
      },
    });
    const managerA = createIndexedChild("mgr-a", {
      worktreeManager: { hasRemove: true, hasRestore: false },
      onWorktreeCreate: () => {
        calls.push("mgr-a");
        return { output: null };
      },
    });
    const managerC = createIndexedChild("mgr-c", {
      worktreeManager: { hasRemove: false, hasRestore: false },
      onWorktreeCreate: () => {
        calls.push("mgr-c");
        return { output: { type: "created", path: "/wt/from-c" } };
      },
    });
    const nonManager = createIndexedChild("aaa-other", { worktreeManager: null });

    const children = [managerB, managerA, managerC, nonManager];
    const runtime = createTestRuntime({ spawnChild: () => children.shift()! as never });
    try {
      await runtime.startPlugin("mgr-b", await createPlugin("mgr-b", "export default {}"));
      await runtime.startPlugin("mgr-a", await createPlugin("mgr-a", "export default {}"));
      await runtime.startPlugin("mgr-c", await createPlugin("mgr-c", "export default {}"));
      await runtime.startPlugin("aaa-other", await createPlugin("aaa-other", "export default {}"));

      expect(runtime.hasWorktreeManager()).toBe(true);
      expect(runtime.hasWorktreeManager({ operation: "remove" })).toBe(true);
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(true);
      expect(runtime.hasWorktreeManager({ operation: "remove", preferredPluginId: "mgr-a" })).toBe(
        true,
      );
      expect(runtime.hasWorktreeManager({ operation: "remove", preferredPluginId: "mgr-b" })).toBe(
        false,
      );

      // Runs mgr-a (returns null) -> mgr-b (creates) and short-circuits before mgr-c.
      const created = await runtime.createWorktree(sampleWorktreeCreate);
      expect(created).toEqual({ pluginId: "mgr-b", path: "/wt/from-b" });
      expect(calls).toEqual(["mgr-a", "mgr-b"]);
      expect(managerC.getSentCount()).toBe(0);
      expect(nonManager.getSentCount()).toBe(0);

      // Dynamic worktree_manager.changed transitions update capability counts and ordering.
      managerA.emitMessage({
        type: "worktree_manager.changed",
        worktreeManager: { hasRemove: false, hasRestore: false },
      });
      expect(runtime.hasWorktreeManager({ operation: "remove" })).toBe(false);
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(true);

      managerB.emitMessage({ type: "worktree_manager.changed", worktreeManager: null });
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(false);
      expect(runtime.hasWorktreeManager()).toBe(true);

      calls.length = 0;
      const createdAfterChange = await runtime.createWorktree(sampleWorktreeCreate);
      expect(createdAfterChange).toEqual({ pluginId: "mgr-c", path: "/wt/from-c" });
      expect(calls).toEqual(["mgr-a", "mgr-c"]);

      await runtime.stopAll();
      expect(runtime.hasWorktreeManager()).toBe(false);
      expect(runtime.hasWorktreeManager({ operation: "remove" })).toBe(false);
      expect(runtime.hasWorktreeManager({ operation: "restore" })).toBe(false);
      expect(await runtime.createWorktree(sampleWorktreeCreate)).toBeNull();
    } finally {
      await runtime.stopAll();
    }
  });
});

describe("startup publication order", () => {
  const source = "export default function contribute() { return () => {}; }";

  function sharedLogin(pluginId: string) {
    return {
      id: "shared-login",
      label: pluginId,
      methods: [{ id: "token", label: "Token" }],
      supportsRevoke: false,
    };
  }

  // Children in spawn order, plus the plugin IDs that reached initialization.
  function createChildren(ready: (pluginId: string) => object | Promise<object> = () => ({})) {
    const events: string[] = [];
    const launched: string[] = [];
    const children: ReturnType<typeof createReloadChild>[] = [];
    const spawnChild = () => {
      const child = createReloadChild("child", events, [], [], (pluginId) => {
        launched.push(pluginId);
        return ready(pluginId);
      });
      children.push(child);
      return child;
    };
    return { events, launched, children, spawnChild };
  }

  async function settled(starting: Promise<void>): Promise<void> {
    await Promise.allSettled([starting]);
  }

  // A plugin that launched and gave its slot back has initialized and now waits for its turn.
  async function waitForTurnQueue(
    fake: ReturnType<typeof createChildren>,
    slots: LimitFunction,
    pluginIds: string[],
  ): Promise<void> {
    await expect.poll(() => [...fake.launched].sort(), { timeout: 10_000 }).toEqual(pluginIds);
    await expect.poll(() => slots.activeCount, { timeout: 10_000 }).toBe(0);
  }

  it("gives a duplicate authentication source to the plugin whose turn comes first", async () => {
    const fake = createChildren((pluginId) => ({
      authenticationSources: [sharedLogin(pluginId)],
    }));
    const slots = pLimit(2);
    const runtime = createTestRuntime({ spawnChild: fake.spawnChild, launchSlots: slots });
    const first = await createPlugin("turn-first", source);
    const second = await createPlugin("turn-second", source);
    const turn = Promise.withResolvers<void>();
    const startingFirst = runtime.startPlugin("turn-first", first, () => true, turn.promise);
    const startingSecond = runtime.startPlugin(
      "turn-second",
      second,
      () => true,
      settled(startingFirst),
    );
    const secondRejected = expect(startingSecond).rejects.toThrow(
      "Duplicate authentication source: shared-login",
    );
    try {
      await waitForTurnQueue(fake, slots, ["turn-first", "turn-second"]);
      expect(runtime.authentication.list()).toEqual([]);

      turn.resolve();
      await startingFirst;
      await secondRejected;

      expect(runtime.authentication.list()).toMatchObject([{ label: "turn-first" }]);
      expect(runtime.catalog().map(({ id }) => id)).toEqual(["turn-first"]);
    } finally {
      turn.resolve();
      await runtime.stopAll();
    }
  }, 20_000);

  // A plugin that has initialized and is held before its turn to publish.
  async function startWaitingPlugin() {
    const fake = createChildren();
    const slots = pLimit(1);
    const runtime = createTestRuntime({ spawnChild: fake.spawnChild, launchSlots: slots });
    const directory = await createPlugin("waiting", source);
    const turn = Promise.withResolvers<void>();
    const starting = runtime.startPlugin("waiting", directory, () => true, turn.promise);
    const releaseTurn = () => turn.resolve();
    onTestFinished(async () => {
      releaseTurn();
      await Promise.allSettled([starting]);
      await runtime.stopAll();
    });
    await waitForTurnQueue(fake, slots, ["waiting"]);
    return { fake, runtime, starting, releaseTurn };
  }

  it("stops a ready plugin that is still waiting for its turn", async () => {
    const { fake, runtime, starting, releaseTurn } = await startWaitingPlugin();

    expect(await runtime.stopPluginById("waiting")).toBe(true);
    expect(fake.events).toEqual(["start:child", "shutdown:child", "exit:child"]);
    releaseTurn();

    await expect(starting).rejects.toThrow("Plugin start cancelled: waiting");
    expect(runtime.catalog()).toEqual([]);
  }, 20_000);

  it("stops plugins waiting for their turn when the runtime stops", async () => {
    const { fake, runtime, starting, releaseTurn } = await startWaitingPlugin();

    await runtime.stopAll();
    expect(fake.events).toEqual(["start:child", "shutdown:child", "exit:child"]);
    releaseTurn();

    await expect(starting).rejects.toThrow("Plugin start cancelled: waiting");
    expect(runtime.catalog()).toEqual([]);
  }, 20_000);

  it("fails a start whose process exits while it waits for its turn", async () => {
    const { fake, runtime, starting, releaseTurn } = await startWaitingPlugin();

    fake.children[0]!.exit();
    releaseTurn();

    await expect(starting).rejects.toThrow("Plugin process exited: waiting");
    expect(runtime.catalog()).toEqual([]);
  }, 20_000);

  it("fails a start whose process exits right behind its ready message", async () => {
    const child = createReloadChild("gone", []);
    const send = child.send.bind(child);
    child.send = (message, callback) => {
      if (message.type !== "initialize") return send(message, callback);
      callback?.(null);
      // Both arrive before the launch resumes from its wait for "ready".
      queueMicrotask(() => {
        child.emitMessage({ type: "ready", methods: [], providers: [] });
        child.exit();
      });
      return true;
    };
    const sessions = createTrackedSessionHost();
    const runtime = createTestRuntime({ spawnChild: () => child, sessionHost: sessions.host });
    const directory = await createPlugin("gone", source);

    await expect(runtime.startPlugin("gone", directory)).rejects.toThrow(
      "Plugin gone exited during initialization",
    );

    expect(runtime.catalog()).toEqual([]);
    expect(sessions.active.size).toBe(0);
    await runtime.stopAll();
  }, 20_000);

  it("stops a second copy of a plugin instead of replacing the published one", async () => {
    const fake = createChildren();
    const runtime = createTestRuntime({ spawnChild: fake.spawnChild });
    const directory = await createPlugin("twice", source);

    const outcomes = await Promise.allSettled([
      runtime.startPlugin("twice", directory),
      runtime.startPlugin("twice", directory),
    ]);

    try {
      expect(outcomes.filter(({ status }) => status === "rejected")).toMatchObject([
        { reason: { message: "Plugin is already running: twice" } },
      ]);
      expect(fake.events).toEqual(["start:child", "start:child", "shutdown:child", "exit:child"]);
      expect(runtime.catalog().map(({ id }) => id)).toEqual(["twice"]);
    } finally {
      await runtime.stopAll();
    }
  }, 20_000);

  it("initializes no more plugin processes at once than the launch limit", async () => {
    const ids = ["one", "two", "three", "four"];
    const gates = new Map(ids.map((id) => [id, Promise.withResolvers<object>()]));
    const fake = createChildren((pluginId) => gates.get(pluginId)!.promise);
    const slots = pLimit(2);
    const runtime = createTestRuntime({ spawnChild: fake.spawnChild, launchSlots: slots });
    const directories = await Promise.all(ids.map((id) => createPlugin(id, source)));
    const cancelled = new Set<string>();
    const canPublish = (id: string) => () => !cancelled.has(id);
    const starts = new Map(
      ids.map((id, index) => [id, runtime.startPlugin(id, directories[index]!, canPublish(id))]),
    );
    const outcomes = Promise.allSettled(starts.values());
    try {
      // All four have compiled: two hold the slots and two are queued behind them.
      await expect.poll(() => slots.pendingCount, { timeout: 10_000 }).toBe(2);
      await expect.poll(() => fake.launched.length, { timeout: 10_000 }).toBe(2);

      gates.get(fake.launched[0]!)!.resolve({});
      await expect.poll(() => fake.launched.length, { timeout: 10_000 }).toBe(3);

      const queued = ids.find((id) => !fake.launched.includes(id))!;
      cancelled.add(queued);
      for (const gate of gates.values()) gate.resolve({});
      await outcomes;

      expect(fake.launched).not.toContain(queued);
      await expect(starts.get(queued)).rejects.toThrow(`Plugin start cancelled: ${queued}`);
      expect(runtime.catalog()).toHaveLength(3);
    } finally {
      for (const gate of gates.values()) gate.resolve({});
      await runtime.stopAll();
    }
  }, 30_000);

  it("frees the launch slot while a ready plugin waits for its turn", async () => {
    const fake = createChildren();
    const runtime = createTestRuntime({ spawnChild: fake.spawnChild, launchSlots: pLimit(1) });
    const earlier = await createPlugin("earlier", source);
    const later = await createPlugin("later", source);
    const earlierSettled = Promise.withResolvers<void>();
    const startingLater = runtime.startPlugin("later", later, () => true, earlierSettled.promise);
    try {
      await expect.poll(() => fake.launched, { timeout: 10_000 }).toEqual(["later"]);
      const startingEarlier = runtime.startPlugin("earlier", earlier);
      void settled(startingEarlier).then(earlierSettled.resolve);

      await Promise.all([startingEarlier, startingLater]);

      expect(runtime.catalog().map(({ id }) => id)).toEqual(["earlier", "later"]);
    } finally {
      earlierSettled.resolve();
      await runtime.stopAll();
    }
  }, 20_000);
});
