import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ProviderConnection,
  ProviderContent,
  ProviderEvent,
  ProviderInstallationLaunch,
  ProviderPermissionResponse,
  ProviderPersistence,
  ProviderTimelineItem,
  ProviderUpdateReport,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createGrokInstallation } from "./installation.js";
import { resolveGrokContextWindow, resolveGrokModelSelection } from "./models.js";
import { attachGrokSessionCleanup, createGrokProvider } from "./provider.js";
import { checkGrokStatus } from "./status.js";
import { createGrokTurnUsage } from "./turn-usage.js";

const directories: string[] = [];
const connections: Array<{ close(): Promise<void> }> = [];
const signal = new AbortController().signal;

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 10 })),
  );
});

interface FakeGrokSession {
  configOptions?: unknown[];
  models?: unknown;
  /** Notifications sent right before the prompt result. */
  notifications?: Array<{ method: string; params: unknown }>;
  promptResult?: { stopReason: string; _meta?: unknown };
  /** History sent before `session/load` answers. */
  replay?: Array<{ method: string; params: unknown }>;
  /** History Grok is still sending after that answer, before it lists its commands. */
  afterLoad?: Array<{ method: string; params: unknown }>;
  /** Held until the test writes a `release` file beside the fake. */
  held?: Array<{ method: string; params: unknown }>;
}

interface FakeGrok {
  /** What the Paseo host offers beyond the usual. */
  hostCapabilities?: string[];
  version?: string;
  authenticated?: boolean;
  /** Stdout of `grok update --check --json`; the command fails when absent. */
  updateCheck?: unknown;
  /** Why `update --check` refuses when `updateCheck` is unset. Defaults to having no channel. */
  updateRefusal?: string;
  authMethods?: string[];
  /** Refuse `session/new` until the client authenticates. */
  requireAuth?: boolean;
  /** The `_x.ai/models/list` payload; the extension is unknown when absent. */
  models?: unknown;
  /** The `_x.ai/models/update` params sent when a session opens. */
  modelsUpdate?: unknown;
  promptError?: { code: number; message: string; data?: unknown };
  /** Notifications sent before a prompt ends (in addition to `toolUpdates`). */
  notifications?: Array<{ method: string; params: unknown }>;
  /** Custom `session/prompt` result for the default session. */
  promptResult?: { stopReason: string; _meta?: unknown };
  /** Sequential `session/prompt` results for multi-turn tests (falls back to `promptResult`). */
  promptResults?: Array<{ stopReason: string; _meta?: unknown }>;
  /** Notifications sent before the first `session/set_model` for a model answers. */
  modelSwitches?: Record<string, Array<{ method: string; params: unknown }>>;
  /** Emit grok 2.0.31's post-reply `model_changed` and `config_option_update` echoing `_meta.contextWindow`. */
  echoSetModelNotifications?: boolean;
  /** Error returned by `session/set_model`. */
  setModelError?: { code: number; message: string };
  /** Reply to `_x.ai/interject`; omitted means unknown method. */
  interject?: { result: unknown } | { error: { code: number; message: string } };
  /** Per-session setup and replies keyed by `sessionId` for `session/load`. */
  sessions?: Record<string, FakeGrokSession>;
  /** Notifications sent after a cancelled prompt's result. */
  afterCancel?: Array<{ method: string; params: unknown }>;
  /** What Grok does by itself after a prompt, once the test writes a `release` file beside the fake. */
  wake?: {
    frames: Array<{ method: string; params: unknown }>;
    /** Sent when the client cancels the wake. */
    onCancel?: Array<{ method: string; params: unknown }>;
    /** Sent after the reply to `_x.ai/interject`. */
    onInterject?: Array<{ method: string; params: unknown }>;
  };
  /** `session/update` payloads sent before a prompt ends. */
  toolUpdates?: unknown[];
  /**
   * Requests sent during a prompt, one at a time with ids `ask-0`, `ask-1`, each followed by its
   * `after` updates once answered. The turn ends after the last, or when the client cancels it.
   */
  asks?: Array<{ method: string; params: unknown; after?: unknown[] }>;
}

function fakeGrokSource(grok: FakeGrok): string {
  return `
    const fs = require("node:fs");
    const path = require("node:path");
    const grok = ${JSON.stringify(grok)};
    const args = process.argv.slice(2);
    const log = (entry) => fs.appendFileSync(path.join(__dirname, "log.ndjson"), JSON.stringify(entry) + "\\n");
    const print = (text, code = 0) => { process.stdout.write(text + "\\n"); process.exitCode = code; };
    if (args.includes("--version")) {
      print(grok.version ?? "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]");
    } else if (args.includes("whoami")) {
      print(JSON.stringify({ isAuthenticated: grok.authenticated ?? true }));
    } else if (args.includes("--check")) {
      if (grok.updateCheck === undefined) {
        const reason = grok.updateRefusal ?? 'config defines no custom channel with binary = "agent-host"';
        process.stderr.write("Error: Grok is not updating: " + reason + "\\n");
        process.exitCode = 1;
      } else print(JSON.stringify(grok.updateCheck));
    } else if (args.includes("update")) {
      log({ update: args, disabled: process.env.GROK_DISABLE_AUTOUPDATER ?? null });
      print("Downloading grok");
    } else {
      log({ args, disabled: process.env.GROK_DISABLE_AUTOUPDATER ?? null });
      let authenticated = !grok.requireAuth;
      let promptId;
      let activeSessionId = "grok-session";
      const asks = grok.asks ?? [];
      let sent = 0;
      let asked;
      let cancelled = false;
      const sessionFor = (id) => (grok.sessions && grok.sessions[id]) || undefined;
      let promptCount = 0;
      const promptResult = () => {
        if (grok.promptResults && promptCount < grok.promptResults.length) {
          return grok.promptResults[promptCount++];
        }
        const custom = sessionFor(activeSessionId)?.promptResult ?? grok.promptResult;
        return custom ?? { stopReason: "end_turn" };
      };
      const ask = () => {
        asked = asks[sent];
        if (!asked) {
          send({ id: promptId, result: promptResult() });
          if (grok.wake) sendOnRelease(grok.wake.frames);
          return;
        }
        send({ id: "ask-" + sent++, method: asked.method, params: asked.params });
      };
      const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
      const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
      const sendOnRelease = (notes) => {
        const watcher = fs.watch(__dirname, () => {
          if (!fs.existsSync(path.join(__dirname, "release"))) return;
          watcher.close();
          for (const note of notes) send(note);
        });
      };
      const defaultModes = {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Agent" },
          { id: "plan", name: "Plan" },
          { id: "ask", name: "Ask" },
        ],
      };
      const session = {
        modes: defaultModes,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "grok-4.7",
            options: [{ value: "grok-4.7", name: "Grok 4.7" }],
          },
        ],
      };
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params, result } = JSON.parse(line);
        log({ id: method === undefined ? id : undefined, method, params, result });
        const reply = (result) => send({ id, result });
        const fail = (error) => send({ id, error });
        if (method === undefined) {
          if (!asked || id !== "ask-" + (sent - 1)) return;
          if (cancelled) {
            send({ id: promptId, result: { stopReason: "cancelled" } });
            for (const note of grok.afterCancel ?? []) send(note);
            return;
          }
          for (const body of asked.after ?? []) update(activeSessionId, body);
          ask();
        } else if (method === "session/cancel" && asked) {
          // Like Grok, end the cancelled turn only once the pending request has its reply.
          cancelled = true;
        } else if (method === "session/cancel") {
          for (const note of grok.wake?.onCancel ?? []) send(note);
        } else if (method === "initialize") {
          reply({
            protocolVersion: params.protocolVersion,
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
            authMethods: (grok.authMethods ?? ["cached_token", "grok.com"]).map((name) => ({ id: name, name })),
          });
        } else if (method === "authenticate") {
          authenticated = true;
          reply({});
        } else if (method === "session/new") {
          if (!authenticated) return fail({ code: -32000, message: "Authentication required" });
          if (grok.modelsUpdate) send({ method: "_x.ai/models/update", params: grok.modelsUpdate });
          activeSessionId = "grok-session";
          reply({ sessionId: "grok-session", ...session });
          update("grok-session", {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "compact", description: "Compact the conversation" },
              { name: "deep-research", description: "Research a topic" },
              { name: "workflow", description: "Run a workflow" },
              { name: "custom-skill", description: "A custom skill" },
            ],
          });
        } else if (method === "session/load") {
          activeSessionId = params.sessionId;
          if (grok.modelsUpdate) send({ method: "_x.ai/models/update", params: grok.modelsUpdate });
          const custom = sessionFor(params.sessionId);
          for (const note of custom?.replay ?? []) send(note);
          reply({
            modes: defaultModes,
            configOptions: custom?.configOptions ?? session.configOptions,
            ...(custom?.models ? { models: custom.models } : {}),
          });
          if (custom?.held) sendOnRelease(custom.held);
          if (custom?.afterLoad) {
            for (const note of custom.afterLoad) send(note);
            update(params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
          }
        } else if (method === "_x.ai/models/list" && grok.models) {
          reply({ result: grok.models });
        } else if (method === "_x.ai/interject" && grok.interject) {
          if ("error" in grok.interject) fail(grok.interject.error);
          else reply(grok.interject.result);
          for (const note of grok.wake?.onInterject ?? []) send(note);
        } else if (method === "session/set_model") {
          if (grok.setModelError) return fail(grok.setModelError);
          for (const note of grok.modelSwitches?.[params.modelId] ?? []) send(note);
          delete grok.modelSwitches?.[params.modelId];
          reply({});
          if (grok.echoSetModelNotifications) {
            send({
              method: "_x.ai/session_notification",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "model_changed",
                  model_id: params.modelId,
                  ...(params._meta?.contextWindow
                    ? { context_window_selection: params._meta.contextWindow }
                    : {}),
                },
              },
            });
            send({
              method: "session/update",
              params: {
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: params.modelId,
                      options: [{ value: params.modelId, name: params.modelId }],
                    },
                  ],
                },
              },
            });
          }
        } else if (method === "session/prompt") {
          if (grok.promptError) return fail(grok.promptError);
          for (const body of grok.toolUpdates ?? []) update(activeSessionId, body);
          const customNotifications = sessionFor(activeSessionId)?.notifications ?? grok.notifications ?? [];
          for (const note of customNotifications) send(note);
          promptId = id;
          ask();
        } else if (method === "session/close") {
          reply({});
        } else if (id !== undefined) {
          fail({ code: -32601, message: "Method not found" });
        }
      });
    }
  `;
}

const runCommand = {
  method: "session/request_permission",
  params: {
    sessionId: "grok-session",
    toolCall: { toolCallId: "call", title: "run_terminal_command", kind: "execute" },
    options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
  },
};

/** A launch that runs the fake through Node, as a wrapper command would. */
async function fakeGrok(
  grok: FakeGrok = {},
  env: Record<string, string> = {},
): Promise<{ directory: string; launch: ProviderInstallationLaunch }> {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-grok-"));
  directories.push(directory);
  const script = path.join(directory, "fake.cjs");
  await writeFile(script, fakeGrokSource(grok));
  return {
    directory,
    launch: {
      command: process.execPath,
      args: [script, "--no-auto-update", "agent", "--no-leader", "stdio"],
      env,
      resolved: true,
    },
  };
}

