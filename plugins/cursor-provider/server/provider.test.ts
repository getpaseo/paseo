import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConfigState,
  ProviderEvent,
  ProviderPermissionRequest,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import contribute from "../index.server.js";
import { discoverCursorModels, toCursorConfigState } from "./models.js";
import { approveCursorPlan } from "./plan.js";
import { createCursorProvider, cursorTransformer } from "./provider.js";
import { askCursorQuestions } from "./questions.js";
import { checkCursorStatus, createCursorInstallation, isUnifiedGrokVersion } from "./status.js";

function makeRequestContext(
  promptPermission: (
    request: Omit<ProviderPermissionRequest, "id">,
  ) => Promise<ProviderPermissionResponse>,
) {
  const emitted: unknown[] = [];
  const context: AcpRequestContext = {
    sessionId: "sess-1",
    promptPermission,
    emit(update) {
      emitted.push(update);
    },
    config: {
      read: async () => ({}),
      set: async () => {},
    },
    request: async () => ({}),
  };
  return { context, emitted };
}

const booleanThinking = {
  id: "thinking",
  name: "Thinking",
  category: "thought_level",
  type: "select" as const,
  currentValue: "true",
  options: [
    { value: "false", name: "Off" },
    { value: "true", name: "On" },
  ],
};

const effortThinking = {
  id: "effort",
  name: "Effort",
  category: "thought_level",
  type: "select" as const,
  currentValue: "xhigh",
  options: [
    { value: "low", name: "Low" },
    { value: "medium", name: "Medium" },
    { value: "high", name: "High" },
    { value: "xhigh", name: "Extra High" },
  ],
};

describe("cursor-provider registration", () => {
  it("registers as an opt-in bundled ACP provider", () => {
    let registered: ReturnType<typeof createCursorProvider> | undefined;
    contribute({
      registerProvider(provider) {
        registered = provider;
      },
    } as Parameters<typeof contribute>[0]);

    expect(registered).toBeDefined();
    expect(registered?.id).toBe("cursor");
    expect(registered?.requiresConfiguration).toBe(true);
    expect(registered?.command).toEqual(["cursor-agent", "acp"]);
  });
});