/** A launch that runs an executable named `grok`, which `update` requires. */
async function directFakeGrok(grok: FakeGrok = {}) {
  const { directory } = await fakeGrok(grok);
  const script = path.join(directory, "fake.cjs");
  const windows = process.platform === "win32";
  const command = path.join(directory, windows ? "grok.cmd" : "grok");
  await writeFile(
    command,
    windows
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  if (!windows) await chmod(command, 0o755);
  const launch: ProviderInstallationLaunch = {
    command,
    args: ["--no-auto-update", "agent", "--no-leader", "stdio"],
    env: {},
    resolved: true,
  };
  return { directory, launch };
}

async function readLog(directory: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(path.join(directory, "log.ndjson"), "utf8");
  return raw
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Events after which whatever a test is waiting for may never arrive. */
function isFailure(event: ProviderEvent): boolean {
  if (event.type === "session.prompt_result") return event.result.type === "failed";
  return (
    event.type === "request.failed" ||
    event.type === "session.runtime_failed" ||
    event.type === "session.closed"
  );
}

async function connect(grok: FakeGrok, env: Record<string, string> = {}) {
  const { directory, launch } = await fakeGrok(grok, env);
  const connection = await createGrokProvider().connect({
    launch,
    versions: [1],
    capabilities: [
      "session.configure",
      "session.persistence",
      "prompt.message",
      "prompt.image",
      "prompt.steer",
      "permission",
      ...(grok.hostCapabilities ?? []),
    ],
  });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  const waiting: Array<() => void> = [];
  connection.onEvent((event) => {
    events.push(event);
    for (const wake of waiting.splice(0)) wake();
  });
  async function until<Type extends ProviderEvent["type"]>(
    type: Type,
    matches: (event: Extract<ProviderEvent, { type: Type }>) => boolean = () => true,
  ): Promise<Extract<ProviderEvent, { type: Type }>> {
    for (;;) {
      const found = events.find(
        (event): event is Extract<ProviderEvent, { type: Type }> =>
          event.type === type && matches(event as Extract<ProviderEvent, { type: Type }>),
      );
      if (found) return found;
      // A subagent's session closes before the one a test is waiting to see closed.
      const failure = events.find((event) => event.type !== type && isFailure(event));
      if (failure) throw new Error(`No ${type} after: ${JSON.stringify(failure)}`);
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  }
  async function discover() {
    await connection.send({ type: "catalog", requestId: "catalog" });
    return (await until("catalog")).catalog;
  }
  async function open({
    sessionId = "session",
    model,
    mode,
    systemPrompt,
    persistence,
    history = "skip",
  }: {
    sessionId?: string;
    model?: string;
    mode?: string;
    systemPrompt?: string;
    persistence?: ProviderPersistence;
    history?: "replay" | "skip";
  } = {}) {
    await connection.send({
      type: "session.open",
      requestId: `open-${sessionId}`,
      sessionId,
      config: {
        cwd: directory,
        env: {},
        mcpServers: {},
        settings: {},
        model,
        mode,
        systemPrompt,
        persist: false,
      },
      persistence,
      history,
    });
    await until("session.ready", (event) => event.sessionId === sessionId);
  }
  let prompts = 0;
  async function startPrompt(sessionId = "session") {
    prompts += 1;
    await connection.send({
      type: "session.prompt",
      sessionId,
      prompt: {
        clientMessageId: `message-${sessionId}-${prompts}`,
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
  }
  async function prompt(sessionId = "session") {
    const earlier = events.length;
    await startPrompt(sessionId);
    return until(
      "session.turn",
      (event) =>
        event.sessionId === sessionId &&
        event.state !== "started" &&
        events.indexOf(event) >= earlier,
    );
  }
  async function promptAfterFailure(sessionId = "session") {
    const turnDone = new Promise<Extract<ProviderEvent, { type: "session.turn" }>>((resolve) => {
      const stop = connection.onEvent((event) => {
        if (
          event.type === "session.turn" &&
          event.sessionId === sessionId &&
          event.state !== "started"
        ) {
          stop();
          resolve(event);
        }
      });
    });
    await startPrompt(sessionId);
    return turnDone;
  }
  return {
    connection,
    directory,
    events,
    until,
    discover,
    open,
    startPrompt,
    prompt,
    promptAfterFailure,
  };
}

const grok5 = {
  modelId: "grok-5-beta",
  name: "Grok 5 Beta",
  description: "Preview model",
  _meta: {
    totalContextTokens: 256000,
    contextWindows: [256000, 576000],
    supportsReasoningEffort: true,
    reasoningEffort: "high",
    reasoningEfforts: [
      "minimal",
      { id: "high", label: "High", description: "Think longer" },
      { value: "max" },
    ],
  },
};
const grok47 = {
  modelId: "grok-4.7",
  name: "Grok 4.7",
  _meta: { totalContextTokens: 256000 },
};
const router = { modelId: "default", name: "Auto" };
/** Grok 5 running with its larger context window. */
const extendedGrok5 = { ...grok5, _meta: { ...grok5._meta, totalContextTokens: 576000 } };

describe("Grok Build registration", () => {
  it("is enabled by default and launches the unified CLI's ACP agent", () => {
    const provider = createGrokProvider();
    expect(provider).toMatchObject({
      id: "grok",
      label: "Grok Build",
      docsUrl: "https://paseo.sh/docs/providers/grok",
      command: ["grok", "--no-auto-update", "agent", "--no-leader", "stdio"],
      installation: { installUrl: "https://docs.grok.com/build/overview" },
    });
    expect(provider.requiresConfiguration).toBeUndefined();
  });

  it("launches with self-update off and passes the user's env setting through", async () => {
    const byDefault = await connect({});
    await byDefault.discover();
    expect((await readLog(byDefault.directory))[0]).toMatchObject({ disabled: "1" });

    const overridden = await connect({}, { GROK_DISABLE_AUTOUPDATER: "0" });
    await overridden.discover();
    expect((await readLog(overridden.directory))[0]).toMatchObject({ disabled: "0" });
  });
});

describe("Grok Build sign-in", () => {
  async function authenticatedMethods(grok: FakeGrok, env: Record<string, string> = {}) {
    const session = await connect(grok, env);
    await session.connection.send({ type: "catalog", requestId: "catalog" });
    await session.until("catalog");
    return (await readLog(session.directory))
      .filter((entry) => entry.method === "authenticate")
      .map((entry) => (entry.params as { methodId: string }).methodId);
  }

  const everyMethod = ["grok.com", "xai.api_key", "cached_token"];

  it("opens sessions on a signed-in CLI without authenticating", async () => {
    await expect(authenticatedMethods({ authMethods: everyMethod })).resolves.toEqual([]);
  });

  it.each(["XAI_API_KEY", "GROK_CODE_XAI_API_KEY"])("authenticates with %s", async (key) => {
    await expect(
      authenticatedMethods({ authMethods: everyMethod }, { [key]: "test" }),
    ).resolves.toEqual(["xai.api_key"]);
  });

  it("uses the cached token when Grok asks the client to authenticate", async () => {
    await expect(
      authenticatedMethods({ authMethods: everyMethod, requireAuth: true }),
    ).resolves.toEqual(["cached_token"]);
  });

  it("never starts the browser sign-in, and says how to sign in", async () => {
    const session = await connect({ authMethods: ["grok.com"], requireAuth: true });
    await session.connection.send({ type: "catalog", requestId: "catalog" });
    const failed = await session.until("request.failed");

    expect(failed.error.message).toBe(
      "Grok Build is not signed in. Run `grok login` (or `grok login --device-code` on remote hosts).",
    );
    expect((await readLog(session.directory)).some((e) => e.method === "authenticate")).toBe(false);
  });
});

describe("Grok Build catalog", () => {
  it("lists the models, efforts and context windows from Grok's model extension", async () => {
    const session = await connect({
      models: { currentModelId: "grok-4.7", availableModels: [router, grok47, grok5] },
    });
    const catalog = await session.discover();

    expect(catalog.models.map((model) => [model.id, model.contextWindowMaxTokens])).toEqual([
      ["default", undefined],
      ["grok-4.7", 256000],
      ["grok-5-beta", 256000],
      ["grok-5-beta[576k]", 576000],
    ]);
    expect(catalog.models[1]).toMatchObject({ isDefault: true });
    expect(catalog.models[2]).toMatchObject({
      label: "Grok 5 Beta",
      description: "Preview model",
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "minimal", label: "Minimal" },
        { id: "high", label: "High", description: "Think longer", isDefault: true },
        { id: "max", label: "Max" },
      ],
    });
    expect(catalog.models[3]).toMatchObject({
      label: "Grok 5 Beta 576k",
      description: "Grok 5 Beta with 576k context window",
      contextWindowMaxTokens: 576000,
      defaultThinkingOptionId: "high",
      thinkingOptions: [
        { id: "minimal", label: "Minimal" },
        { id: "high", label: "High", description: "Think longer", isDefault: true },
        { id: "max", label: "Max" },
      ],
    });
    expect(catalog.models[3]).not.toHaveProperty("isDefault");
  });

  it("deduplicates larger context windows, avoids suffix collisions, and uses 1M style labels", async () => {
    const megaGrok = {
      modelId: "grok-6",
      name: "Grok 6",
      _meta: {
        totalContextTokens: 256000,
        contextWindows: [1_000_000, 256000, 576000, 1_048_576, 1_000_000],
      },
    };
    const session = await connect({
      models: { currentModelId: "grok-6", availableModels: [grok47, megaGrok] },
    });
    const catalog = await session.discover();

    expect(
      catalog.models.map((model) => [model.id, model.label, model.contextWindowMaxTokens]),
    ).toEqual([
      ["grok-4.7", "Grok 4.7", 256000],
      ["grok-6", "Grok 6", 256000],
      ["grok-6[576k]", "Grok 6 576k", 576000],
      ["grok-6[1m]", "Grok 6 1M", 1_000_000],
      ["grok-6[1048576]", "Grok 6 1048576", 1_048_576],
    ]);
    expect(catalog.models[3]?.description).toBe("Grok 6 with 1M context window");
    const baseModels = [{ id: "grok-6", label: "Grok 6", metadata: megaGrok._meta }];
    expect(resolveGrokModelSelection("grok-6[1m]", baseModels)?.contextWindow).toBe(1_000_000);
    expect(resolveGrokModelSelection("grok-6[1048576]", baseModels)?.contextWindow).toBe(1_048_576);
  });

  it("keeps the session's model list when the extension is unavailable", async () => {
    const session = await connect({});
    const catalog = await session.discover();

    expect(catalog.models.map((model) => model.id)).toEqual(["grok-4.7"]);
  });

  it("maps Grok's modes, starts in Agent and offers full access", async () => {
    const session = await connect({});
    const catalog = await session.discover();

    expect(catalog.defaultMode).toBe("default");
    expect(catalog.modes).toMatchObject([
      { id: "default", label: "Agent", permissionTier: "safe" },
      { id: "plan", permissionTier: "safe" },
      { id: "ask", permissionTier: "safe" },
      { id: "full-access", permissionTier: "dangerous", isUnattended: true },
    ]);
  });

  it("runs commands without asking in Full access", async () => {
    const session = await connect({ asks: [runCommand] });
    await session.open({ mode: "full-access" });

    expect(await session.prompt()).toMatchObject({ state: "completed" });
    expect(session.events.filter((event) => event.type === "session.permission")).toEqual([]);
    expect(await readLog(session.directory)).toContainEqual({
      id: "ask-0",
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
  });

  it.each([
    ["new", undefined],
    ["resumed", { version: 1, data: { sessionId: "grok-session" } }],
  ])("asks before running commands in a %s session with no mode", async (_, persistence) => {
    const session = await connect({ asks: [runCommand] });
    await session.open({ persistence });
    await session.startPrompt();

    const { request } = await session.until("session.permission");

    expect(request).toMatchObject({ actions: [{ id: "allow-once" }] });
  });

  it("keeps model details on a running session and tells commands from skills", async () => {
    const session = await connect({
      modelsUpdate: { currentModelId: "grok-4.7", availableModels: [grok47] },
    });
    await session.open();
    const config = await session.until("session.config");
    const commands = await session.until("session.commands", (e) => e.commands.length > 0);

    expect(config.config.models).toMatchObject([
      { id: "grok-4.7", contextWindowMaxTokens: 256000 },
    ]);
    expect(commands.commands.map((command) => [command.name, command.kind])).toEqual([
      ["compact", "command"],
      ["deep-research", "command"],
      ["workflow", "command"],
      ["custom-skill", "skill"],
    ]);
  });

  async function requestParams(directory: string, method: string): Promise<unknown> {
    const entry = (await readLog(directory)).find((item) => item.method === method);
    if (!entry) throw new Error(`Expected ACP request ${method}`);
    return entry.params;
  }

  it("passes systemPrompt as _meta.rules on a new session", async () => {
    const session = await connect({});
    await session.open({ systemPrompt: "Follow repository rules." });

    expect(await requestParams(session.directory, "session/new")).toMatchObject({
      _meta: { rules: "Follow repository rules." },
    });
  });

  it.each([
    ["absent", undefined],
    ["whitespace-only", "   \n\t  "],
  ])("omits _meta.rules when systemPrompt is %s", async (_case, systemPrompt) => {
    const session = await connect({});
    await session.open({ systemPrompt });

    expect(await requestParams(session.directory, "session/new")).not.toHaveProperty("_meta.rules");
  });

  it("omits _meta.rules when reopening an existing session", async () => {
    const session = await connect({});
    await session.open({
      systemPrompt: "Follow repository rules.",
      persistence: { version: 1, data: { sessionId: "grok-session" } },
    });

    expect(await requestParams(session.directory, "session/load")).not.toHaveProperty(
      "_meta.rules",
    );
  });
});

describe("Grok Build errors", () => {
  async function turnError(promptError: NonNullable<FakeGrok["promptError"]>) {
    const session = await connect({ promptError });
    await session.open();
    const turn = await session.prompt();
    return turn.error?.message;
  }

  it.each([
    [
      "a usage limit",
      {
        code: -32003,
        message: "Rate limited",
        data: { message: "You've hit your usage limit", failure: "rate_limited_changeable" },
      },
      "You've hit your usage limit",
    ],
    [
      "exhausted free usage",
      {
        code: -32003,
        message: "Rate limited",
        data: { message: "subscription:free-usage-exhausted" },
      },
      "Grok Build free usage is used up. Wait for it to reset or upgrade your plan.",
    ],
    [
      "an exhausted balance",
      {
        code: -32603,
        message: "Internal error",
        data: { http_status: 402, message: "usage balance exhausted" },
      },
      "Grok Build usage balance is exhausted. Add credits or wait for your plan to reset.",
    ],
    [
      "an internal error with a reason",
      { code: -32603, message: "Internal error", data: { message: "Model is overloaded" } },
      "Model is overloaded",
    ],
    ["any other error", { code: -32603, message: "Internal error" }, "Internal error"],
  ])("explains %s", async (_case, error, message) => {
    await expect(turnError(error)).resolves.toBe(message);
  });
});

describe("Grok Build tool calls", () => {
  // Grok's tool call IDs contain a newline.
  const id = (name: string) => `call-${name}\nfc_0`;

  async function timeline(toolUpdates: unknown[]) {
    const session = await connect({ toolUpdates });
    await session.open();
    await session.prompt();
    return session.events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
  }

  async function rows(toolUpdates: unknown[]) {
    const latest = new Map<string, Extract<ProviderTimelineItem, { type: "tool_call" }>>();
    for (const item of await timeline(toolUpdates)) {
      if (item.type === "tool_call") latest.set(item.callId, item);
    }
    return latest;
  }

  const bash = (status: string, exitCode: number, output: string) => ({
    sessionUpdate: "tool_call_update",
    toolCallId: id("bash"),
    status,
    rawOutput: { type: "Bash", output_for_prompt: output, exit_code: exitCode, current_dir: "" },
  });

  const bashStart = [
    {
      sessionUpdate: "tool_call",
      toolCallId: id("bash"),
      title: "run_terminal_command",
      rawInput: { command: "false", description: "Run false" },
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: id("bash"),
      kind: "execute",
      title: "Execute `false`",
      content: [{ type: "content", content: { type: "text", text: "Run false" } }],
      rawInput: { variant: "Bash", command: "false", description: "Run false" },
    },
  ];

  it("shows a running command without its description or a premature exit code", async () => {
    const calls = await rows([...bashStart, bash("in_progress", 0, "partial")]);

    expect(calls.get(id("bash"))).toMatchObject({
      name: "run_terminal_command",
      detail: { type: "shell", command: "false", output: "partial" },
    });
    expect(calls.get(id("bash"))).not.toHaveProperty("detail.exitCode", 0);
  });

  it.each([
    [1, 1],
    [-1, undefined],
  ])("reports exit status %s of a finished command", async (reported, exitCode) => {
    const calls = await rows([...bashStart, bash("completed", reported, "")]);

    expect(calls.get(id("bash"))).toMatchObject({ detail: { type: "shell", exitCode } });
  });

  it("keeps a failed search's explanation", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call",
        toolCallId: id("grep"),
        title: "grep",
        kind: "search",
        status: "failed",
        rawInput: { variant: "Grep", pattern: "(" },
        content: [{ type: "content", content: { type: "text", text: "regex parse error" } }],
      },
    ]);

    expect(calls.get(id("grep"))).toMatchObject({
      detail: { type: "search", query: "(", content: "regex parse error" },
    });
  });

  it("shows read files as written, new files as additions, and search matches", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call",
        toolCallId: id("read"),
        title: "read_file",
        rawInput: { target_file: "/repo/notes.txt" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("read"),
        kind: "read",
        status: "completed",
        locations: [{ path: "/repo/notes.txt" }],
        content: [{ type: "content", content: { type: "text", text: "1→alpha\n" } }],
        rawOutput: { type: "ReadFile", FileContent: { raw_output: "alpha\n" } },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: id("write"),
        title: "write",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" }],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: id("list"),
        title: "list_dir",
        kind: "read",
        status: "completed",
        rawInput: { target_directory: "/repo", variant: "ListDir" },
        content: [{ type: "content", content: { type: "text", text: "notes.txt" } }],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: id("grep"),
        title: "grep",
        kind: "search",
        status: "completed",
        rawInput: { pattern: "gamma" },
        rawOutput: {
          type: "GrepSearch",
          match_count: 1,
          file_matches: [
            { path: "/repo/notes.txt", matches: [{ line_number: 3, content: "gamma" }] },
          ],
        },
      },
    ]);

    expect(calls.get(id("read"))).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/repo/notes.txt", content: "alpha\n" },
    });
    expect(calls.get(id("write"))).toMatchObject({
      detail: { type: "edit", filePath: "/repo/new.txt", oldString: "", newString: "hello\n" },
    });
    expect(calls.get(id("list"))).toMatchObject({
      detail: { type: "read", filePath: "/repo", content: "notes.txt" },
    });
    expect(calls.get(id("grep"))).toMatchObject({
      detail: {
        type: "search",
        query: "gamma",
        content: "/repo/notes.txt:3: gamma",
        filePaths: ["/repo/notes.txt"],
        numMatches: 1,
      },
    });
  });

  it("advertises x.ai/bashOutputNoColor during initialize", async () => {
    const session = await connect({});
    await session.open();

    const init = (await readLog(session.directory)).find((entry) => entry.method === "initialize");
    expect(init?.params).toMatchObject({
      clientCapabilities: { _meta: { "x.ai/bashOutputNoColor": true } },
    });
  });

  it("marks a finished command with exit_code > 0 as failed with a concise error string", async () => {
    const calls = await rows([...bashStart, bash("completed", 3, "boom\n")]);

    expect(calls.get(id("bash"))).toMatchObject({
      status: "failed",
      error: "Command exited with code 3",
      detail: { type: "shell", command: "false", output: "boom\n", exitCode: 3 },
    });
  });

  it("replaces raw shell JSON error payloads with a concise exit-code error string", async () => {
    const calls = await rows([
      ...bashStart,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("bash"),
        status: "failed",
        rawOutput: {
          type: "Bash",
          output_for_prompt: "stderr output\n",
          exit_code: 2,
          raw_bytes: [1, 2, 3],
        },
      },
    ]);

    expect(calls.get(id("bash"))).toMatchObject({
      status: "failed",
      error: "Command exited with code 2",
      detail: { type: "shell", command: "false", output: "stderr output\n", exitCode: 2 },
    });
  });

  it("leaves ANSI escapes untouched in shell output because bashOutputNoColor suppresses them upstream", async () => {
    const ansi = "\u001B[31mred\u001B[0m\n";
    const calls = await rows([...bashStart, bash("completed", 3, ansi)]);

    expect(calls.get(id("bash"))).toMatchObject({
      status: "failed",
      error: "Command exited with code 3",
      detail: { type: "shell", output: ansi, exitCode: 3 },
    });
  });

  it("maps ListDir and glob results to search rows without duplicating filePaths into content", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("glob"),
        kind: "other",
        title: "Find files",
        status: "completed",
        rawInput: { target_directory: "*.txt" },
        rawOutput: { type: "ListDir", Content: { content: "a.txt\r\ndel.txt\n" } },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("empty-glob"),
        kind: "other",
        title: "glob",
        status: "completed",
        rawInput: { pattern: "*.none" },
        rawOutput: { type: "ListDir", Content: { content: "" } },
      },
    ]);

    const glob = calls.get(id("glob"));
    expect(glob?.detail).toEqual({
      type: "search",
      toolName: "glob",
      query: "*.txt",
      filePaths: ["a.txt", "del.txt"],
      numFiles: 2,
    });
    expect(glob?.detail).not.toHaveProperty("content");

    expect(calls.get(id("empty-glob"))).toMatchObject({
      detail: { type: "search", toolName: "glob", query: "*.none", content: "" },
    });
    expect(calls.get(id("empty-glob"))?.detail).not.toHaveProperty("filePaths");
  });

  it("builds SearchReplace unified diffs with surrounding context and normalizes CRLF", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("edit"),
        kind: "edit",
        title: "/tmp/ws/a.txt",
        status: "completed",
        rawOutput: {
          type: "SearchReplace",
          EditsApplied: {
            old_string: "delta",
            new_string: "DELTA",
            absolute_path: "/tmp/ws/a.txt",
          },
        },
        content: [
          {
            type: "diff",
            path: "/tmp/ws/a.txt",
            oldText: "delta",
            newText: "DELTA",
            _meta: {
              details: [
                {
                  old_string: "delta\r\n",
                  old_line: 4,
                  new_string: "DELTA\r\n",
                  new_line: 4,
                  context_before: "alpha\r\nbeta\r\ngamma\r\n",
                  context_after: "epsilon\r\nzeta\r\n",
                },
              ],
            },
          },
        ],
      },
    ]);

    const edit = calls.get(id("edit"));
    expect(edit?.detail.type).toBe("edit");
    if (edit?.detail.type !== "edit") return;
    expect(edit.detail.unifiedDiff).toBe(
      [
        "--- a//tmp/ws/a.txt",
        "+++ b//tmp/ws/a.txt",
        "@@ -1,6 +1,6 @@",
        " alpha",
        " beta",
        " gamma",
        "-delta",
        "+DELTA",
        " epsilon",
        " zeta",
      ].join("\n"),
    );
    expect(edit.detail.unifiedDiff).not.toContain("\r");
  });

  it("keeps Delete calls at generic ACP Edit parity without a plain_text override", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("delete"),
        kind: "delete",
        title: "/tmp/ws/del.txt",
        status: "completed",
        rawInput: { path: "/tmp/ws/del.txt" },
        rawOutput: {
          type: "SearchReplace",
          EditsApplied: {
            tool_output_for_prompt: "Successfully deleted file: /tmp/ws/del.txt (4 bytes)",
            absolute_path: "/tmp/ws/del.txt",
          },
        },
      },
    ]);

    const row = calls.get(id("delete"));
    expect(row?.name).not.toBe("Delete");
    expect(row?.detail).toMatchObject({
      type: "edit",
      filePath: "/tmp/ws/del.txt",
      newString: "",
    });
  });

  it("reconciles todo_write with native ACP plan updates using matching entry IDs and keeps failed calls visible", async () => {
    const items = await timeline([
      {
        sessionUpdate: "plan",
        entries: [
          { content: "Inspect bug", status: "completed", priority: "medium" },
          { content: "Apply fix", status: "in_progress", priority: "medium" },
          { content: "Run tests", status: "pending", priority: "medium" },
        ],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: id("todo-pending"),
        title: "todo_write",
        kind: "think",
        status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("todo-done"),
        title: "todo_write",
        kind: "think",
        status: "completed",
        rawOutput: {
          type: "Todo",
          TodosUpdated: {
            todos: [
              { id: "1", content: "Inspect bug", status: "completed" },
              { id: "2", content: "Apply fix", status: "in_progress" },
              { id: "3", content: "Run tests", status: "pending" },
            ],
          },
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("todo-summary"),
        title: "Updating plan",
        kind: "think",
        status: "completed",
        rawOutput: {
          type: "Todo",
          TodosUpdated: { summary_for_prompt: "- [pending] 1: one\n" },
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("todo-failed"),
        title: "todo_write",
        kind: "think",
        status: "failed",
        rawOutput: { message: "invalid todo payload" },
      },
    ]);

    const toolCallIds = items.flatMap((item) => (item.type === "tool_call" ? [item.callId] : []));
    expect(toolCallIds).toEqual([id("todo-failed")]);

    const expectedPlan = {
      type: "todo",
      id: "acp-plan",
      items: [
        { id: "0", text: "Inspect bug", status: "completed", completed: true },
        { id: "1", text: "Apply fix", status: "in_progress", completed: false },
        { id: "2", text: "Run tests", status: "pending", completed: false },
      ],
    };
    const todos = items.filter((item) => item.type === "todo");
    expect(todos).toEqual([expectedPlan, expectedPlan]);
  });

  it("maps SearchTool results to a readable plain_text list", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("search-tool"),
        title: "Search tools calendar",
        status: "completed",
        rawInput: { query: "calendar" },
        rawOutput: {
          type: "SearchTool",
          content: JSON.stringify({
            results: [
              {
                server: "workspace",
                tools: [{ tool_name: "list_events", description: "List calendar events" }],
              },
            ],
          }),
        },
      },
    ]);

    expect(calls.get(id("search-tool"))).toMatchObject({
      detail: {
        type: "plain_text",
        label: "calendar",
        text: "workspace/list_events — List calendar events",
        icon: "search",
      },
    });
  });

  it("maps TaskOutput for both Result and MultiResult payloads", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("task-single"),
        title: "get_command_or_subagent_output",
        status: "completed",
        rawInput: { task_ids: ["t1"] },
        rawOutput: {
          type: "TaskOutput",
          Result: {
            command: "npm test",
            status: "completed",
            exit_code: 0,
            output_for_prompt: "passed\n",
          },
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("task-multi"),
        title: "get_command_or_subagent_output",
        status: "completed",
        rawInput: { task_ids: ["t1", "t2"] },
        rawOutput: {
          type: "TaskOutput",
          MultiResult: {
            results: [
              {
                task_id: "t1",
                command: "echo one",
                status: "completed",
                exit_code: 0,
                output_for_prompt: "one\n",
              },
              {
                task_id: "t2",
                command: "echo two",
                status: "failed",
                exit_code: 1,
                signal: "SIGTERM",
                output: "two\n",
              },
            ],
          },
        },
      },
    ]);

    expect(calls.get(id("task-single"))).toMatchObject({
      detail: {
        type: "plain_text",
        label: "Wait · npm test",
        text: "Status: completed (exit code 0)\npassed",
        icon: "square_terminal",
      },
    });
    expect(calls.get(id("task-multi"))).toMatchObject({
      detail: {
        type: "plain_text",
        label: "Wait · 2 tasks",
        text: "echo one\nStatus: completed (exit code 0)\none\n\necho two\nStatus: failed (exit code 1) (signal SIGTERM)\ntwo",
        icon: "square_terminal",
      },
    });
  });

  it("extracts background spawn_subagent IDs from text output and keeps log empty", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("sub-text"),
        title: "spawn_subagent",
        status: "completed",
        rawInput: { subagent_type: "explorer", description: "Check files" },
        rawOutput: {
          type: "Text",
          text: "Started in background\nsubagent_id: sub-bg-42\n",
          output: "transcript text that should stay in child session",
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("sub-content"),
        title: "spawn_subagent",
        status: "completed",
        rawInput: { subagent_type: "explorer", description: "Check tests" },
        content: [{ type: "content", content: { type: "text", text: "subagent_id: sub-bg-99" } }],
        rawOutput: { type: "Text" },
      },
    ]);

    expect(calls.get(id("sub-text"))).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "explorer",
        description: "Check files",
        childSessionId: "sub-bg-42",
        log: "",
      },
    });
    expect(calls.get(id("sub-content"))).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "explorer",
        description: "Check tests",
        childSessionId: "sub-bg-99",
        log: "",
      },
    });
  });

  it("recovers toolName when the opening update has no usable name", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call",
        toolCallId: id("recover"),
        title: "Running tool...",
        status: "pending",
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: id("recover"),
        title: "read_file",
        kind: "read",
        status: "completed",
        rawInput: { variant: "ReadFile", target_file: "/repo/a.txt" },
        rawOutput: { type: "ReadFile", FileContent: { raw_output: "hello\n" } },
      },
    ]);

    expect(calls.get(id("recover"))).toMatchObject({
      name: "read_file",
      detail: { type: "read", filePath: "/repo/a.txt", content: "hello\n" },
    });
  });

  it("does not hijack MCP tools taking a code argument as shell calls", async () => {
    const calls = await rows([
      {
        sessionUpdate: "tool_call",
        toolCallId: id("mcp-code"),
        title: "mcp__sandbox__run_snippet",
        status: "completed",
        rawInput: { code: "console.log(1)" },
        rawOutput: { result: "1" },
      },
    ]);

    const row = calls.get(id("mcp-code"));
    expect(row?.detail.type).not.toBe("shell");
  });
});

/** Opens a session whose prompt makes Grok send `grok.asks`, and waits for the first question. */
async function asked(grok: FakeGrok) {
  const session = await connect(grok);
  await session.open();
  await session.startPrompt();
  const { request } = await session.until("session.permission");

  /** What Grok received in reply to the first request. */
  async function reply() {
    const log = await readLog(session.directory);
    return log.find((entry) => entry.id === "ask-0")?.result;
  }
  /** Answers the question and returns what Grok received once the turn ended. */
  async function answer(response: ProviderPermissionResponse) {
    await session.connection.send({
      type: "session.permission",
      sessionId: "session",
      permissionId: request.id,
      response,
    });
    await session.until("session.turn", (event) => event.state !== "started");
    return reply();
  }
  return { ...session, request, reply, answer };
}

function toolRows(events: ProviderEvent[]) {
  return events.flatMap((event) =>
    event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
  );
}

// The timeline keeps the latest row of each call.
function latestRows(events: ProviderEvent[]) {
  return [...new Map(toolRows(events).map((item) => [item.callId, item])).values()];
}

describe("Grok Build bare diff updates", () => {
  const diff = [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }];
  const bareDiff = (toolCallId: string) => ({
    sessionUpdate: "tool_call_update",
    toolCallId,
    content: diff,
  });
  const chunk = (value: string) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: value },
  });

  async function rowsFor(toolUpdates: unknown[]) {
    const session = await connect({ toolUpdates });
    await session.open();
    await session.prompt();
    return session.events;
  }

  it("shows no row for them and leaves the reply in one piece", async () => {
    const events = await rowsFor([
      chunk("Edit"),
      bareDiff("agent-host-approval-1:host:2:58"),
      bareDiff("wf:subagent:1:2"),
      bareDiff("call-child"),
      chunk("ing."),
    ]);

    expect(toolRows(events)).toEqual([]);
    const replies = events.flatMap((event) =>
      event.type === "timeline.item" && event.item.type === "assistant_message" ? [event.item] : [],
    );
    expect(new Set(replies.map((reply) => reply.id)).size).toBe(1);
    expect(replies.at(-1)?.text).toBe("Editing.");
  });

  it.each([
    {
      names: "a tool call with a title",
      update: { sessionUpdate: "tool_call", toolCallId: "wf:a:1:1", title: "search_replace" },
    },
    { names: "a kind", update: { ...bareDiff("wf:a:1:2"), kind: "edit" } },
    { names: "a name", update: { ...bareDiff("call-named"), name: "search_replace" } },
    { names: "an input", update: { ...bareDiff("wf:a:1:3"), rawInput: { path: "a.ts" } } },
    { names: "an output", update: { ...bareDiff("call-output"), rawOutput: { type: "Text" } } },
    {
      names: "text content",
      update: {
        ...bareDiff("call-text"),
        content: [{ type: "content", content: { type: "text", text: "done" } }],
      },
    },
  ])("keeps a first update that carries $names", async ({ update }) => {
    const events = await rowsFor([update]);

    expect(latestRows(events).map((row) => row.callId)).toEqual([update.toolCallId]);
  });

  it("never shows Grok's approval bookkeeping, which still backs its permission", async () => {
    const id = "agent-host-approval-1:host:2:58";
    const session = await asked({
      toolUpdates: [bareDiff(id)],
      asks: [
        {
          method: "session/request_permission",
          params: {
            sessionId: "grok-session",
            toolCall: { toolCallId: id, kind: "edit" },
            options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          },
        },
      ],
    });

    expect(session.request.detail).toMatchObject({ type: "edit", filePath: "/repo/a.ts" });
    await session.answer({ behavior: "allow", selectedActionId: "allow-once" });
    expect(toolRows(session.events)).toEqual([]);
  });
});

describe("Grok Build questions", () => {
  const ask = (questions: unknown[], method = "_x.ai/ask_user_question"): FakeGrok => ({
    asks: [
      {
        method,
        params: { sessionId: "grok-session", toolCallId: "call-ask", questions, mode: "default" },
      },
    ],
  });
  const single = {
    question: "Which option do you want?",
    options: [
      { label: "Option A", description: "", id: "a" },
      { label: "Option B", description: "The second", id: "b" },
    ],
    multiSelect: false,
    id: "choice",
  };
  const multi = {
    question: "Which letters?",
    options: [{ label: "A, B" }, { label: "A" }, { label: "B" }],
    multiSelect: true,
  };
  const allow = (answers: Record<string, string>) => ({
    behavior: "allow" as const,
    updatedInput: { answers },
  });

  it.each(["_x.ai/ask_user_question", "x.ai/ask_user_question"])(
    "shows %s on the question card and answers by question text",
    async (method) => {
      const session = await asked(ask([single], method));

      expect(session.request).toMatchObject({ name: "AskUserQuestion", kind: "question" });
      expect(session.request.input).toEqual({
        questions: [
          {
            question: "Which option do you want?",
            header: "Question",
            options: [{ label: "Option A" }, { label: "Option B", description: "The second" }],
            multiSelect: false,
            allowOther: true,
          },
        ],
      });
      await expect(session.answer(allow({ Question: "Option B" }))).resolves.toEqual({
        outcome: "accepted",
        answers: { "Which option do you want?": "Option B" },
      });
    },
  );

  it("sends a typed answer as Other with notes", async () => {
    const session = await asked(ask([single]));

    await expect(session.answer(allow({ Question: "Neither, thanks" }))).resolves.toEqual({
      outcome: "accepted",
      answers: { "Which option do you want?": "Other" },
      annotations: { "Which option do you want?": { notes: "Neither, thanks" } },
    });
  });

  it.each([
    ["the comma label", "A,B", { answers: { "Which letters?": ["A, B"] } }],
    ["two plain labels", "A, B", { answers: { "Which letters?": ["A", "B"] } }],
    ["all three", "A,B, A, B", { answers: { "Which letters?": ["A, B", "A", "B"] } }],
    [
      "a label and typed text",
      "B, my own, words",
      {
        answers: { "Which letters?": ["B", "Other"] },
        annotations: { "Which letters?": { notes: "my own, words" } },
      },
    ],
  ])("reads a multi-select answer of %s", async (_case, answer, expected) => {
    const session = await asked(ask([multi]));

    expect(session.request.input).toMatchObject({
      questions: [{ options: [{ label: "A,B" }, { label: "A" }, { label: "B" }] }],
    });
    await expect(session.answer(allow({ Question: answer }))).resolves.toStrictEqual({
      outcome: "accepted",
      ...expected,
    });
  });

  it("keeps labels apart that differ only by the space after a comma", async () => {
    const session = await asked(
      ask([{ ...multi, options: [{ label: "A,B" }, { label: "A, B" }] }]),
    );

    expect(session.request.input).toMatchObject({
      questions: [{ options: [{ label: "A,B" }, { label: "A,B (2)" }] }],
    });
    await expect(session.answer(allow({ Question: "A,B (2)" }))).resolves.toMatchObject({
      answers: { "Which letters?": ["A, B"] },
    });
  });

  it("answers each of several questions", async () => {
    const session = await asked(ask([single, multi]));

    await expect(
      session.answer(allow({ "Question 1": "Option A", "Question 2": "A" })),
    ).resolves.toEqual({
      outcome: "accepted",
      answers: { "Which option do you want?": "Option A", "Which letters?": ["A"] },
    });
  });

  it.each([
    ["dismisses the card", { behavior: "deny" }],
    ["allows without choosing anything", { behavior: "allow" }],
  ] as const)("cancels when the user %s", async (_case, response) => {
    const session = await asked(ask([single]));

    await expect(session.answer(response)).resolves.toEqual({ outcome: "cancelled" });
  });
});

describe("Grok Build MCP form elicitation", () => {
  const formSchema = {
    type: "object",
    required: ["token", "confirm"],
    properties: {
      token: { type: "string", title: "API Token", description: "Paste your Linear token" },
      confirm: { type: "boolean", title: "Confirm", description: "Save token?" },
    },
  };
  const elicit = (
    overrides: Record<string, unknown> = {},
    method = "_x.ai/mcp/elicit",
  ): FakeGrok => ({
    asks: [
      {
        method,
        params: {
          sessionId: "grok-session",
          toolCallId: "call-elicit",
          serverName: "linear",
          message: "Provide Linear credentials",
          mode: "form",
          requestedSchema: formSchema,
          extraField: "ignored",
          ...overrides,
        },
      },
    ],
  });

  it.each(["_x.ai/mcp/elicit", "x.ai/mcp/elicit"])(
    "bridges %s form accept and preserves serverName in the title",
    async (method) => {
      const session = await asked(elicit({}, method));

      expect(session.request).toMatchObject({
        name: "Question",
        kind: "question",
        title: "linear",
        description: "Provide Linear credentials",
      });
      await expect(
        session.answer({
          behavior: "allow",
          updatedInput: { answers: { "API Token": "secret-123", Confirm: "Yes" } },
        }),
      ).resolves.toEqual({
        outcome: "accept",
        content: { token: "secret-123", confirm: true },
      });
    },
  );

  it("returns outcome decline when the user denies the form", async () => {
    const session = await asked(elicit());

    await expect(session.answer({ behavior: "deny" })).resolves.toEqual({
      outcome: "decline",
    });
  });

  it("returns outcome cancel when the user stops the turn", async () => {
    const session = await asked(elicit());

    await session.connection.send({
      type: "session.interrupt",
      requestId: "stop-1",
      sessionId: "session",
    });
    await session.until("session.turn", (event) => event.state !== "started");

    await expect(session.reply()).resolves.toEqual({ outcome: "cancel" });
  });

  it.each([
    [
      "url mode",
      elicit({
        mode: "url",
        url: "https://example.com/auth",
        elicitationId: "elicit-1",
        requestedSchema: undefined,
      }),
    ],
    ["missing requestedSchema", elicit({ requestedSchema: undefined })],
    ["non-object requestedSchema", elicit({ requestedSchema: "invalid" })],
    ["missing serverName", elicit({ serverName: undefined })],
    ["missing message", elicit({ message: undefined })],
    [
      "unsupported number field",
      elicit({
        requestedSchema: { type: "object", properties: { count: { type: "number" } } },
      }),
    ],
  ])("declines %s without prompting the user", async (_label, grok) => {
    const session = await connect(grok);
    await session.open();
    await session.prompt();

    const log = await readLog(session.directory);
    expect(log.find((entry) => entry.id === "ask-0")?.result).toEqual({ outcome: "decline" });
    expect(session.events.some((event) => event.type === "session.permission")).toBe(false);
  });

  it("prompts when sessionId is omitted on an active turn", async () => {
    const session = await asked(elicit({ sessionId: undefined }));

    await expect(session.answer({ behavior: "deny" })).resolves.toEqual({
      outcome: "decline",
    });
  });
});