describe("discoverCursorModels", () => {
  const baseCatalog: ProviderCatalog = {
    defaultModel: "default",
    models: [{ id: "default", label: "Auto", isDefault: true }],
    modes: [],
  };

  it("preserves Auto ('default') and per-model thought_level options without switching models", async () => {
    const request = vi.fn(async (method: string, params: unknown) => {
      expect(method).toBe("cursor/list_available_models");
      expect(params).toEqual({});
      return {
        models: [
          { value: "default", name: "Auto", configOptions: [] },
          { value: "claude-haiku-4-5", name: "Haiku 4.5", configOptions: [booleanThinking] },
          {
            value: "grok-4.6",
            name: "Grok 4.6",
            configOptions: [booleanThinking, effortThinking],
          },
        ],
      };
    });

    const result = await discoverCursorModels(
      {
        ...baseCatalog,
        thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
        defaultThinkingOption: "high",
      },
      request,
    );

    expect(result.thinkingOptions).toBeUndefined();
    expect(result.defaultThinkingOption).toBeUndefined();
    expect(result.models).toEqual([
      { id: "default", label: "Auto", isDefault: true },
      {
        id: "claude-haiku-4-5",
        label: "Haiku 4.5",
        isDefault: false,
        thinkingOptions: [
          { id: "false", label: "Off", isDefault: false },
          { id: "true", label: "On", isDefault: true },
        ],
        defaultThinkingOptionId: "true",
      },
      {
        id: "grok-4.6",
        label: "Grok 4.6",
        isDefault: false,
        thinkingOptions: [
          { id: "low", label: "Low", isDefault: false },
          { id: "medium", label: "Medium", isDefault: false },
          { id: "high", label: "High", isDefault: false },
          { id: "xhigh", label: "Extra High", isDefault: true },
        ],
        defaultThinkingOptionId: "xhigh",
      },
    ]);
  });

  it("throws a clear upgrade error when cursor/list_available_models returns -32601", async () => {
    const request = vi.fn(async () => {
      throw Object.assign(new Error("Method not found"), { code: -32601 });
    });

    await expect(discoverCursorModels(baseCatalog, request)).rejects.toThrow("Update Cursor CLI");
  });

  it("keeps an empty extension catalog empty", async () => {
    const result = await discoverCursorModels(baseCatalog, async () => ({ models: [] }));
    expect(result.models).toEqual([]);
  });

  it.each([
    {},
    { models: [{ value: "grok-4.6", name: "Grok 4.6" }] },
    {
      models: [
        {
          value: "grok-4.6",
          name: "Grok 4.6",
          configOptions: [{ ...effortThinking, currentValue: 1 }],
        },
      ],
    },
  ])("rejects malformed extension responses: %j", async (payload) => {
    await expect(discoverCursorModels(baseCatalog, async () => payload)).rejects.toBeInstanceOf(
      ZodError,
    );
  });

  it("propagates extension failures", async () => {
    const error = new Error("Connection closed");
    await expect(
      discoverCursorModels(baseCatalog, async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("Cursor controls and options", () => {
  it("exposes Cursor fast mode via controls and providerOptions", () => {
    const state: ProviderConfigState = {
      model: "composer-2.5",
      models: [{ id: "composer-2.5", label: "Composer 2.5" }],
      modes: [],
      thinkingOptions: [],
      settings: [
        {
          type: "select",
          id: "fast",
          label: "Fast",
          value: "false",
          options: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
    };

    expect(toCursorConfigState(state)).toEqual({
      model: "composer-2.5",
      models: [{ id: "composer-2.5", label: "Composer 2.5" }],
      modes: [],
      thinkingOptions: [],
      controls: [
        {
          type: "select",
          key: "fast",
          label: "Fast",
          description: "Cursor fast mode",
          icon: "zap",
          choices: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
      providerOptions: { fast: "false" },
    });
  });
});

describe("cursor/ask_question", () => {
  it("maps single and comma-safe multi-select answers back to option IDs", async () => {
    let capturedRequest: Omit<ProviderPermissionRequest, "id"> | undefined;
    const { context } = makeRequestContext(async (request) => {
      capturedRequest = request;
      return {
        behavior: "allow",
        updatedInput: {
          answers: {
            "Question 1": "Use API",
            "Question 2": "Red,green, Blue",
          },
        },
      };
    });

    const reply = await askCursorQuestions(
      {
        title: "Setup",
        questions: [
          {
            id: "q-single",
            prompt: "How should we fetch?",
            allowMultiple: false,
            options: [
              { id: "opt-api", label: "Use API" },
              { id: "opt-cli", label: "Use CLI" },
            ],
          },
          {
            id: "q-multi",
            prompt: "Pick palettes",
            allowMultiple: true,
            options: [
              { id: "opt-rg", label: "Red, green" },
              { id: "opt-b", label: "Blue" },
              { id: "opt-y", label: "Yellow" },
            ],
          },
        ],
      },
      context,
    );

    expect(capturedRequest).toEqual({
      name: "AskQuestion",
      kind: "question",
      input: {
        questions: [
          {
            question: "How should we fetch?",
            header: "Question 1",
            options: [{ label: "Use API" }, { label: "Use CLI" }],
            multiSelect: false,
            allowOther: false,
          },
          {
            question: "Pick palettes",
            header: "Question 2",
            options: [{ label: "Red,green" }, { label: "Blue" }, { label: "Yellow" }],
            multiSelect: true,
            allowOther: false,
          },
        ],
      },
    });
    expect(reply).toEqual({
      outcome: {
        outcome: "answered",
        answers: [
          { questionId: "q-single", selectedOptionIds: ["opt-api"] },
          { questionId: "q-multi", selectedOptionIds: ["opt-rg", "opt-b"] },
        ],
      },
    });
  });

  it("returns cancelled outcome when denied or answered with no matching selections", async () => {
    const denied = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      askCursorQuestions(
        {
          questions: [{ id: "q1", prompt: "Continue?", options: [{ id: "yes", label: "Yes" }] }],
        },
        denied.context,
      ),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });

    const empty = makeRequestContext(async () => ({
      behavior: "allow",
      updatedInput: { answers: {} },
    }));
    await expect(
      askCursorQuestions(
        {
          questions: [{ id: "q1", prompt: "Continue?", options: [{ id: "yes", label: "Yes" }] }],
        },
        empty.context,
      ),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
  });
});

describe("cursor/create_plan", () => {
  it("prompts plan approval, emits a resolved plan_approval row, and replies accepted", async () => {
    let capturedRequest: Omit<ProviderPermissionRequest, "id"> | undefined;
    const { context, emitted } = makeRequestContext(async (request) => {
      capturedRequest = request;
      return { behavior: "allow" };
    });

    const reply = await approveCursorPlan(
      {
        toolCallId: "plan-call-1",
        name: "Refactor auth",
        overview: "Short overview",
        plan: "# Refactor auth\n\n1. Split token validation",
      },
      context,
    );

    expect(capturedRequest).toMatchObject({
      name: "plan_approval",
      kind: "plan",
      title: "Refactor auth",
      input: { plan: "# Refactor auth\n\n1. Split token validation" },
      metadata: { planText: "# Refactor auth\n\n1. Split token validation" },
    });
    expect(reply).toEqual({ outcome: { outcome: "accepted" } });
    expect(emitted).toEqual([
      {
        type: "timeline",
        item: {
          type: "tool_call",
          id: "plan:plan-call-1",
          callId: "plan:plan-call-1",
          name: "plan_approval",
          status: "completed",
          detail: { type: "plan", text: "# Refactor auth\n\n1. Split token validation" },
          metadata: { approved: true },
          error: null,
        },
      },
    ]);
  });

  it("falls back to overview and replies nested cancelled outcome on dismiss or withdrawal", async () => {
    const dismissed = makeRequestContext(async () => ({
      behavior: "deny",
      selectedActionId: "dismiss",
    }));
    await expect(
      approveCursorPlan({ toolCallId: "p2", overview: "Overview text" }, dismissed.context),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(dismissed.emitted).toEqual([
      {
        type: "timeline",
        item: expect.objectContaining({
          id: "plan:p2",
          name: "plan_approval",
          status: "completed",
          metadata: { approved: false },
          detail: { type: "plan", text: "Overview text" },
        }),
      },
    ]);

    const withdrawn = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      approveCursorPlan({ toolCallId: "p3", plan: "Draft plan" }, withdrawn.context),
    ).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(withdrawn.emitted).toEqual([
      {
        type: "timeline",
        item: expect.objectContaining({
          id: "plan:p3",
          name: "plan_approval",
          status: "canceled",
        }),
      },
    ]);
  });
});

describe("informational Cursor extension requests", () => {
  it.each(["cursor/update_todos", "cursor/task", "cursor/generate_image"])(
    "acknowledges %s with an empty object instead of -32601",
    async (method) => {
      const { context } = makeRequestContext(async () => ({ behavior: "deny" }));
      await expect(
        cursorTransformer.request?.({ method, params: { any: "payload" } }, context),
      ).resolves.toEqual({ handled: true, result: {} });
    },
  );

  it("leaves unknown extension requests unhandled", async () => {
    const { context } = makeRequestContext(async () => ({ behavior: "deny" }));
    await expect(
      cursorTransformer.request?.({ method: "cursor/unknown", params: {} }, context),
    ).resolves.toEqual({ handled: false });
  });
});

describe("Cursor status and installation", () => {
  it("detects unified Grok Build CLI version banners", () => {
    expect(isUnifiedGrokVersion("grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]")).toBe(true);
    expect(isUnifiedGrokVersion("2026.10.01-e373342")).toBe(false);
  });

  it("mentions both legacy Cursor CLI and grok when unavailable", async () => {
    const status = await checkCursorStatus({ launch: undefined });
    expect(status.available).toBe(false);
    expect(status.diagnostic).toContain("Legacy Cursor CLI");
    expect(status.diagnostic).toContain("grok");

    const installation = await createCursorInstallation().inspect({
      launch: undefined,
      signal: AbortSignal.timeout(5_000),
    });
    expect(installation).toEqual({ status: "not_installed" });
  });

  it("reports legacy and unified Grok Build CLI binaries cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-status-"));
    try {
      const script = path.join(dir, "fake-cursor.cjs");
      await writeFile(script, "console.log(process.env.FAKE_VERSION);\n", "utf8");

      const legacy = await checkCursorStatus({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: { ...process.env, FAKE_VERSION: "2026.10.01-e373342" },
          resolved: true,
        },
      });
      expect(legacy).toEqual({ available: true, diagnostic: "Cursor CLI 2026.10.01-e373342" });

      const unified = await checkCursorStatus({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: {
            ...process.env,
            FAKE_VERSION: "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]",
          },
          resolved: true,
        },
      });
      expect(unified.available).toBe(true);
      expect(unified.diagnostic).toContain("Grok Build CLI");

      const inspected = await createCursorInstallation().inspect({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: { ...process.env, FAKE_VERSION: "2026.10.01-e373342" },
          resolved: true,
        },
        signal: AbortSignal.timeout(5_000),
      });
      expect(inspected).toEqual({ status: "installed", version: "2026.10.01-e373342" });

      const unifiedVersion = "grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]";
      const inspectedUnified = await createCursorInstallation().inspect({
        launch: {
          command: process.execPath,
          args: [script, "acp"],
          env: { ...process.env, FAKE_VERSION: unifiedVersion },
          resolved: true,
        },
        signal: AbortSignal.timeout(5_000),
      });
      expect(inspectedUnified).toEqual({ status: "installed", version: unifiedVersion });

      const controller = new AbortController();
      controller.abort(new Error("cancelled"));
      await expect(
        createCursorInstallation().inspect({
          launch: {
            command: process.execPath,
            args: [script, "acp"],
            env: { ...process.env, FAKE_VERSION: "2026.10.01-e373342" },
            resolved: true,
          },
          signal: controller.signal,
        }),
      ).rejects.toThrow("cancelled");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

interface FakeCursorConfig {
  models?: Array<{ value: string; name: string; configOptions: unknown[] }>;
  sessionConfigOptions?: unknown[];
  modes?: { currentModeId: string; availableModes: Array<{ id: string; name: string }> };
  acceptConfigOptionAfterModel?: { id: string; option: unknown };
  rejectConfigOption?: { id: string; error: { code: number; message: string; data?: unknown } };
  asks?: Array<{ method: string; params: unknown }>;
}

const fakeCursorScript = (config: FakeCursorConfig) => `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const config = ${JSON.stringify(config)};
const logPath = path.join(__dirname, "log.ndjson");
const log = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let options = structuredClone(config.sessionConfigOptions ?? []);
let currentModeId = config.modes?.currentModeId ?? "agent";
let askIndex = 0;
let activePromptId = null;

function nextAsk() {
  const asks = config.asks ?? [];
  if (askIndex >= asks.length) {
    const id = activePromptId;
    activePromptId = null;
    if (id !== null) send({ id, result: { stopReason: "end_turn" } });
    return;
  }
  const ask = asks[askIndex++];
  send({ id: "ask-" + askIndex, method: ask.method, params: ask.params });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined && String(msg.id).startsWith("ask-")) {
    log({ replyTo: msg.id, result: msg.result, error: msg.error });
    nextAsk();
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({
      id: msg.id,
      result: {
        sessionId: "native-1",
        models: config.models ? {
          currentModelId: config.models[0]?.value ?? "default",
          availableModels: config.models.map((m) => ({ modelId: m.value, name: m.name })),
        } : undefined,
        modes: config.modes ? { ...config.modes, currentModeId } : undefined,
        configOptions: options,
      },
    });
    send({
      method: "session/update",
      params: { sessionId: "native-1", update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
    });
    return;
  }
  if (msg.method === "session/set_model") {
    log({ setModel: msg.params.modelId });
    if (config.acceptConfigOptionAfterModel && msg.params.modelId === "composer-2.5") {
      options = [...options, structuredClone(config.acceptConfigOptionAfterModel.option)];
    }
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_mode") {
    currentModeId = msg.params.modeId;
    log({ setMode: currentModeId });
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/set_config_option") {
    log({ setConfig: msg.params });
    if (config.rejectConfigOption && config.rejectConfigOption.id === msg.params.configId) {
      send({ id: msg.id, error: config.rejectConfigOption.error });
      return;
    }
    const target = options.find((opt) => opt.id === msg.params.configId);
    if (!target) {
      send({ id: msg.id, error: { code: -32602, message: "Unknown option: " + msg.params.configId } });
      return;
    }
    target.currentValue = msg.params.value;
    send({ id: msg.id, result: { configOptions: options } });
    return;
  }
  if (msg.method === "cursor/list_available_models") {
    send({ id: msg.id, result: { models: config.models ?? [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    nextAsk();
    return;
  }
  if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`;

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function startCursorConnection(config: FakeCursorConfig) {
  const dir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-acp-"));
  const script = path.join(dir, "fake-cursor.cjs");
  await writeFile(script, fakeCursorScript(config), "utf8");
  await chmod(script, 0o755);
  const events: ProviderEvent[] = [];
  const waiters: Array<{
    match: (event: ProviderEvent) => boolean;
    resolve: (event: ProviderEvent) => void;
  }> = [];
  const connection = await createCursorProvider().connect({
    versions: [1],
    capabilities: [
      "prompt.message",
      "permission",
      "session.configure",
      "config.model",
      "config.mode",
      "config.thinking",
      "config.options",
    ],
    launch: {
      command: process.execPath,
      args: [script, "acp"],
      env: { ...process.env },
      resolved: true,
    },
  });
  const stop = connection.onEvent((event) => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.match(event)) {
        waiters[i]!.resolve(event);
        waiters.splice(i, 1);
      }
    }
  });
  cleanups.push(async () => {
    stop();
    await connection.close();
    await rm(dir, { recursive: true, force: true });
  });
  const until = <Type extends ProviderEvent["type"]>(
    type: Type,
    predicate?: (event: Extract<ProviderEvent, { type: Type }>) => boolean,
  ): Promise<Extract<ProviderEvent, { type: Type }>> => {
    const match = (event: ProviderEvent): event is Extract<ProviderEvent, { type: Type }> =>
      event.type === type &&
      (!predicate || predicate(event as Extract<ProviderEvent, { type: Type }>));
    const existing = events.find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => {
      waiters.push({
        match,
        resolve: (event) => resolve(event as Extract<ProviderEvent, { type: Type }>),
      });
    });
  };
  const log = async () => {
    const text = await readFile(path.join(dir, "log.ndjson"), "utf8").catch(() => "");
    return text
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  return { connection, events, cwd: dir, log, until };
}

function openMessage(
  cwd: string,
  extra: { model?: string; providerOptions?: Record<string, string | boolean>; mode?: string } = {},
) {
  return {
    type: "session.open" as const,
    requestId: "open-1",
    sessionId: "sess-1",
    config: {
      cwd,
      env: {},
      mcpServers: {},
      settings: {},
      persist: false,
      ...(extra.model ? { model: extra.model } : {}),
      ...(extra.providerOptions ? { providerOptions: extra.providerOptions } : {}),
      ...(extra.mode ? { mode: extra.mode } : {}),
    },
    history: "skip" as const,
  };
}

function promptMessage(text: string) {
  return {
    type: "session.prompt" as const,
    sessionId: "sess-1",
    prompt: {
      clientMessageId: "msg-1",
      delivery: "auto" as const,
      input: { type: "message" as const, content: [{ type: "text" as const, text }] },
    },
  };
}

describe("registered cursor provider ACP dispatch", () => {
  it("dispatches cursor/ask_question, cursor/create_plan, and informational callbacks over JSON-RPC", async () => {
    const { connection, events, cwd, log, until } = await startCursorConnection({
      asks: [
        { method: "cursor/update_todos", params: { toolCallId: "t1", todos: [], merge: true } },
        { method: "cursor/task", params: { id: "task-1" } },
        { method: "cursor/generate_image", params: { prompt: "logo" } },
        {
          method: "cursor/ask_question",
          params: {
            title: "Options",
            questions: [
              {
                id: "q-multi",
                prompt: "Pick themes",
                allowMultiple: true,
                options: [
                  { id: "opt-rg", label: "Red, green" },
                  { id: "opt-b", label: "Blue" },
                ],
              },
            ],
          },
        },
        {
          method: "cursor/create_plan",
          params: { toolCallId: "plan-1", name: "Ship it", plan: "# Plan\n\n1. Go" },
        },
      ],
    });
    await connection.send(openMessage(cwd));
    await until("session.ready");

    await connection.send(promptMessage("go"));

    const question = await until("session.permission", (e) => e.request.kind === "question");
    expect(question.request.name).toBe("AskQuestion");
    await connection.send({
      type: "session.permission",
      sessionId: "sess-1",
      permissionId: question.request.id,
      response: {
        behavior: "allow",
        updatedInput: { answers: { Options: "Red,green, Blue" } },
      },
    });

    const plan = await until("session.permission", (e) => e.request.kind === "plan");
    expect(plan.request.name).toBe("plan_approval");
    await connection.send({
      type: "session.permission",
      sessionId: "sess-1",
      permissionId: plan.request.id,
      response: { behavior: "allow" },
    });

    await until("session.turn", (e) => e.state === "completed");

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.objectContaining({
          id: "plan:plan-1",
          name: "plan_approval",
          status: "completed",
          metadata: { approved: true },
          detail: { type: "plan", text: "# Plan\n\n1. Go" },
        }),
      }),
    );

    const entries = await log();
    expect(entries.filter((entry) => entry.replyTo)).toEqual([
      { replyTo: "ask-1", result: {} },
      { replyTo: "ask-2", result: {} },
      { replyTo: "ask-3", result: {} },
      {
        replyTo: "ask-4",
        result: {
          outcome: {
            outcome: "answered",
            answers: [{ questionId: "q-multi", selectedOptionIds: ["opt-rg", "opt-b"] }],
          },
        },
      },
      { replyTo: "ask-5", result: { outcome: { outcome: "accepted" } } },
    ]);
  });

  it("routes effort levels and saved boolean thinking values when thinking precedes effort", async () => {
    const { connection, events, cwd, log, until } = await startCursorConnection({
      models: [
        {
          value: "test-model",
          name: "Test Model",
          configOptions: [booleanThinking, effortThinking],
        },
      ],
      sessionConfigOptions: [booleanThinking, effortThinking],
    });
    await connection.send(openMessage(cwd));
    const initialConfig = await until("session.config");
    expect(initialConfig.config.thinkingOption).toBe("xhigh");
    await until("session.ready");

    await connection.send({
      type: "session.configure",
      requestId: "cfg-high",
      sessionId: "sess-1",
      changes: { thinkingOption: "high" },
    });
    await until("session.config", (e) => e.config.thinkingOption === "high");

    await connection.send({
      type: "session.configure",
      requestId: "cfg-false",
      sessionId: "sess-1",
      changes: { thinkingOption: "false" },
    });
    await until("request.completed", (e) => e.requestId === "cfg-false");

    await connection.send({
      type: "session.configure",
      requestId: "cfg-clear-model",
      sessionId: "sess-1",
      changes: { model: null, thinkingOption: null },
    });
    await until("request.completed", (e) => e.requestId === "cfg-clear-model");

    const writes = (await log()).filter((entry) => entry.setConfig);
    expect(writes).toEqual([
      { setConfig: { sessionId: "native-1", configId: "effort", value: "high" } },
      { setConfig: { sessionId: "native-1", configId: "thinking", value: "false" } },
    ]);
    expect(events.some((event) => event.type === "request.failed")).toBe(false);
  });

  it("falls back to provider default for unsupported saved fast on startup but fails live edits and unrelated errors", async () => {
    const fastOption = {
      id: "fast",
      name: "Fast",
      type: "select",
      currentValue: "false",
      options: [
        { value: "false", name: "Off" },
        { value: "true", name: "Fast" },
      ],
    };

    const absent = await startCursorConnection({ sessionConfigOptions: [effortThinking] });
    await absent.connection.send(openMessage(absent.cwd, { providerOptions: { fast: "true" } }));
    await absent.until("session.ready");
    await absent.connection.send({
      type: "session.configure",
      requestId: "cfg-fast",
      sessionId: "sess-1",
      changes: { providerOptions: { fast: "true" } },
    });
    const liveFailure = await absent.until("request.failed", (e) => e.requestId === "cfg-fast");
    expect(liveFailure.error.message).toContain("Unknown option");

    const stale = await startCursorConnection({
      sessionConfigOptions: [fastOption, effortThinking],
      rejectConfigOption: {
        id: "fast",
        error: {
          code: -32602,
          message: "Invalid params",
          data: { message: "Unknown model config option: fast" },
        },
      },
    });
    await stale.connection.send(openMessage(stale.cwd, { providerOptions: { fast: "true" } }));
    await stale.until("session.ready");

    const unrelated = await startCursorConnection({
      sessionConfigOptions: [fastOption],
      rejectConfigOption: {
        id: "fast",
        error: {
          code: -32602,
          message: "Invalid params",
          data: { message: "sessionId is required" },
        },
      },
    });
    await unrelated.connection.send(
      openMessage(unrelated.cwd, { providerOptions: { fast: "true" } }),
    );
    const startupFailure = await unrelated.until("request.failed", (e) => e.requestId === "open-1");
    expect(startupFailure.error.message).toContain("Invalid params");

    // Switching from Kimi (no fast) to Composer (has fast) still sends fast even when set_model omits configOptions.
    const switched = await startCursorConnection({
      models: [
        { value: "kimi-k3", name: "Kimi K3", configOptions: [effortThinking] },
        {
          value: "composer-2.5",
          name: "Composer 2.5",
          configOptions: [fastOption, effortThinking],
        },
      ],
      sessionConfigOptions: [effortThinking],
      acceptConfigOptionAfterModel: { id: "fast", option: fastOption },
    });
    await switched.connection.send(
      openMessage(switched.cwd, { model: "composer-2.5", providerOptions: { fast: "true" } }),
    );
    await switched.until("session.ready");
    expect((await switched.log()).filter((entry) => entry.setConfig)).toContainEqual({
      setConfig: { sessionId: "native-1", configId: "fast", value: "true" },
    });
  });

  it("preserves legacy auto_accept sessions for ordinary permission prompts", async () => {
    const { connection, events, cwd, log, until } = await startCursorConnection({
      modes: {
        currentModeId: "agent",
        availableModes: [
          { id: "agent", name: "Agent" },
          { id: "plan", name: "Plan" },
        ],
      },
      asks: [
        {
          method: "session/request_permission",
          params: {
            sessionId: "native-1",
            toolCall: { toolCallId: "tool-1", title: "Run ls", kind: "execute", status: "pending" },
            options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
          },
        },
      ],
    });
    await connection.send(openMessage(cwd, { providerOptions: { auto_accept: true } }));
    const initialConfig = await until("session.config");
    expect(initialConfig.config.mode).toBe("full-access");
    await until("session.ready");

    await connection.send(promptMessage("run it"));
    await until("session.turn", (e) => e.state === "completed");

    expect(events.some((event) => event.type === "session.permission")).toBe(false);
    expect(await log()).toContainEqual({
      replyTo: "ask-1",
      result: { outcome: { outcome: "selected", optionId: "allow-once" } },
    });
  });
});