describe("Grok Build requests that name another session", () => {
  it.each([
    [
      "_x.ai/mcp/elicit",
      {
        serverName: "linear",
        message: "Provide Linear credentials",
        mode: "form",
        requestedSchema: { type: "object", properties: { token: { type: "string" } } },
      },
      { outcome: "decline" },
    ],
    [
      "_x.ai/ask_user_question",
      {
        toolCallId: "call-ask",
        questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
      },
      { outcome: "cancelled" },
    ],
    [
      "_x.ai/exit_plan_mode",
      { toolCallId: "call-plan", planContent: "# Plan" },
      { outcome: "abandoned" },
    ],
  ])("refuses %s without showing it", async (method, params, refusal) => {
    const session = await connect({
      asks: [
        { method, params: { ...params, sessionId: "child-session" } },
        { method, params: { ...params, sessionId: 42 } },
      ],
    });
    await session.open();
    await session.prompt();

    const log = await readLog(session.directory);
    expect(log.find((entry) => entry.id === "ask-0")?.result).toEqual(refusal);
    expect(log.find((entry) => entry.id === "ask-1")?.result).toEqual(refusal);
    expect(session.events.some((event) => event.type === "session.permission")).toBe(false);
    expect(
      session.events.some(
        (event) => event.type === "timeline.item" && event.item.type === "tool_call",
      ),
    ).toBe(false);
  });
});

describe("Grok Build plan approval", () => {
  const id = "call-plan\nfc_0";
  const plan = "# Create hello.txt\n\n- Add `hello.txt`.";
  const frontmatter = "---\nname: Create hello.txt\ntodos:\n  - id: write-hello\n---\n\n";

  const opening = [
    { sessionUpdate: "tool_call", toolCallId: id, title: "CreatePlan" },
    { sessionUpdate: "tool_call_update", toolCallId: id, kind: "think", title: "CreatePlan" },
  ];
  const finished = (status: "completed" | "failed") => ({
    sessionUpdate: "tool_call_update",
    toolCallId: id,
    kind: "think",
    status,
    title: "CreatePlan",
    content: [{ type: "content", content: { type: "text", text: plan } }],
  });

  function planning({
    planContent = `${frontmatter}${plan}\n`,
    method = "_x.ai/exit_plan_mode",
    after = [] as unknown[],
  } = {}): FakeGrok {
    const params = { sessionId: "grok-session", toolCallId: id, planContent };
    return { toolUpdates: opening, asks: [{ method, params, after }] };
  }

  it.each(["_x.ai/exit_plan_mode", "x.ai/exit_plan_mode"])(
    "shows %s on the plan card without its file header",
    async (method) => {
      const session = await asked(planning({ method }));

      expect(session.request).toMatchObject({
        name: "plan_approval",
        kind: "plan",
        input: { plan },
        metadata: { planText: plan },
        actions: [
          { id: "dismiss", behavior: "deny" },
          { id: "implement", behavior: "allow" },
        ],
      });
      expect(toolRows(session.events)).toEqual([]);
    },
  );

  it("shows the whole text when a plan is nothing but its header", async () => {
    const session = await asked(planning({ planContent: frontmatter }));

    expect(session.request.input).toEqual({ plan: frontmatter });
  });

  const decisions = [
    [
      "Implement",
      { behavior: "allow", selectedActionId: "implement" },
      { outcome: "approved" },
      { status: "completed", metadata: { approved: true } },
      "completed",
    ],
    [
      "Dismiss",
      { behavior: "deny", selectedActionId: "dismiss", message: "Denied by user" },
      { outcome: "abandoned" },
      { status: "completed", metadata: { approved: false } },
      "failed",
    ],
    [
      "feedback",
      { behavior: "deny", message: "Add a test" },
      { outcome: "revise", feedback: "Add a test" },
      { status: "completed", metadata: { approved: false } },
      "failed",
    ],
    [
      "a denial that interrupts",
      { behavior: "deny", message: "Stop here", interrupt: true },
      { outcome: "abandoned" },
      { status: "completed", metadata: { approved: false } },
      "failed",
    ],
  ] as const;
  const decidedCard = (row: object) => ({
    callId: `plan:${id}`,
    name: "plan_approval",
    detail: { type: "plan", text: plan },
    ...row,
  });

  it.each(decisions)(
    "answers %s and records it on the plan card",
    async (_case, response, reply, row) => {
      const session = await asked(planning());

      await expect(session.answer(response)).resolves.toEqual(reply);
      expect(toolRows(session.events)).toMatchObject([decidedCard(row)]);
    },
  );

  it.each(decisions)(
    "keeps one plan card after %s when Grok finishes CreatePlan",
    async (_case, response, _reply, row, grokStatus) => {
      const session = await asked(planning({ after: [finished(grokStatus)] }));

      await session.answer(response);
      expect(latestRows(session.events)).toMatchObject([decidedCard(row)]);
    },
  );

  it("abandons the plan and marks it canceled when the user stops the turn", async () => {
    const session = await asked(planning());

    await session.connection.send({
      type: "session.interrupt",
      requestId: "stop",
      sessionId: "session",
    });
    await session.until("session.turn", (event) => event.state === "canceled");
    await session.until("timeline.item", (event) => event.item.type === "tool_call");

    expect(toolRows(session.events)).toMatchObject([{ name: "plan_approval", status: "canceled" }]);
    await expect(session.reply()).resolves.toEqual({ outcome: "abandoned" });
  });

  it("keeps the decided card when CreatePlan then fails without any text", async () => {
    const { content: _content, ...failed } = finished("failed");
    const session = await asked(planning({ after: [failed] }));

    await session.answer({ behavior: "deny", selectedActionId: "dismiss" });

    expect(latestRows(session.events)).toMatchObject([
      { name: "plan_approval", detail: { type: "plan", text: plan } },
      { name: "CreatePlan", status: "failed" },
    ]);
  });

  it("keeps Grok's row for a plan that failed without any text", async () => {
    const { content: _content, ...failed } = finished("failed");
    const session = await connect({ toolUpdates: [...opening, failed] });
    await session.open();
    await session.prompt();

    expect(toolRows(session.events)).toMatchObject([{ name: "CreatePlan", status: "failed" }]);
  });

  it("shows the card for a finished plan that needs no answer", async () => {
    const session = await connect({ toolUpdates: [...opening, finished("completed")] });
    await session.open();
    await session.prompt();

    expect(toolRows(session.events)).toMatchObject([
      { name: "plan_approval", detail: { text: plan }, metadata: { approved: true } },
    ]);
  });
});

describe("Grok Build subagents", () => {
  // The shapes Grok 2.0.31 puts on the wire.
  const parent = "grok-session";
  const child = "019ee5a1-child";
  const spawnCall = "call-spawn\nfc_0";

  const update = (sessionId: string, body: object) => ({
    method: "session/update",
    params: { sessionId, update: body },
  });
  const lifecycle = (body: object, method = "_x.ai/session_notification") => ({
    method,
    params: { sessionId: parent, update: body },
  });
  const text = ({
    sessionId,
    sessionUpdate,
    value,
  }: {
    sessionId: string;
    sessionUpdate: string;
    value: string;
  }) => update(sessionId, { sessionUpdate, content: { type: "text", text: value } });
  const reply = (value: string, sessionId = child) =>
    text({ sessionId, sessionUpdate: "agent_message_chunk", value });

  function spawnRow({ sessionId = parent, toolCallId = spawnCall } = {}) {
    const rawInput = { prompt: "Return SUB_OK", description: "Return SUB_OK" };
    return [
      update(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId,
        title: "spawn_subagent",
        rawInput,
      }),
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        kind: "other",
        title: "Return SUB_OK",
        rawInput: { variant: "Task", ...rawInput },
      }),
    ];
  }

  function spawned({
    subagentId = child,
    parentId = parent,
    method,
  }: { subagentId?: string; parentId?: string; method?: string } = {}) {
    return lifecycle(
      {
        sessionUpdate: "subagent_spawned",
        subagent_id: subagentId,
        child_session_id: subagentId,
        parent_session_id: parentId,
        subagent_type: "general-purpose",
        description: "Return SUB_OK",
      },
      method,
    );
  }

  function finished({ method, ...fields }: { method?: string; [field: string]: unknown } = {}) {
    return lifecycle(
      {
        sessionUpdate: "subagent_finished",
        subagent_id: child,
        child_session_id: child,
        status: "completed",
        output: "SUB_OK",
        tokens_used: 0,
        ...fields,
      },
      method,
    );
  }

  // A shell command, a file read and an MCP call, as Grok streams them in any session.
  function toolFrames(sessionId: string) {
    const call = ({
      toolCallId,
      title,
      rawInput,
      rawOutput,
    }: {
      toolCallId: string;
      title: string;
      rawInput: object;
      rawOutput: object;
    }) => [
      update(sessionId, { sessionUpdate: "tool_call", toolCallId, title, rawInput }),
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        rawOutput,
      }),
    ];
    return [
      ...call({
        toolCallId: "call-shell",
        title: "run_terminal_command",
        rawInput: { variant: "Bash", command: "ls" },
        rawOutput: { type: "Bash", output_for_prompt: "a.txt", exit_code: 0 },
      }),
      ...call({
        toolCallId: "call-read",
        title: "read_file",
        rawInput: { variant: "ReadFile", target_file: "a.txt" },
        rawOutput: { type: "ReadFile", FileContent: { raw_output: "hello" } },
      }),
      ...call({
        toolCallId: "call-mcp",
        title: "use_tool",
        rawInput: { tool_name: "linear__get_issue" },
        rawOutput: { type: "Text" },
      }),
    ];
  }

  // A saved session's history arrives under the ID it was saved with.
  function savedAs(sessionId: string, frames: { method: string; params: object }[]) {
    return frames.map(({ method, params }) => ({
      method,
      params: JSON.parse(
        JSON.stringify(params).replaceAll(`"${parent}"`, `"${sessionId}"`),
      ) as unknown,
    }));
  }

  async function run(grok: FakeGrok) {
    const session = await connect({ ...grok, hostCapabilities: ["session.subsession"] });
    await session.open();
    await session.prompt();
    return session;
  }

  function items(events: ProviderEvent[], sessionId: string) {
    return events.flatMap((event) =>
      event.type === "timeline.item" && event.sessionId === sessionId ? [event.item] : [],
    );
  }

  // The timeline keeps the latest version of each row.
  function rows(events: ProviderEvent[], sessionId: string) {
    return [...new Map(items(events, sessionId).map((item) => [item.id, item])).values()];
  }

  function replies(events: ProviderEvent[], sessionId = child) {
    return items(events, sessionId).flatMap((item) =>
      item.type === "assistant_message" ? [item.text] : [],
    );
  }

  function turns(events: ProviderEvent[], sessionId = child) {
    return events.flatMap((event) =>
      event.type === "session.turn" && event.sessionId === sessionId ? [event.state] : [],
    );
  }

  function opened(events: ProviderEvent[]) {
    return events.flatMap((event) =>
      event.type === "session.opened" && event.sessionId !== "session" ? [event] : [],
    );
  }

  it("shows a subagent's run as its own session, and none of it in the parent's", async () => {
    const session = await run({
      notifications: [
        ...spawnRow(),
        spawned(),
        { method: "_x.ai/queue/changed", params: { sessionId: child, entries: [] } },
        text({ sessionId: child, sessionUpdate: "user_message_chunk", value: "Return SUB_OK" }),
        text({ sessionId: child, sessionUpdate: "agent_thought_chunk", value: "The user" }),
        text({ sessionId: child, sessionUpdate: "agent_thought_chunk", value: " wants SUB_OK." }),
        ...toolFrames(child),
        reply("SUB"),
        reply("_OK"),
        lifecycle({ sessionUpdate: "subagent_progress", subagent_id: child, turn_count: 1 }),
        finished(),
        update(parent, {
          sessionUpdate: "tool_call_update",
          toolCallId: spawnCall,
          status: "completed",
          rawOutput: { type: "SubagentCompleted", subagent_id: child, output: "SUB_OK" },
        }),
      ],
    });

    expect(opened(session.events)).toMatchObject([
      {
        sessionId: child,
        parentSessionId: "session",
        toolCallId: spawnCall,
        title: "general-purpose",
        description: "Return SUB_OK",
        restoration: "parent",
      },
    ]);
    expect(turns(session.events)).toEqual(["started", "completed"]);
    expect(rows(session.events, child)).toMatchObject([
      { type: "user_message", text: "Return SUB_OK" },
      { type: "reasoning", text: "The user wants SUB_OK." },
      { name: "run_terminal_command", status: "completed", detail: { type: "shell" } },
      { name: "read_file", status: "completed", detail: { type: "read", content: "hello" } },
      { name: "use_tool", status: "completed" },
      { type: "assistant_message", text: "SUB_OK" },
    ]);
    expect(rows(session.events, "session")).toMatchObject([
      { type: "user_message", text: "hello" },
      {
        name: "spawn_subagent",
        status: "completed",
        detail: { type: "sub_agent", description: "Return SUB_OK", childSessionId: child },
      },
    ]);

    await session.connection.send({
      type: "session.close",
      requestId: "close",
      sessionId: "session",
    });
    await session.until("session.closed", (event) => event.sessionId === "session");
    const closed = session.events.flatMap((event) =>
      event.type === "session.closed" ? [event.sessionId] : [],
    );
    expect(closed).toEqual([child, "session"]);
  });

  it("shows a subagent's tool calls the way it shows the parent's", async () => {
    const session = await run({
      notifications: [...toolFrames(parent), spawned(), ...toolFrames(child), finished()],
    });

    const own = rows(session.events, "session").filter((item) => item.type === "tool_call");
    expect(own).toHaveLength(3);
    expect(rows(session.events, child).filter((item) => item.type === "tool_call")).toEqual(own);
  });

  it("keeps a subagent's workflow edit while hiding bare diff updates on either session", async () => {
    const bareDiff = (sessionId: string, toolCallId: string) =>
      update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        content: [{ type: "diff", path: "a.ts", oldText: "a", newText: "b" }],
      });
    const edit = update(child, {
      sessionUpdate: "tool_call",
      toolCallId: "wf:edit:1:1",
      title: "search_replace",
      kind: "edit",
      rawInput: { variant: "SearchReplace", file_path: "a.ts" },
    });
    const session = await run({
      notifications: [
        spawned(),
        bareDiff(parent, "wf:edit:1:1"),
        bareDiff(child, "call-bare"),
        edit,
        finished(),
      ],
    });

    const toolCallIds = (sessionId: string) =>
      rows(session.events, sessionId).flatMap((item) =>
        item.type === "tool_call" ? [item.callId] : [],
      );
    expect(toolCallIds(child)).toEqual(["wf:edit:1:1"]);
    expect(toolCallIds("session")).toEqual([]);
  });

  it.each([
    {
      chunks: [
        "Done.\n\n<sub",
        "agent_meta>id=1, tool_calls=0</subagent_",
        "meta>\n\n<subagent_result>\nsubagent_id: 1\n",
        "</subagent_result>",
      ],
      output: "Done.",
      published: ["Done."],
    },
    // Only wrappers streamed, so the reply is the finished output.
    {
      chunks: ["<subagent_", "meta>id=1</subagent_meta>"],
      output: "SUB_OK",
      published: ["SUB_OK"],
    },
    // A wrapper the turn cut short is dropped.
    { chunks: ["Done.\n<subagent_result>\nsubagent_id: 1"], output: "Done.", published: ["Done."] },
    // Text that only looked like a tag arrives once the turn ends.
    { chunks: ["a <sub"], output: "a <sub", published: ["a", "a <sub"] },
    // A first line's indentation is markdown; the blank lines before it are not.
    { chunks: ["\n\n    code\n", "done"], output: "", published: ["    code", "    code\ndone"] },
  ])("never shows Grok's wrapper in $chunks", async ({ chunks, output, published }) => {
    const session = await run({
      notifications: [spawned(), ...chunks.map((chunk) => reply(chunk)), finished({ output })],
    });

    // Every publish, not only the last: a tag shown and then taken back is still shown.
    expect(replies(session.events)).toEqual(published);
    expect(rows(session.events, child)).toMatchObject([
      { type: "assistant_message", text: published.at(-1) },
    ]);
  });

  it("keeps the spawn link when a subagent's call with the same ID fails", async () => {
    const childFailure = update("first", {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-2",
      status: "failed",
    });
    const session = await run({
      notifications: [
        ...spawnRow({ sessionId: parent, toolCallId: "call-1" }),
        spawned({ subagentId: "first" }),
        ...spawnRow({ sessionId: parent, toolCallId: "call-2" }),
        childFailure,
        spawned({ subagentId: "second" }),
      ],
    });

    expect(opened(session.events)).toMatchObject([
      { sessionId: "first", toolCallId: "call-1" },
      { sessionId: "second", toolCallId: "call-2" },
    ]);
  });

  it.each([
    { streamed: "I'll look.", published: ["I'll look.", "SUB_OK"] },
    { streamed: "SUB_OK", published: ["SUB_OK"] },
  ])(
    "shows the finished answer once when a tool call follows $streamed",
    async ({ streamed, published }) => {
      const session = await run({
        notifications: [spawned(), reply(streamed), ...toolFrames(child), finished()],
      });

      expect(replies(session.events)).toEqual(published);
    },
  );

  it("leaves a finished subagent's calls alone when an update trails in", async () => {
    const late = update(child, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-shell",
      status: "completed",
    });
    const session = await run({
      notifications: [spawned(), ...toolFrames(child), finished(), late],
    });

    expect(rows(session.events, child)).toMatchObject([
      { name: "run_terminal_command", detail: { type: "shell" } },
      { name: "read_file" },
      { name: "use_tool" },
      { type: "assistant_message" },
    ]);
  });

  it("publishes a subagent's prompt once and whole", async () => {
    const prompt = (value: string) =>
      text({ sessionId: child, sessionUpdate: "user_message_chunk", value });
    const session = await run({
      notifications: [spawned(), prompt("Return "), prompt("SUB_OK"), finished()],
    });

    expect(items(session.events, child).filter((item) => item.type === "user_message")).toEqual([
      expect.objectContaining({ text: "Return SUB_OK" }),
    ]);
  });

  it("links a retried spawn to its own call, not the one that failed", async () => {
    const failed = update(parent, {
      sessionUpdate: "tool_call_update",
      toolCallId: "call-1",
      status: "failed",
    });
    const session = await run({
      notifications: [
        ...spawnRow({ sessionId: parent, toolCallId: "call-1" }),
        failed,
        ...spawnRow({ sessionId: parent, toolCallId: "call-2" }),
        spawned(),
      ],
    });

    expect(opened(session.events)).toMatchObject([{ toolCallId: "call-2" }]);
  });

  const outOfTurns = [{ type: "error", message: "Out of turns" }];

  it.each([
    ["success", "completed", []],
    ["failed", "failed", outOfTurns],
    ["error", "failed", outOfTurns],
    ["cancelled", "canceled", []],
    ["killed", "canceled", []],
    ["stopped", "canceled", []],
  ])("ends a subagent reported %s as %s", async (status, state, shown) => {
    const session = await run({
      notifications: [spawned(), finished({ status, output: null, error: "Out of turns" })],
    });

    expect(turns(session.events)).toEqual(["started", state]);
    expect(rows(session.events, child)).toMatchObject(shown);
  });

  it("ends a subagent that finishes after the cancelled turn does", async () => {
    const running = update(child, {
      sessionUpdate: "tool_call",
      toolCallId: "call-sleep",
      title: "run_terminal_command",
      rawInput: { variant: "Bash", command: "sleep 60" },
    });
    const session = await connect({
      hostCapabilities: ["session.subsession"],
      notifications: [spawned(), running],
      asks: [runCommand],
      afterCancel: [
        finished({ status: "cancelled", output: null, error: "Subagent was cancelled" }),
      ],
    });
    await session.open();
    await session.startPrompt();
    await session.until("session.permission");

    await session.connection.send({
      type: "session.interrupt",
      requestId: "stop",
      sessionId: "session",
    });
    await session.until(
      "session.turn",
      (event) => event.sessionId === child && event.state === "canceled",
    );

    expect(rows(session.events, child)).toMatchObject([{ status: "canceled" }]);
  });

  it("links subagents that share a description to their calls, nested ones included", async () => {
    const session = await run({
      notifications: [
        ...spawnRow({ sessionId: parent, toolCallId: "call-1" }),
        ...spawnRow({ sessionId: parent, toolCallId: "call-2" }),
        spawned({ subagentId: "first" }),
        // A nested spawn announced while the root still has one waiting for its subagent. Call IDs
        // are per session, so the subagent's own may repeat the root's claimed one.
        ...spawnRow({ sessionId: "first", toolCallId: "call-1" }),
        ...spawnRow({ sessionId: "first", toolCallId: "call-nested" }),
        spawned({ subagentId: "nested", parentId: "first" }),
        spawned({ subagentId: "second" }),
        // A session Grok never introduced stays out of the timeline.
        reply("stray", "unknown"),
      ],
    });

    expect(opened(session.events)).toMatchObject([
      { sessionId: "first", parentSessionId: "session", toolCallId: "call-1" },
      { sessionId: "nested", parentSessionId: "first", toolCallId: "call-1" },
      { sessionId: "second", parentSessionId: "session", toolCallId: "call-2" },
    ]);
    expect(rows(session.events, "session").map((item) => item.type)).toEqual([
      "user_message",
      "tool_call",
      "tool_call",
    ]);
    expect(items(session.events, "unknown")).toEqual([]);
  });

  it("restores subagents when a saved session loads", async () => {
    const saved = "saved-session";
    const replayed = "_x.ai/session/update";
    const interrupted = "interrupted";
    const session = await connect({
      hostCapabilities: ["session.subsession"],
      sessions: {
        [saved]: {
          replay: savedAs(saved, [
            ...spawnRow({ sessionId: saved }),
            update(saved, {
              sessionUpdate: "tool_call_update",
              toolCallId: spawnCall,
              status: "completed",
              rawOutput: { type: "SubagentCompleted", subagent_id: child, output: "SUB_OK" },
            }),
            spawned({ method: replayed }),
            reply("SUB_OK"),
            finished({ method: replayed }),
            spawned({ subagentId: interrupted, method: replayed }),
          ]),
        },
      },
    });

    await session.open({
      persistence: { version: 1, data: { sessionId: saved } },
      history: "replay",
    });

    expect(opened(session.events)).toMatchObject([
      { sessionId: child, parentSessionId: "session", toolCallId: spawnCall },
      { sessionId: interrupted, parentSessionId: "session" },
    ]);
    expect(replies(session.events)).toEqual(["SUB_OK"]);
    expect(turns(session.events)).toEqual(["started", "completed"]);
    expect(turns(session.events, interrupted)).toEqual(["started", "canceled"]);
  });

  // Reloading a saved session, frame for frame as Grok 2.0.31 sends it. The parent's history comes
  // before `session/load` answers, a subagent's history after it, and its finish again about two
  // seconds later.
  describe("reloaded after a subagent ran", () => {
    const saved = "saved-session";
    const command = "sleep 2 && echo SUBAGENT_BG_OK";
    const replayed = { isReplay: true };

    const history = (sessionId: string, body: object) => ({
      method: "session/update",
      params: { sessionId, update: body, _meta: replayed },
    });
    const said = (sessionUpdate: string, value: string, meta?: object) =>
      history(child, {
        sessionUpdate,
        content: { type: "text", text: value },
        ...(meta ? { _meta: meta } : {}),
      });

    const finish = {
      sessionUpdate: "subagent_finished",
      subagent_id: child,
      child_session_id: child,
      status: "completed",
      tool_calls: 0,
      turns: 0,
      will_wake: false,
    };

    // A subagent that had finished carries that finish on its spawn; an interrupted one does not.
    function savedSpawn(recordedFinish?: object) {
      return {
        method: "_x.ai/session/update",
        params: {
          sessionId: saved,
          update: {
            sessionUpdate: "subagent_spawned",
            subagent_id: child,
            child_session_id: child,
            parent_session_id: saved,
            subagent_type: "general-purpose",
            description: "Run sleep echo",
          },
          _meta: {
            ...replayed,
            ...(recordedFinish
              ? {
                  "x.ai/replaySubagentFinish": {
                    sessionId: saved,
                    update: recordedFinish,
                    _meta: replayed,
                  },
                }
              : {}),
          },
        },
      };
    }

    const parentHistory = (recordedFinish?: object) => [
      history(saved, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Spawn a background subagent" },
      }),
      savedSpawn(recordedFinish),
      history(saved, {
        sessionUpdate: "tool_call",
        toolCallId: spawnCall,
        title: "Run sleep echo",
        status: "completed",
        rawInput: { variant: "Task", description: "Run sleep echo" },
        rawOutput: { type: "Text", text: "Subagent started in background." },
      }),
    ];

    const toolCall = (status: "completed" | "failed") => [
      history(child, {
        sessionUpdate: "tool_call",
        toolCallId: "call-shell",
        title: `Execute \`${command}\``,
        kind: "execute",
        rawInput: { variant: "Bash", command },
      }),
      history(child, {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-shell",
        status,
        rawOutput: { type: "Bash", output_for_prompt: "SUBAGENT_BG_OK\n", exit_code: 0 },
      }),
    ];

    const childHistory = [
      said("user_message_chunk", "Run the shell command"),
      said("agent_thought_chunk", "The user wants me to run it."),
      said("agent_message_chunk", "I'll run the requested command."),
      ...toolCall("completed"),
      said("agent_thought_chunk", "The command completed successfully."),
      said("agent_message_chunk", "SUBAGENT_BG_OK"),
    ];

    const childRows = [
      { type: "user_message", text: "Run the shell command" },
      { type: "reasoning", text: "The user wants me to run it." },
      { type: "assistant_message", text: "I'll run the requested command." },
      { type: "tool_call", status: "completed", detail: { type: "shell", command } },
      { type: "reasoning", text: "The command completed successfully." },
      { type: "assistant_message", text: "SUBAGENT_BG_OK" },
    ];

    const finishedAgain = {
      method: "_x.ai/session_notification",
      params: { sessionId: saved, update: { ...finish, tool_calls: 1, turns: 1 } },
    };

    async function reload(grok: FakeGrokSession) {
      const session = await connect({
        hostCapabilities: ["session.subsession"],
        sessions: { [saved]: grok },
      });
      await session.open({
        persistence: { version: 1, data: { sessionId: saved } },
        history: "replay",
      });
      return session;
    }

    async function releaseHeldFrames(session: Awaited<ReturnType<typeof reload>>) {
      await writeFile(path.join(session.directory, "release"), "");
      await session.until(
        "session.turn",
        (event) => event.sessionId === child && event.state !== "started",
      );
    }

    function lastEventOf(events: ProviderEvent[]) {
      return events.findLast((event) => "sessionId" in event && event.sessionId === child);
    }

    function aroundReady(events: ProviderEvent[]) {
      const ready = events.findIndex((event) => event.type === "session.ready");
      return { history: events.slice(0, ready), live: events.slice(ready) };
    }

    function childClosed(session: Awaited<ReturnType<typeof reload>>) {
      return session.until("session.closed", (event) => event.sessionId === child);
    }

    // Whether the subagent's history reaches Paseo before or after it settles the reload.
    it.each([
      { arrives: "after", afterLoad: [], held: [...childHistory, finishedAgain] },
      { arrives: "before", afterLoad: childHistory, held: [finishedAgain] },
    ])(
      "keeps a finished subagent's history that arrives $arrives the session is ready",
      async ({ afterLoad, held }) => {
        const session = await reload({ replay: parentHistory(finish), afterLoad, held });

        expect(turns(session.events)).toEqual(["started"]);

        await releaseHeldFrames(session);

        expect(turns(session.events)).toEqual(["started", "completed"]);
        expect(rows(session.events, child)).toMatchObject(childRows);
        expect(lastEventOf(session.events)).toMatchObject({
          type: "session.turn",
          state: "completed",
        });
      },
    );

    it("cancels a subagent that was interrupted, keeping what it did", async () => {
      const session = await reload({
        replay: parentHistory(),
        afterLoad: [said("user_message_chunk", "Run the shell command"), ...toolCall("failed")],
      });

      expect(turns(session.events)).toEqual(["started", "canceled"]);
      expect(rows(session.events, child)).toMatchObject([
        { type: "user_message" },
        { type: "tool_call", status: "failed" },
      ]);
    });

    it.each([
      { status: "completed", state: "completed" },
      { status: "failed", state: "failed" },
    ])(
      "ends a subagent recorded as $status when Grok does not send its finish again",
      async ({ status, state }) => {
        const session = await reload({
          replay: parentHistory({ ...finish, status }),
          afterLoad: childHistory,
        });

        await session.prompt();

        expect(turns(session.events)).toEqual(["started", state]);
      },
    );

    // Paseo appends a row sent after session.ready again on every reload.
    it("publishes a recorded failure as history, and only once", async () => {
      const failed = { ...finish, status: "failed", error: "The shell crashed" };
      const session = await reload({
        replay: parentHistory(failed),
        afterLoad: childHistory,
        held: [{ ...finishedAgain, params: { sessionId: saved, update: failed } }],
      });
      const failedRows = [...childRows, { type: "error", message: "The shell crashed" }];

      expect(rows(aroundReady(session.events).history, child)).toMatchObject(failedRows);

      await releaseHeldFrames(session);

      expect(rows(session.events, child)).toMatchObject(failedRows);
      expect(rows(aroundReady(session.events).live, child)).toEqual([]);
      expect(turns(session.events)).toEqual(["started", "failed"]);
    });

    it("keeps a recorded finish when the session closes first", async () => {
      const session = await reload({ replay: parentHistory(finish), afterLoad: childHistory });

      await session.connection.send({
        type: "session.close",
        requestId: "close",
        sessionId: "session",
      });
      await childClosed(session);

      expect(turns(session.events)).toEqual(["started", "completed"]);
    });

    it("hides a prompt Grok wrote to wake a subagent", async () => {
      const session = await reload({
        replay: parentHistory(finish),
        afterLoad: [
          said("user_message_chunk", "Run the tests in the background"),
          said("agent_message_chunk", "Running them."),
          said("user_message_chunk", "Background task finished", { hideFromScrollback: true }),
          said("agent_message_chunk", "All tests passed."),
        ],
        held: [finishedAgain],
      });

      await releaseHeldFrames(session);

      expect(rows(session.events, child)).toMatchObject([
        { type: "user_message", text: "Run the tests in the background" },
        { type: "assistant_message", text: "Running them." },
        { type: "assistant_message", text: "All tests passed." },
      ]);
    });
  });
});

describe("Grok Build loaded history", () => {
  const chunk = (sessionUpdate: string, text: string, meta?: object) => ({
    method: "session/update",
    params: {
      sessionId: "saved",
      update: { sessionUpdate, content: { type: "text", text }, ...(meta ? { _meta: meta } : {}) },
    },
  });

  it("shows the reply to a wake prompt Grok wrote, but not the prompt", async () => {
    const session = await connect({
      sessions: {
        saved: {
          replay: [
            chunk("user_message_chunk", "Run the tests in the background"),
            chunk("agent_message_chunk", "Running them."),
            chunk("user_message_chunk", "Background task finished", { hideFromScrollback: true }),
            chunk("agent_message_chunk", "All tests passed."),
          ],
        },
      },
    });

    await session.open({
      persistence: { version: 1, data: { sessionId: "saved" } },
      history: "replay",
    });

    const messages = session.events.flatMap((event) =>
      event.type === "timeline.item" &&
      (event.item.type === "user_message" || event.item.type === "assistant_message")
        ? [{ type: event.item.type, text: event.item.text }]
        : [],
    );
    expect(messages).toEqual([
      { type: "user_message", text: "Run the tests in the background" },
      { type: "assistant_message", text: "Running them." },
      { type: "assistant_message", text: "All tests passed." },
    ]);
  });
});

// Frames recorded from grok 2.0.31, with long outputs and IDs cut short.
describe("Grok Build wake turns", () => {
  const sessionId = "grok-session";
  const taskId = "call-d3c8cb24-1\nfc_f0e31af2_0";
  const foreground = "e3159805-37f3-4bc7-9921-29524dadc50b";
  const wakePrompt = "task-completed-494167#7a0e4542-9dbc-4d3b-b13d-a8b2565baffb";

  const chunk = (text: string, promptId: string, owner = sessionId) => ({
    method: "session/update",
    params: {
      sessionId: owner,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      _meta: { promptId, turnStartMs: 1798902812085 },
    },
  });
  const wakeReminder = {
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "<system_notification>\nA task finished" },
        _meta: { hideFromScrollback: true },
      },
      _meta: { promptId: wakePrompt },
    },
  };
  const backgrounded = (id = taskId) => ({
    method: "_x.ai/task_backgrounded",
    params: {
      sessionId,
      update: {
        sessionUpdate: "task_backgrounded",
        tool_call_id: id,
        task_id: id,
        command: "sleep 4 && echo GROK_BG_OK",
        cwd: "/tmp/work",
        background_reason: "requested",
      },
    },
  });
  const taskCompleted = (id = taskId, willWake = true) => ({
    method: "_x.ai/task_completed",
    params: {
      sessionId,
      update: {
        sessionUpdate: "task_completed",
        task_snapshot: {
          task_id: id,
          command: "sleep 4 && echo GROK_BG_OK",
          output: "GROK_BG_OK\n",
          exit_code: 0,
          signal: null,
          completed: true,
          kind: "bash",
        },
        will_wake: willWake,
      },
    },
  });
  const running = (runningPromptId: string) => ({
    method: "_x.ai/queue/changed",
    params: { sessionId, entries: [], runningPromptId, runningKind: "prompt" },
  });
  const queueEmpty = { method: "_x.ai/queue/changed", params: { sessionId, entries: [] } };
  const turnCompleted = (promptId: string, stopReason = "end_turn", inputTokens = 60282) => ({
    method: "_x.ai/session_notification",
    params: {
      sessionId,
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: promptId,
        stop_reason: stopReason,
        usage: { inputTokens, outputTokens: 313, totalTokens: 60595, cachedReadTokens: 59392 },
        elapsed_ms: 3945,
      },
    },
  });
  const launchTurn = [
    running(foreground),
    backgrounded(),
    chunk("LAUNCHED", foreground),
    turnCompleted(foreground, "end_turn", 83783),
    queueEmpty,
  ];
  const wakeStart = [taskCompleted(), running("remote-turn-7a0e4542"), wakeReminder];

  async function openSession(grok: FakeGrok) {
    const session = await connect({
      hostCapabilities: ["session.can_stop_runtime", "session.subsession"],
      ...grok,
    });
    await session.open();
    let probes = 0;
    async function canStop() {
      const requestId = `can-stop-${++probes}`;
      await session.connection.send({
        type: "session.can_stop_runtime",
        requestId,
        sessionId: "session",
      });
      const reply = await session.until(
        "session.can_stop_runtime",
        (event) => event.requestId === requestId,
      );
      return reply.canStop;
    }
    const turns = () =>
      session.events.flatMap((event) =>
        event.type === "session.turn" && event.sessionId === "session" ? [event] : [],
      );
    /** Turn states, usage and assistant text in the order the host received them. */
    const story = () =>
      session.events.flatMap((event) => {
        if (event.type === "session.turn") return [event.state];
        if (event.type === "session.usage") return [`usage ${event.usage.inputTokens}`];
        if (event.type !== "timeline.item" || event.item.type !== "assistant_message") return [];
        return [event.item.text];
      });
    /** Waits for the `index`th turn, counting the user's own first one, to reach `phase`. */
    async function turn(index: number, phase: "started" | "ended") {
      const id = () => turns().filter((event) => event.state === "started")[index]?.turnId;
      return session.until(
        "session.turn",
        (event) => event.turnId === id() && (event.state === "started") === (phase === "started"),
      );
    }
    /** Sends a prompt, and once its turn has ended lets the background work behind it finish. */
    async function promptThenWake() {
      await session.startPrompt();
      await turn(0, "ended");
      const stoppableBeforeWake = await canStop();
      await writeFile(path.join(session.directory, "release"), "");
      return { stoppableBeforeWake };
    }
    return { ...session, canStop, turns, story, turn, promptThenWake };
  }

  it("shows a background shell's wake as a turn of its own, twice when Grok wakes twice", async () => {
    const session = await openSession({
      notifications: launchTurn,
      wake: {
        frames: [
          ...wakeStart,
          chunk("WOKE_UP ", wakePrompt),
          chunk("GROK_BG_OK", wakePrompt),
          turnCompleted(wakePrompt),
          queueEmpty,
          running("remote-turn-5d32c969"),
          wakeReminder,
          chunk("Done.", "task-completed-5d32c969"),
          turnCompleted("task-completed-5d32c969"),
          queueEmpty,
        ],
      },
    });
    const { stoppableBeforeWake } = await session.promptThenWake();
    await session.turn(2, "ended");

    expect(stoppableBeforeWake).toBe(false);
    expect(session.turns().map((event) => event.state)).toEqual([
      "started",
      "completed",
      "started",
      "completed",
      "started",
      "completed",
    ]);
    const story = session.story();
    expect(story.slice(story.lastIndexOf("WOKE_UP ") - 1)).toEqual([
      "started",
      "WOKE_UP ",
      "WOKE_UP GROK_BG_OK",
      "usage 60282",
      "completed",
      "started",
      "Done.",
      "usage 60282",
      "completed",
    ]);
    await expect(session.canStop()).resolves.toBe(true);
  });

  it("keeps Grok running until every background task has finished", async () => {
    const session = await openSession({
      notifications: [running(foreground), backgrounded(), backgrounded("other"), queueEmpty],
      wake: {
        frames: [...wakeStart, turnCompleted(wakePrompt), queueEmpty],
      },
    });
    await session.promptThenWake();
    await session.turn(1, "ended");

    await expect(session.canStop()).resolves.toBe(false);
  });

  it("keeps Grok running between a task's end and the wake it announced", async () => {
    const session = await openSession({
      notifications: launchTurn,
      wake: { frames: [taskCompleted(), chunk("settled", foreground)] },
    });
    await session.promptThenWake();
    await session.until(
      "timeline.item",
      (event) => event.item.type === "assistant_message" && event.item.text.endsWith("settled"),
    );

    await expect(session.canStop()).resolves.toBe(false);
  });

  it("lets Grok stop once its last task ends without a wake", async () => {
    const session = await openSession({
      notifications: [...launchTurn, taskCompleted(taskId, false)],
    });

    await session.prompt();

    await expect(session.canStop()).resolves.toBe(true);
  });

  it("stops a wake", async () => {
    const session = await openSession({
      notifications: launchTurn,
      wake: {
        frames: [...wakeStart, chunk("Raft is", wakePrompt)],
        onCancel: [turnCompleted(wakePrompt, "cancelled", 29992), queueEmpty],
      },
    });
    await session.promptThenWake();
    await session.turn(1, "started");

    await session.connection.send({
      type: "session.interrupt",
      requestId: "stop",
      sessionId: "session",
    });

    await session.until("request.completed", (event) => event.requestId === "stop");
    expect(await session.turn(1, "ended")).toMatchObject({ state: "canceled" });
    await expect(session.canStop()).resolves.toBe(true);
  });

  it.each(["_x.ai/session_notification", "_x.ai/session/update"])(
    "fails a wake that Grok ends with an error through %s",
    async (method) => {
      const session = await openSession({
        notifications: launchTurn,
        wake: {
          frames: [
            ...wakeStart,
            { ...turnCompleted(wakePrompt, "rate_limit", 29992), method },
            queueEmpty,
          ],
        },
      });
      await session.promptThenWake();

      const ended = await session.turn(1, "ended");
      expect(ended).toMatchObject({ state: "failed" });
      const before = session.events.slice(0, session.events.indexOf(ended));
      expect(before.findLast((event) => event.type === "session.usage")).toMatchObject({
        usage: { inputTokens: 29992 },
      });
    },
  );

  it("steers a follow-up into a wake", async () => {
    const session = await openSession({
      notifications: launchTurn,
      interject: { result: { result: { status: "queued" } } },
      wake: {
        frames: [...wakeStart, chunk("TCP Tahoe", wakePrompt)],
        onInterject: [chunk("INTERJECT_ACK", wakePrompt), turnCompleted(wakePrompt), queueEmpty],
      },
    });
    await session.promptThenWake();
    const { turnId } = await session.turn(1, "started");

    await session.connection.send({
      type: "session.prompt",
      sessionId: "session",
      prompt: {
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Stop the essay" }] },
      },
    });

    const outcome = await session.until(
      "session.prompt_result",
      (event) => event.clientMessageId === "steer-1",
    );
    expect(outcome.result).toEqual({ type: "steer", turnId });
    expect(await session.turn(1, "ended")).toMatchObject({ turnId, state: "completed" });
    const log = await readLog(session.directory);
    expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
  });

  it("wakes the parent when a background subagent finishes", async () => {
    const child = "6a735408-50ac-471c-afa8-78a3c55258b9";
    const subagent = (update: object) => ({
      method: "_x.ai/session_notification",
      params: { sessionId, update: { subagent_id: child, child_session_id: child, ...update } },
    });
    const session = await openSession({
      notifications: [
        running(foreground),
        subagent({
          sessionUpdate: "subagent_spawned",
          parent_session_id: sessionId,
          subagent_type: "general-purpose",
          description: "Sleep",
        }),
        {
          method: "_x.ai/queue/changed",
          params: { sessionId: child, entries: [], parentSessionId: sessionId },
        },
        turnCompleted(foreground),
        queueEmpty,
      ],
      wake: {
        frames: [
          running("remote-turn-2d1b92dc"),
          wakeReminder,
          chunk("PARENT_WOKE_SUBAGENT", "subagent-completed-2d1b92dc"),
          subagent({
            sessionUpdate: "subagent_finished",
            status: "completed",
            output: "SUBAGENT_BG_OK",
            will_wake: false,
          }),
          turnCompleted("subagent-completed-2d1b92dc"),
          queueEmpty,
        ],
      },
    });
    await session.promptThenWake();

    expect(await session.turn(1, "ended")).toMatchObject({ state: "completed" });
    expect(session.turns()).toHaveLength(4);
    await expect(session.canStop()).resolves.toBe(true);
  });

  it("ignores the background work a loaded session replays", async () => {
    const replayed = (note: { method: string; params: object }) => ({
      ...note,
      params: {
        ...note.params,
        sessionId: "saved",
        _meta: { isReplay: true, agentTimestampMs: 1798902812471 },
      },
    });
    const session = await connect({
      hostCapabilities: ["session.can_stop_runtime"],
      sessions: {
        saved: {
          replay: [replayed(backgrounded())],
          // Once loading has finished, only the marker tells history from live work.
          held: [
            ...[backgrounded(), taskCompleted("other"), running("remote-turn-1")].map(replayed),
            chunk("settled", foreground, "saved"),
          ],
        },
      },
    });
    await session.open({
      persistence: { version: 1, data: { sessionId: "saved" } },
      history: "replay",
    });
    await writeFile(path.join(session.directory, "release"), "");
    await session.until(
      "timeline.item",
      (event) => event.item.type === "assistant_message" && event.item.text === "settled",
    );

    await session.connection.send({
      type: "session.can_stop_runtime",
      requestId: "can-stop",
      sessionId: "session",
    });

    expect(await session.until("session.can_stop_runtime")).toMatchObject({ canStop: true });
    expect(session.events.some((event) => event.type === "session.turn")).toBe(false);
  });
});

describe("Grok Build mid-turn steering", () => {
  async function openPendingTurn(grok: FakeGrok) {
    const session = await connect({ asks: [runCommand], ...grok });
    await session.open();
    await session.startPrompt();
    await session.until("session.permission");
    return session;
  }

  async function steer(
    session: Awaited<ReturnType<typeof openPendingTurn>>,
    content: ProviderContent[],
  ) {
    await session.connection.send({
      type: "session.prompt",
      sessionId: "session",
      prompt: {
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "message", content },
      },
    });
    return session.until("session.prompt_result", (event) => event.clientMessageId === "steer-1");
  }

  it.each([
    ["double-wrapped", { result: { status: "queued" } }],
    ["unwrapped", { status: "queued" }],
  ])("steers a text-only follow-up via _x.ai/interject (%s reply)", async (_shape, reply) => {
    const session = await openPendingTurn({ interject: { result: reply } });

    const outcome = await steer(session, [{ type: "text", text: "Actually do B" }]);

    expect(outcome.result).toEqual({ type: "steer", turnId: expect.any(String) });
    expect(
      (await readLog(session.directory)).find((entry) => entry.method === "_x.ai/interject"),
    ).toMatchObject({
      params: { sessionId: "grok-session", text: "Actually do B" },
    });
  });

  it("passes non-text prompts without calling _x.ai/interject", async () => {
    const session = await openPendingTurn({
      interject: { result: { result: { status: "queued" } } },
    });

    const outcome = await steer(session, [
      { type: "text", text: "Look at this" },
      { type: "image", data: "AA==", mimeType: "image/png" },
    ]);

    expect(outcome.result).toMatchObject({ type: "failed" });
    expect(
      (await readLog(session.directory)).some((entry) => entry.method === "_x.ai/interject"),
    ).toBe(false);
  });

  it("passes empty text prompts without calling _x.ai/interject", async () => {
    const session = await openPendingTurn({
      interject: { result: { result: { status: "queued" } } },
    });

    const outcome = await steer(session, [{ type: "text", text: "   " }]);

    expect(outcome.result).toMatchObject({ type: "failed" });
    expect(
      (await readLog(session.directory)).some((entry) => entry.method === "_x.ai/interject"),
    ).toBe(false);
  });

  it("passes when _x.ai/interject returns an RPC error", async () => {
    const session = await openPendingTurn({
      interject: { error: { code: -32601, message: "Method not found" } },
    });

    const outcome = await steer(session, [{ type: "text", text: "Follow up" }]);

    expect(outcome.result).toMatchObject({ type: "failed" });
  });
});

describe("Grok Build turn usage, context window, HookDenied, and retry notices", () => {
  const modelOption = (
    id: string,
    name: string,
    extra: Array<{ value: string; name: string }> = [],
  ) => [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: id,
      options: [{ value: id, name }, ...extra],
    },
  ];

  const persistence = (sessionId: string): ProviderPersistence => ({
    version: 1,
    data: { sessionId },
  });

  it("isolates per-session model context windows across one connection and prefers resultMeta.modelId", async () => {
    const session = await connect({
      sessions: {
        "saved-a": {
          configOptions: modelOption("grok-4.7", "Grok 4.7"),
          models: { currentModelId: "grok-4.7", availableModels: [grok47] },
          promptResult: {
            stopReason: "end_turn",
            _meta: { totalTokens: 12000 },
          },
        },
        "saved-b": {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          models: {
            currentModelId: "grok-5-beta",
            availableModels: [extendedGrok5],
          },
          promptResult: {
            stopReason: "end_turn",
            _meta: { totalTokens: 34000 },
          },
        },
      },
    });

    await session.open({ sessionId: "session-a", persistence: persistence("saved-a") });
    await session.open({ sessionId: "session-b", persistence: persistence("saved-b") });

    await session.prompt("session-b");
    const usageB = await session.until("session.usage", (event) => event.sessionId === "session-b");
    expect(usageB.usage).toMatchObject({
      contextWindowUsedTokens: 34000,
      contextWindowMaxTokens: 576000,
    });

    await session.prompt("session-a");
    const usageA = await session.until("session.usage", (event) => event.sessionId === "session-a");
    expect(usageA.usage).toMatchObject({
      contextWindowUsedTokens: 12000,
      contextWindowMaxTokens: 256000,
    });

    const override = await connect({
      sessions: {
        "saved-override": {
          configOptions: modelOption("grok-4.7", "Grok 4.7", [
            { value: "grok-5-beta", name: "Grok 5 Beta" },
          ]),
          models: {
            currentModelId: "grok-4.7",
            availableModels: [grok47, extendedGrok5],
          },
          promptResult: {
            stopReason: "end_turn",
            _meta: { modelId: "grok-5-beta", totalTokens: 20000 },
          },
        },
      },
    });
    await override.open({ sessionId: "s", persistence: persistence("saved-override") });
    await override.prompt("s");
    const overrideUsage = await override.until("session.usage");
    expect(overrideUsage.usage).toMatchObject({
      contextWindowUsedTokens: 20000,
      contextWindowMaxTokens: 576000,
    });
  });

  it("isolates context limits when two sessions share a model ID with different metadata", async () => {
    const sharedSmall = {
      modelId: "grok-5-beta",
      name: "Grok 5 Beta",
      _meta: { totalContextTokens: 256000 },
    };
    const session = await connect({
      sessions: {
        "shared-a": {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          models: { currentModelId: "grok-5-beta", availableModels: [sharedSmall] },
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 10000 } },
        },
        "shared-b": {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          models: {
            currentModelId: "grok-5-beta",
            availableModels: [extendedGrok5],
          },
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
    });

    await session.open({ sessionId: "session-a", persistence: persistence("shared-a") });
    await session.open({ sessionId: "session-b", persistence: persistence("shared-b") });

    await session.prompt("session-b");
    const usageB = await session.until("session.usage", (event) => event.sessionId === "session-b");
    expect(usageB.usage).toMatchObject({
      contextWindowUsedTokens: 30000,
      contextWindowMaxTokens: 576000,
    });

    await session.prompt("session-a");
    const usageA = await session.until("session.usage", (event) => event.sessionId === "session-a");
    expect(usageA.usage).toMatchObject({
      contextWindowUsedTokens: 10000,
      contextWindowMaxTokens: 256000,
    });
  });

  it.each(["_x.ai/session_notification", "_x.ai/session/update"])(
    "reads %s turn_completed usage and ignores all-zero response_completed",
    async (method) => {
      const session = await connect({
        sessions: {
          "saved-u": {
            configOptions: modelOption("grok-4.7", "Grok 4.7"),
            models: { currentModelId: "grok-4.7", availableModels: [grok47] },
            notifications: [
              {
                method,
                params: {
                  sessionId: "saved-u",
                  update: {
                    sessionUpdate: "turn_completed",
                    usage: {
                      inputTokens: 74666,
                      outputTokens: 657,
                      cachedReadTokens: 2560,
                      cacheCreationTokens: 0,
                      reasoningTokens: 500,
                      totalTokens: 75323,
                    },
                  },
                },
              },
              {
                method,
                params: {
                  sessionId: "saved-u",
                  update: {
                    sessionUpdate: "response_completed",
                    usage: {
                      input_tokens: 0,
                      output_tokens: 0,
                      cache_read_input_tokens: 0,
                      cache_creation_input_tokens: 0,
                      reasoning_tokens: 0,
                    },
                  },
                },
              },
            ],
            // Omit `_meta.usage` so cumulative counts can only come from `turn_completed`.
            promptResult: {
              stopReason: "end_turn",
              _meta: { modelId: "grok-4.7", totalTokens: 25324 },
            },
          },
        },
      });

      await session.open({ persistence: persistence("saved-u") });
      await session.prompt();
      const usages = session.events.filter((event) => event.type === "session.usage");

      expect(usages[0]?.usage).toEqual({
        inputTokens: 74666,
        outputTokens: 657,
        cachedInputTokens: 2560,
      });
      expect(usages.at(-1)?.usage).toEqual({
        inputTokens: 74666,
        outputTokens: 657,
        cachedInputTokens: 2560,
        contextWindowUsedTokens: 25324,
        contextWindowMaxTokens: 256000,
      });
    },
  );

  it("keeps resultMeta.totalTokens separate from cumulative resultMeta.usage.totalTokens", async () => {
    const session = await connect({
      sessions: {
        "saved-result-only": {
          configOptions: modelOption("grok-4.7", "Grok 4.7"),
          models: { currentModelId: "grok-4.7", availableModels: [grok47] },
          promptResult: {
            stopReason: "end_turn",
            _meta: {
              modelId: "grok-4.7",
              totalTokens: 25324,
              usage: {
                inputTokens: 74666,
                outputTokens: 657,
                cachedReadTokens: 2560,
                totalTokens: 75323,
              },
            },
          },
        },
      },
    });

    await session.open({ persistence: persistence("saved-result-only") });
    await session.prompt();
    const latest = session.events.findLast((event) => event.type === "session.usage");

    expect(latest?.usage).toEqual({
      inputTokens: 74666,
      outputTokens: 657,
      cachedInputTokens: 2560,
      contextWindowUsedTokens: 25324,
      contextWindowMaxTokens: 256000,
    });
  });

  it("omits context occupancy when resultMeta.totalTokens is 0", async () => {
    const session = await connect({
      promptResult: {
        stopReason: "cancelled",
        _meta: { modelId: "grok-4.7", totalTokens: 0, cancellationCategory: "MidTurnAbort" },
      },
    });
    await session.open();
    const turn = await session.prompt();

    expect(turn.state).toBe("canceled");
    expect(session.events.some((event) => event.type === "session.usage")).toBe(false);
  });

  it.each([
    ["Blocked by policy", "Blocked by policy"],
    [undefined, "Blocked by hook"],
  ])("maps HookDenied cancellation (%j) to a failed turn", async (reason, expected) => {
    const session = await connect({
      promptResult: {
        stopReason: "cancelled",
        _meta: {
          cancellationCategory: "HookDenied",
          ...(reason ? { cancellationContext: { reason } } : {}),
        },
      },
    });
    await session.open();
    const turn = await session.prompt();

    expect(turn).toMatchObject({ state: "failed", error: { message: expected } });
  });

  it.each(["_x.ai/session_notification", "_x.ai/session/update"])(
    "surfaces %s retry_state failure as an error notice",
    async (method) => {
      const session = await connect({
        notifications: [
          {
            method,
            params: {
              sessionId: "grok-session",
              update: {
                sessionUpdate: "retry_state",
                type: "failed",
                message: "Upstream 503 after 3 retries",
              },
            },
          },
        ],
      });
      await session.open();
      await session.prompt();
      const notice = await session.until("session.notice");

      expect(notice.notice).toMatchObject({
        severity: "error",
        description: "Upstream 503 after 3 retries",
      });
    },
  );

  it("clears stale cachedInputTokens on the next turn through ACP usage merging", async () => {
    const session = await connect({
      promptResults: [
        {
          stopReason: "end_turn",
          _meta: { usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 2560 } },
        },
        {
          stopReason: "end_turn",
          _meta: { usage: { inputTokens: 500, outputTokens: 20 } },
        },
      ],
    });
    await session.open();
    await session.prompt();
    await session.prompt();

    const usages = session.events.filter((event) => event.type === "session.usage");
    expect(usages[0]?.usage.cachedInputTokens).toBe(2560);
    expect(usages.at(-1)?.usage.inputTokens).toBe(500);
    expect(usages.at(-1)?.usage.outputTokens).toBe(20);
    expect(usages.at(-1)?.usage.cachedInputTokens).toBeUndefined();
  });

  it("preserves same-turn cachedInputTokens only when prompt IDs match", () => {
    const emitted: unknown[] = [];
    const usage = createGrokTurnUsage(() => 256000);
    usage.recordSessionConfig("s", "grok-4.7", [
      { id: "grok-4.7", label: "Grok 4.7", contextWindowMaxTokens: 256000 },
    ]);
    const fromNotification = usage.notification(
      {
        method: "_x.ai/session_notification",
        params: {
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt-a",
            usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 2560 },
          },
        },
      },
      { sessionId: "s" },
    );
    expect(fromNotification).toEqual({
      type: "usage",
      usage: { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 2560 },
    });
    usage.turnEnd({
      sessionId: "s",
      stopReason: "end_turn",
      resultMeta: {
        promptId: "prompt-a",
        modelId: "grok-4.7",
        totalTokens: 1050,
        usage: { inputTokens: 1000, outputTokens: 50 },
      },
      emit: (update) => emitted.push(update),
    });
    expect(emitted).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 1000,
          outputTokens: 50,
          cachedInputTokens: 2560,
          contextWindowUsedTokens: 1050,
          contextWindowMaxTokens: 256000,
        },
      },
    ]);

    // Turn A with missing `_meta` followed by Turn B omitting cachedReadTokens never inherits A's cache.
    usage.notification(
      {
        method: "_x.ai/session_notification",
        params: {
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt-c",
            usage: { inputTokens: 800, outputTokens: 40, cachedReadTokens: 2560 },
          },
        },
      },
      { sessionId: "s" },
    );
    usage.turnEnd({ sessionId: "s", stopReason: "end_turn", emit: (u) => emitted.push(u) });
    // Also simulate explicit Stop skipping turnEnd between prompt-d and prompt-e.
    usage.notification(
      {
        method: "_x.ai/session_notification",
        params: {
          update: {
            sessionUpdate: "turn_completed",
            prompt_id: "prompt-d",
            usage: { inputTokens: 800, outputTokens: 40, cachedReadTokens: 2560 },
          },
        },
      },
      { sessionId: "s" },
    );
    usage.turnEnd({
      sessionId: "s",
      stopReason: "end_turn",
      resultMeta: {
        promptId: "prompt-e",
        usage: { inputTokens: 500, outputTokens: 20 },
      },
      emit: (update) => emitted.push(update),
    });
    expect(emitted.at(-1)).toStrictEqual({
      type: "usage",
      usage: { inputTokens: 500, outputTokens: 20, cachedInputTokens: undefined },
    });
  });

  const sessionNote = (sessionId: string, body: object) => ({
    method: "_x.ai/session_notification",
    params: { sessionId, update: body },
  });

  const onGrok5 = (notifications: FakeGrokSession["notifications"] = []): FakeGrokSession => ({
    configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
    models: { currentModelId: "grok-5-beta", availableModels: [grok5] },
    notifications,
    promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
  });

  const latestContextWindow = (events: ProviderEvent[], sessionId = "session") =>
    events
      .filter((event) => event.type === "session.usage")
      .findLast((event) => event.sessionId === sessionId)?.usage.contextWindowMaxTokens;

  it.each([
    {
      sessionUpdate: "model_changed",
      model_id: "grok-5-beta",
      context_window_selection: 576000,
    },
    { sessionUpdate: "auto_compact_started", tokens_used: 500000, context_window: 576000 },
  ])("reports the context window named by $sessionUpdate", async (body) => {
    const session = await connect({
      sessions: { saved: onGrok5([sessionNote("saved", body)]) },
    });
    await session.open({ persistence: persistence("saved") });

    await session.prompt();

    expect(latestContextWindow(session.events)).toBe(576000);
  });

  it("keeps the window reported during a model switch and drops it at the next one", async () => {
    const session = await connect({
      sessions: {
        saved: {
          configOptions: [],
          models: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
      modelSwitches: {
        "grok-5-beta": [
          sessionNote("saved", {
            sessionUpdate: "model_changed",
            model_id: "grok-5-beta",
            context_window_selection: 576000,
          }),
        ],
      },
    });
    await session.open({ persistence: persistence("saved") });
    const switchTo = async (model: string) => {
      const requestId = `switch-${model}`;
      await session.connection.send({
        type: "session.configure",
        requestId,
        sessionId: "session",
        changes: { model },
      });
      await session.until("request.completed", (event) => event.requestId === requestId);
    };

    await switchTo("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(576000);

    await switchTo("grok-4.7");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);

    await switchTo("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);
  });

  it("keeps a reported context window to the session that received it", async () => {
    const compacting = sessionNote("saved-a", {
      sessionUpdate: "auto_compact_started",
      context_window: 576000,
    });
    const session = await connect({
      sessions: { "saved-a": onGrok5([compacting]), "saved-b": onGrok5() },
    });
    await session.open({ sessionId: "session-a", persistence: persistence("saved-a") });
    await session.open({ sessionId: "session-b", persistence: persistence("saved-b") });

    await session.prompt("session-a");
    await session.prompt("session-b");

    expect(latestContextWindow(session.events, "session-a")).toBe(576000);
    expect(latestContextWindow(session.events, "session-b")).toBe(256000);
  });

  const latestConfig = (events: ProviderEvent[], sessionId = "session") =>
    events
      .filter((event) => event.type === "session.config")
      .findLast((event) => event.sessionId === sessionId)?.config;

  const setModelRequests = async (directory: string) =>
    (await readLog(directory))
      .filter((entry) => entry.method === "session/set_model")
      .map((entry) => entry.params);

  it("selects the 576k variant via session/set_model _meta.contextWindow and switches back cleanly", async () => {
    const session = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [grok47, grok5] },
      sessions: {
        saved: {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
      echoSetModelNotifications: true,
    });
    await session.discover();
    await session.open({ persistence: persistence("saved") });

    const switchTo = async (model: string, requestId: string) => {
      await session.connection.send({
        type: "session.configure",
        requestId,
        sessionId: "session",
        changes: { model },
      });
      await session.until("request.completed", (event) => event.requestId === requestId);
    };

    await switchTo("grok-5-beta[576k]", "to-576k");
    expect(await setModelRequests(session.directory)).toContainEqual({
      sessionId: "saved",
      modelId: "grok-5-beta",
      _meta: { contextWindow: 576000 },
    });
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");
    expect(latestConfig(session.events)?.models.map((m) => m.id)).toEqual([
      "grok-5-beta",
      "grok-5-beta[576k]",
    ]);
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(576000);
    // Keep 576k selected even after Grok emits config_option_update with the base model ID.
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");

    await switchTo("grok-5-beta", "to-256k");
    expect(await setModelRequests(session.directory)).toEqual([
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 576000 } },
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 256000 } },
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);
  });

  it("supports selecting the 576k variant during initial session.open", async () => {
    const session = await connect({
      models: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
      modelsUpdate: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
      sessions: {
        saved: {
          configOptions: modelOption("grok-4.7", "Grok 4.7", [
            { value: "grok-5-beta", name: "Grok 5 Beta" },
          ]),
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 42000 } },
        },
      },
    });
    await session.open({ model: "grok-5-beta[576k]", persistence: persistence("saved") });

    expect(await setModelRequests(session.directory)).toEqual([
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 576000 } },
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(576000);
  });

  it("isolates 576k selection per session and rolls back on session/set_model failure", async () => {
    const session = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [grok5] },
      sessions: {
        "saved-a": onGrok5(),
        "saved-b": onGrok5(),
      },
    });
    await session.open({ sessionId: "session-a", persistence: persistence("saved-a") });
    await session.open({ sessionId: "session-b", persistence: persistence("saved-b") });

    await session.connection.send({
      type: "session.configure",
      requestId: "a-576k",
      sessionId: "session-a",
      changes: { model: "grok-5-beta[576k]" },
    });
    await session.until("request.completed", (event) => event.requestId === "a-576k");

    await session.prompt("session-a");
    await session.prompt("session-b");

    expect(latestConfig(session.events, "session-a")?.model).toBe("grok-5-beta[576k]");
    expect(latestConfig(session.events, "session-b")?.model).toBe("grok-5-beta");
    expect(latestContextWindow(session.events, "session-a")).toBe(576000);
    expect(latestContextWindow(session.events, "session-b")).toBe(256000);

    const failing = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [grok5] },
      setModelError: { code: -32602, message: "unsupported context window" },
      sessions: { saved: onGrok5() },
    });
    await failing.open({ persistence: persistence("saved") });
    await failing.connection.send({
      type: "session.configure",
      requestId: "fail-576k",
      sessionId: "session",
      changes: { model: "grok-5-beta[576k]" },
    });
    const failed = await failing.until(
      "request.failed",
      (event) => event.requestId === "fail-576k",
    );
    expect(failed.error.message).toContain("unsupported context window");
    expect(latestConfig(failing.events)?.model).toBe("grok-5-beta");
    await failing.promptAfterFailure();
    expect(latestContextWindow(failing.events)).toBe(256000);
  });

  it("exposes both windows when Grok already runs at 576k and supports reopening or switching back", async () => {
    const session = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [extendedGrok5] },
      sessions: {
        saved: {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          models: { currentModelId: "grok-5-beta", availableModels: [extendedGrok5] },
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
      echoSetModelNotifications: true,
    });
    await session.open({ model: "grok-5-beta[576k]", persistence: persistence("saved") });
    expect(latestConfig(session.events)?.models.map((m) => m.id)).toEqual([
      "grok-5-beta",
      "grok-5-beta[576k]",
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");

    await session.connection.send({
      type: "session.configure",
      requestId: "back-to-256k",
      sessionId: "session",
      changes: { model: "grok-5-beta" },
    });
    await session.until("request.completed", (event) => event.requestId === "back-to-256k");
    expect(await setModelRequests(session.directory)).toEqual([
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 576000 } },
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 256000 } },
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);
  });

  it("does not leak a cached totalContextTokens window onto a session without inline metadata", async () => {
    const session = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [extendedGrok5] },
      sessions: {
        saved: {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
    });
    await session.discover();
    await session.open({ persistence: persistence("saved") });

    expect(latestConfig(session.events)?.models.map((m) => m.id)).toEqual([
      "grok-5-beta",
      "grok-5-beta[576k]",
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);
  });

  it("selects a discovered 576k model even when the session config only lists grok-4.7", async () => {
    const session = await connect({
      models: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
      modelsUpdate: { currentModelId: "grok-4.7", availableModels: [grok47] },
      sessions: {
        saved: {
          configOptions: modelOption("grok-4.7", "Grok 4.7"),
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
      echoSetModelNotifications: true,
    });
    await session.open({ model: "grok-5-beta[576k]", persistence: persistence("saved") });
    expect(await setModelRequests(session.directory)).toEqual([
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 576000 } },
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");
  });

  it("keeps consecutive handled selections without config_option_update echo", async () => {
    const session = await connect({
      models: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
      sessions: {
        saved: {
          configOptions: [],
          models: { currentModelId: "grok-4.7", availableModels: [grok47, grok5] },
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 30000 } },
        },
      },
    });
    await session.open({ persistence: persistence("saved") });

    await session.connection.send({
      type: "session.configure",
      requestId: "first-576k",
      sessionId: "session",
      changes: { model: "grok-5-beta[576k]" },
    });
    await session.until("request.completed", (event) => event.requestId === "first-576k");
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");

    await session.connection.send({
      type: "session.configure",
      requestId: "second-256k",
      sessionId: "session",
      changes: { model: "grok-5-beta" },
    });
    await session.until("request.completed", (event) => event.requestId === "second-256k");
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(256000);
  });

  it("does not let auto_compact_started during set_model clobber the selected 576k window", async () => {
    const session = await connect({
      models: { currentModelId: "grok-5-beta", availableModels: [grok5] },
      sessions: {
        saved: onGrok5(),
      },
      modelSwitches: {
        "grok-5-beta": [
          sessionNote("saved", {
            sessionUpdate: "auto_compact_started",
            tokens_used: 200000,
            context_window: 256000,
          }),
        ],
      },
    });
    await session.open({ persistence: persistence("saved") });

    await session.connection.send({
      type: "session.configure",
      requestId: "compact-race-576k",
      sessionId: "session",
      changes: { model: "grok-5-beta[576k]" },
    });
    await session.until("request.completed", (event) => event.requestId === "compact-race-576k");
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[576k]");
    await session.prompt();
    expect(latestContextWindow(session.events)).toBe(576000);
  });

  it("resolves context window max for both base and synthetic variant model IDs", () => {
    const baseModels = [{ id: "grok-5-beta", label: "Grok 5 Beta", metadata: grok5._meta }];
    expect(resolveGrokContextWindow("grok-5-beta", baseModels)).toBe(256000);
    expect(resolveGrokContextWindow("grok-5-beta[576k]", baseModels)).toBe(576000);

    // Distinct fallback values prove session config takes precedence over fallback, and fallback resolves unlisted IDs.
    const fallback = new Map([
      ["grok-5-beta[576k]", 111000],
      ["grok-fallback", 320000],
    ]);
    const usage = createGrokTurnUsage((modelId) => fallback.get(modelId ?? ""));
    usage.recordSessionConfig("s", "grok-5-beta", [
      { id: "grok-5-beta", label: "Grok 5 Beta", contextWindowMaxTokens: 256000 },
      { id: "grok-5-beta[576k]", label: "Grok 5 Beta 576k", contextWindowMaxTokens: 576000 },
    ]);

    const maxFor = (modelId: string) => {
      let maxTokens: number | undefined;
      usage.turnEnd({
        sessionId: "s",
        stopReason: "end_turn",
        resultMeta: { modelId, totalTokens: 10000 },
        emit: (update) => {
          if (update.type === "usage") maxTokens = update.usage.contextWindowMaxTokens;
        },
      });
      return maxTokens;
    };

    expect(maxFor("grok-5-beta")).toBe(256000);
    expect(maxFor("grok-5-beta[576k]")).toBe(576000);
    expect(maxFor("grok-fallback")).toBe(320000);
  });

  it("reads updated _x.ai/models/update windows during configure without waiting for a config snapshot", async () => {
    const updatedGrok5 = {
      ...grok5,
      _meta: { ...grok5._meta, contextWindows: [256000, 576000, 1_000_000] },
    };
    const session = await connect({
      sessions: {
        saved: {
          configOptions: modelOption("grok-5-beta", "Grok 5 Beta"),
          notifications: [
            {
              method: "_x.ai/models/update",
              params: { currentModelId: "grok-5-beta", availableModels: [updatedGrok5] },
            },
          ],
          promptResult: { stopReason: "end_turn", _meta: { totalTokens: 10000 } },
        },
      },
      echoSetModelNotifications: true,
    });
    await session.open({ persistence: persistence("saved") });
    await session.prompt();

    await session.connection.send({
      type: "session.configure",
      requestId: "to-1m",
      sessionId: "session",
      changes: { model: "grok-5-beta[1m]" },
    });
    await session.until("request.completed", (event) => event.requestId === "to-1m");

    expect(await setModelRequests(session.directory)).toEqual([
      { sessionId: "saved", modelId: "grok-5-beta", _meta: { contextWindow: 1_000_000 } },
    ]);
    expect(latestConfig(session.events)?.model).toBe("grok-5-beta[1m]");
  });

  describe("compaction", () => {
    const started = {
      sessionUpdate: "auto_compact_started",
      tokens_used: 500000,
      context_window: 576000,
    };
    const completed = {
      sessionUpdate: "auto_compact_completed",
      tokens_before: 499000,
      tokens_after: 20000,
    };
    const recorded = { sessionUpdate: "compaction_recorded" };

    const isCanceled = (event: { state: string }) => event.state === "canceled";
    const compactions = (events: ProviderEvent[]) =>
      events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "compaction" ? [event.item] : [],
      );

    /** The mapping on its own, so nothing but a notification can settle a row. */
    function mapper() {
      const usage = createGrokTurnUsage(() => undefined);
      const notify = (body: object, sessionId = "a") => {
        const mapped = usage.notification(sessionNote(sessionId, body), { sessionId });
        return mapped?.type === "timeline" && mapped.item.type === "compaction"
          ? mapped.item
          : null;
      };
      const endTurn = (sessionId = "a") =>
        usage.turnEnd({ sessionId, stopReason: "end_turn", emit: () => undefined });
      return { notify, endTurn };
    }

    it("shows one row that loads and completes, and still records the context window", async () => {
      const session = await connect({
        sessions: {
          saved: onGrok5([sessionNote("saved", started), sessionNote("saved", completed)]),
        },
      });
      await session.open({ persistence: persistence("saved") });

      await session.prompt();

      const [loading, done, ...rest] = compactions(session.events);
      expect(loading).toStrictEqual({
        id: loading?.id,
        type: "compaction",
        status: "loading",
        preTokens: 500000,
      });
      expect(done).toStrictEqual({
        id: loading?.id,
        type: "compaction",
        status: "completed",
        preTokens: 499000,
      });
      expect(rest).toEqual([]);
      expect(latestContextWindow(session.events)).toBe(576000);
    });

    it("settles the row when the user stops the turn mid-compaction", async () => {
      const session = await connect({
        notifications: [sessionNote("grok-session", started)],
        asks: [{ method: runCommand.method, params: runCommand.params }],
      });
      await session.open();
      await session.startPrompt();
      await session.until("session.permission");

      await session.connection.send({
        type: "session.interrupt",
        requestId: "stop",
        sessionId: "session",
      });
      await session.until("session.turn", isCanceled);

      const [loading, done] = compactions(session.events);
      expect(loading?.status).toBe("loading");
      expect(done).toStrictEqual({ id: loading?.id, type: "compaction", status: "completed" });
    });

    it("shows each compaction recorded in loaded history", async () => {
      const session = await connect({
        sessions: {
          saved: { replay: [sessionNote("saved", recorded), sessionNote("saved", recorded)] },
        },
      });

      await session.open({ persistence: persistence("saved"), history: "replay" });

      const [first, second, ...rest] = compactions(session.events);
      expect(first).toStrictEqual({ id: first?.id, type: "compaction", status: "completed" });
      expect(second).toStrictEqual({ id: second?.id, type: "compaction", status: "completed" });
      expect(second?.id).not.toBe(first?.id);
      expect(rest).toEqual([]);
    });

    it.each(["auto_compact_failed", "auto_compact_cancelled"])(
      "settles the loading row once on %s",
      (sessionUpdate) => {
        const { notify } = mapper();
        const loading = notify(started);

        expect(notify({ sessionUpdate })).toStrictEqual({
          id: loading?.id,
          type: "compaction",
          status: "completed",
        });
        expect(notify({ sessionUpdate })).toBeNull();
      },
    );

    it("never hands a finished turn's compaction to a later one", () => {
      const { notify, endTurn } = mapper();
      const ended = notify(started);
      endTurn();

      expect(notify({ sessionUpdate: "auto_compact_failed" })).toBeNull();
      expect(notify(completed)?.id).not.toBe(ended?.id);

      // An explicit Stop skips `turnEnd`; the next compaction still gets its own row.
      const stopped = notify(started);
      const next = notify(started);
      expect(next?.id).not.toBe(stopped?.id);
      expect(notify(completed)?.id).toBe(next?.id);
    });

    it("keeps each session's compaction to itself", () => {
      const { notify, endTurn } = mapper();
      const loading = notify(started, "a");

      expect(notify({ sessionUpdate: "auto_compact_failed" }, "b")).toBeNull();
      endTurn("b");
      notify(recorded, "b");

      expect(notify(completed, "a")?.id).toBe(loading?.id);
    });
  });

  it("releases session limits on retirement, failed open, send rejection, and close", async () => {
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: ProviderEvent) => {
      for (const listener of listeners) listener(event);
    };
    const fakeConnection: ProviderConnection = {
      version: 1,
      capabilities: [],
      async send(input) {
        if (input.type === "session.open" && input.sessionId === "reject-open") {
          throw new Error("boom");
        }
        if (input.type === "session.open" && input.requestId === "r-duplicate") {
          throw new Error("Session already exists: live");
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
    const usage = createGrokTurnUsage((modelId) =>
      modelId === "grok-5-beta" ? 256000 : undefined,
    );
    const connection = attachGrokSessionCleanup(fakeConnection, usage);
    const maxWindowFor = (sessionId: string) => {
      let maxTokens: number | undefined;
      usage.turnEnd({
        sessionId,
        stopReason: "end_turn",
        resultMeta: { modelId: "grok-5-beta", totalTokens: 10000 },
        emit: (update) => {
          if (update.type === "usage") maxTokens = update.usage.contextWindowMaxTokens;
        },
      });
      return maxTokens;
    };
    const configure = (sessionId: string) =>
      usage.recordSessionConfig(sessionId, "grok-5-beta", [
        { id: "grok-5-beta", label: "Grok 5 Beta", contextWindowMaxTokens: 576000 },
      ]);
    const openInput = (requestId: string, sessionId: string) => ({
      type: "session.open" as const,
      requestId,
      sessionId,
      config: { cwd: "/", env: {}, mcpServers: {}, settings: {}, persist: false },
      history: "skip" as const,
    });

    // Live session stays at 576k while retired session drops back to catalog 256k.
    await connection.send(openInput("r-live", "live"));
    configure("live");
    emit({ type: "session.ready", requestId: "r-live", sessionId: "live" });

    await connection.send(openInput("r-closed", "closed"));
    configure("closed");
    emit({ type: "session.ready", requestId: "r-closed", sessionId: "closed" });
    emit({ type: "session.closed", sessionId: "closed" });
    expect(maxWindowFor("closed")).toBe(256000);
    expect(maxWindowFor("live")).toBe(576000);

    // Failed open after config releases that session without touching the live one.
    await connection.send(openInput("r-fail", "failed-open"));
    configure("failed-open");
    emit({ type: "request.failed", requestId: "r-fail", error: { message: "load failed" } });
    expect(maxWindowFor("failed-open")).toBe(256000);
    expect(maxWindowFor("live")).toBe(576000);

    // Rejected session.open send releases that session too.
    configure("reject-open");
    await expect(connection.send(openInput("r-reject", "reject-open"))).rejects.toThrow("boom");
    expect(maxWindowFor("reject-open")).toBe(256000);
    expect(maxWindowFor("live")).toBe(576000);

    // Duplicate session.open rejection leaves the existing live session intact.
    await expect(connection.send(openInput("r-duplicate", "live"))).rejects.toThrow(
      "Session already exists: live",
    );
    expect(maxWindowFor("live")).toBe(576000);

    // Connection close clears all remaining sessions.
    await connection.close();
    expect(maxWindowFor("live")).toBe(256000);
    expect(listeners.size).toBe(0);
  });

  it("closes retired sessions cleanly without advertising subsession support", async () => {
    const session = await connect({});
    await session.open({ sessionId: "session-close-me" });

    expect(session.connection.capabilities).not.toContain("session.subsession");
    await session.connection.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "session-close-me",
    });
    await session.until("session.closed", (event) => event.sessionId === "session-close-me");
  });
});

describe("Grok Build health", () => {
  it("is ready when signed in or given an API key", async () => {
    const signedIn = await fakeGrok({});
    await expect(checkGrokStatus(signedIn)).resolves.toEqual({
      available: true,
      diagnostic: "Signed in",
    });
    const keyed = await fakeGrok({ authenticated: false }, { XAI_API_KEY: "test" });
    await expect(checkGrokStatus(keyed)).resolves.toMatchObject({ available: true });
  });

  it.each([
    [{ authenticated: false }, "Run `grok login`"],
    [{ version: "grok 1.4.2 (abc)" }, "Grok Build 1.4.2 is older than 2.0.0"],
    [{ version: "not grok" }, "did not report its version"],
  ])("explains why %j is not ready", async (grok, diagnostic) => {
    const status = await checkGrokStatus(await fakeGrok(grok));

    expect(status).toMatchObject({ available: false });
    expect(status.diagnostic).toContain(diagnostic);
  });

  it("says why the CLI could not be run", async () => {
    const { launch } = await fakeGrok();

    const status = await checkGrokStatus({
      launch: { ...launch, command: path.join(tmpdir(), "no-such-grok") },
    });

    expect(status.diagnostic).toContain("ENOENT");
  });

  it("points at the install page when the CLI is missing", async () => {
    const status = await checkGrokStatus({});

    expect(status.diagnostic).toContain("https://docs.grok.com/build/overview");
  });
});

describe("Grok Build installation", () => {
  const releasePointer =
    (version: string): typeof fetch =>
    async (input) => {
      expect(String(input)).toBe("https://x.ai/cli/unified/latest");
      return new Response(`${version}\n`);
    };

  it("reads the installed version", async () => {
    const { launch } = await fakeGrok({});

    await expect(createGrokInstallation().inspect({ launch, signal })).resolves.toEqual({
      status: "installed",
      version: "2.0.31",
    });
  });

  it("asks the CLI whether an update is available", async () => {
    const { launch } = await fakeGrok({
      updateCheck: { updateAvailable: true, latestVersion: "2.1.0" },
    });

    await expect(createGrokInstallation().checkForUpdates!({ launch, signal })).resolves.toEqual({
      status: "available",
      versions: ["2.1.0"],
    });
  });

  it.each([
    ["2.0.31", { status: "current" }],
    ["2.1.0", { status: "available", versions: ["2.1.0"] }],
  ])("reads release %s when the CLI has no channel to check", async (latest, result) => {
    const { launch } = await fakeGrok({});
    const installation = createGrokInstallation({ fetchImpl: releasePointer(latest) });

    await expect(installation.checkForUpdates!({ launch, signal })).resolves.toEqual(result);
  });

  it("offers the final release to a prerelease install", async () => {
    const { launch } = await fakeGrok({ version: "grok 2.1.0-alpha.1 (abc) [alpha]" });
    const installation = createGrokInstallation({ fetchImpl: releasePointer("2.1.0") });

    await expect(installation.checkForUpdates!({ launch, signal })).resolves.toEqual({
      status: "available",
      versions: ["2.1.0"],
    });
  });

  it("does not answer from the unified release when a channel check fails", async () => {
    const { launch } = await fakeGrok({ updateCheck: { error: "network unreachable" } });
    const installation = createGrokInstallation({ fetchImpl: releasePointer("2.1.0") });

    await expect(installation.checkForUpdates!({ launch, signal })).resolves.toMatchObject({
      status: "unknown",
    });
  });

  it("does not answer from the unified release when the CLI refuses for another reason", async () => {
    const updateRefusal = 'config defines several custom channels with binary = "agent-host"';
    const { launch } = await fakeGrok({ updateRefusal });
    const installation = createGrokInstallation({ fetchImpl: releasePointer("2.1.0") });

    await expect(installation.checkForUpdates!({ launch, signal })).resolves.toEqual({
      status: "unknown",
      message: expect.stringContaining(updateRefusal),
    });
  });

  it("runs grok update and streams its output", async () => {
    const { directory, launch } = await directFakeGrok();
    const reports: ProviderUpdateReport[] = [];

    await expect(
      createGrokInstallation().update!({ launch, signal, report: (r) => reports.push(r) }),
    ).resolves.toMatchObject({ status: "succeeded" });
    expect(reports).toContainEqual({ type: "stdout", text: "Downloading grok\n" });
    expect(await readLog(directory)).toEqual([{ update: ["update"], disabled: null }]);
  });

  it("leaves a wrapped command for the user to update", async () => {
    const { launch } = await fakeGrok({});

    await expect(
      createGrokInstallation().update!({ launch, signal, report: () => undefined }),
    ).resolves.toMatchObject({ status: "failed" });
  });
});
