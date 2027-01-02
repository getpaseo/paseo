import {
  chmod,
  mkdir as makeDir,
  mkdtemp,
  readFile as readFsFile,
  realpath,
  rm,
  writeFile as writeFsFile,
} from "node:fs/promises";
import { z } from "zod";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isAttachmentFile } from "../attachment-files.js";
import { readExplorerFileBytes } from "../file-explorer/service.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { resolveAgentPrompt } from "./prompt-attachments.js";
import { createIdleRuntimeCleanup } from "./idle-runtime-cleanup/index.js";
import { relative } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCapability,
  ProviderConnection,
  ProviderLaunch,
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { sendPreparedPromptToAgent, startAgentRun } from "./agent-prompt.js";
import { projectTimelineRows } from "./timeline-projection.js";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  RewindNotAppliedError,
  type AgentClient,
  type AgentStreamEvent,
  type AgentTimelineItem,
} from "./agent-sdk-types.js";
import { toStoredAgentRecord } from "./agent-projections.js";
import { AgentManager } from "./agent-manager.js";
import { buildProviderRegistry } from "./provider-registry.js";
import { openProviderInstanceTestDatabase } from "../test-utils/provider-instance.js";
import { createProviderInstanceStorage } from "./provider-instances/index.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import { ProviderOverrideSchema } from "@getpaseo/protocol/provider-config";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import { runProviderRefreshWithDeadline } from "./provider-refresh-deadline.js";
import {
  isStaleProviderSessionError,
  StaleProviderSessionError,
} from "./stale-provider-session-error.js";
import { readAllAgentTimelineItems } from "./timeline/testing.js";

test("long concurrent plugin and child streams retain text-sized history through archive and release it on delete", () => {
  const fixture = fileURLToPath(new URL("./test-utils/plugin-stream-memory.ts", import.meta.url));
  const output = execFileSync(
    process.execPath,
    ["--expose-gc", "--max-old-space-size=512", "--import", "tsx", fixture],
    {
      encoding: "utf8",
      timeout: 20_000,
    },
  );
  const memory = JSON.parse(output) as { retained: number; archived: number; closed: number };
  expect(memory.retained).toBeLessThan(24 * 1024 * 1024);
  // Archiving closes the runtimes and keeps the stored history; it adds nothing.
  expect(memory.archived).toBeLessThanOrEqual(memory.retained);
  // Deleting the agents releases their histories and their children's.
  expect(memory.closed).toBeLessThan(memory.archived);
  expect(memory.closed).toBeLessThan(6 * 1024 * 1024);
});

const CAPABILITIES = [
  "prompt.message",
  "session.configure",
  "session.persistence",
  "session.subsession",
  "permission",
] as const;

interface ProviderHarnessOptions {
  capabilities?: ProviderConnection["capabilities"];
  completeTurn?: boolean;
  closeAcknowledgementOnly?: boolean;
  openChildren?: (rootSessionId: string, emit: (event: ProviderEvent) => void) => void;
  handleInput?: (input: ProviderInput, emit: (event: ProviderEvent) => void) => Promise<boolean>;
}

interface ModelThinking {
  id: string;
  thinkingOptions?: readonly { id: string }[];
  defaultThinkingOptionId?: string;
}

function modelThinking(model: ModelThinking) {
  return {
    id: model.id,
    thinkingOptions: model.thinkingOptions?.map(optionId),
    defaultThinkingOptionId: model.defaultThinkingOptionId,
  };
}

function optionId(option: { id: string }): string {
  return option.id;
}

function controlKey(control: { key: string }): string {
  return control.key;
}

function lastConfigure(inputs: ProviderInput[]): ProviderInput | undefined {
  return inputs.findLast((input) => input.type === "session.configure");
}

function createProviderHarness(options: ProviderHarnessOptions = {}) {
  let listener: ((event: ProviderEvent) => void) | null = null;
  let closeCount = 0;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const inputs: ProviderInput[] = [];
  const emit = (event: ProviderEvent) => listener?.(event);
  const capabilities = options.capabilities ?? CAPABILITIES;

  const connection: ProviderConnection = {
    version: 1,
    capabilities,
    async send(input) {
      inputs.push(input);
      if (await options.handleInput?.(input, emit)) return;
      if (input.type === "catalog") {
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [{ id: "plugin-model", label: "Plugin model" }],
            modes: [{ id: "build", label: "Build" }],
            thinkingOptions: [{ id: "deep", label: "Deep" }],
            defaultModel: "plugin-model",
            defaultMode: "build",
            defaultThinkingOption: "deep",
          },
        });
        return;
      }
      if (input.type === "session.open") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities,
          restoration: "core",
          persistence: { version: 1, data: { token: "root" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            model: "plugin-model",
            mode: "build",
            models: [{ id: "plugin-model", label: "Plugin model" }],
            modes: [{ id: "build", label: "Build" }],
            thinkingOptions: [],
            settings: [
              {
                type: "select",
                id: "voice",
                label: "Voice",
                value: "direct",
                options: [{ label: "Direct", value: "direct" }],
              },
            ],
          },
        });
        emit({
          type: "session.opened",
          sessionId: "child-1",
          parentSessionId: input.sessionId,
          capabilities: [],
          restoration: "parent",
          title: "Plugin child",
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: "child-1",
          item: { type: "assistant_message", id: "child-message", text: "Child result" },
        });
        emit({
          type: "session.turn",
          sessionId: "child-1",
          turnId: "child-turn",
          state: "completed",
        });
        emit({ type: "session.ready", sessionId: "child-1" });
        options.openChildren?.(input.sessionId, emit);
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return;
      }
      if (input.type === "session.prompt") {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "turn-1" },
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "turn-1",
          state: "started",
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "answer", text: "Hel" },
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "answer", text: "Hello" },
        });
        emit({
          type: "session.permission",
          sessionId: input.sessionId,
          request: { id: "permission-1", name: "write", kind: "tool" },
        });
        if (options.completeTurn !== false) {
          emit({
            type: "session.turn",
            sessionId: input.sessionId,
            turnId: "turn-1",
            state: "completed",
          });
        }
        return;
      }
      if (input.type === "session.permission") {
        emit({
          type: "session.permission_resolved",
          sessionId: input.sessionId,
          permissionId: input.permissionId,
        });
        return;
      }
      if (input.type === "session.configure") {
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            model: input.changes.model ?? "plugin-model",
            mode: "build",
            models: [{ id: "plugin-model", label: "Plugin model" }],
            modes: [{ id: "build", label: "Build" }],
            thinkingOptions: [],
            settings: [],
          },
        });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }
      if (input.type === "session.close") {
        emit({ type: "session.closed", sessionId: input.sessionId });
        if (options.closeAcknowledgementOnly) return;
      }
      if ("requestId" in input) {
        emit({ type: "request.completed", requestId: input.requestId });
      }
    },
    onEvent(nextListener) {
      listener = nextListener;
      return () => {
        if (listener === nextListener) listener = null;
      };
    },
    async close() {
      closeCount += 1;
      resolveClosed();
    },
  };

  const registration: ProviderRegistration = {
    id: "plugin-direct",
    label: "Plugin direct",
    async connect() {
      return connection;
    },
  };

  return {
    registration,
    emit,
    inputs,
    closeCount: () => closeCount,
    waitForClose: () => closed,
  };
}

function eventsOfType(events: AgentStreamEvent[], type: AgentStreamEvent["type"]) {
  return events.filter((event) => event.type === type);
}

test("a replaced instance client keeps running its sessions and is shut down when the last one ends", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const definition = registry.definitions()[harness.registration.id]!;
  const replaced = definition.createClient(createTestLogger(), { env: { KEY: "old" } });
  const session = await replaced.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
  });
  const closedBefore = harness.closeCount();

  replaced.retire!();
  expect(harness.closeCount()).toBe(closedBefore);

  await session.close();

  await expect.poll(() => harness.closeCount()).toBeGreaterThan(closedBefore);
});

test("a replaced instance client with no sessions is shut down at once", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const definition = registry.definitions()[harness.registration.id]!;
  const replaced = definition.createClient(createTestLogger(), { env: { KEY: "old" } });
  await replaced.isAvailable();
  const closedBefore = harness.closeCount();

  replaced.retire!();

  await expect.poll(() => harness.closeCount()).toBeGreaterThan(closedBefore);
});

test("a replaced instance client is shut down when its only session fails to open", async () => {
  let retireWhileOpening: () => void = () => {};
  const harness = createProviderHarness({
    async handleInput(input) {
      if (input.type !== "session.open") return false;
      retireWhileOpening();
      throw new Error("open failed");
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const definition = registry.definitions()[harness.registration.id]!;
  const replaced = definition.createClient(createTestLogger(), { env: { KEY: "old" } });
  await replaced.isAvailable();
  const closedBefore = harness.closeCount();
  retireWhileOpening = () => replaced.retire!();

  await expect(
    replaced.createSession({ provider: harness.registration.id, cwd: tmpdir() }),
  ).rejects.toThrow("open failed");

  await expect.poll(() => harness.closeCount()).toBeGreaterThan(closedBefore);
});

test("a replaced instance client is released once, however often it is retired", async () => {
  let retireWhileOpening: () => void = () => {};
  const harness = createProviderHarness({
    async handleInput(input) {
      if (input.type === "session.open") retireWhileOpening();
      return false;
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const definition = registry.definitions()[harness.registration.id]!;
  const replaced = definition.createClient(createTestLogger(), { env: { KEY: "old" } });
  const shutdown = replaced.shutdown!.bind(replaced);
  let stops = 0;
  replaced.shutdown = () => {
    stops += 1;
    return shutdown();
  };
  retireWhileOpening = () => replaced.retire!();

  const session = await replaced.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
  });
  expect(stops).toBe(0);
  await session.close();
  replaced.retire!();

  expect(stops).toBe(1);
});

test("an instance of a plugin provider reports the capabilities its launching client negotiated", async () => {
  const paseoHome = createTempDirSync("plugin-instance-capabilities-");
  const logger = createTestLogger();
  const plugins = new PluginAgentClientRegistry(logger);
  try {
    const harness = createProviderHarness();
    plugins.replace([harness.registration]);
    const providers = buildProviderRegistry(logger, {
      pluginProviders: plugins.definitions(),
      providerOverrides: {
        work: { extends: harness.registration.id, label: "Work", instanceSettings: {} },
      },
      instanceStorage: createProviderInstanceStorage({
        paseoHome,
        database: openProviderInstanceTestDatabase(),
      }),
    });
    const client = providers.work.createClient(logger);
    expect(client.capabilities.supportsDynamicModes).toBe(false);

    const session = await client.createSession({
      provider: "work",
      cwd: tmpdir(),
    });
    try {
      expect(client.capabilities.supportsDynamicModes).toBe(true);
    } finally {
      await session.close();
    }
  } finally {
    await plugins.shutdown();
  }
});

test("a rotated key of an instance keeps the old plugin connection until its session ends, then shuts it down", async () => {
  const paseoHome = createTempDirSync("plugin-instance-rotation-");
  const logger = createTestLogger();
  const plugins = new PluginAgentClientRegistry(logger);
  // Each client the registry builds connects on its own, so each gets its own provider process.
  const connections: ReturnType<typeof createProviderHarness>[] = [];
  const template = createProviderHarness().registration;
  try {
    plugins.replace([
      {
        ...template,
        command: [process.execPath],
        instance: {
          instanceSettings: {
            schema: z.object({}),
            fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
          },
          resolveInstance: (ctx) => ({ env: { KEY: ctx.secrets.apiKey ?? "" } }),
        },
        async connect(request) {
          const harness = createProviderHarness();
          connections.push(harness);
          return harness.registration.connect(request);
        },
      },
    ]);
    const providers = buildProviderRegistry(logger, {
      pluginProviders: plugins.definitions(),
      providerOverrides: { work: { extends: template.id, label: "Work" } },
      instanceStorage: createProviderInstanceStorage({
        paseoHome,
        database: openProviderInstanceTestDatabase(),
      }),
    });
    const { instancePort, createClient } = providers.work;
    const client = createClient(logger);
    await instancePort!.setSecrets({ apiKey: "one" });
    const first = await client.createSession({ provider: "work", cwd: tmpdir() });

    await instancePort!.setSecrets({ apiKey: "two" });
    const second = await client.createSession({ provider: "work", cwd: tmpdir() });
    expect(connections).toHaveLength(2);
    expect(connections[0]!.closeCount()).toBe(0);

    await first.close();
    await expect.poll(() => connections[0]!.closeCount()).toBeGreaterThan(0);
    expect(connections[1]!.closeCount()).toBe(0);
    await second.close();
  } finally {
    await plugins.shutdown();
  }
});

test("a plugin provider receives the agent, host and plugin prompts composed like any other", async () => {
  const harness = createProviderHarness();
  const plugins = new PluginAgentClientRegistry(createTestLogger());
  plugins.replace([harness.registration]);
  const session = await plugins.clients()[harness.registration.id]!.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
    systemPrompt: "Saved.\n",
    daemonAppendSystemPrompt: "Host.",
    pluginAppendSystemPrompt: ["  Plugin.", " "],
  });
  try {
    const opened = harness.inputs.find((input) => input.type === "session.open");
    expect(opened?.config.systemPrompt).toBe("Saved.\n\nHost.\n\nPlugin.");
  } finally {
    await session.close();
    await plugins.shutdown();
  }
});

test("forwards the MCP identity on a plugin's tool call and permission request", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const session = await registry.clients()[harness.registration.id]!.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
  });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  const mcp = { server: "test_mcp", tool: "echo_ping" };
  try {
    const open = harness.inputs.find((input) => input.type === "session.open")!;
    harness.emit({
      type: "timeline.item",
      sessionId: open.sessionId,
      item: {
        id: "call-1",
        type: "tool_call",
        callId: "call-1",
        name: "mcp_test_mcp_echo_ping",
        mcp,
        detail: { type: "unknown", input: {}, output: null },
        status: "running",
        error: null,
      },
    });
    harness.emit({
      type: "session.permission",
      sessionId: open.sessionId,
      request: { id: "permission-mcp", name: "mcp_test_mcp_echo_ping", kind: "tool", mcp },
    });

    await vi.waitFor(() => {
      expect(eventsOfType(events, "timeline")).toMatchObject([{ item: { mcp } }]);
      expect(eventsOfType(events, "permission_requested")).toMatchObject([{ request: { mcp } }]);
    });
  } finally {
    await session.close();
  }
});

test("preserves skills in a plugin session's command list", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const session = await registry.clients()[harness.registration.id]!.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
  });
  try {
    const open = harness.inputs.find((input) => input.type === "session.open")!;
    harness.emit({
      type: "session.commands",
      sessionId: open.sessionId,
      commands: [
        { name: "compact", description: "Compact the conversation" },
        { name: "diagnose", description: "Diagnose a bug", kind: "skill" },
      ],
    });
    await expect(session.listCommands!()).resolves.toEqual([
      {
        name: "compact",
        description: "Compact the conversation",
        argumentHint: "",
        kind: "command",
      },
      { name: "diagnose", description: "Diagnose a bug", argumentHint: "", kind: "skill" },
    ]);
  } finally {
    await session.close();
  }
});

function createRewindProviderHarness(
  options: {
    reuseAnswerId?: boolean;
    forkOnRevert?: boolean;
    handleInput?: ProviderHarnessOptions["handleInput"];
    extraCapabilities?: ProviderCapability[];
  } = {},
) {
  const nativeMessages: string[] = [];
  let originalMessages: string[] | null = null;
  const harness = createProviderHarness({
    closeAcknowledgementOnly: true,
    capabilities: [
      ...CAPABILITIES,
      "session.revert.conversation",
      "session.revert.files",
      "session.revert.both",
      ...(options.extraCapabilities ?? []),
    ],
    async handleInput(input, emit) {
      if (await options.handleInput?.(input, emit)) return true;
      if (input.type === "session.open" && input.history === "replay") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: [
            ...CAPABILITIES,
            "session.revert.conversation",
            "session.revert.files",
            "session.revert.both",
          ],
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { token: "root" } },
          cwd: input.config.cwd,
        });
        const messages =
          options.forkOnRevert &&
          (input.persistence?.data as { token?: string })?.token === "root" &&
          originalMessages
            ? originalMessages
            : nativeMessages;
        for (const [index, text] of messages.entries()) {
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: { type: "user_message", id: `user-${text}`, text, revertToken: text },
          });
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: {
              type: "assistant_message",
              id: options.reuseAnswerId ? `answer-${index + 1}` : `answer-${text}`,
              text: `Reply ${text}`,
            },
          });
        }
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      }
      if (input.type === "session.prompt") {
        if (input.prompt.input.type !== "message") throw new Error("Expected a message");
        const text = input.prompt.input.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("");
        nativeMessages.push(text);
        const turnId = `turn-${text}`;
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
          item: {
            type: "user_message",
            id: `user-${text}`,
            text,
            clientMessageId: input.prompt.clientMessageId,
            revertToken: text,
          },
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            type: "assistant_message",
            id: options.reuseAnswerId ? `answer-${nativeMessages.length}` : `answer-${text}`,
            text: `Reply ${text}`,
          },
        });
        emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
        return true;
      }
      if (input.type === "session.revert") {
        if (options.forkOnRevert && input.scope !== "files") {
          originalMessages = [...nativeMessages];
          emit({
            type: "session.persistence",
            sessionId: input.sessionId,
            persistence: { version: 1, data: { token: "fork" } },
          });
        }
        if (input.scope !== "files")
          nativeMessages.splice(nativeMessages.indexOf(String(input.token)));
        emit({ type: "request.completed", requestId: input.requestId });
        return true;
      }
      return false;
    },
  });
  return { ...harness, nativeMessages };
}

async function withRewindAgent(
  run: (context: {
    manager: AgentManager;
    agentId: string;
    nativeMessages: string[];
    messages: () => Promise<string[]>;
  }) => Promise<void>,
  options: Parameters<typeof createRewindProviderHarness>[0] = {},
) {
  const harness = createRewindProviderHarness(options);
  const logger = createTestLogger();
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([harness.registration]);
  const manager = new AgentManager({
    logger,
    clients: registry.clients(),
    providerDefinitions: registry.definitions(),
  });
  const agent = await manager.createAgent(
    { provider: harness.registration.id, cwd: tmpdir() },
    undefined,
    { workspaceId: undefined },
  );
  const messages = async () =>
    (await readAllAgentTimelineItems(manager, agent.id)).flatMap((item) =>
      item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
    );
  try {
    await manager.runAgent(agent.id, "A", { clientMessageId: "client-A" });
    await manager.runAgent(agent.id, "B", { clientMessageId: "client-B" });
    await manager.runAgent(agent.id, "C", { clientMessageId: "client-C" });
    expect(await messages()).toEqual(["A", "Reply A", "B", "Reply B", "C", "Reply C"]);
    await run({ manager, agentId: agent.id, nativeMessages: harness.nativeMessages, messages });
  } finally {
    await manager.closeAgent(agent.id);
    await registry.shutdown();
  }
}

test("conversation rewind discards withdrawn plugin turns before and after a replacement prompt", async () => {
  await withRewindAgent(async ({ manager, agentId, nativeMessages, messages }) => {
    await manager.rewind(agentId, "client-B", "conversation");
    const afterRewind = await messages();
    expect(nativeMessages).toEqual(["A"]);
    await manager.runAgent(agentId, "D", { clientMessageId: "client-D" });
    const afterReplacement = await messages();
    expect(nativeMessages).toEqual(["A", "D"]);
    expect({ afterRewind, afterReplacement }).toEqual({
      afterRewind: ["A", "Reply A"],
      afterReplacement: ["A", "Reply A", "D", "Reply D"],
    });
  });
});

test("file-only plugin rewind preserves the conversation before and after a replacement prompt", async () => {
  await withRewindAgent(async ({ manager, agentId, nativeMessages, messages }) => {
    await manager.rewind(agentId, "client-B", "files");
    expect(nativeMessages).toEqual(["A", "B", "C"]);
    expect(await messages()).toEqual(["A", "Reply A", "B", "Reply B", "C", "Reply C"]);
    await manager.runAgent(agentId, "D", { clientMessageId: "client-D" });
    expect(await messages()).toEqual([
      "A",
      "Reply A",
      "B",
      "Reply B",
      "C",
      "Reply C",
      "D",
      "Reply D",
    ]);
  });
});

test("plugin rewind restores translation state when a replacement reuses a discarded item id", async () => {
  const harness = createRewindProviderHarness({ reuseAnswerId: true });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const client = registry.clients()[harness.registration.id]!;
  const session = await client.createSession({ provider: harness.registration.id, cwd: tmpdir() });
  const live: AgentStreamEvent[] = [];
  try {
    await session.run("A");
    await session.run("B");
    session.subscribe((event) => live.push(event));
    await session.revertConversation!({ messageId: "user-B" });
    live.length = 0;
    await session.run("B revised");
    const assistant = live.flatMap((event) =>
      event.type === "timeline" && event.item.type === "assistant_message" ? [event.item.text] : [],
    );
    expect(harness.nativeMessages).toEqual(["A", "B revised"]);
    expect(assistant).toEqual(["Reply B revised"]);
  } finally {
    await session.close();
    await registry.shutdown();
  }
});

async function withPluginRewindSession(
  options: Parameters<typeof createRewindProviderHarness>[0],
  run: (
    session: Awaited<ReturnType<AgentClient["createSession"]>>,
    harness: ReturnType<typeof createRewindProviderHarness>,
  ) => Promise<void>,
) {
  const harness = createRewindProviderHarness(options);
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const client = registry.clients()[harness.registration.id]!;
  const session = await client.createSession({ provider: harness.registration.id, cwd: tmpdir() });
  try {
    await session.run("A");
    await session.run("B");
    await session.run("C");
    await run(session, harness);
  } finally {
    await session.close();
    await registry.shutdown();
  }
}

async function pluginMessages(session: Awaited<ReturnType<AgentClient["createSession"]>>) {
  const events = await Array.fromAsync(session.streamHistory());
  return events.flatMap((event) =>
    event.type === "timeline" &&
    (event.item.type === "user_message" || event.item.type === "assistant_message")
      ? [event.item.text]
      : [],
  );
}

test("plugin rewind discards child outcomes from the withdrawn branch", async () => {
  await withPluginRewindSession(
    {
      async handleInput(input, emit) {
        if (input.type !== "session.open" || input.history !== "replay") return false;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence,
          cwd: input.config.cwd,
        });
        emit({
          type: "session.opened",
          sessionId: "rewound-child",
          parentSessionId: input.sessionId,
          capabilities: [],
          restoration: "parent",
          cwd: input.config.cwd,
        });
        emit({ type: "session.closed", sessionId: "rewound-child" });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    },
    async (session, harness) => {
      const open = harness.inputs.find((input) => input.type === "session.open")!;
      harness.emit({
        type: "session.opened",
        sessionId: "rewound-child",
        parentSessionId: open.sessionId,
        capabilities: [],
        restoration: "parent",
        cwd: tmpdir(),
      });
      harness.emit({
        type: "session.turn",
        sessionId: "rewound-child",
        turnId: "withdrawn-turn",
        state: "failed",
      });
      await session.revertConversation!({ messageId: "user-B" });
      const history = await Array.fromAsync(session.streamHistory());
      expect(history.findLast((event) => event.type === "provider_subagent")).toMatchObject({
        event: { type: "upsert", id: "rewound-child", status: "completed" },
      });
    },
  );
});

test("combined plugin rewind replays the retained native branch", async () => {
  await withPluginRewindSession({}, async (session) => {
    await session.revertBoth!({ messageId: "user-B" });
    expect(await pluginMessages(session)).toEqual(["A", "Reply A"]);
    await session.revertConversation!({ messageId: "user-A" });
    expect(await pluginMessages(session)).toEqual([]);
  });
});

test("a rewind reopens with the options as they stand, a reset included", async () => {
  const options: Record<string, boolean> = {};
  const report = (emit: (event: ProviderEvent) => void, sessionId: string) =>
    emit({
      type: "session.config",
      sessionId,
      config: {
        model: "plugin-model",
        mode: "build",
        models: [{ id: "plugin-model", label: "Plugin model" }],
        modes: [{ id: "build", label: "Build" }],
        thinkingOptions: [],
        controls: [{ type: "toggle", key: "concise", label: "Concise" }],
        providerOptions: { ...options },
      },
    });
  const harness = createRewindProviderHarness({
    handleInput: async (input, emit) => {
      if (input.type === "session.open" && input.history !== "replay") {
        options.concise = true;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: [...CAPABILITIES, "session.revert.conversation"],
          restoration: "core",
          persistence: { version: 1, data: { token: "root" } },
          cwd: input.config.cwd,
        });
        report(emit, input.sessionId);
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      }
      if (input.type === "session.configure") {
        // A plugin that represents the default by leaving the key out.
        delete options.concise;
        report(emit, input.sessionId);
        emit({ type: "request.completed", requestId: input.requestId });
        return true;
      }
      return false;
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const session = await registry.clients()[harness.registration.id]!.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
    providerOptions: { concise: true },
  });
  await session.run("A");
  await session.applyOptions?.({ concise: null });

  await session.revertConversation!({ messageId: "user-A" });

  const reopened = harness.inputs.findLast((input) => input.type === "session.open");
  expect(reopened?.config.providerOptions).toEqual({});
  await session.close();
  await registry.shutdown();
});

// A plugin may report no options at all while it runs the ones it was given.
async function withUnreportedOptionSession(
  run: (
    session: Awaited<ReturnType<AgentClient["createSession"]>>,
    harness: ReturnType<typeof createRewindProviderHarness>,
  ) => Promise<void>,
) {
  const harness = createRewindProviderHarness({
    handleInput: async (input, emit) => {
      if (input.type === "session.open" && input.history !== "replay") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: [...CAPABILITIES, "session.revert.conversation"],
          restoration: "core",
          persistence: { version: 1, data: { token: "root" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            model: "plugin-model",
            mode: "build",
            models: [{ id: "plugin-model", label: "Plugin model" }],
            modes: [{ id: "build", label: "Build" }],
            thinkingOptions: [],
            controls: [],
            providerOptions: {},
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      }
      if (input.type === "session.configure") {
        emit({ type: "request.completed", requestId: input.requestId });
        return true;
      }
      return false;
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const session = await registry.clients()[harness.registration.id]!.createSession({
    provider: harness.registration.id,
    cwd: tmpdir(),
    providerOptions: { token_budget: 1000 },
  });
  try {
    await run(session, harness);
  } finally {
    await session.close();
    await registry.shutdown();
  }
}

test("applying an option the plugin never reports leaves the stored option alone", async () => {
  await withUnreportedOptionSession(async (session) => {
    // The same value as a whole-profile patch carries it, then a new one.
    expect(await session.applyOptions?.({ token_budget: 1000 })).toEqual({});
    expect(await session.applyOptions?.({ token_budget: 2000 })).toEqual({});
  });
});

test("a rewind reopens with the value the plugin accepted for an option it never reports", async () => {
  await withUnreportedOptionSession(async (session, harness) => {
    await session.run("A");
    await session.applyOptions?.({ token_budget: 2000 });

    await session.revertConversation!({ messageId: "user-A" });

    const reopened = harness.inputs.findLast((input) => input.type === "session.open");
    expect(reopened?.config.providerOptions).toEqual({ token_budget: 2000 });
  });
});

test("plugin rewind resumes the latest persistence rather than the original handle", async () => {
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type === "session.revert")
          emit({
            type: "session.persistence",
            sessionId: input.sessionId,
            persistence: { version: 1, data: { token: "fork" } },
          });
        return false;
      },
    },
    async (session, harness) => {
      await session.revertConversation!({ messageId: "user-B" });
      expect(harness.inputs.findLast((input) => input.type === "session.open")).toMatchObject({
        persistence: { version: 1, data: { token: "fork" } },
        history: "replay",
      });
      expect(await pluginMessages(session)).toEqual(["A", "Reply A"]);
    },
  );
});

test("failed native plugin rewind preserves history and does not reopen", async () => {
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.revert") return false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "native rewind failed" },
        });
        return true;
      },
    },
    async (session, harness) => {
      await expect(session.revertConversation!({ messageId: "user-B" })).rejects.toThrow(
        "native rewind failed",
      );
      expect(await pluginMessages(session)).toEqual([
        "A",
        "Reply A",
        "B",
        "Reply B",
        "C",
        "Reply C",
      ]);
      expect(harness.inputs.filter((input) => input.type === "session.open")).toHaveLength(1);
    },
  );
});

test("failed plugin rewind replay blocks prompts until retry without repeating native rewind", async () => {
  let failReplay = true;
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.open" || input.history !== "replay" || !failReplay)
          return false;
        failReplay = false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "replay failed" },
        });
        return true;
      },
    },
    async (session, harness) => {
      await expect(session.revertConversation!({ messageId: "user-B" })).rejects.toThrow(
        "replay failed",
      );
      await expect(session.run("D")).rejects.toThrow("Retry the rewind or reload");
      await session.revertConversation!({ messageId: "user-B" });
      await session.run("D");
      expect(await pluginMessages(session)).toEqual(["A", "Reply A", "D", "Reply D"]);
      expect(harness.inputs.filter((input) => input.type === "session.revert")).toHaveLength(1);
    },
  );
});

test("a failed plugin rewind replay blocks prompts until reload reopens the rewound session", async () => {
  let failReplay = true;
  await withRewindAgent(
    async ({ manager, agentId, messages }) => {
      // The native revert committed at target, then reopening the session for replay failed.
      await expect(manager.rewind(agentId, "client-B", "conversation")).rejects.toThrow(
        "replay failed",
      );
      expect(await messages()).toEqual(["A", "Reply A"]);
      await expect(manager.runAgent(agentId, "D")).rejects.toThrow("Retry the rewind or reload");
      await manager.reloadAgentSession(agentId);
      await manager.runAgent(agentId, "D");
      expect((await messages()).filter((text) => !text.startsWith("[System Error]"))).toEqual([
        "A",
        "Reply A",
        "D",
        "Reply D",
      ]);
    },
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.open" || input.history !== "replay" || !failReplay)
          return false;
        failReplay = false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "replay failed" },
        });
        return true;
      },
    },
  );
});

test("reload after failed plugin rewind replay resumes the committed fork", async () => {
  let failReplay = true;
  await withRewindAgent(
    async ({ manager, agentId, messages }) => {
      await expect(manager.rewind(agentId, "client-B", "conversation")).rejects.toThrow(
        "replay failed",
      );
      await manager.reloadAgentSession(agentId, undefined, { rehydrateFromDisk: true });
      expect(await messages()).toEqual(["A", "Reply A"]);
    },
    {
      forkOnRevert: true,
      handleInput: async (input, emit) => {
        if (input.type === "session.close") {
          emit({ type: "request.completed", requestId: input.requestId });
          return true;
        }
        if (input.type !== "session.open" || input.history !== "replay" || !failReplay)
          return false;
        failReplay = false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "replay failed" },
        });
        return true;
      },
    },
  );
});

test("rewinding a plugin agent to its first prompt empties the chat and accepts the next prompt", async () => {
  await withRewindAgent(async ({ manager, agentId, messages }) => {
    await manager.rewind(agentId, "client-A", "conversation");
    expect(await messages()).toEqual([]);
    await manager.runAgent(agentId, "D");
    expect(await messages()).toEqual(["D", "Reply D"]);
  });
});

test("a failed replay after rewinding the first prompt still recovers on reload", async () => {
  let failReplay = true;
  await withRewindAgent(
    async ({ manager, agentId, messages }) => {
      await expect(manager.rewind(agentId, "client-A", "conversation")).rejects.toThrow(
        "replay failed",
      );
      expect(await messages()).toEqual([]);
      await expect(manager.runAgent(agentId, "D")).rejects.toThrow("Retry the rewind or reload");
      await manager.reloadAgentSession(agentId);
      await manager.runAgent(agentId, "D");
      expect((await messages()).filter((text) => !text.startsWith("[System Error]"))).toEqual([
        "D",
        "Reply D",
      ]);
    },
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.open" || input.history !== "replay" || !failReplay)
          return false;
        failReplay = false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "replay failed" },
        });
        return true;
      },
    },
  );
});

test("closing during plugin rewind replay closes each native binding once", async () => {
  let opened!: () => void;
  let release!: () => void;
  const replayStarted = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const replayAllowed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await withPluginRewindSession(
    {
      handleInput: async (input) => {
        if (input.type === "session.open" && input.history === "replay") {
          opened();
          await replayAllowed;
        }
        return false;
      },
    },
    async (session, harness) => {
      const rewind = session.revertConversation!({ messageId: "user-B" });
      await replayStarted;
      const closing = session.close();
      release();
      await Promise.all([rewind, closing]);
      const closes = harness.inputs.flatMap((input) =>
        input.type === "session.close" ? [input.sessionId] : [],
      );
      expect(closes).toHaveLength(2);
      expect(new Set(closes).size).toBe(2);
    },
  );
});

test("a replaced instance client keeps its connection while a rewind of its only session reopens", async () => {
  const replayStarted = Promise.withResolvers<void>();
  const replayAllowed = Promise.withResolvers<void>();
  const harness = createRewindProviderHarness({
    handleInput: async (input) => {
      if (input.type === "session.open" && input.history === "replay") {
        replayStarted.resolve();
        await replayAllowed.promise;
      }
      return false;
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const definition = registry.definitions()[harness.registration.id]!;
  const client = definition.createClient(createTestLogger(), { env: { KEY: "old" } });
  const session = await client.createSession({ provider: harness.registration.id, cwd: tmpdir() });
  try {
    await session.run("A");
    await session.run("B");
    const closedBefore = harness.closeCount();

    const rewind = session.revertConversation!({ messageId: "user-B" });
    await replayStarted.promise;
    // A key change replaces the client while the rewound session is between native bindings.
    client.retire!();
    replayAllowed.resolve();
    await rewind;

    expect(harness.closeCount()).toBe(closedBefore);
    await session.close();
    await expect.poll(() => harness.closeCount()).toBeGreaterThan(closedBefore);
  } finally {
    replayAllowed.resolve();
    await registry.shutdown();
  }
});

test("plugin rewind retries a failed close before reopening the native writer", async () => {
  let failClose = true;
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.close" || !failClose) return false;
        failClose = false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "close failed" },
        });
        return true;
      },
    },
    async (session, harness) => {
      await expect(session.revertConversation!({ messageId: "user-B" })).rejects.toThrow(
        "close failed",
      );
      expect(harness.inputs.filter((input) => input.type === "session.open")).toHaveLength(1);
      expect(await pluginMessages(session)).toEqual(["A", "Reply A"]);
      expect(harness.inputs.filter((input) => input.type === "session.revert")).toHaveLength(1);
    },
  );
});

function failFirstClose() {
  let failClose = true;
  return {
    handleInput: async (
      input: ProviderInput,
      emit: (event: ProviderEvent) => void,
    ): Promise<boolean> => {
      if (input.type !== "session.close" || !failClose) return false;
      failClose = false;
      emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: "close failed" },
      });
      return true;
    },
  };
}

test("a plugin session whose close failed keeps delivering live events and closes again on retry", async () => {
  await withPluginRewindSession(failFirstClose(), async (session, harness) => {
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await expect(session.close()).rejects.toThrow("close failed");

    // The provider may still be running, so the agent keeps following it.
    const root = harness.inputs.find((input) => input.type === "session.open")!;
    if (root.type !== "session.open") throw new Error("Missing root");
    harness.emit({
      type: "timeline.item",
      sessionId: root.sessionId,
      item: { type: "assistant_message", id: "late-reply", text: "Late reply" },
    });
    expect(JSON.stringify(events)).toContain("Late reply");
    expect(await pluginMessages(session)).toContain("Late reply");

    await session.close();
    expect(harness.inputs.filter((input) => input.type === "session.close")).toHaveLength(2);
    await session.close();
    expect(harness.inputs.filter((input) => input.type === "session.close")).toHaveLength(2);
  });
});

test("a plugin session keeps an unclosed child until a retried close releases it", async () => {
  let childCloses = 0;
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.close" || input.sessionId !== "stuck-child") return false;
        if (childCloses++ > 0) return false;
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "child close failed" },
        });
        return true;
      },
    },
    async (session, harness) => {
      const root = harness.inputs.find((input) => input.type === "session.open")!;
      if (root.type !== "session.open") throw new Error("Missing root");
      harness.emit({
        type: "session.opened",
        sessionId: "stuck-child",
        parentSessionId: root.sessionId,
        capabilities: [],
        restoration: "core",
        cwd: tmpdir(),
      });
      const rootCloses = () =>
        harness.inputs.filter(
          (input) => input.type === "session.close" && input.sessionId === root.sessionId,
        );

      await expect(session.close()).rejects.toThrow("child close failed");
      expect(rootCloses()).toHaveLength(1);

      await session.close();
      expect(
        harness.inputs.filter(
          (input) => input.type === "session.close" && input.sessionId === "stuck-child",
        ),
      ).toHaveLength(2);
      // The root's native session was already released and is not closed again.
      expect(rootCloses()).toHaveLength(1);
    },
  );
});

test("a plugin session hides teardown events from a close that succeeds", async () => {
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.close") return false;
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "teardown", text: "Teardown noise" },
        });
        return false;
      },
    },
    async (session) => {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      await session.close();
      expect(JSON.stringify(events)).not.toContain("Teardown noise");
    },
  );
});

test("a plugin session delivers events held during a close that fails", async () => {
  let failClose = true;
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.close" || !failClose) return false;
        failClose = false;
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "during-close", text: "Reply during close" },
        });
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "close failed" },
        });
        return true;
      },
    },
    async (session) => {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      await expect(session.close()).rejects.toThrow("close failed");
      expect(JSON.stringify(events)).toContain("Reply during close");
      expect(await pluginMessages(session)).toContain("Reply during close");
      await session.close();
    },
  );
});

test("a plugin session whose close failed rejects prompts and configuration as stale until a retried close succeeds", async () => {
  await withPluginRewindSession(failFirstClose(), async (session, harness) => {
    const prompts = () => harness.inputs.filter((input) => input.type === "session.prompt");
    await expect(session.close()).rejects.toThrow("close failed");
    const promptsBefore = prompts().length;

    await expect(
      session.startTurn("after failed close", { clientMessageId: "after-failed-close" }),
    ).rejects.toBeInstanceOf(StaleProviderSessionError);
    await expect(session.setModel("another-model")).rejects.toBeInstanceOf(
      StaleProviderSessionError,
    );
    expect(prompts()).toHaveLength(promptsBefore);

    await session.close();
  });
});

test("plugin rewind retries permission settlement before retiring its session", async () => {
  let failPermission = true;
  await withPluginRewindSession(
    {
      handleInput: async (input) => {
        if (input.type !== "session.permission" || !failPermission) return false;
        failPermission = false;
        throw new Error("permission delivery failed");
      },
    },
    async (session, harness) => {
      const opened = harness.inputs.find((input) => input.type === "session.open")!;
      if (opened.type !== "session.open") throw new Error("Missing root");
      harness.emit({
        type: "session.permission",
        sessionId: opened.sessionId,
        request: { id: "pending", name: "tool", kind: "tool" },
      });
      await expect(session.revertConversation!({ messageId: "user-B" })).rejects.toThrow(
        "permission delivery failed",
      );
      expect(session.getPendingPermissions()).toHaveLength(1);
      expect(harness.inputs.filter((input) => input.type === "session.close")).toHaveLength(0);
      expect(await pluginMessages(session)).toEqual(["A", "Reply A"]);
      expect(session.getPendingPermissions()).toEqual([]);
      expect(harness.inputs.filter((input) => input.type === "session.permission")).toHaveLength(2);
    },
  );
});

test("plugin rewind replaces child listeners and settles old pending permissions", async () => {
  await withPluginRewindSession({}, async (session, harness) => {
    const root = harness.inputs.find((input) => input.type === "session.open")!;
    if (root.type !== "session.open") throw new Error("Missing root");
    harness.emit({
      type: "session.permission",
      sessionId: root.sessionId,
      request: { id: "old-permission", name: "tool", kind: "tool", title: "Run tool" },
    });
    expect(session.getPendingPermissions()).toHaveLength(1);
    await session.revertConversation!({ messageId: "user-B" });
    expect(session.getPendingPermissions()).toEqual([]);
    expect(harness.inputs).toContainEqual(
      expect.objectContaining({
        type: "session.permission",
        permissionId: "old-permission",
        response: { behavior: "deny", message: "Session replaced after rewind" },
      }),
    );
    harness.emit({
      type: "timeline.item",
      sessionId: "child-1",
      item: { type: "assistant_message", id: "child-message", text: "Discarded child update" },
    });
    const history = await Array.fromAsync(session.streamHistory());
    expect(history.filter((event) => event.type === "provider_subagent")).toEqual([]);
    const reopened = harness.inputs.findLast((input) => input.type === "session.open")!;
    if (reopened.type !== "session.open") throw new Error("Missing reopened root");
    harness.emit({
      type: "session.opened",
      sessionId: "child-1",
      parentSessionId: reopened.sessionId,
      capabilities: [],
      restoration: "parent",
      cwd: tmpdir(),
    });
    harness.emit({
      type: "timeline.item",
      sessionId: "child-1",
      item: { type: "assistant_message", id: "child-message", text: "New child reply" },
    });
    const next = await Array.fromAsync(session.streamHistory());
    expect(next).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({ text: "New child reply" }),
        }),
      }),
    );
  });
});

test("nonpersisted plugin sessions reject conversation rewind before native mutation", async () => {
  await withPluginRewindSession(
    {
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: [...CAPABILITIES, "session.revert.conversation", "session.revert.files"],
          restoration: "core",
          cwd: input.config.cwd,
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    },
    async (session, harness) => {
      expect(session.capabilities.supportsRewindConversation).toBe(false);
      await expect(session.revertConversation!({ messageId: "user-B" })).rejects.toThrow(
        "requires session persistence",
      );
      expect(harness.inputs.filter((input) => input.type === "session.revert")).toEqual([]);
      await session.revertFiles!({ messageId: "user-B" });
      expect(harness.nativeMessages).toEqual(["A", "B", "C"]);
    },
  );
});

function openNestedChildren(rootSessionId: string, emit: (event: ProviderEvent) => void) {
  for (const [sessionId, parentSessionId] of [
    ["a", rootSessionId],
    ["a.b", "a"],
    ["a.b.c", "a.b"],
    ["sibling", rootSessionId],
  ]) {
    emit({
      type: "session.opened",
      sessionId,
      parentSessionId,
      toolCallId: `${sessionId}-task`,
      capabilities: [],
      restoration: "parent",
      cwd: "/workspace",
    });
    emit({
      type: "timeline.item",
      sessionId,
      item: { type: "assistant_message", id: `${sessionId}-message`, text: sessionId },
    });
    emit({
      type: "session.turn",
      sessionId,
      turnId: `${sessionId}-turn`,
      state: "completed",
    });
  }
}

function expectNestedChildren(events: AgentStreamEvent[]) {
  for (const [id, parentSubagentId] of [
    ["a", null],
    ["a.b", "a"],
    ["a.b.c", "a.b"],
    ["sibling", null],
  ]) {
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "upsert",
          id,
          parentSubagentId,
          toolCallId: `${id}-task`,
          status: "running",
        }),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({
          type: "timeline",
          id,
          item: expect.objectContaining({ text: id }),
        }),
      }),
    );
  }
}

describe("PluginAgentClientRegistry", () => {
  test("history keeps the tool's first position when completion follows later text", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({ provider: client.provider, cwd: "/tmp" });
    const opened = harness.inputs.find((input) => input.type === "session.open");
    if (opened?.type !== "session.open") throw new Error("missing session open");
    const tool = {
      type: "tool_call" as const,
      id: "tool-position",
      callId: "call-position",
      name: "read",
      detail: { type: "unknown" as const, input: null, output: null },
      error: null,
    };
    try {
      harness.emit({
        type: "timeline.item",
        sessionId: opened.sessionId,
        item: { ...tool, status: "running" },
      });
      harness.emit({
        type: "timeline.item",
        sessionId: opened.sessionId,
        item: { type: "assistant_message", id: "later-text", text: "Working" },
      });
      harness.emit({
        type: "timeline.item",
        sessionId: opened.sessionId,
        item: { ...tool, status: "completed" },
      });
      const items = [];
      for await (const event of session.streamHistory())
        if (event.type === "timeline") items.push(event.item);
      expect(items).toEqual([
        {
          type: "tool_call",
          callId: "call-position",
          name: "read",
          detail: tool.detail,
          error: null,
          status: "completed",
        },
        { type: "assistant_message", messageId: "later-text", text: "Working" },
      ]);
    } finally {
      await session.close();
      await registry.shutdown();
    }
  });

  test("detached text deltas preserve split surrogates and history replays one complete message", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({ provider: client.provider, cwd: "/tmp" });
    const opened = harness.inputs.find((input) => input.type === "session.open");
    if (opened?.type !== "session.open") throw new Error("missing session open");
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const prefix = "long prefix ".repeat(10);
    const first = prefix + "a\uD83D";
    const complete = first + "\uDE00b";
    try {
      for (const text of [first, complete, complete]) {
        harness.emit({
          type: "timeline.item",
          sessionId: opened.sessionId,
          item: { type: "assistant_message", id: "split-message", text },
        });
      }
      const deltas = events.flatMap((event) =>
        event.type === "timeline" && event.item.type === "assistant_message"
          ? [event.item.text]
          : [],
      );
      expect(deltas).toEqual([first, "\uDE00b"]);
      expect(deltas.join("")).toBe(prefix + "a😀b");
      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) history.push(event);
      expect(
        history.flatMap((event) =>
          event.type === "timeline" && event.item.type === "assistant_message" ? [event.item] : [],
        ),
      ).toEqual([{ type: "assistant_message", messageId: "split-message", text: complete }]);
    } finally {
      await session.close();
      await registry.shutdown();
    }
  });

  test("stores the agent options and the settings the plugin opened with, not the merged config defaults", async () => {
    const logger = createTestLogger();
    const harness = createProviderHarness();
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([harness.registration]);
    const registry = buildProviderRegistry(logger, {
      pluginProviders: plugins.definitions(),
      providerOverrides: {
        "plugin-direct": { options: { nested: { base: true, replace: "config" } } },
      },
    });
    const manager = new AgentManager({
      logger,
      clients: { "plugin-direct": registry["plugin-direct"].createClient(logger) },
      providerDefinitions: { "plugin-direct": registry["plugin-direct"] },
    });
    const own = { nested: { replace: "agent" } };
    const agent = await manager.createAgent(
      { provider: "plugin-direct", cwd: tmpdir(), providerOptions: own },
      undefined,
      { workspaceId: undefined },
    );
    // `nested.base` comes from `config.json` and is not stored; `voice` is the plugin's own opening state.
    expect(toStoredAgentRecord(agent).config?.providerOptions).toEqual({ ...own, voice: "direct" });
    expect(harness.inputs.find((input) => input.type === "session.open")).toMatchObject({
      config: { providerOptions: { nested: { base: true, replace: "agent" } } },
    });
    await agent.session?.close();
  });

  // The same contract holds for a plugin that reports `controls` and `providerOptions` and for one
  // still reporting `settings`.
  describe.each(["controls", "settings"] as const)("options of a plugin reporting %s", (shape) => {
    // A plugin that keeps `voice` on "direct" whatever it is asked, and takes `loud` as given.
    async function openStubbornVoiceSession(
      given: Record<string, boolean | string>,
      { refuseAfterChanging = false }: { refuseAfterChanging?: boolean } = {},
    ) {
      const state: { voice: string; loud: boolean; tokenBudget?: number } = {
        voice: "direct",
        loud: false,
      };
      let openedSessionId = "";
      const reported = () =>
        shape === "controls"
          ? {
              controls: [
                {
                  type: "select" as const,
                  key: "voice",
                  label: "Voice",
                  icon: "Mic",
                  defaultValue: "direct",
                  choices: [
                    { label: "Direct", value: "direct" },
                    { label: "Other", value: "other" },
                  ],
                },
                {
                  type: "toggle" as const,
                  key: "loud",
                  label: "Loud",
                  icon: "Volume2",
                  defaultValue: false,
                },
              ],
              providerOptions: {
                voice: state.voice,
                loud: state.loud,
                ...(state.tokenBudget === undefined ? {} : { token_budget: state.tokenBudget }),
              },
            }
          : {
              settings: [
                {
                  type: "select" as const,
                  id: "voice",
                  label: "Voice",
                  value: state.voice,
                  options: [
                    { label: "Direct", value: "direct" },
                    { label: "Other", value: "other" },
                  ],
                },
                { type: "toggle" as const, id: "loud", label: "Loud", value: state.loud },
              ],
            };
      const emitConfig = (emit: (event: ProviderEvent) => void, sessionId: string) =>
        emit({
          type: "session.config",
          sessionId,
          config: {
            model: "plugin-model",
            mode: "build",
            models: [{ id: "plugin-model", label: "Plugin model" }],
            modes: [{ id: "build", label: "Build" }],
            thinkingOptions: [],
            ...reported(),
          },
        });
      const harness = createProviderHarness({
        async handleInput(input, emit) {
          if (input.type === "session.open") {
            openedSessionId = input.sessionId;
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities: CAPABILITIES,
              restoration: "core",
              persistence: { version: 1, data: { token: "root" } },
              cwd: input.config.cwd,
            });
            emitConfig(emit, input.sessionId);
            emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
            return true;
          }
          if (input.type === "session.configure") {
            const patch =
              shape === "settings" ? input.changes.settings : input.changes.providerOptions;
            const { loud, token_budget: tokenBudget } = patch ?? {};
            // A plugin that takes `token_budget` live refuses the whole request on a bad value.
            if (tokenBudget !== undefined && typeof tokenBudget !== "number") {
              emit({
                type: "request.failed",
                requestId: input.requestId,
                error: { message: "bad budget" },
              });
              return true;
            }
            if (typeof loud === "boolean") state.loud = loud;
            if (typeof tokenBudget === "number") state.tokenBudget = tokenBudget;
            // Going loud returns an unrequested token budget to its default, by leaving it out.
            if (loud === true && tokenBudget === undefined) state.tokenBudget = undefined;
            emitConfig(emit, input.sessionId);
            emit(
              refuseAfterChanging
                ? { type: "request.failed", requestId: input.requestId, error: { message: "no" } }
                : { type: "request.completed", requestId: input.requestId },
            );
            return true;
          }
          return false;
        },
      });
      const plugins = new PluginAgentClientRegistry(createTestLogger());
      plugins.replace([harness.registration]);
      const session = await plugins.clients()["plugin-direct"]!.createSession({
        provider: "plugin-direct",
        cwd: tmpdir(),
        providerOptions: given,
      });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      const changeOnItsOwn = (change: Partial<typeof state>) => {
        Object.assign(state, change);
        emitConfig(harness.emit, openedSessionId);
      };
      return { harness, session, events, changeOnItsOwn };
    }

    test("forwards a setting the plugin changes on its own", async () => {
      const { session, events, changeOnItsOwn } = await openStubbornVoiceSession({});

      changeOnItsOwn({ loud: true });

      expect(eventsOfType(events, "options_changed")).toEqual([
        { type: "options_changed", provider: "plugin-direct", patch: { loud: true } },
      ]);
      await session.close();
    });

    test.runIf(shape === "controls")(
      "reports an option the plugin stops reporting as removed, alone or with another change",
      async () => {
        const { session, events, changeOnItsOwn } = await openStubbornVoiceSession({});
        changeOnItsOwn({ tokenBudget: 500 });

        changeOnItsOwn({ tokenBudget: undefined });
        changeOnItsOwn({ tokenBudget: 700 });
        changeOnItsOwn({ tokenBudget: undefined, loud: true });

        expect(eventsOfType(events, "options_changed")).toEqual([
          { type: "options_changed", provider: "plugin-direct", patch: { token_budget: 500 } },
          { type: "options_changed", provider: "plugin-direct", patch: { token_budget: null } },
          { type: "options_changed", provider: "plugin-direct", patch: { token_budget: 700 } },
          {
            type: "options_changed",
            provider: "plugin-direct",
            patch: { token_budget: null, loud: true },
          },
        ]);
        await session.close();
      },
    );

    test.runIf(shape === "controls")(
      "an apply returns the option the plugin reset along the way as removed",
      async () => {
        const { session, events, changeOnItsOwn } = await openStubbornVoiceSession({});
        changeOnItsOwn({ tokenBudget: 500 });

        const ended = await session.applyOptions?.({ loud: true });

        expect(ended).toEqual({ token_budget: null });
        // The apply reports it; the plugin's later identical report is not a second change.
        expect(eventsOfType(events, "options_changed")).toEqual([
          { type: "options_changed", provider: "plugin-direct", patch: { token_budget: 500 } },
        ]);
        await session.close();
      },
    );

    test("a rejected apply reports what the plugin moved before refusing, since nothing is stored", async () => {
      const { session, events } = await openStubbornVoiceSession({}, { refuseAfterChanging: true });

      await expect(session.applyOptions?.({ loud: true })).rejects.toThrow("no");

      expect(eventsOfType(events, "options_changed")).toEqual([
        { type: "options_changed", provider: "plugin-direct", patch: { loud: true } },
      ]);
      await session.close();
    });

    test("a setting the plugin opened differently is the session's open patch, not an event", async () => {
      const { session, events } = await openStubbornVoiceSession({ voice: "other", loud: false });

      expect(session.openOptionsPatch).toEqual({ voice: "direct" });
      expect(eventsOfType(events, "options_changed")).toEqual([]);
      await session.close();
    });

    test("options the plugin opened with that nobody set are in the open patch, defaults included", async () => {
      const { session, events } = await openStubbornVoiceSession({});

      expect(session.openOptionsPatch).toEqual({ voice: "direct", loud: false });
      expect(eventsOfType(events, "options_changed")).toEqual([]);
      await session.close();
    });

    test("applying options configures only the settings it is given", async () => {
      const { harness, session } = await openStubbornVoiceSession({});

      await session.applyOptions?.({ loud: true });

      const configure = lastConfigure(harness.inputs);
      // Only a plugin that reports `settings` is also sent them.
      expect((configure as { changes: object }).changes).toEqual(
        shape === "settings"
          ? { providerOptions: { loud: true }, settings: { loud: true } }
          : { providerOptions: { loud: true } },
      );
      await session.close();
    });

    test("a removal reaches the plugin as null", async () => {
      const { harness, session } = await openStubbornVoiceSession({});

      const ended = await session.applyOptions?.({ loud: null });

      expect(lastConfigure(harness.inputs)).toMatchObject({
        changes: { providerOptions: { loud: null } },
      });
      // It went back to its default, and what it ended up with is reported like any provider's.
      expect(ended).toEqual({ loud: false });
      await session.close();
    });

    test("draws a control from what the plugin reports", async () => {
      const { session } = await openStubbornVoiceSession({});

      expect((session.controls ?? []).map(controlKey)).toEqual(["voice", "loud"]);
      await session.close();
    });

    test.runIf(shape === "controls")(
      "keeps a control's icon, default and choices as the plugin declared them",
      async () => {
        const { session } = await openStubbornVoiceSession({});

        expect(session.controls?.[0]).toMatchObject({
          icon: "Mic",
          defaultValue: "direct",
          choices: [
            { label: "Direct", value: "direct" },
            { label: "Other", value: "other" },
          ],
        });
        await session.close();
      },
    );

    test.runIf(shape === "controls")(
      "sends a live option that has no control, and the plugin's answer decides",
      async () => {
        const { harness, session, events } = await openStubbornVoiceSession({});

        await session.applyOptions?.({ token_budget: 2000 });
        expect(lastConfigure(harness.inputs)).toMatchObject({
          changes: { providerOptions: { token_budget: 2000 } },
        });

        // The plugin refuses the request as a whole, so the other key it was given is not applied.
        await expect(session.applyOptions?.({ loud: true, token_budget: "lots" })).rejects.toThrow(
          "bad budget",
        );
        expect(eventsOfType(events, "options_changed")).toEqual([]);
        expect(await session.applyOptions?.({ token_budget: 3000 })).toEqual({});
        await session.close();
      },
    );

    test("sends a key the plugin does not report, for the plugin to accept or refuse", async () => {
      const { harness, session } = await openStubbornVoiceSession({});

      await session.applyOptions?.({ loud: true, launch_key: "changed" });

      const configure = lastConfigure(harness.inputs) as {
        changes: { providerOptions: object; settings?: object };
      };
      expect(configure.changes.providerOptions).toEqual({ loud: true, launch_key: "changed" });
      // A plugin reporting `settings` is sent the same keys under that name.
      expect(configure.changes.settings).toEqual(
        shape === "settings" ? { loud: true, launch_key: "changed" } : undefined,
      );
      await session.close();
    });

    test("applying options returns the settings that ended up different, and emits nothing", async () => {
      const { session, events } = await openStubbornVoiceSession({});

      const ended = await session.applyOptions?.({ voice: "other", loud: true });

      expect(ended).toEqual({ voice: "direct" });
      expect(eventsOfType(events, "options_changed")).toEqual([]);
      await session.close();
    });
  });

  test.each([
    { options: { nested: { base: true, replace: "config" }, list: [1, 2], scalar: "config" } },
    { params: { nested: { base: true, replace: "config" }, list: [1, 2], scalar: "config" } },
    {
      params: { ignored: true },
      options: { nested: { base: true, replace: "config" }, list: [1, 2], scalar: "config" },
    },
  ])(
    "merges configured options into plugin session.open, preserving caller input: %j",
    async (override) => {
      const logger = createTestLogger();
      const harness = createProviderHarness();
      const plugins = new PluginAgentClientRegistry(logger);
      plugins.replace([harness.registration]);
      const registry = buildProviderRegistry(logger, {
        pluginProviders: plugins.definitions(),
        providerOverrides: { "plugin-direct": ProviderOverrideSchema.parse(override) },
      });
      const client = registry["plugin-direct"].createClient(logger);
      const defaultsSession = await client.createSession({
        provider: "plugin-direct",
        cwd: "/tmp",
      });
      const defaultsOpen = harness.inputs.findLast((input) => input.type === "session.open")!;
      expect(defaultsOpen.config.providerOptions).toEqual({
        nested: { base: true, replace: "config" },
        list: [1, 2],
        scalar: "config",
      });
      await defaultsSession.close();
      const config = {
        provider: "plugin-direct",
        cwd: "/tmp",
        providerOptions: { nested: { replace: "agent" }, list: [3], scalar: null },
      };
      const session = await client.createSession(config);
      const open = harness.inputs.findLast((input) => input.type === "session.open")!;
      expect(open.config.providerOptions).toEqual({
        nested: { base: true, replace: "agent" },
        list: [3],
        scalar: null,
      });
      expect(config.providerOptions).toEqual({
        nested: { replace: "agent" },
        list: [3],
        scalar: null,
      });
      const handle = session.describePersistence()!;
      await session.close();
      const updatedRegistry = buildProviderRegistry(logger, {
        pluginProviders: plugins.definitions(),
        providerOverrides: {
          "plugin-direct": {
            options: {
              nested: { base: false, replace: "new-config" },
              list: [4],
              scalar: "new-config",
            },
          },
        },
      });
      const resumed = await updatedRegistry["plugin-direct"]
        .createClient(logger)
        .resumeSession(handle, config);
      const resumedOpen = harness.inputs.findLast((input) => input.type === "session.open")!;
      expect(resumedOpen.config.providerOptions).toEqual({
        nested: { base: false, replace: "agent" },
        list: [3],
        scalar: null,
      });
      await resumed.close();
    },
  );

  test.each([false, true])(
    "contains a failed session open while send is pending: %s",
    async (pendingSend) => {
      let listener: ((event: ProviderEvent) => void) | undefined;
      const unhandled: unknown[] = [];
      const observeUnhandled = (reason: unknown) => unhandled.push(reason);
      const registry = new PluginAgentClientRegistry(createTestLogger());
      registry.replace([
        {
          id: "failing-provider",
          label: "Failing provider",
          async connect() {
            return {
              version: 1,
              capabilities: ["session.persistence"],
              async send(input) {
                if (input.type !== "session.open") return;
                listener?.({
                  type: "request.failed",
                  requestId: input.requestId,
                  error: { message: "OMP persistent session registration is in progress" },
                });
                // Keep acceptance pending across a Node event-loop turn, as IPC can do.
                if (pendingSend) await nextTurn();
              },
              onEvent(nextListener) {
                listener = nextListener;
                return () => {
                  listener = undefined;
                };
              },
              async close() {},
            };
          },
        },
      ]);
      process.on("unhandledRejection", observeUnhandled);
      try {
        await expect(
          registry.clients()["failing-provider"]!.createSession({
            provider: "failing-provider",
            cwd: "/workspace",
          }),
        ).rejects.toThrow("OMP persistent session registration is in progress");
        await nextTurn();
        expect(unhandled).toEqual([]);
      } finally {
        await registry.shutdown();
        process.off("unhandledRejection", observeUnhandled);
      }
    },
  );

  test("publishes reopened child sessions in replay order", async () => {
    const harness = createProviderHarness({
      openChildren(parentSessionId, emit) {
        for (const title of ["First child run", "Latest child run"]) {
          emit({
            type: "session.opened",
            sessionId: "reused-child",
            parentSessionId,
            capabilities: [],
            restoration: "parent",
            cwd: "/workspace",
            title,
          });
          emit({ type: "session.closed", sessionId: "reused-child" });
        }
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    try {
      const session = await registry.clients()[harness.registration.id]!.createSession({
        provider: harness.registration.id,
        cwd: "/workspace",
      });
      const titles: string[] = [];
      for await (const event of session.streamHistory()) {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "upsert" &&
          event.event.id === "reused-child" &&
          event.event.title
        ) {
          titles.push(event.event.title);
        }
      }
      expect(titles.at(-1)).toBe("Latest child run");
    } finally {
      await registry.shutdown();
    }
  });

  test("preserves nested provider child ownership during opening", async () => {
    const harness = createProviderHarness({ openChildren: openNestedChildren });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      const events: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) events.push(event);
      expectNestedChildren(events);
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test("preserves nested provider child ownership during live events", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      const open = harness.inputs.find((input) => input.type === "session.open")!;
      openNestedChildren(open.sessionId, harness.emit);
      expectNestedChildren(events);
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test.each(["completed", "canceled", "failed"] as const)(
    "reports a reused plugin child as running until its next turn is %s",
    async (outcome) => {
      const logger = createTestLogger();
      const harness = createProviderHarness();
      const plugins = new PluginAgentClientRegistry(logger);
      plugins.replace([harness.registration]);
      const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
      const manager = new AgentManager({
        logger,
        clients: { "plugin-direct": registry["plugin-direct"].createClient(logger) },
        providerDefinitions: { "plugin-direct": registry["plugin-direct"] },
      });
      try {
        const agent = await manager.createAgent(
          { provider: "plugin-direct", cwd: tmpdir() },
          undefined,
          { workspaceId: undefined },
        );
        const open = harness.inputs.find((input) => input.type === "session.open")!;
        harness.emit({
          type: "session.opened",
          sessionId: "reusable-child",
          parentSessionId: open.sessionId,
          capabilities: [],
          restoration: "parent",
          title: "Plugin child",
          cwd: tmpdir(),
        });
        harness.emit({
          type: "session.turn",
          sessionId: "reusable-child",
          turnId: "first-turn",
          state: "started",
        });
        harness.emit({
          type: "session.turn",
          sessionId: "reusable-child",
          turnId: "first-turn",
          state: "completed",
        });
        await nextTurn();
        const [child] = await manager.listProviderSubagents(agent.id);
        expect(child).toMatchObject({
          id: "reusable-child",
          title: "Plugin child",
          status: "completed",
        });

        harness.emit({
          type: "session.turn",
          sessionId: "reusable-child",
          turnId: "second-turn",
          state: "started",
        });
        await nextTurn();
        expect(await manager.listProviderSubagents(agent.id)).toMatchObject([
          { id: child.id, title: child.title, status: "running" },
        ]);

        harness.emit({
          type: "session.turn",
          sessionId: "reusable-child",
          turnId: "second-turn",
          state: outcome,
        });
        await nextTurn();
        expect(await manager.listProviderSubagents(agent.id)).toMatchObject([
          { id: child.id, title: child.title, status: outcome },
        ]);
        harness.emit({ type: "session.closed", sessionId: "reusable-child" });
        await nextTurn();
        expect(await manager.listProviderSubagents(agent.id)).toMatchObject([
          { id: child.id, title: child.title, status: outcome },
        ]);
      } finally {
        await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
        await plugins.shutdown();
      }
    },
  );

  test.each(["started", "completed", "canceled", "failed"] as const)(
    "replays a reused plugin child's latest turn state: %s",
    async (state) => {
      const harness = createProviderHarness({
        openChildren(rootSessionId, emit) {
          emit({
            type: "session.opened",
            sessionId: "reusable-child",
            parentSessionId: rootSessionId,
            capabilities: [],
            restoration: "parent",
            cwd: "/workspace",
          });
          for (const [turnId, turnState] of [
            ["first-turn", "started"],
            ["first-turn", "completed"],
            ["second-turn", "started"],
          ] as const) {
            emit({ type: "session.turn", sessionId: "reusable-child", turnId, state: turnState });
          }
          if (state !== "started") {
            emit({
              type: "session.turn",
              sessionId: "reusable-child",
              turnId: "second-turn",
              state,
            });
            emit({ type: "session.closed", sessionId: "reusable-child" });
          }
        },
      });
      const registry = new PluginAgentClientRegistry(createTestLogger());
      registry.replace([harness.registration]);
      try {
        const session = await registry.clients()[harness.registration.id]!.createSession({
          provider: harness.registration.id,
          cwd: "/workspace",
        });
        const statuses = [];
        for await (const event of session.streamHistory()) {
          if (
            event.type === "provider_subagent" &&
            event.event.type === "upsert" &&
            event.event.id === "reusable-child"
          ) {
            statuses.push(event.event.status);
          }
        }
        expect(statuses.at(-1)).toBe(state === "started" ? "running" : state);
      } finally {
        await registry.shutdown();
      }
    },
  );
  test("keeps a child's canceled or failed turn when the child closes normally", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));
      const open = harness.inputs.find((input) => input.type === "session.open")!;
      const outcomes = [
        ["child-canceled", "canceled"],
        ["child-failed", "failed"],
        ["child-completed", "completed"],
      ] as const;
      for (const [sessionId, state] of outcomes) {
        harness.emit({
          type: "session.opened",
          sessionId,
          parentSessionId: open.sessionId,
          capabilities: [],
          restoration: "parent",
          cwd: "/workspace",
        });
        harness.emit({ type: "session.turn", sessionId, turnId: "turn", state: "started" });
        harness.emit({ type: "session.turn", sessionId, turnId: "turn", state });
        harness.emit({ type: "session.closed", sessionId });
      }

      const lastStatus = (id: string) =>
        events
          .flatMap((event) =>
            event.type === "provider_subagent" &&
            event.event.type === "upsert" &&
            event.event.id === id
              ? [event.event.status]
              : [],
          )
          .at(-1);
      expect(lastStatus("child-canceled")).toBe("canceled");
      expect(lastStatus("child-failed")).toBe("failed");
      expect(lastStatus("child-completed")).toBe("completed");
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test.each([
    { turns: [], error: false, expected: "completed" },
    { turns: ["canceled", "started"], error: false, expected: "completed" },
    { turns: ["failed", "started", "completed"], error: false, expected: "completed" },
    { turns: ["canceled"], error: true, expected: "failed" },
  ] as const)(
    "closes a plugin child using its latest turn: $turns, error=$error",
    async ({ turns, error, expected }) => {
      const harness = createProviderHarness();
      const registry = new PluginAgentClientRegistry(createTestLogger());
      registry.replace([harness.registration]);
      try {
        const session = await registry.clients()[harness.registration.id]!.createSession({
          provider: harness.registration.id,
          cwd: tmpdir(),
        });
        const events: AgentStreamEvent[] = [];
        session.subscribe((event) => events.push(event));
        const open = harness.inputs.find((input) => input.type === "session.open")!;
        harness.emit({
          type: "session.opened",
          sessionId: "close-control",
          parentSessionId: open.sessionId,
          capabilities: [],
          restoration: "parent",
          cwd: tmpdir(),
        });
        for (const state of turns) {
          harness.emit({ type: "session.turn", sessionId: "close-control", turnId: "turn", state });
        }
        harness.emit({
          type: "session.closed",
          sessionId: "close-control",
          ...(error ? { error: { message: "Provider failed to close" } } : {}),
        });
        expect(events.at(-1)).toMatchObject({
          type: "provider_subagent",
          event: { type: "upsert", id: "close-control", status: expected },
        });
      } finally {
        await registry.shutdown();
      }
    },
  );

  test("gates persistence operations on negotiated provider capabilities", async () => {
    const harness = createProviderHarness({ capabilities: ["session.persistence"] });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;

    await expect(client.isAvailable()).resolves.toBe(true);
    expect(client.capabilities).toMatchObject({
      supportsSessionPersistence: true,
      supportsSessionListing: false,
    });
    await expect(client.listImportableSessions?.()).resolves.toEqual([]);

    const persistence = {
      provider: harness.registration.id,
      sessionId: 'plugin:{"version":1,"data":{"token":"root"}}',
      metadata: { pluginProviderPersistence: { version: 1, data: { token: "root" } } },
    };
    await expect(client.archiveNativeSession?.(persistence)).resolves.toBeUndefined();
    await expect(client.unarchiveNativeSession?.(persistence)).resolves.toBeUndefined();
    expect(harness.inputs).toEqual([]);
    await registry.shutdown();
  });

  test("terminalizes an active turn exactly once when its plugin provider is removed", async () => {
    const harness = createProviderHarness({ completeTurn: false });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    const run = session.run("hello", { clientMessageId: "active-message" });
    void run.catch(() => undefined);
    await expect.poll(() => eventsOfType(events, "turn_started")).toHaveLength(1);

    registry.replace([]);

    await expect
      .poll(() => eventsOfType(events, "turn_failed"))
      .toEqual([
        expect.objectContaining({
          type: "turn_failed",
          provider: harness.registration.id,
          turnId: "turn-1",
          error: "Provider connection closed",
        }),
      ]);
    await expect(run).rejects.toThrow("Provider connection closed");
    await expect.poll(harness.closeCount).toBe(1);

    registry.replace([]);
    expect(eventsOfType(events, "turn_failed")).toHaveLength(1);
  });

  test("leaves a completed session without a failure when its plugin provider is removed", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.run("hello", { clientMessageId: "completed-message" });
    expect(eventsOfType(events, "turn_completed")).toHaveLength(1);

    registry.replace([]);
    await harness.waitForClose();

    expect(eventsOfType(events, "turn_failed")).toEqual([]);
    await expect(
      session.startTurn("after reload", { clientMessageId: "after-reload" }),
    ).rejects.toBeInstanceOf(StaleProviderSessionError);
  });

  test("fails an accepted turn that has not started when its plugin provider is removed", async () => {
    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.prompt") return false;
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "accepted-turn" },
        });
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await expect(
      session.startTurn("hello", { clientMessageId: "accepted-message" }),
    ).resolves.toEqual({ turnId: "accepted-turn" });

    registry.replace([]);
    await harness.waitForClose();

    expect(eventsOfType(events, "turn_failed")).toEqual([
      expect.objectContaining({ error: "Provider connection closed" }),
    ]);
  });

  test("closes a stale session after its plugin provider is replaced", async () => {
    const old = createProviderHarness();
    const next = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());

    try {
      registry.replace([old.registration]);

      const stale = await registry.clients()[old.registration.id]!.createSession({
        provider: old.registration.id,
        cwd: "/workspace",
      });
      const persistence = stale.describePersistence();
      expect(persistence).not.toBeNull();

      registry.replace([next.registration]);
      await old.waitForClose();
      expect(old.closeCount()).toBe(1);

      await expect(stale.close()).resolves.toBeUndefined();

      const replacement = registry.clients()[next.registration.id];
      expect(replacement).toBeDefined();
      const resumed = await replacement!.resumeSession(persistence!, {
        cwd: "/workspace",
      });

      await expect(
        resumed.startTurn("after reload", { clientMessageId: "after-reload" }),
      ).resolves.toEqual({ turnId: "turn-1" });

      expect(next.inputs).toContainEqual(
        expect.objectContaining({
          type: "session.open",
          history: "replay",
          persistence: {
            version: 1,
            data: { token: "root" },
          },
        }),
      );

      await resumed.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("prompting a stale session raises StaleProviderSessionError", async () => {
    const old = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());

    try {
      registry.replace([old.registration]);
      const stale = await registry.clients()[old.registration.id]!.createSession({
        provider: old.registration.id,
        cwd: "/workspace",
      });

      registry.replace([]);
      await old.waitForClose();
      expect(old.closeCount()).toBe(1);

      const failure = await stale
        .startTurn("after reload", { clientMessageId: "after-reload" })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(StaleProviderSessionError);
      expect(isStaleProviderSessionError(failure)).toBe(true);
      expect(isStaleProviderSessionError(new Error("Provider connection is closed"))).toBe(false);
      expect(isStaleProviderSessionError(new Error("boom"))).toBe(false);
    } finally {
      await registry.shutdown();
    }
  });

  test("keeps a model's own thinking options and default instead of the catalog's", async () => {
    const harness = createProviderHarness({
      async handleInput(input, emit) {
        if (input.type !== "catalog") return false;
        emit({
          type: "catalog",
          requestId: input.requestId,
          catalog: {
            models: [
              { id: "shared", label: "Shared" },
              {
                id: "fast",
                label: "Fast",
                thinkingOptions: [{ id: "light", label: "Light" }],
                defaultThinkingOptionId: "light",
              },
              { id: "planner", label: "Planner", thinkingOptions: [] },
            ],
            modes: [],
            thinkingOptions: [{ id: "deep", label: "Deep" }],
            defaultModel: "shared",
            defaultThinkingOption: "deep",
          },
        });
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    try {
      const client = registry.clients()[harness.registration.id]!;
      const catalog = await client.fetchCatalog({ scope: "global", force: false });
      expect(catalog.models.map(modelThinking)).toEqual([
        { id: "shared", thinkingOptions: ["deep"], defaultThinkingOptionId: "deep" },
        { id: "fast", thinkingOptions: ["light"], defaultThinkingOptionId: "light" },
        { id: "planner", thinkingOptions: [], defaultThinkingOptionId: undefined },
      ]);
    } finally {
      await registry.shutdown();
    }
  });

  test("adapts callback providers into the existing AgentClient and AgentSession path", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id];
    expect(client).toBeDefined();

    await expect(client!.fetchCatalog({ scope: "global", force: false })).resolves.toMatchObject({
      models: [
        {
          provider: "plugin-direct",
          id: "plugin-model",
          isDefault: true,
          thinkingOptions: [{ id: "deep", label: "Deep" }],
          defaultThinkingOptionId: "deep",
        },
      ],
      modes: [{ id: "build" }],
      defaultModeId: "build",
    });

    const session = await client!.createSession({ provider: "plugin-direct", cwd: "/workspace" });
    expect(session.controls).toEqual([
      {
        type: "select",
        key: "voice",
        label: "Voice",
        choices: [{ value: "direct", label: "Direct" }],
      },
    ]);
    expect(session.describePersistence()).toMatchObject({
      provider: "plugin-direct",
      metadata: { pluginProviderPersistence: { version: 1, data: { token: "root" } } },
    });

    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) history.push(event);
    expect(history).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({ type: "timeline", id: "child-1" }),
      }),
    );
    expect(history).toContainEqual(
      expect.objectContaining({
        type: "provider_subagent",
        event: expect.objectContaining({ type: "upsert", id: "child-1", status: "completed" }),
      }),
    );

    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    await expect(
      session.startTurn("hello", { clientMessageId: "client-message" }),
    ).resolves.toEqual({ turnId: "turn-1" });
    expect(
      events
        .filter((event) => event.type === "timeline")
        .map((event) => (event.type === "timeline" ? event.item : null)),
    ).toEqual([
      { type: "assistant_message", text: "Hel", messageId: "answer" },
      { type: "assistant_message", text: "lo", messageId: "answer" },
    ]);
    expect(session.getPendingPermissions()).toEqual([
      expect.objectContaining({ id: "permission-1", provider: "plugin-direct" }),
    ]);

    await session.respondToPermission("permission-1", { behavior: "allow" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "permission_resolved",
        requestId: "permission-1",
        resolution: { behavior: "allow" },
      }),
    );
    await session.setModel?.("plugin-model");
    expect(await session.getRuntimeInfo()).toMatchObject({
      model: "plugin-model",
      modeId: "build",
    });

    unsubscribe();
    await session.close();
    registry.replace([]);
    await expect.poll(harness.closeCount).toBe(1);
    expect(harness.inputs.map((input) => input.type)).toContain("session.close");
  });

  test("carries a plugin's session and turn metrics into the agent stream", async () => {
    const turnMetrics = [
      { label: "Model", value: "plugin-model" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    const sessionMetrics = [{ label: "Cost", value: "$1.23" }];
    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.prompt") return false;
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "turn-1" },
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "turn-1",
          state: "started",
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "turn-1",
          state: "completed",
          metrics: turnMetrics,
        });
        emit({ type: "session.metrics", sessionId: input.sessionId, metrics: sessionMetrics });
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({ provider: harness.registration.id, cwd: "/tmp" });
    const events: AgentStreamEvent[] = [];
    const unsubscribe = session.subscribe((event) => events.push(event));
    try {
      await session.startTurn("hello", { clientMessageId: "client-message" });

      expect(eventsOfType(events, "turn_completed")).toEqual([
        {
          type: "turn_completed",
          provider: "plugin-direct",
          turnId: "turn-1",
          metrics: turnMetrics,
        },
      ]);
      expect(eventsOfType(events, "session_metrics_updated")).toEqual([
        { type: "session_metrics_updated", provider: "plugin-direct", metrics: sessionMetrics },
      ]);
      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) history.push(event);
      expect(eventsOfType(history, "turn_completed")).toContainEqual({
        type: "turn_completed",
        provider: "plugin-direct",
        turnId: "turn-1",
        metrics: turnMetrics,
      });
    } finally {
      unsubscribe();
      await session.close();
      registry.replace([]);
    }
  });

  test("delivers a supported steer to the active turn", async () => {
    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "prompt.steer"],
      handleInput: async (input, emit) => {
        if (input.type !== "session.prompt") return false;
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "steer", turnId: "turn-1" },
        });
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({ provider: harness.registration.id, cwd: "/tmp" });
    try {
      await expect(
        session.steerActiveTurn!("follow up", {
          expectedTurnId: "turn-1",
          clientMessageId: "steer-1",
          clearPendingPermissions: true,
        }),
      ).resolves.toEqual({ status: "accepted" });
      expect(harness.inputs.find((input) => input.type === "session.prompt")).toMatchObject({
        prompt: {
          delivery: "steer",
          clientMessageId: "steer-1",
          input: { type: "message", content: [{ type: "text", text: "follow up" }] },
          clearPendingPermissions: true,
        },
      });
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test("offers no steering when the provider did not negotiate prompt.steer", async () => {
    const harness = createProviderHarness({
      capabilities: [
        "prompt.message",
        "session.configure",
        "session.persistence",
        "session.subsession",
        "permission",
      ],
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      expect(session.steerActiveTurn).toBeUndefined();
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  const OUTPUT_SCHEMA = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  };

  test("runs a structured-output turn on a provider without prompt.output_schema, sending no schema", async () => {
    const harness = createProviderHarness({ capabilities: CAPABILITIES });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      await expect(
        session.startTurn("answer as JSON", { outputSchema: OUTPUT_SCHEMA }),
      ).resolves.toEqual({ turnId: "turn-1" });
      const prompt = harness.inputs.find((input) => input.type === "session.prompt");
      expect(prompt).toMatchObject({ prompt: { input: { type: "message" } } });
      expect(prompt).not.toMatchObject({ prompt: { outputSchema: expect.anything() } });
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test("hands the schema to a provider that negotiated prompt.output_schema", async () => {
    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "prompt.output_schema"],
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    try {
      await session.startTurn("answer as JSON", { outputSchema: OUTPUT_SCHEMA });
      expect(harness.inputs.find((input) => input.type === "session.prompt")).toMatchObject({
        prompt: { outputSchema: OUTPUT_SCHEMA },
      });
    } finally {
      await session.close();
      registry.replace([]);
    }
  });
});

describe("plugin conversation rewind", () => {
  async function openRevertableSession(reply: "request.completed" | "request.failed") {
    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "session.revert.conversation"],
      openChildren: (sessionId, emit) => {
        emit({
          type: "timeline.item",
          sessionId,
          item: { type: "user_message", id: "prompt-b", text: "B", revertToken: "before-b" },
        });
      },
      handleInput: async (input, emit) => {
        if (input.type !== "session.revert") return false;
        emit(
          reply === "request.completed"
            ? { type: "request.completed", requestId: input.requestId }
            : { type: "request.failed", requestId: input.requestId, error: { message: "Busy" } },
        );
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const session = await registry.clients()[harness.registration.id]!.createSession({
      provider: harness.registration.id,
      cwd: "/workspace",
    });
    return { harness, registry, session };
  }

  // Completing `session.revert` guarantees the plugin rewound to the supplied revert token.
  test("a completed revert reports an exact cut at the target", async () => {
    const { harness, registry, session } = await openRevertableSession("request.completed");
    try {
      await expect(session.revertConversation!({ messageId: "prompt-b" })).resolves.toEqual({
        kind: "at_target",
      });
      expect(harness.inputs.filter((input) => input.type === "session.revert")).toEqual([
        expect.objectContaining({ token: "before-b", scope: "conversation" }),
      ]);
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  // A failed request may still have removed messages.
  test("a failed revert leaves the outcome unknown", async () => {
    const { registry, session } = await openRevertableSession("request.failed");
    try {
      const rewind = session.revertConversation!({ messageId: "prompt-b" });
      await expect(rewind).rejects.toThrow("Busy");
      await expect(rewind).rejects.not.toBeInstanceOf(RewindNotAppliedError);
    } finally {
      await session.close();
      registry.replace([]);
    }
  });

  test("a message without a revert token is not sent to the plugin", async () => {
    const { harness, registry, session } = await openRevertableSession("request.completed");
    try {
      await expect(session.revertConversation!({ messageId: "unknown" })).rejects.toBeInstanceOf(
        RewindNotAppliedError,
      );
      expect(harness.inputs.filter((input) => input.type === "session.revert")).toEqual([]);
    } finally {
      await session.close();
      registry.replace([]);
    }
  });
});

type RequestKind = "session.open" | "catalog" | "session.configure" | "session.prompt";

async function requestFromClient(client: AgentClient, kind: RequestKind): Promise<unknown> {
  if (kind === "catalog") return client.fetchCatalog({ scope: "global" });
  const session = await client.createSession({ provider: client.provider, cwd: "/workspace" });
  if (kind === "session.open") return session;
  if (kind === "session.configure") return session.setMode("build");
  return session.startTurn("hello", { clientMessageId: "pending-message" });
}

async function withObservedProvider(
  options: ProviderHarnessOptions,
  run: (client: AgentClient, registry: PluginAgentClientRegistry) => Promise<void>,
): Promise<void> {
  const harness = createProviderHarness(options);
  const registry = new PluginAgentClientRegistry(createTestLogger());
  const unhandled: unknown[] = [];
  const observe = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", observe);
  registry.replace([harness.registration]);
  try {
    await run(registry.clients()[harness.registration.id]!, registry);
    await registry.shutdown();
    await nextTurn();
    expect(unhandled).toEqual([]);
  } finally {
    await registry.shutdown();
    process.off("unhandledRejection", observe);
  }
}

test("commits notices emitted during session open as the initial timeline with stable history timestamps", async () => {
  await withObservedProvider(
    {
      openChildren(sessionId, emit) {
        emit({
          type: "session.notice",
          sessionId,
          notice: {
            id: "startup",
            severity: "warning",
            title: "Full access",
            description: "Tools run without asking.",
          },
        });
        emit({
          type: "session.notice",
          sessionId,
          notice: { id: "dismissed", severity: "info", title: "Hidden", dismissed: true },
        });
      },
    },
    async (client) => {
      const session = await client.createSession({ provider: client.provider, cwd: "/workspace" });
      try {
        expect(session.initialTimeline).toEqual([
          {
            timestamp: expect.any(String),
            item: {
              type: "notification",
              level: "warning",
              message: "Full access\nTools run without asking.",
            },
          },
        ]);
        const history: AgentStreamEvent[] = [];
        for await (const event of session.streamHistory()) history.push(event);
        expect(
          history.filter(
            (event) => event.type === "timeline" && event.item.type === "notification",
          ),
        ).toEqual([
          { type: "timeline", provider: client.provider, ...session.initialTimeline![0] },
        ]);
      } finally {
        await session.close();
      }
    },
  );
});

describe("pending provider responses", () => {
  test.each<RequestKind>(["session.open", "catalog", "session.configure", "session.prompt"])(
    "preserves the send error for %s",
    async (kind) => {
      const failure = new Error("Provider send failed");
      await withObservedProvider(
        {
          async handleInput(input) {
            if (input.type === kind) throw failure;
            return false;
          },
        },
        async (client) => {
          await expect(requestFromClient(client, kind)).rejects.toBe(failure);
        },
      );
    },
  );

  test.each([
    [
      "catalog",
      expect.objectContaining({
        models: [expect.objectContaining({ id: "plugin-model", isDefault: true })],
        defaultModeId: "build",
      }),
    ],
    ["session.configure", undefined],
  ] as const)(
    "contains an early request.failed for %s and permits a successful retry",
    async (kind, result) => {
      let failed = false;
      await withObservedProvider(
        {
          async handleInput(input, emit) {
            if (input.type !== kind || !("requestId" in input) || failed) return false;
            failed = true;
            emit({
              type: "request.failed",
              requestId: input.requestId,
              error: { message: "Provider request failed", code: "busy", diagnostic: "retry" },
            });
            await nextTurn();
            return true;
          },
        },
        async (client) => {
          await expect(requestFromClient(client, kind)).rejects.toMatchObject({
            message: "Provider request failed",
            code: "busy",
            diagnostic: "retry",
          });
          await expect(requestFromClient(client, kind)).resolves.toEqual(result);
        },
      );
    },
  );

  test.each([
    ["session.open", "Provider session closed"],
    ["session.configure", "Provider session closed"],
    ["session.prompt", StaleProviderSessionError],
  ] as const)("contains session closure while accepting %s", async (kind, error) => {
    await withObservedProvider(
      {
        async handleInput(input, emit) {
          if (input.type !== kind || !("sessionId" in input)) return false;
          emit({
            type: "session.closed",
            sessionId: input.sessionId,
            error: { message: "Provider session closed" },
          });
          await nextTurn();
          return true;
        },
      },
      async (client) => {
        await expect(requestFromClient(client, kind)).rejects.toThrow(error);
      },
    );
  });

  test.each([
    ["session.open", "Provider connection closed"],
    ["catalog", "Provider closed"],
    ["session.configure", "Provider closed"],
    ["session.prompt", StaleProviderSessionError],
  ] as const)("contains connection shutdown while accepting %s", async (kind, error) => {
    let disconnect!: () => Promise<void>;
    await withObservedProvider(
      {
        async handleInput(input) {
          if (input.type !== kind) return false;
          await disconnect();
          await nextTurn();
          return true;
        },
      },
      async (client, registry) => {
        disconnect = () => registry.shutdown();
        await expect(requestFromClient(client, kind)).rejects.toThrow(error);
      },
    );
  });

  test.each([true, false])(
    "preserves cancellation with acceptance pending: %s",
    async (pending) => {
      const controller = new AbortController();
      const reason = new Error("Catalog refresh cancelled");
      await withObservedProvider(
        {
          async handleInput(input) {
            if (input.type !== "catalog") return false;
            if (pending) {
              controller.abort(reason);
              await nextTurn();
            } else {
              setImmediate(() => controller.abort(reason));
            }
            return true;
          },
        },
        async (client) => {
          await expect(
            client.fetchCatalog({ scope: "global" }, { signal: controller.signal }),
          ).rejects.toBe(reason);
        },
      );
    },
  );

  test.each([
    { offered: true, cancels: true },
    { offered: false, cancels: false },
  ])(
    "tells the provider to cancel an abandoned catalogue request: offered $offered",
    async ({ offered, cancels }) => {
      const controller = new AbortController();
      const inputs: ProviderInput[] = [];
      await withObservedProvider(
        {
          capabilities: offered ? [...CAPABILITIES, "request.cancel"] : CAPABILITIES,
          async handleInput(input) {
            inputs.push(input);
            if (input.type === "catalog") setImmediate(() => controller.abort(new Error("Late")));
            return input.type === "catalog" || input.type === "request.cancel";
          },
        },
        async (client) => {
          await expect(
            client.fetchCatalog({ scope: "global" }, { signal: controller.signal }),
          ).rejects.toThrow("Late");
          await nextTurn();
        },
      );
      const catalog = inputs.find((input) => input.type === "catalog");
      expect(inputs.filter((input) => input.type === "request.cancel")).toEqual(
        cancels && catalog && "requestId" in catalog
          ? [{ type: "request.cancel", requestId: catalog.requestId }]
          : [],
      );
    },
  );
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readIfPresent(file: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(file, "utf8").catch(() => "");
}

describe("timed-out plugin catalogue refresh", () => {
  test("stops the ACP probe stuck in session/new and keeps the provider's running agent", async () => {
    const logger = createTestLogger();
    const home = await mkdtemp(join(tmpdir(), "paseo-acp-refresh-timeout-"));
    const catalogCwd = join(home, "catalog");
    const storage = new AgentStorage(join(home, "agents"), logger);
    const script = join(home, "agent.cjs");
    const { mkdir, readFile, writeFile } = await import("node:fs/promises");
    await mkdir(catalogCwd);
    // The catalogue probe records its PID, never answers session/new, and ignores stdin EOF.
    await writeFile(
      script,
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const { createInterface } = require("node:readline");
      const catalogCwd = ${JSON.stringify(catalogCwd)};
      const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
      createInterface({ input: process.stdin }).on("line", (line) => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (msg.method === "session/new" && msg.params.cwd === catalogCwd) {
          setInterval(() => undefined, 1_000);
          fs.writeFileSync(path.join(catalogCwd, "probe.pid"), String(process.pid));
        } else if (msg.method === "session/new") {
          send({ id: msg.id, result: { sessionId: "live-1", configOptions: [] } });
        } else if (msg.method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "live-1", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "still here" },
          } } });
          send({ id: msg.id, result: { stopReason: "end_turn" } });
        } else if (msg.method === "session/close") {
          send({ id: msg.id, result: {} });
        }
      });
      `,
    );
    const registration = runAcpProvider({
      id: "hanging-catalog-acp",
      label: "Hanging Catalog ACP",
      command: [process.execPath, script],
    });
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([registration]);
    const manager = new AgentManager({ clients: plugins.clients(), registry: storage, logger });
    try {
      const agent = await manager.createAgent({ provider: registration.id, cwd: home }, undefined, {
        workspaceId: undefined,
      });
      const client = plugins.clients()[registration.id]!;

      const refresh = runProviderRefreshWithDeadline({
        label: registration.label,
        timeoutMs: 1_000,
        operation: (context) =>
          client.fetchCatalog({ scope: "workspace", cwd: catalogCwd }, context),
      });
      const pidFile = join(catalogCwd, "probe.pid");
      await expect.poll(() => readIfPresent(pidFile), { timeout: 5_000 }).not.toBe("");
      const pid = Number(await readFile(pidFile, "utf8"));
      await expect(refresh).rejects.toThrow(
        "Timed out refreshing Hanging Catalog ACP after 1000ms",
      );
      await expect.poll(() => isRunning(pid), { timeout: 3_000 }).toBe(false);

      const next = await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: agent.id,
        prompt: "are you still there?",
        logger,
      });
      expect(next.disposition).toBe("turn_started");
      if (next.disposition === "turn_started") await next.started;
      await expect
        .poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 })
        .toBe("idle");
    } finally {
      await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
      await plugins.shutdown();
      await storage.flush();
      await rm(home, { recursive: true, force: true });
    }
  });
});

/** A diagnostic context for a provider that does not report its installation. */
const NO_INSTALLATION = { inspectInstallation: async () => undefined };

describe("plugin provider launch and status", () => {
  test("resolves the executable against the provider's PATH override", async () => {
    const harness = createProviderHarness();
    const registration: ProviderRegistration = { ...harness.registration, command: ["node"] };
    const logger = createTestLogger();
    const registry = new PluginAgentClientRegistry(logger);
    registry.replace([registration]);
    try {
      const definition = registry.definitions()[registration.id]!;
      const client = definition.createClient(logger, { env: { PATH: "/paseo-nonexistent-bin" } });
      expect(await client.isAvailable()).toBe(false);
      const report = (await client.getDiagnostic!(NO_INSTALLATION)).diagnostic.split("\n");
      expect(report[0]).toBe("Plugin direct");
      expect(report).toContain("  Daemon PATH: /paseo-nonexistent-bin");
      expect(report.slice(-2)).toEqual([
        "  Resolved path: not found",
        "  Error: node not found on PATH",
      ]);
    } finally {
      await registry.shutdown();
    }
  });

  test("falls back to ~/.local/bin and %USERPROFILE%\\.local\\bin when PATH misses a default command", async () => {
    const originalPath = process.env.PATH;
    const originalHome = process.env.HOME;
    const originalUserProfile = process.env.USERPROFILE;
    const originalXdgBinHome = process.env.XDG_BIN_HOME;
    const logger = createTestLogger();
    const registry = new PluginAgentClientRegistry(logger);

    try {
      // Canonicalize mkdtemp so Windows 8.3 short temp paths (RUNNER~1) match realpath().
      const home = await realpath(await mkdtemp(join(tmpdir(), "paseo-plugin-local-bin-")));
      try {
        const emptyPathDir = join(home, "empty-path");
        const localBinDir = join(home, ".local", "bin");
        const commandName = "paseo-test-local-bin-cli";
        const binFile = join(
          localBinDir,
          process.platform === "win32" ? `${commandName}.cmd` : commandName,
        );
        await makeDir(emptyPathDir, { recursive: true });
        await makeDir(localBinDir, { recursive: true });
        await writeFsFile(
          binFile,
          process.platform === "win32" ? "@echo off\r\necho 1.0.0\r\n" : "#!/bin/sh\necho 1.0.0\n",
        );
        if (process.platform !== "win32") await chmod(binFile, 0o755);

        process.env.PATH = emptyPathDir;
        process.env.HOME = home;
        process.env.USERPROFILE = home;
        delete process.env.XDG_BIN_HOME;

        const harness = createProviderHarness();
        const registration: ProviderRegistration = {
          ...harness.registration,
          command: [commandName],
        };
        registry.replace([registration]);

        const definition = registry.definitions()[registration.id]!;
        const defaultClient = definition.createClient(logger);
        expect(await defaultClient.isAvailable()).toBe(true);
        const report = (await defaultClient.getDiagnostic!(NO_INSTALLATION)).diagnostic.split("\n");
        expect(report).toContain(`  Resolved path: ${await realpath(binFile)}`);

        // Empty XDG_BIN_HOME override ignores daemon XDG_BIN_HOME and uses provider HOME.
        const daemonXdgDir = join(home, "daemon-xdg-bin");
        const providerHome = join(home, "provider-home");
        const providerBinFile = join(providerHome, ".local", "bin", basename(binFile));
        await makeDir(daemonXdgDir, { recursive: true });
        await makeDir(join(providerHome, ".local", "bin"), { recursive: true });
        await writeFsFile(
          join(daemonXdgDir, basename(binFile)),
          process.platform === "win32"
            ? "@echo off\r\necho daemon\r\n"
            : "#!/bin/sh\necho daemon\n",
        );
        await writeFsFile(
          providerBinFile,
          process.platform === "win32"
            ? "@echo off\r\necho provider\r\n"
            : "#!/bin/sh\necho provider\n",
        );
        if (process.platform !== "win32") {
          await chmod(join(daemonXdgDir, basename(binFile)), 0o755);
          await chmod(providerBinFile, 0o755);
        }
        process.env.XDG_BIN_HOME = daemonXdgDir;
        const overriddenHomeClient = definition.createClient(logger, {
          env: {
            XDG_BIN_HOME: "",
            HOME: providerHome,
            USERPROFILE: providerHome,
          },
        });
        expect(await overriddenHomeClient.isAvailable()).toBe(true);
        const overriddenReport = (
          await overriddenHomeClient.getDiagnostic!(NO_INSTALLATION)
        ).diagnostic.split("\n");
        expect(overriddenReport).toContain(`  Resolved path: ${await realpath(providerBinFile)}`);

        // Explicit PATH override disables user-local bin fallback.
        const restrictedClient = definition.createClient(logger, { env: { PATH: emptyPathDir } });
        expect(await restrictedClient.isAvailable()).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    } finally {
      process.env.PATH = originalPath;
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = originalUserProfile;
      if (originalXdgBinHome === undefined) delete process.env.XDG_BIN_HOME;
      else process.env.XDG_BIN_HOME = originalXdgBinHome;
      await registry.shutdown();
    }
  });

  test("strips parent-session and daemon-control variables from session env overlays", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    try {
      const client = registry.clients()[harness.registration.id]!;
      await client.createSession(
        { provider: harness.registration.id, cwd: "/workspace" },
        {
          env: {
            SESSION_TOKEN: "session",
            PASEO_AGENT_ID: "agent",
            CLAUDECODE: "parent",
            PASEO_NODE_ENV: "development",
          },
        },
      );
      const input = harness.inputs.find((value) => value.type === "session.open");
      expect(input).toMatchObject({
        config: { env: { SESSION_TOKEN: "session", PASEO_AGENT_ID: "agent" } },
      });
      if (input?.type !== "session.open") throw new Error("Expected session.open");
      expect(input.config.env).not.toHaveProperty("CLAUDECODE");
      expect(input.config.env).not.toHaveProperty("PASEO_NODE_ENV");
    } finally {
      await registry.shutdown();
    }
  });

  test("exposes the session launch for usage discovery without per-agent identity vars", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([{ ...harness.registration, command: [process.execPath, "acp"] }]);
    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession(
        { provider: harness.registration.id, cwd: "/workspace" },
        {
          env: {
            HOME: "/session-home",
            PASEO_AGENT_ID: "agent-1",
            PASEO_AGENT_CWD: "/workspace",
            PASEO_WORKSPACE_ID: "ws-1",
          },
        },
      );
      const opened = harness.inputs.find((value) => value.type === "session.open");
      expect(opened).toMatchObject({
        config: {
          env: {
            HOME: "/session-home",
            PASEO_AGENT_ID: "agent-1",
            PASEO_AGENT_CWD: "/workspace",
            PASEO_WORKSPACE_ID: "ws-1",
          },
        },
      });
      const usageSession = session.usageSession?.();
      expect(usageSession).toMatchObject({
        provider: harness.registration.id,
        model: "plugin-model",
        env: { HOME: "/session-home" },
        launch: { command: process.execPath, args: ["acp"], env: { HOME: "/session-home" } },
        sessionKey: expect.any(String),
      });
      expect(usageSession?.env).not.toHaveProperty("PASEO_AGENT_ID");
      expect(usageSession?.env).not.toHaveProperty("PASEO_AGENT_CWD");
      expect(usageSession?.env).not.toHaveProperty("PASEO_WORKSPACE_ID");
      expect(usageSession?.launch?.env).not.toHaveProperty("PASEO_AGENT_ID");
      expect(usageSession?.launch?.env).not.toHaveProperty("PASEO_AGENT_CWD");
      expect(usageSession?.launch?.env).not.toHaveProperty("PASEO_WORKSPACE_ID");
      await session.close();
      expect(session.usageSession?.()).toBeNull();
    } finally {
      await registry.shutdown();
    }
  });

  test("resolves relative executable paths before sending launch data", async () => {
    const harness = createProviderHarness();
    const launches: Array<ProviderLaunch | undefined> = [];
    const registration: ProviderRegistration = {
      ...harness.registration,
      command: [relative(process.cwd(), process.execPath)],
      async connect(request) {
        launches.push(request.launch);
        return harness.registration.connect(request);
      },
    };
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([registration]);
    try {
      await registry.clients()[registration.id]!.fetchCatalog({ scope: "global" });
      expect(launches).toMatchObject([{ command: process.execPath }]);
    } finally {
      await registry.shutdown();
    }
  });

  test("the diagnostic reports the launch, the version and the provider's own rows", async () => {
    const harness = createProviderHarness();
    const registration: ProviderRegistration = {
      ...harness.registration,
      command: [process.execPath, "agent"],
      async status() {
        return { available: true, diagnostic: "Sign-in: work account\nPlan: Pro" };
      },
    };
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([registration]);
    try {
      const client = registry.clients()[registration.id]!;
      const { diagnostic } = await client.getDiagnostic!({
        inspectInstallation: async () => ({ status: "installed", version: "1.2.3" }),
      });
      // The daemon's PATH and shell rows depend on the host; the formatter's own tests cover them.
      const hostRows = /^ {2}Daemon (PATH|shell): /;
      expect(diagnostic.split("\n").filter((row) => !hostRows.test(row))).toEqual([
        "Plugin direct",
        "  Command source: default",
        `  Configured command: ${process.execPath} agent`,
        "  PATH matches: not checked",
        `  Resolved path: ${process.execPath}`,
        "  Version: 1.2.3",
        "  Sign-in: work account",
        "  Plan: Pro",
      ]);
    } finally {
      await registry.shutdown();
    }
  });

  test("a provider without a command reports only its own rows", async () => {
    const harness = createProviderHarness();
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    try {
      const client = registry.clients()[harness.registration.id]!;
      expect(await client.getDiagnostic!(NO_INSTALLATION)).toEqual({ diagnostic: "Plugin direct" });
    } finally {
      await registry.shutdown();
    }
  });

  test("a missing executable is unavailable with a diagnostic without connecting", async () => {
    const harness = createProviderHarness();
    const registration: ProviderRegistration = {
      ...harness.registration,
      command: ["paseo-nonexistent-provider-executable"],
    };
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([registration]);
    try {
      const client = registry.clients()[registration.id]!;
      expect(await client.isAvailable()).toBe(false);
      const report = (await client.getDiagnostic!(NO_INSTALLATION)).diagnostic.split("\n");
      expect(report).toContain("  Configured command: paseo-nonexistent-provider-executable");
      expect(report).toContain("  PATH matches: none");
      expect(report.slice(-2)).toEqual([
        "  Resolved path: not found",
        "  Error: paseo-nonexistent-provider-executable not found on PATH",
      ]);
      expect(harness.inputs).toEqual([]);
    } finally {
      await registry.shutdown();
    }
  });

  test.each([
    { mode: "default" as const },
    { mode: "append" as const, args: ["extra"] },
    { mode: "replace" as const, argv: [process.execPath, "replacement"] },
  ])(
    "resolves $mode launch and supplies identical data to status, catalogue identity, and connect",
    async (command) => {
      const harness = createProviderHarness();
      const launches: Array<ProviderLaunch | undefined> = [];
      const registration: ProviderRegistration = {
        ...harness.registration,
        command: [process.execPath, "default"],
        async status(request) {
          launches.push(request.launch);
          return { available: true };
        },
        async getCatalogCacheKey(options) {
          launches.push(options.launch);
          return "shared";
        },
        async connect(request) {
          launches.push(request.launch);
          return harness.registration.connect(request);
        },
      };
      const logger = createTestLogger();
      const registry = new PluginAgentClientRegistry(logger);
      registry.replace([registration]);
      try {
        const client = registry.definitions()[registration.id]!.createClient(logger, {
          command,
          env: { PLUGIN_SETTING: "custom", CLAUDECODE: "parent" },
        });
        expect(await client.isAvailable()).toBe(true);
        expect(await client.getCatalogCacheKey!({ scope: "global" })).toBe("shared");
        await client.fetchCatalog({ scope: "global" });
        let expectedArgs = ["default"];
        if (command.mode === "replace") expectedArgs = ["replacement"];
        if (command.mode === "append") expectedArgs = ["default", "extra"];
        expect(launches).toHaveLength(3);
        for (const launch of launches) {
          expect(launch).toMatchObject({
            command: process.execPath,
            args: expectedArgs,
            env: { PLUGIN_SETTING: "custom" },
          });
          expect(launch!.env).not.toHaveProperty("CLAUDECODE");
          expect(launch!.env).not.toHaveProperty("PASEO_NODE_ENV");
        }
        expect(launches[0]).toEqual(launches[1]);
        expect(launches[1]).toEqual(launches[2]);
      } finally {
        await registry.shutdown();
      }
    },
  );
});

test("config-required plugin membership is independent of enablement and other providers", async () => {
  const logger = createTestLogger();
  const plugins = new PluginAgentClientRegistry(logger);
  const harness = createProviderHarness();
  let connections = 0;
  let probes = 0;
  plugins.replace([
    {
      ...harness.registration,
      requiresConfiguration: true,
      async status() {
        probes++;
        return { available: true };
      },
      async connect(request) {
        connections++;
        return harness.registration.connect(request);
      },
    },
  ]);
  const build = (providerOverrides = {}) =>
    buildProviderRegistry(logger, {
      pluginProviders: plugins.definitions(),
      providerOverrides,
    });
  try {
    const before = build();
    expect(before["plugin-direct"]).toBeUndefined();
    expect({ probes, connections }).toEqual({ probes: 0, connections: 0 });
    const added = build({ "plugin-direct": {} });
    expect(added["plugin-direct"].enabled).toBe(true);
    const client = added["plugin-direct"].createClient(logger);
    expect(await client.isAvailable()).toBe(true);
    const catalog = await client.fetchCatalog({ scope: "global" });
    expect(catalog.models.map((model) => model.id)).toEqual(["plugin-model"]);
    expect({ probes, connections }).toEqual({ probes: 1, connections: 1 });
    const disabled = build({ "plugin-direct": { enabled: false } });
    expect(disabled["plugin-direct"].enabled).toBe(false);
    expect(Object.keys(build())).toEqual(Object.keys(before));
    for (const id of Object.keys(before)) {
      expect(added[id].enabled).toBe(before[id].enabled);
    }
  } finally {
    await plugins.shutdown();
  }
});

test.each([true, false, "error", "wrong-session", "missing"] as const)(
  "plugin runtime safety query: %s",
  async (answer) => {
    const harness = createProviderHarness({
      capabilities:
        answer === "missing" ? CAPABILITIES : [...CAPABILITIES, "session.can_stop_runtime"],
      handleInput: async (input, emit) => {
        if (input.type !== "session.can_stop_runtime") return false;
        if (answer === "error")
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: { message: "Probe failed" },
          });
        else
          emit({
            type: "session.can_stop_runtime",
            requestId: input.requestId,
            sessionId: answer === "wrong-session" ? "child-1" : input.sessionId,
            canStop: answer === true,
          });
        return true;
      },
    });
    const registry = new PluginAgentClientRegistry(createTestLogger());
    registry.replace([harness.registration]);
    const client = registry.clients()[harness.registration.id]!;
    const session = await client.createSession({ provider: harness.registration.id, cwd: "/tmp" });
    try {
      if (answer === "error" || answer === "wrong-session") {
        await expect(session.canStopRuntime!()).rejects.toThrow(
          answer === "error" ? "Probe failed" : "another session",
        );
      } else if (answer === "missing") expect(session.canStopRuntime).toBeUndefined();
      else expect(await session.canStopRuntime!()).toBe(answer === true);
      const requests = harness.inputs.filter((input) => input.type === "session.can_stop_runtime");
      expect(requests).toHaveLength(answer === "missing" ? 0 : 1);
      if (answer !== "missing")
        expect(requests[0]).toMatchObject({
          sessionId: harness.inputs.find((input) => input.type === "session.open")?.sessionId,
        });
    } finally {
      await session.close();
      await registry.shutdown();
    }
  },
);

test("plugin without a runtime safety capability uses baseline collection without a query", async () => {
  const home = await mkdtemp(join(tmpdir(), "plugin-baseline-cleanup-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(logger);
  registry.replace([harness.registration]);
  const manager = new AgentManager({ clients: registry.clients(), registry: storage, logger });
  const agent = await manager.createAgent(
    { provider: harness.registration.id, cwd: home },
    undefined,
    { workspaceId: undefined },
  );
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    logger,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    now: () => agent.updatedAt.getTime() + 60 * 60_000,
    schedule: () => () => {},
  });
  try {
    expect(agent.session?.canStopRuntime).toBeUndefined();
    expect((await cleanup.sweep()).collected).toHaveLength(1);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(harness.inputs.filter((input) => input.type === "session.can_stop_runtime")).toEqual([]);
  } finally {
    await cleanup.close();
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await registry.shutdown();
    await storage.flush();
    await rm(home, { recursive: true, force: true });
  }
});

test("plugin provider import launches with runtime MCP servers and returns only saved configuration", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const client = registry.clients()[harness.registration.id]!;
  const storedConfig = { provider: harness.registration.id, cwd: "/project" };
  const company = { type: "http", url: "https://tools.example.com/mcp" } as const;
  try {
    const imported = await client.importSession!(
      { providerHandleId: 'plugin:{"version":1,"data":{"token":"root"}}', cwd: "/project" },
      { config: { ...storedConfig, mcpServers: { company } }, storedConfig },
    );
    expect(harness.inputs).toContainEqual(
      expect.objectContaining({
        type: "session.open",
        config: expect.objectContaining({ mcpServers: { company } }),
      }),
    );
    expect(imported.config).toEqual(storedConfig);
    await imported.session.close();
  } finally {
    await registry.shutdown();
  }
});

test("plugin provider import keeps the stats the plugin reported with its history", async () => {
  const turnMetrics = [{ label: "Model", value: "plugin-model" }];
  const sessionMetrics = [{ label: "Cost", value: "$1.23" }];
  const harness = createProviderHarness({
    handleInput: async (input, emit) => {
      if (input.type !== "session.open" || input.history !== "replay") return false;
      emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities: CAPABILITIES,
        restoration: "core",
        persistence: input.persistence ?? { version: 1, data: { token: "root" } },
        cwd: input.config.cwd,
      });
      emit({
        type: "timeline.item",
        sessionId: input.sessionId,
        item: { type: "user_message", id: "user-1", text: "go" },
      });
      emit({
        type: "timeline.item",
        sessionId: input.sessionId,
        item: { type: "assistant_message", id: "answer-1", text: "Done" },
      });
      emit({
        type: "session.turn",
        sessionId: input.sessionId,
        turnId: "turn-1",
        state: "completed",
        metrics: turnMetrics,
      });
      emit({ type: "session.metrics", sessionId: input.sessionId, metrics: sessionMetrics });
      emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      return true;
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  const client = registry.clients()[harness.registration.id]!;
  const storedConfig = { provider: harness.registration.id, cwd: "/project" };
  try {
    const imported = await client.importSession!(
      { providerHandleId: 'plugin:{"version":1,"data":{"token":"root"}}', cwd: "/project" },
      { config: storedConfig, storedConfig },
    );
    expect(imported.sessionMetrics).toEqual(sessionMetrics);
    expect(imported.timeline.map((entry) => entry.turnMetrics ?? null)).toEqual([
      null,
      turnMetrics,
    ]);
    await imported.session.close();
  } finally {
    await registry.shutdown();
  }
});

test.each(["goose", "hermes", "mistral-vibe", "grok"])(
  "resumes a %s session saved by the generic ACP provider",
  async (provider) => {
    const logger = createTestLogger();
    const harness = createProviderHarness();
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([{ ...harness.registration, id: provider }]);
    const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
    const client = registry[provider].createClient(logger);

    try {
      const session = await client.resumeSession(
        {
          provider,
          sessionId: "native-session",
          nativeHandle: "native-session",
        },
        { provider, cwd: "/tmp" },
      );
      expect(harness.inputs.findLast((input) => input.type === "session.open")).toMatchObject({
        persistence: { version: 1, data: { sessionId: "native-session" } },
      });
      await session.close();
    } finally {
      await plugins.shutdown();
    }
  },
);

test("preserves a deferred ACP background job on steer and cancels it on explicit Stop through AgentManager", async () => {
  const logger = createTestLogger();
  const home = await mkdtemp(join(tmpdir(), "paseo-acp-deferred-daemon-"));
  const storage = new AgentStorage(join(home, "agents"), logger);
  let cancelCount = 0;
  let promptCount = 0;
  let currentMode = "default";
  let notifyAgent: ((message: AcpStreamMessage) => void) | null = null;
  let holdNextPrompt: ((release: () => void) => void) | null = null;
  const modeConfig = () => [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: currentMode,
      options: [
        { value: "default", name: "Default" },
        { value: "plan", name: "Plan" },
      ],
    },
  ];
  const registration = runAcpProvider({
    id: "deferred-acp-daemon",
    label: "Deferred ACP Daemon",
    acpOptions: {
      deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 1_000 },
    },
    connector() {
      let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
      const readable = new ReadableStream<AcpStreamMessage>({
        start(ctrl) {
          controller = ctrl;
        },
      });
      const send = (message: AcpStreamMessage) => controller.enqueue(message);
      notifyAgent = send;
      const writable = new WritableStream<AcpStreamMessage>({
        write(message) {
          if (!("method" in message)) return;
          if (message.method === "session/cancel") {
            cancelCount += 1;
            return;
          }
          if (!("id" in message)) return;
          if (message.method === "initialize") {
            send({
              jsonrpc: "2.0",
              id: message.id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (message.method === "session/new") {
            send({
              jsonrpc: "2.0",
              id: message.id,
              result: { sessionId: "acp-s1", configOptions: modeConfig() },
            });
            return;
          }
          if (message.method === "session/load") {
            send({ jsonrpc: "2.0", id: message.id, result: { configOptions: modeConfig() } });
            return;
          }
          if (message.method === "session/set_config_option") {
            const params = message.params as { value?: string } | undefined;
            if (typeof params?.value === "string") currentMode = params.value;
            send({ jsonrpc: "2.0", id: message.id, result: { configOptions: modeConfig() } });
            return;
          }
          if (message.method === "session/prompt") {
            promptCount += 1;
            if (promptCount === 1) {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-s1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "bg-job-1",
                    name: "run_command",
                    title: "Background job",
                    status: "in_progress",
                  },
                },
              });
            } else if (promptCount === 2) {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-s1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Steered reply" },
                  },
                },
              });
            } else {
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-s1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "bg-job-2",
                    name: "run_command",
                    title: "Cancelable job",
                    status: "in_progress",
                  },
                },
              });
            }
            if (holdNextPrompt) {
              const hook = holdNextPrompt;
              holdNextPrompt = null;
              hook(() =>
                send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "cancelled" } }),
              );
              return;
            }
            send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
            return;
          }
          if (message.method === "session/close") {
            send({ jsonrpc: "2.0", id: message.id, result: {} });
          }
        },
      });
      return { readable, writable };
    },
  });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const manager = new AgentManager({ clients: plugins.clients(), registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: registration.id, cwd: home }, undefined, {
      workspaceId: undefined,
    });
    const first = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "start background job",
      logger,
    });
    expect(first.disposition).toBe("turn_started");
    if (first.disposition === "turn_started") await first.started;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

    // Follow-up steer through AgentManager preserves the background job without session/cancel.
    const followUp = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "still working?",
      activeTurnBehavior: "steer",
      logger,
    });
    expect(followUp.disposition).toBe("steered");
    expect(cancelCount).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

    // Completing the job + reply + usage_update settles the turn cleanly.
    notifyAgent!({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "bg-job-1", status: "completed" },
      },
    });
    notifyAgent!({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background job finished." },
        },
      },
    });
    notifyAgent!({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: { sessionUpdate: "usage_update", used: 120, size: 1000 },
      },
    });
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 }).toBe("idle");
    expect(cancelCount).toBe(0);

    // Start a second deferred job, send two steers while steer 1 waits on ACP, and press Stop.
    let heldSteerResponse: (() => void) | null = null;
    const second = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "start cancelable job",
      logger,
    });
    if (second.disposition === "turn_started") await second.started;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

    // Hold the next steer prompt so Stop races with a queued second steer.
    holdNextPrompt = (release) => {
      heldSteerResponse = release;
    };
    const steerOne = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "held steer 1",
      activeTurnBehavior: "steer",
      logger,
    });
    expect(steerOne.disposition).toBe("steered");
    const steerTwo = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "queued steer 2",
      activeTurnBehavior: "steer",
      logger,
    });
    expect(steerTwo.disposition).toBe("steered");
    await expect.poll(() => heldSteerResponse).not.toBeNull();
    const promptsBeforeStop = promptCount;

    // Stop must send session/cancel immediately, retire the deferred session cleanly,
    // and never dispatch the queued steer 2 to ACP.
    await manager.cancelAgentRun(agent.id);
    expect(cancelCount).toBe(1);
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 }).toBe("idle");
    expect(promptCount).toBe(promptsBeforeStop);

    // Changing mode immediately after stopping a deferred turn must transparently reopen the session.
    await manager.applyAgentConfig(agent.id, { modeId: "plan" });
    expect(manager.getAgent(agent.id)?.currentModeId).toBe("plan");
    expect(currentMode).toBe("plan");
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await storage.flush();
    await rm(home, { recursive: true, force: true });
  }
});

test("reopens cleanly for mode changes and follow-up sends initiated while Stop is closing a slow ACP process", async () => {
  const logger = createTestLogger();
  const home = await mkdtemp(join(tmpdir(), "paseo-acp-slow-stop-"));
  const storage = new AgentStorage(join(home, "agents"), logger);
  const script = join(home, "slow-stop-agent.cjs");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(
    script,
    `
    const { createInterface } = require("node:readline");
    const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
    let mode = "default";
    const configOptions = () => [{
      id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
    }];
    process.on("SIGTERM", () => {
      setTimeout(() => process.exit(0), 250);
    });
    createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === "session/new") {
        send({ id: msg.id, result: { sessionId: "slow-s1", configOptions: configOptions() } });
      } else if (msg.method === "session/load") {
        send({ id: msg.id, result: { configOptions: configOptions() } });
      } else if (msg.method === "session/set_config_option") {
        if (msg.params && typeof msg.params.value === "string") mode = msg.params.value;
        send({ id: msg.id, result: { configOptions: configOptions() } });
      } else if (msg.method === "session/prompt") {
        const text = msg.params?.prompt?.[0]?.text ?? "";
        if (text.includes("start bg")) {
          send({ method: "session/update", params: { sessionId: "slow-s1", update: {
            sessionUpdate: "tool_call", toolCallId: "slow-bg-1", name: "run_command",
            title: "Slow bg job", status: "in_progress",
          } } });
        } else {
          send({ method: "session/update", params: { sessionId: "slow-s1", update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After stop reply" },
          } } });
        }
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (msg.method === "session/close") {
        send({ id: msg.id, result: {} });
      }
    });
    `,
  );
  const registration = runAcpProvider({
    id: "slow-stop-acp",
    label: "Slow Stop ACP",
    command: [process.execPath, script],
    acpOptions: {
      deferTurnOnRunningTools: { settleDelayMs: 25, quietLimitMs: 1_000 },
    },
  });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const manager = new AgentManager({ clients: plugins.clients(), registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: registration.id, cwd: home }, undefined, {
      workspaceId: undefined,
    });
    const first = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "start bg",
      logger,
    });
    if (first.disposition === "turn_started") await first.started;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

    // Start Stop (takes 250ms to terminate the child on SIGTERM) and trigger a mode change mid-shutdown.
    const stopPromise = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const modePromise = manager.applyAgentConfig(agent.id, { modeId: "plan" });
    await Promise.all([stopPromise, modePromise]);
    expect(manager.getAgent(agent.id)?.currentModeId).toBe("plan");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

    // A follow-up prompt immediately after Stop + mode change succeeds cleanly.
    const next = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "fresh prompt",
      logger,
    });
    expect(next.disposition).toBe("turn_started");
    if (next.disposition === "turn_started") await next.started;
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 }).toBe("idle");
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await storage.flush();
    await rm(home, { recursive: true, force: true });
  }
});

test("does not block mode changes after a plugin refuses Stop by ignoring session.interrupt", async () => {
  const logger = createTestLogger();
  let currentMode = "code";
  const harness = createProviderHarness({
    async handleInput(input, emit) {
      if (input.type === "session.open") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: ["prompt.message", "session.interrupt", "session.configure"],
          restoration: "core",
          title: input.config.title,
          cwd: input.config.cwd,
        });
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            mode: currentMode,
            modes: [
              { id: "code", label: "Code" },
              { id: "plan", label: "Plan" },
            ],
            models: [],
            thinkingOptions: [],
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      }
      if (input.type === "session.prompt") {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "hung-turn" },
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "hung-turn",
          state: "started",
        });
        return true;
      }
      if (input.type === "session.interrupt") {
        // Intentionally never acknowledge session.interrupt.
        return true;
      }
      if (input.type === "session.configure") {
        if (input.changes.mode) currentMode = input.changes.mode;
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            mode: currentMode,
            modes: [
              { id: "code", label: "Code" },
              { id: "plan", label: "Plan" },
            ],
            models: [],
            thinkingOptions: [],
          },
        });
        emit({ type: "request.completed", requestId: input.requestId });
        return true;
      }
      return false;
    },
  });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([harness.registration]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { "plugin-direct": registry["plugin-direct"].createClient(logger) },
    providerDefinitions: { "plugin-direct": registry["plugin-direct"] },
    rescueTimeouts: { interruptSessionMs: 50 },
  });
  try {
    const agent = await manager.createAgent(
      { provider: "plugin-direct", cwd: tmpdir() },
      undefined,
      { workspaceId: undefined },
    );
    const stream = manager.streamAgent(agent.id, "start");
    void stream.next();
    await expect
      .poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 2_000 })
      .toBe("running");

    const cancelResult = await manager.cancelAgentRun(agent.id);
    expect(cancelResult.status).toBe("refused");

    // Settings change must not hang behind the unacknowledged session.interrupt.
    await manager.applyAgentConfig(agent.id, { modeId: "plan" });
    expect(manager.getAgent(agent.id)?.currentModeId).toBe("plan");
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
  }
});

test("bounds settings wait when Stop is queued behind an unanswered steer", async () => {
  const logger = createTestLogger();
  let currentMode = "code";
  let releaseSteer: (() => void) | null = null;
  const harness = createProviderHarness({
    capabilities: ["prompt.message", "prompt.steer", "session.interrupt", "session.configure"],
    async handleInput(input, emit) {
      if (input.type === "session.open") {
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: [
            "prompt.message",
            "prompt.steer",
            "session.interrupt",
            "session.configure",
          ],
          restoration: "core",
          title: input.config.title,
          cwd: input.config.cwd,
        });
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            mode: currentMode,
            modes: [
              { id: "code", label: "Code" },
              { id: "plan", label: "Plan" },
            ],
            models: [],
            thinkingOptions: [],
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      }
      if (input.type === "session.prompt") {
        if (input.prompt.delivery === "steer") {
          releaseSteer = () =>
            emit({
              type: "session.prompt_result",
              sessionId: input.sessionId,
              clientMessageId: input.prompt.clientMessageId,
              result: { type: "steer", turnId: "steer-turn" },
            });
          return true;
        }
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId: "steer-turn" },
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "steer-turn",
          state: "started",
        });
        return true;
      }
      if (input.type === "session.interrupt") {
        return true;
      }
      if (input.type === "session.configure") {
        if (input.changes.mode) currentMode = input.changes.mode;
        emit({
          type: "session.config",
          sessionId: input.sessionId,
          config: {
            mode: currentMode,
            modes: [
              { id: "code", label: "Code" },
              { id: "plan", label: "Plan" },
            ],
            models: [],
            thinkingOptions: [],
          },
        });
        emit({ type: "request.completed", requestId: input.requestId });
        return true;
      }
      return false;
    },
  });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([harness.registration]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { "plugin-direct": registry["plugin-direct"].createClient(logger) },
    providerDefinitions: { "plugin-direct": registry["plugin-direct"] },
    rescueTimeouts: { interruptSessionMs: 50 },
  });
  try {
    const agent = await manager.createAgent(
      { provider: "plugin-direct", cwd: tmpdir() },
      undefined,
      { workspaceId: undefined },
    );
    const stream = manager.streamAgent(agent.id, "start");
    void stream.next();
    await expect
      .poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 2_000 })
      .toBe("running");

    // Start an unanswered steer, queue Stop behind it, then change mode.
    const steerPromise = manager.steerAgentRun(agent.id, "unanswered steer").catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const stopPromise = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Mode change must complete within the bounded interrupt timeout even while Stop is queued.
    await manager.applyAgentConfig(agent.id, { modeId: "plan" });
    expect(manager.getAgent(agent.id)?.currentModeId).toBe("plan");

    releaseSteer?.();
    await Promise.all([steerPromise, stopPromise]);
  } finally {
    releaseSteer?.();
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
  }
});

test("a declared launch wrap still needs session.launch_wrap on the live connection", async () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([{ ...harness.registration, launchWrap: true }]);
  expect(registry.definitions()[harness.registration.id]?.supportsLaunchWrap).toBe(true);
  const client = registry.clients()[harness.registration.id]!;
  expect(client.supportsLaunchWrap).toBe(true);

  await expect(client.requireLaunchWrap?.()).rejects.toMatchObject({
    code: "launch_wrap_unsupported",
  });
  await expect(
    client.createSession(
      { provider: harness.registration.id, cwd: tmpdir() },
      { wrap: ["/opt/sandbox/bin/run"] },
    ),
  ).rejects.toThrow("session.launch_wrap");
  expect(harness.inputs.some((input) => input.type === "session.open")).toBe(false);
  await registry.shutdown();
});

test("a provider that declares no launch wrap is not marked as supporting it", () => {
  const harness = createProviderHarness();
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([harness.registration]);
  expect(registry.definitions()[harness.registration.id]?.supportsLaunchWrap).toBe(false);
  expect(registry.clients()[harness.registration.id]!.supportsLaunchWrap).toBe(false);
});

test("a plugin session reopen sends the wrap the session opened with", async () => {
  const harness = createRewindProviderHarness({ extraCapabilities: ["session.launch_wrap"] });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([{ ...harness.registration, launchWrap: true }]);
  const client = registry.clients()[harness.registration.id]!;
  await expect(client.requireLaunchWrap?.()).resolves.toBeUndefined();
  const wrap: [string, ...string[]] = ["/opt/sandbox/bin/run", "--profile", "a b"];
  const session = await client.createSession(
    { provider: harness.registration.id, cwd: tmpdir() },
    { wrap },
  );
  await session.run("A");

  await session.revertConversation!({ messageId: "user-A" });

  const opens = harness.inputs.filter((input) => input.type === "session.open");
  expect(opens.length).toBeGreaterThanOrEqual(2);
  for (const open of opens) expect(open.config.wrap).toEqual(wrap);
  await session.close();
  await registry.shutdown();
});

describe("plugin provider tool policy", () => {
  const hubMcpServers = { hub: { type: "http" as const, url: "https://hub.test/mcp" } };
  const grants = { preapproved: [{ kind: "mcp" as const, server: "hub", tool: "reply" }] };

  async function createWithToolPolicy(
    capabilities: ProviderConnection["capabilities"],
    toolPolicy: ToolPolicy,
  ) {
    const logger = createTestLogger();
    const harness = createProviderHarness({ capabilities });
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([harness.registration]);
    const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
    const manager = new AgentManager({
      logger,
      clients: { "plugin-direct": registry["plugin-direct"].createClient(logger) },
      providerDefinitions: { "plugin-direct": registry["plugin-direct"] },
    });
    const created = manager
      .createAgent(
        { provider: "plugin-direct", cwd: tmpdir(), mcpServers: hubMcpServers, toolPolicy },
        undefined,
        { workspaceId: undefined },
      )
      .then(
        (agent) => ({ agent, error: null }),
        (error: unknown) => ({ agent: null, error }),
      );
    const result = await created;
    const opened = harness.inputs.filter((input) => input.type === "session.open");
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    return { ...result, opened };
  }

  test.each([
    ["exact grants", grants],
    ["an empty grant list", { preapproved: [] }],
  ])(
    "a plugin without permission.tool_policy opens without the %s hint",
    async (_label, toolPolicy) => {
      const result = await createWithToolPolicy(CAPABILITIES, toolPolicy);

      expect(result.error).toBeNull();
      expect(result.agent?.config.toolPolicy).toEqual(toolPolicy);
      expect(result.opened).toHaveLength(1);
      expect(result.opened[0]).not.toHaveProperty("config.toolPolicy");
    },
  );

  test("a plugin with permission.tool_policy is told the MCP grants only", async () => {
    const result = await createWithToolPolicy([...CAPABILITIES, "permission.tool_policy"], {
      preapproved: [...grants.preapproved, { kind: "tool", name: "Bash" }],
      unmatched: "deny",
    });

    expect(result.error).toBeNull();
    expect(result.opened).toHaveLength(1);
    expect(result.opened[0]).toHaveProperty("config.toolPolicy", grants);
  });
});

describe("plugin ACP hung-cancel retirement through AgentManager (#3256)", () => {
  async function writeHungAcpScript(
    dir: string,
    options: { pidLog: string; methodLog: string; loadSession: boolean },
  ): Promise<string> {
    const scriptPath = join(dir, "hung-acp.mjs");
    await writeFsFile(
      scriptPath,
      [
        `import { appendFileSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `const cfg = ${JSON.stringify(options)};`,
        `appendFileSync(cfg.pidLog, String(process.pid) + "\\n");`,
        `const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.trim()) return;`,
        `  const msg = JSON.parse(line);`,
        `  appendFileSync(cfg.methodLog, JSON.stringify({ pid: process.pid, method: msg.method }) + "\\n");`,
        `  if (msg.method === "initialize") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: cfg.loadSession ? { loadSession: true } : {} } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/new") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "plugin-acp-1" } });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/load") {`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: {} });`,
        `    return;`,
        `  }`,
        `  if (msg.method === "session/prompt") {`,
        `    const text = msg.params?.prompt?.[0]?.text ?? "";`,
        `    if (text.startsWith("hang")) return;`,
        `    write({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + text } } } });`,
        `    write({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });`,
        `  }`,
        `});`,
      ].join("\n"),
      "utf8",
    );
    return scriptPath;
  }

  test("retires a hung resumable plugin ACP child on Stop and transparently reloads on the next prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-acp-e2e-resumable-"));
    const logger = createTestLogger();
    const pidLog = join(dir, "pids.log");
    const methodLog = join(dir, "methods.jsonl");
    const scriptPath = await writeHungAcpScript(dir, { pidLog, methodLog, loadSession: true });
    const registration = runAcpProvider({
      id: "hung-resumable-plugin",
      label: "Hung Resumable Plugin",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 120, interruptKillGraceMs: 120 },
    });
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([registration]);
    const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
    const manager = new AgentManager({
      logger,
      clients: { "hung-resumable-plugin": registry["hung-resumable-plugin"].createClient(logger) },
      providerDefinitions: { "hung-resumable-plugin": registry["hung-resumable-plugin"] },
    });
    try {
      const agent = await manager.createAgent(
        { provider: "hung-resumable-plugin", cwd: dir },
        undefined,
        { workspaceId: undefined },
      );
      const pidsAfterOpen = (await readFsFile(pidLog, "utf8")).trim().split("\n").map(Number);
      const firstSessionPid = pidsAfterOpen.at(-1)!;

      const firstRun = await startAgentRun(manager, agent.id, "hang-forever", logger);
      if (firstRun.disposition === "turn_started") await firstRun.started;
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

      const cancelResult = await manager.cancelAgentRun(agent.id);
      expect(cancelResult).toEqual({ status: "settled" });
      expect(() => process.kill(firstSessionPid, 0)).toThrow();
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

      // Next prompt transparently spawns a fresh child and calls session/load.
      const nextRun = await startAgentRun(manager, agent.id, "after-stop", logger);
      if (nextRun.disposition === "turn_started") await nextRun.started;
      const done = await manager.waitForAgentEvent(agent.id);
      expect(done.status).toBe("idle");
      expect(done.lastMessage).toBe("reply:after-stop");

      const allPids = (await readFsFile(pidLog, "utf8")).trim().split("\n").map(Number);
      const reloadedPid = allPids.at(-1)!;
      expect(reloadedPid).not.toBe(firstSessionPid);
      const methods = (await readFsFile(methodLog, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { pid: number; method: string });
      expect(
        methods.some((entry) => entry.pid === reloadedPid && entry.method === "session/load"),
      ).toBe(true);
    } finally {
      await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
      await plugins.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("retires a hung non-resumable plugin ACP child on Stop and surfaces a clear error state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-acp-e2e-nonresumable-"));
    const logger = createTestLogger();
    const pidLog = join(dir, "pids.log");
    const methodLog = join(dir, "methods.jsonl");
    const scriptPath = await writeHungAcpScript(dir, { pidLog, methodLog, loadSession: false });
    const registration = runAcpProvider({
      id: "hung-nonresumable-plugin",
      label: "Hung Non-Resumable Plugin",
      command: [process.execPath, scriptPath],
      acpOptions: { interruptGraceMs: 120, interruptKillGraceMs: 120 },
    });
    const plugins = new PluginAgentClientRegistry(logger);
    plugins.replace([registration]);
    const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
    const manager = new AgentManager({
      logger,
      clients: {
        "hung-nonresumable-plugin": registry["hung-nonresumable-plugin"].createClient(logger),
      },
      providerDefinitions: { "hung-nonresumable-plugin": registry["hung-nonresumable-plugin"] },
    });
    try {
      const agent = await manager.createAgent(
        { provider: "hung-nonresumable-plugin", cwd: dir },
        undefined,
        { workspaceId: undefined },
      );
      const firstSessionPid = (await readFsFile(pidLog, "utf8"))
        .trim()
        .split("\n")
        .map(Number)
        .at(-1)!;

      const firstRun = await startAgentRun(manager, agent.id, "hang-forever", logger);
      if (firstRun.disposition === "turn_started") await firstRun.started;
      expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

      const cancelResult = await manager.cancelAgentRun(agent.id);
      expect(cancelResult).toEqual({ status: "settled" });
      expect(() => process.kill(firstSessionPid, 0)).toThrow();
      await expect
        .poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 2_000 })
        .toBe("error");
      expect(manager.getAgent(agent.id)?.lastError).toMatch(/does not support session resume/i);
    } finally {
      await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
      await plugins.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("providers receive original paths alongside image bytes on start and steer without changing timeline text", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-plugin-uploaded-img-")));
  const logger = createTestLogger();
  const uploadDir = join(dir, "uploads", "upload_img_1");
  await makeDir(uploadDir, { recursive: true });
  const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const imagePath = join(uploadDir, "screenshot.png");
  await writeFsFile(imagePath, rawBytes);

  const receivedPromptInputs: ProviderInput[] = [];
  let completeTurnOne!: () => void;
  const turnOneDone = new Promise<void>((resolve) => {
    completeTurnOne = resolve;
  });
  const harness = createProviderHarness({
    capabilities: [...CAPABILITIES, "prompt.image", "prompt.steer"],
    completeTurn: false,
    async handleInput(input, emit) {
      if (input.type !== "session.prompt") return false;
      receivedPromptInputs.push(input);
      if (input.prompt.delivery === "steer") {
        emit({
          type: "session.prompt_result",
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "steer", turnId: "turn-img-1" },
        });
        completeTurnOne();
        return true;
      }
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "turn", turnId: "turn-img-1" },
      });
      emit({
        type: "session.turn",
        sessionId: input.sessionId,
        turnId: "turn-img-1",
        state: "started",
      });
      void turnOneDone.then(() => {
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: { type: "assistant_message", id: "img-answer", text: "Saw screenshot" },
        });
        emit({
          type: "session.turn",
          sessionId: input.sessionId,
          turnId: "turn-img-1",
          state: "completed",
        });
        return undefined;
      });
      return true;
    },
  });

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([
    {
      ...harness.registration,
      id: "image-plugin",
      label: "Image Plugin",
    },
  ]);
  const manager = new AgentManager({
    logger,
    clients: plugins.clients(),
    providerDefinitions: plugins.definitions(),
  });

  try {
    const agent = await manager.createAgent({ provider: "image-plugin", cwd: dir }, undefined, {
      workspaceId: undefined,
    });

    const firstResolved = await resolveAgentPrompt({
      paseoHome: dir,
      text: "Inspect this screenshot",
      images: [{ data: rawBytes.toString("base64"), mimeType: "image/png" }],
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_img_1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          size: rawBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });
    const steerResolved = await resolveAgentPrompt({
      paseoHome: dir,
      text: "Check the top corner too",
      attachments: [
        {
          type: "uploaded_file",
          id: "upload_img_1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          size: rawBytes.byteLength,
          path: imagePath,
          role: "image",
        },
      ],
    });

    const runPromise = manager.runAgent(agent.id, firstResolved.prompt, {
      clientMessageId: "client-img-1",
      uploadedImages: firstResolved.uploadedImages,
    });

    await expect.poll(() => receivedPromptInputs.length, { timeout: 2_000 }).toBe(1);

    const steerResult = await manager.steerAgentRun(agent.id, steerResolved.prompt, {
      clientMessageId: "client-img-steer",
      uploadedImages: steerResolved.uploadedImages,
    });
    expect(steerResult.status).toBe("accepted");

    await runPromise;

    expect(receivedPromptInputs).toHaveLength(2);
    const inlinePath = firstResolved.uploadedImages[0].path;
    for (const promptInput of receivedPromptInputs) {
      expect(promptInput.type).toBe("session.prompt");
      if (promptInput.type !== "session.prompt") continue;
      expect(promptInput.prompt.input.type).toBe("message");
      if (promptInput.prompt.input.type !== "message") continue;
      const imageBlock = promptInput.prompt.input.content.find((block) => block.type === "image");
      expect(imageBlock).toEqual({
        type: "image",
        data: rawBytes.toString("base64"),
        mimeType: "image/png",
      });
      expect(Object.keys(imageBlock!)).toEqual(["type", "data", "mimeType"]);
      const steer = promptInput.prompt.delivery === "steer";
      const paths = steer ? `1. ${imagePath}` : `1. ${inlinePath}\n2. ${imagePath}`;
      expect(
        promptInput.prompt.input.content.filter((block) => block.type === "image"),
      ).toHaveLength(steer ? 1 : 2);
      expect(promptInput.prompt.input.content).toContainEqual({
        type: "text",
        text: `<paseo-image-paths>\nOriginal image paths (in order):\n${paths}\n</paseo-image-paths>`,
      });
      expect(JSON.stringify(promptInput)).not.toContain("uploadedImage");
    }

    const timeline = await readAllAgentTimelineItems(manager, agent.id);
    const firstUser = timeline.find(
      (item) => item.type === "user_message" && item.clientMessageId === "client-img-1",
    );
    const steeredUser = timeline.find(
      (item) => item.type === "user_message" && item.clientMessageId === "client-img-steer",
    );
    expect(firstUser).toMatchObject({
      type: "user_message",
      text: "Inspect this screenshot",
      images: [
        { path: inlinePath },
        {
          id: "upload_img_1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          size: rawBytes.byteLength,
          path: imagePath,
        },
      ],
    });
    expect(steeredUser).toMatchObject({
      type: "user_message",
      text: "Check the top corner too",
      images: [
        {
          id: "upload_img_1",
          fileName: "screenshot.png",
          mimeType: "image/png",
          size: rawBytes.byteLength,
          path: imagePath,
        },
      ],
    });
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("surfaces inline session.runtime_failed before session.prompt_result without retrying as stale", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-plugin-inline-failure-"));
  const logger = createTestLogger();
  let promptAttempts = 0;

  const harness = createProviderHarness({
    capabilities: CAPABILITIES,
    completeTurn: false,
    async handleInput(input, emit) {
      if (input.type !== "session.prompt") return false;
      promptAttempts += 1;
      emit({
        type: "session.runtime_failed",
        sessionId: input.sessionId,
        error: {
          message:
            "Provider stdout line exceeds 67108864 bytes. Start a new thread or reduce the provider response size.",
        },
      });
      emit({
        type: "session.closed",
        sessionId: input.sessionId,
      });
      return true;
    },
  });

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([
    {
      ...harness.registration,
      id: "inline-failure-plugin",
      label: "Inline Failure Plugin",
    },
  ]);
  const manager = new AgentManager({
    logger,
    clients: plugins.clients(),
    providerDefinitions: plugins.definitions(),
  });

  try {
    const agent = await manager.createAgent(
      { provider: "inline-failure-plugin", cwd: dir },
      undefined,
      { workspaceId: undefined },
    );

    await expect(manager.runAgent(agent.id, "trigger-inline-failure")).rejects.toThrow(
      /Start a new thread or reduce the provider response size/,
    );
    expect(promptAttempts).toBe(1);
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("propagates ACP createSessionObserver subsessions, nested timelines, replay, and close through AgentManager", async () => {
  const dir = await mkdtemp(join(tmpdir(), "paseo-acp-subsession-e2e-"));
  const logger = createTestLogger();
  const executable = join(dir, "acp-subsession.cjs");
  await writeFsFile(
    executable,
    `
const readline = require("node:readline");
const lines = readline.createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, agentCapabilities: { loadSession: true } },
    });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-root-1" } });
  } else if (message.method === "session/load") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: message.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "spawn-1",
          name: "spawn_child",
          title: "Spawn child",
          status: "completed",
          rawInput: { Role: "Researcher", Prompt: "Find docs" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { modes: null, configOptions: [] } });
  } else if (message.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-root-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "spawn-1",
          name: "spawn_child",
          title: "Spawn child",
          status: "in_progress",
          rawInput: { Role: "Researcher", Prompt: "Find docs" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-root-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "spawn-1", status: "completed" },
      },
    });
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/close") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`,
  );

  let closeObserverCalls = 0;
  const registration = runAcpProvider({
    id: "acp-subsession-e2e",
    label: "ACP Subsession E2E",
    command: [process.execPath, executable],
    transformers: [
      {
        createSessionObserver(context) {
          let emittedLive = false;
          const emitSubtree = (status: "running" | "completed") => {
            context.emit({
              type: "session.opened",
              sessionId: "child-1",
              parentSessionId: context.sessionId,
              toolCallId: "spawn-1",
              capabilities: ["session.subsession"],
              restoration: "parent",
              title: "Researcher",
              description: "Find docs",
              cwd: context.cwd,
            });
            context.emit({
              type: "session.turn",
              sessionId: "child-1",
              turnId: "child-1:turn:1",
              state: "started",
            });
            context.emit({
              type: "timeline.item",
              sessionId: "child-1",
              item: { type: "assistant_message", id: "c1-msg", text: "Checking nested worker" },
            });
            context.emit({
              type: "session.opened",
              sessionId: "grandchild-1",
              parentSessionId: "child-1",
              toolCallId: "child-spawn-1",
              capabilities: [],
              restoration: "parent",
              title: "Deep Worker",
              description: "Read detail",
              cwd: context.cwd,
            });
            context.emit({
              type: "session.turn",
              sessionId: "grandchild-1",
              turnId: "grandchild-1:turn:1",
              state: "started",
            });
            context.emit({
              type: "timeline.item",
              sessionId: "grandchild-1",
              item: { type: "assistant_message", id: "gc1-msg", text: "Grandchild result" },
            });
            if (status === "completed") {
              context.emit({
                type: "session.turn",
                sessionId: "grandchild-1",
                turnId: "grandchild-1:turn:1",
                state: "completed",
              });
              context.emit({
                type: "session.turn",
                sessionId: "child-1",
                turnId: "child-1:turn:1",
                state: "completed",
              });
            }
          };
          return {
            onToolCall(toolCall) {
              if (
                context.history === "skip" &&
                toolCall.id === "spawn-1" &&
                toolCall.status === "completed" &&
                !emittedLive
              ) {
                emittedLive = true;
                emitSubtree("running");
              }
            },
            onReady() {
              if (context.history === "replay") emitSubtree("completed");
            },
            onClose() {
              closeObserverCalls += 1;
              context.emit({
                type: "session.turn",
                sessionId: "grandchild-1",
                turnId: "grandchild-1:turn:1",
                state: "canceled",
              });
              context.emit({ type: "session.closed", sessionId: "grandchild-1" });
              context.emit({
                type: "session.turn",
                sessionId: "child-1",
                turnId: "child-1:turn:1",
                state: "canceled",
              });
              context.emit({ type: "session.closed", sessionId: "child-1" });
            },
          };
        },
      },
    ],
  });

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { [registration.id]: registry[registration.id].createClient(logger) },
    providerDefinitions: { [registration.id]: registry[registration.id] },
  });

  try {
    const liveAgent = await manager.createAgent(
      { provider: registration.id, cwd: dir },
      undefined,
      { workspaceId: undefined },
    );
    await manager.runAgent(liveAgent.id, "Run subagent");
    await expect.poll(() => manager.listProviderSubagents(liveAgent.id)).toHaveLength(2);

    expect(await manager.listProviderSubagents(liveAgent.id)).toMatchObject([
      {
        id: "child-1",
        parentSubagentId: null,
        toolCallId: "spawn-1",
        title: "Researcher",
        description: "Find docs",
        status: "running",
      },
      {
        id: "grandchild-1",
        parentSubagentId: "child-1",
        toolCallId: "child-spawn-1",
        title: "Deep Worker",
        description: "Read detail",
        status: "running",
      },
    ]);

    const childTimeline = await manager.fetchProviderSubagentTimeline(liveAgent.id, "child-1");
    expect(childTimeline.rows.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "Checking nested worker" }),
    );
    const grandchildTimeline = await manager.fetchProviderSubagentTimeline(
      liveAgent.id,
      "grandchild-1",
    );
    expect(grandchildTimeline.rows.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "Grandchild result" }),
    );

    const persistence = liveAgent.persistence!;
    await manager.closeAgent(liveAgent.id);
    expect(closeObserverCalls).toBe(1);

    const imported = await manager.importProviderSession({
      provider: registration.id,
      cwd: dir,
      providerHandleId: persistence.sessionId,
      workspaceId: liveAgent.workspaceId ?? "",
      assertWorkspaceActive: async () => {},
    });
    expect(await manager.listProviderSubagents(imported.id)).toMatchObject([
      { id: "child-1", parentSubagentId: null, status: "completed" },
      { id: "grandchild-1", parentSubagentId: "child-1", status: "completed" },
    ]);
    const replayedTimeline = await manager.fetchProviderSubagentTimeline(
      imported.id,
      "grandchild-1",
    );
    expect(replayedTimeline.rows.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "Grandchild result" }),
    );
  } finally {
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("extending a plugin provider launches the plugin command with the override env", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "paseo-plugin-extends-")));
  const logger = createTestLogger();
  const recordedLaunches: Array<ProviderLaunch | undefined> = [];
  const baseHarness = createProviderHarness();
  const executablePath = join(dir, "plugin-agent-bin");
  await writeFsFile(executablePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([
    {
      ...baseHarness.registration,
      id: "acme-plugin",
      label: "Acme Plugin",
      command: [executablePath, "--plugin-flag"],
      async connect(context) {
        recordedLaunches.push(context.launch);
        return await baseHarness.registration.connect(context);
      },
    },
  ]);

  try {
    const registry = buildProviderRegistry(logger, {
      pluginProviders: plugins.definitions(),
      providerOverrides: {
        "acme-work": {
          extends: "acme-plugin",
          label: "Acme Work",
          env: { ACME_ACCOUNT: "work" },
        },
      },
    });

    const client = registry["acme-work"].createClient(logger);
    const session = await client.createSession({ provider: "acme-work", cwd: dir });
    expect(session.provider).toBe("acme-work");
    expect(recordedLaunches).toHaveLength(1);
    expect(recordedLaunches[0]).toMatchObject({
      command: await realpath(executablePath),
      args: ["--plugin-flag"],
      env: expect.objectContaining({ ACME_ACCOUNT: "work" }),
    });
    await session.close();
  } finally {
    await plugins.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deferred ACP (AGY-shaped) mid-turn send: non-deferred replaces with prompt before turn_started, deferred steers T1, and expired deferred starts T2", async () => {
  const home = await mkdtemp(join(tmpdir(), "paseo-agy-midturn-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(join(home, "agents"), logger);
  let notifyAgent: ((message: AcpStreamMessage) => void) | null = null;
  let promptCount = 0;
  let cancelCount = 0;
  let releaseActivePrompt: ((stopReason: "cancelled" | "end_turn") => void) | null = null;
  const registration = runAcpProvider({
    id: "agy-deferred-acp",
    label: "AGY Deferred ACP",
    acpOptions: {
      deferTurnOnRunningTools: { settleDelayMs: 30, quietLimitMs: 1_000 },
    },
    connector() {
      let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
      const readable = new ReadableStream<AcpStreamMessage>({
        start(ctrl) {
          controller = ctrl;
        },
      });
      const send = (message: AcpStreamMessage) => controller.enqueue(message);
      notifyAgent = send;
      const writable = new WritableStream<AcpStreamMessage>({
        write(message) {
          if (!("method" in message)) return;
          if (message.method === "session/cancel") {
            cancelCount += 1;
            const release = releaseActivePrompt;
            releaseActivePrompt = null;
            release?.("cancelled");
            return;
          }
          if (!("id" in message)) return;
          if (message.method === "initialize") {
            send({
              jsonrpc: "2.0",
              id: message.id,
              result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
            });
            return;
          }
          if (message.method === "session/new") {
            send({ jsonrpc: "2.0", id: message.id, result: { sessionId: "acp-agy-1" } });
            return;
          }
          if (message.method === "session/prompt") {
            promptCount += 1;
            if (promptCount === 1) {
              // Active non-deferred turn: stays open until cancelled.
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-agy-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Working on Turn 1" },
                  },
                },
              });
              releaseActivePrompt = (stopReason) => {
                send({ jsonrpc: "2.0", id: message.id, result: { stopReason } });
              };
              return;
            }
            if (promptCount === 2) {
              // Replacement T2 enters deferred state with an in-progress background tool.
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-agy-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Turn 2 reply" },
                  },
                },
              });
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-agy-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "bg-deferred-1",
                    name: "run_command",
                    title: "Deferred job",
                    status: "in_progress",
                  },
                },
              });
              send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
              // Emit a post-end_turn update on the same FIFO stream so the test observes
              // deferred state deterministically without a fixed sleep.
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-agy-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Waiting on deferred job" },
                  },
                },
              });
              return;
            }
            if (promptCount === 3) {
              // Steer admitted while deferred on bg-deferred-1.
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-agy-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Deferred steer reply" },
                  },
                },
              });
              send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
              return;
            }
            // Prompt 4 after deferred turn expires -> fresh turn T3.
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-agy-1",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Post-expiry reply" },
                },
              },
            });
            send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
            return;
          }
          if (message.method === "session/close") {
            send({ jsonrpc: "2.0", id: message.id, result: {} });
          }
        },
      });
      return { readable, writable };
    },
  });

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const manager = new AgentManager({ clients: plugins.clients(), registry: storage, logger });
  const observed: Array<{ label: string; turnId?: string }> = [];
  const unsubscribe = manager.subscribe((event) => {
    if (event.type !== "agent_stream") return;
    if (event.event.type === "turn_started") {
      observed.push({ label: "turn_started", turnId: event.event.turnId });
    } else if (event.event.type === "turn_canceled") {
      observed.push({ label: "turn_canceled", turnId: event.event.turnId });
    } else if (event.event.type === "turn_completed") {
      observed.push({ label: "turn_completed", turnId: event.event.turnId });
    } else if (event.event.type === "timeline" && event.event.item.type === "user_message") {
      observed.push({
        label: `user:${event.event.item.clientMessageId}`,
        turnId: event.event.turnId,
      });
    } else if (event.event.type === "timeline" && event.event.item.type === "assistant_message") {
      observed.push({
        label: `assistant:${event.event.item.text}`,
        turnId: event.event.turnId,
      });
    }
  });

  try {
    const agent = await manager.createAgent({ provider: registration.id, cwd: home }, undefined, {
      workspaceId: undefined,
    });

    // 1. Active non-deferred AGY turn -> mid-turn steer rejects & replaces T1 -> T2.
    const first = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Start active task",
      runOptions: { clientMessageId: "agy-u1" },
      logger,
    });
    expect(first.disposition).toBe("turn_started");
    if (first.disposition === "turn_started") await first.started;
    await expect
      .poll(() => observed.some((entry) => entry.label === "assistant:Working on Turn 1"))
      .toBe(true);

    const replaceSend = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Replace active turn",
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "agy-u2" },
      logger,
    });
    expect(replaceSend.disposition).toBe("turn_started");
    if (replaceSend.disposition === "turn_started") await replaceSend.started;
    expect(cancelCount).toBe(1);
    await expect
      .poll(() => observed.some((entry) => entry.label === "assistant:Turn 2 reply"))
      .toBe(true);

    const u2Idx = observed.findIndex((entry) => entry.label === "user:agy-u2");
    const t2TurnId = observed[u2Idx]?.turnId;
    const t2StartIdx = observed.findIndex(
      (entry) => entry.label === "turn_started" && entry.turnId === t2TurnId,
    );
    const t2ReplyIdx = observed.findIndex((entry) => entry.label === "assistant:Turn 2 reply");
    expect(t2TurnId).toBeDefined();
    expect(t2TurnId).not.toBe(observed.find((entry) => entry.label === "user:agy-u1")?.turnId);
    expect(u2Idx).toBeGreaterThanOrEqual(0);
    expect(t2StartIdx).toBeGreaterThan(u2Idx);
    expect(t2ReplyIdx).toBeGreaterThan(t2StartIdx);

    // 2. Wait for the post-end_turn update proving T2 is deferred on bg-deferred-1, then steer.
    await expect
      .poll(() => observed.some((entry) => entry.label === "assistant:Waiting on deferred job"))
      .toBe(true);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");

    const deferredSteer = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "Steer deferred turn",
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "agy-u3" },
      logger,
    });
    expect(deferredSteer.disposition).toBe("steered");
    expect(cancelCount).toBe(1);
    await expect
      .poll(() => observed.some((entry) => entry.label === "assistant:Deferred steer reply"))
      .toBe(true);
    expect(observed.find((entry) => entry.label === "user:agy-u3")?.turnId).toBe(t2TurnId);

    // 3. Deferred tool completes and settleDelayMs expires -> T2 completes -> next prompt starts T3.
    notifyAgent!({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-agy-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-deferred-1",
          status: "completed",
        },
      },
    });
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 }).toBe("idle");

    const afterExpiry = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "After deferred expiry",
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "agy-u4" },
      logger,
    });
    expect(afterExpiry.disposition).toBe("turn_started");
    if (afterExpiry.disposition === "turn_started") await afterExpiry.started;
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle, { timeout: 3_000 }).toBe("idle");

    const u4Idx = observed.findIndex((entry) => entry.label === "user:agy-u4");
    const t3TurnId = observed[u4Idx]?.turnId;
    const t3StartIdx = observed.findIndex(
      (entry) => entry.label === "turn_started" && entry.turnId === t3TurnId,
    );
    const t3ReplyIdx = observed.findIndex((entry) => entry.label === "assistant:Post-expiry reply");
    expect(t3TurnId).toBeDefined();
    expect(t3TurnId).not.toBe(t2TurnId);
    expect(t3StartIdx).toBeGreaterThan(u4Idx);
    expect(t3ReplyIdx).toBeGreaterThan(t3StartIdx);
  } finally {
    unsubscribe();
    await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
    await plugins.shutdown();
    await storage.flush();
    await rm(home, { recursive: true, force: true });
  }
});

test("lazily connects command-backed plugin providers for session listing", async () => {
  const logger = createTestLogger();
  const cwd = tmpdir();
  let listableStatusCalls = 0;
  let listableConnects = 0;
  let missingConnects = 0;
  let noListConnects = 0;
  let gatedAvailable = false;
  let gatedConnects = 0;

  const listableHarness = createProviderHarness({
    capabilities: ["prompt.message", "session.list"],
    handleInput: async (input, emit) => {
      if (input.type !== "sessions") return false;
      emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: [
          {
            persistence: { version: 1, data: { sessionId: "native-lazy-1" } },
            cwd,
            title: "Lazy listed session",
            updatedAt: "2026-04-01T00:00:00.000Z",
          },
        ],
      });
      return true;
    },
  });
  const noListHarness = createProviderHarness({
    capabilities: ["prompt.message"],
  });
  const gatedHarness = createProviderHarness({
    capabilities: ["prompt.message", "session.list"],
    handleInput: async (input, emit) => {
      if (input.type !== "sessions") return false;
      emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: [
          {
            persistence: { version: 1, data: { sessionId: "native-gated-1" } },
            cwd,
            title: "Gated session",
            updatedAt: "2026-04-02T00:00:00.000Z",
          },
        ],
      });
      return true;
    },
  });

  const listableRegistration: ProviderRegistration = {
    ...listableHarness.registration,
    id: "lazy-listable",
    label: "Lazy Listable",
    command: [process.execPath, "-e", ""],
    async status() {
      listableStatusCalls += 1;
      await nextTurn();
      return { available: true };
    },
    async connect(request) {
      listableConnects += 1;
      return listableHarness.registration.connect(request);
    },
  };
  const missingRegistration: ProviderRegistration = {
    id: "lazy-missing",
    label: "Lazy Missing",
    command: [join(cwd, `paseo-missing-binary-${process.pid}`)],
    async connect() {
      missingConnects += 1;
      throw new Error("should not connect when executable is missing");
    },
  };
  const noListRegistration: ProviderRegistration = {
    ...noListHarness.registration,
    id: "lazy-no-list",
    label: "Lazy No List",
    command: [process.execPath, "-e", ""],
    async connect(request) {
      noListConnects += 1;
      return noListHarness.registration.connect(request);
    },
  };
  const gatedRegistration: ProviderRegistration = {
    ...gatedHarness.registration,
    id: "lazy-gated",
    label: "Lazy Gated",
    command: [process.execPath, "-e", ""],
    async status() {
      return gatedAvailable
        ? { available: true }
        : { available: false, diagnostic: "Sign in first" };
    },
    async connect(request) {
      gatedConnects += 1;
      return gatedHarness.registration.connect(request);
    },
  };

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([
    listableRegistration,
    missingRegistration,
    noListRegistration,
    gatedRegistration,
  ]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const clients = {
    "lazy-listable": registry["lazy-listable"].createClient(logger),
    "lazy-missing": registry["lazy-missing"].createClient(logger),
    "lazy-no-list": registry["lazy-no-list"].createClient(logger),
    "lazy-gated": registry["lazy-gated"].createClient(logger),
  };
  const manager = new AgentManager({
    logger,
    clients,
    providerDefinitions: {
      "lazy-listable": registry["lazy-listable"],
      "lazy-missing": registry["lazy-missing"],
      "lazy-no-list": registry["lazy-no-list"],
      "lazy-gated": registry["lazy-gated"],
    },
  });

  try {
    expect(listableConnects).toBe(0);
    expect(noListConnects).toBe(0);

    // Concurrent cold listings share one availability probe and connection attempt.
    const [listing, concurrentListing] = await Promise.all([
      manager.listImportableSessions({ limit: 20 }),
      manager.listImportableSessions({ limit: 20 }),
    ]);
    for (const result of [listing, concurrentListing]) {
      expect(result.providerErrors).toEqual([]);
      expect(result.sessions).toEqual([
        expect.objectContaining({
          provider: "lazy-listable",
          cwd,
          title: "Lazy listed session",
        }),
      ]);
    }
    expect(listableStatusCalls).toBe(1);
    expect(listableConnects).toBe(1);
    expect(missingConnects).toBe(0);
    expect(noListConnects).toBe(1);
    expect(gatedConnects).toBe(0);
    expect(clients["lazy-listable"].capabilities.supportsSessionListing).toBe(true);
    expect(clients["lazy-no-list"].capabilities.supportsSessionListing).toBe(false);

    // Once an unavailable provider becomes available, cold listing connects and returns its rows.
    gatedAvailable = true;
    const afterSignIn = await manager.listImportableSessions({ limit: 20 });
    expect(afterSignIn.providerErrors).toEqual([]);
    expect(afterSignIn.sessions).toEqual([
      expect.objectContaining({
        provider: "lazy-gated",
        cwd,
        title: "Gated session",
      }),
      expect.objectContaining({
        provider: "lazy-listable",
        cwd,
        title: "Lazy listed session",
      }),
    ]);
    expect(listableConnects).toBe(1);
    expect(noListConnects).toBe(1);
    expect(gatedConnects).toBe(1);
    expect(noListHarness.inputs).toEqual([]);
  } finally {
    await plugins.shutdown();
  }

  expect(clients["lazy-listable"].capabilities.supportsSessionListing).toBe(false);
  await expect(clients["lazy-missing"].listImportableSessions?.()).rejects.toThrow(
    "Provider runtime is closed",
  );
});

test("coalesces cold listings during a concurrent launch-wrap connection", async () => {
  const statusStarted = Promise.withResolvers<void>();
  const finishStatus = Promise.withResolvers<ProviderStatus>();
  const connectionStarted = Promise.withResolvers<void>();
  const finishConnection = Promise.withResolvers<void>();
  const unavailable: ProviderStatus = { available: false, diagnostic: "Sign in first" };
  const harness = createProviderHarness({
    capabilities: ["prompt.message", "session.list", "session.launch_wrap"],
    async handleInput(input) {
      throw new Error(`Unexpected provider input: ${input.type}`);
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([
    {
      ...harness.registration,
      command: [process.execPath],
      launchWrap: true,
      status() {
        statusStarted.resolve();
        return finishStatus.promise;
      },
      async connect(request) {
        connectionStarted.resolve();
        await finishConnection.promise;
        return harness.registration.connect(request);
      },
    },
  ]);
  const client = registry.clients()[harness.registration.id]!;
  try {
    const first = client.listImportableSessions!();
    await statusStarted.promise;
    const wrap = client.requireLaunchWrap!();
    await connectionStarted.promise;
    const second = client.listImportableSessions!();

    finishStatus.resolve(unavailable);
    finishConnection.resolve();
    await Promise.all([
      expect(Promise.all([first, second])).resolves.toEqual([[], []]),
      expect(wrap).resolves.toBeUndefined(),
    ]);
    expect(harness.inputs).toEqual([]);
  } finally {
    finishStatus.resolve(unavailable);
    finishConnection.resolve();
    await registry.shutdown();
  }
});

test("listing started after launch-wrap connects still waits for the pending status check", async () => {
  const statusStarted = Promise.withResolvers<void>();
  const finishStatus = Promise.withResolvers<ProviderStatus>();
  const unavailable: ProviderStatus = { available: false, diagnostic: "Sign in first" };
  const harness = createProviderHarness({
    capabilities: ["prompt.message", "session.list", "session.launch_wrap"],
    async handleInput(input) {
      throw new Error(`Unexpected provider input: ${input.type}`);
    },
  });
  const registry = new PluginAgentClientRegistry(createTestLogger());
  registry.replace([
    {
      ...harness.registration,
      command: [process.execPath],
      launchWrap: true,
      status() {
        statusStarted.resolve();
        return finishStatus.promise;
      },
    },
  ]);
  const client = registry.clients()[harness.registration.id]!;
  try {
    const first = client.listImportableSessions!();
    await statusStarted.promise;
    await client.requireLaunchWrap!();
    const second = client.listImportableSessions!();

    finishStatus.resolve(unavailable);
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);
    expect(harness.inputs).toEqual([]);
  } finally {
    finishStatus.resolve(unavailable);
    await registry.shutdown();
  }
});

test("cold listing surfaces status() failures and does not block shutdown", async () => {
  const logger = createTestLogger();
  const statusStarted = Promise.withResolvers<void>();
  let resolveHangingStatus: ((value: { available: true }) => void) | undefined;
  let hangingConnects = 0;

  const failingRegistration: ProviderRegistration = {
    id: "lazy-status-error",
    label: "Lazy Status Error",
    command: [process.execPath, "-e", ""],
    async status() {
      throw new Error("Plugin RPC timed out");
    },
    async connect() {
      throw new Error("should not connect after status() failure");
    },
  };
  const hangingRegistration: ProviderRegistration = {
    id: "lazy-status-hang",
    label: "Lazy Status Hang",
    command: [process.execPath, "-e", ""],
    status() {
      return new Promise((resolve) => {
        resolveHangingStatus = resolve;
        statusStarted.resolve();
      });
    },
    async connect() {
      hangingConnects += 1;
      throw new Error("should not connect after shutdown");
    },
  };

  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([failingRegistration, hangingRegistration]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const clients = {
    "lazy-status-error": registry["lazy-status-error"].createClient(logger),
    "lazy-status-hang": registry["lazy-status-hang"].createClient(logger),
  };
  const manager = new AgentManager({
    logger,
    clients,
    providerDefinitions: {
      "lazy-status-error": registry["lazy-status-error"],
      "lazy-status-hang": registry["lazy-status-hang"],
    },
  });

  const errorListing = await manager.listImportableSessions({
    limit: 20,
    providerFilter: new Set(["lazy-status-error"]),
  });
  expect(errorListing.sessions).toEqual([]);
  expect(errorListing.providerErrors).toEqual([
    {
      provider: "lazy-status-error",
      message: "Plugin RPC timed out",
    },
  ]);

  const hangingListing = clients["lazy-status-hang"].listImportableSessions?.();
  await statusStarted.promise;

  // Shutdown must complete without waiting on an in-flight cold status() probe.
  await plugins.shutdown();
  resolveHangingStatus?.({ available: true });
  await expect(hangingListing).rejects.toThrow("Provider runtime is closed");
  expect(hangingConnects).toBe(0);
});

test("keeps non-root plugin ACP permission alive across parent turn end and cancel through AgentManager", async () => {
  const logger = createTestLogger();
  let promptRequest: { id: string | number; method: string; params?: unknown } | null = null;
  let agentPeer: {
    notify(method: string, params?: unknown): void;
    request(method: string, params?: unknown): Promise<unknown>;
    respond(request: { id: string | number }, result: unknown): void;
    close(): void;
  } | null = null;
  const registration = runAcpProvider({
    id: "child-perm-plugin",
    label: "Child Perm Plugin",
    connector() {
      let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
      let nextId = 1;
      const pending = new Map<string | number, (result: unknown) => void>();
      const send = (message: AcpStreamMessage) => {
        controller.enqueue(message);
      };
      const readable = new ReadableStream<AcpStreamMessage>({
        start(nextController) {
          controller = nextController;
        },
      });
      const writable = new WritableStream<AcpStreamMessage>({
        write(msg) {
          if (!("method" in msg)) {
            if ("id" in msg && msg.id !== null && "result" in msg) {
              pending.get(msg.id)?.(msg.result);
              pending.delete(msg.id);
            }
            return;
          }
          if (msg.method === "session/cancel" && promptRequest) {
            const req = promptRequest;
            promptRequest = null;
            send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "cancelled" } });
            return;
          }
          if (!("id" in msg) || msg.id === null) return;
          if (msg.method === "initialize") {
            send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === "session/new") {
            send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root-acp" } });
          } else if (msg.method === "session/prompt") {
            promptRequest = { id: msg.id, method: msg.method, params: msg.params };
          }
        },
      });
      agentPeer = {
        notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
        request: (method, params) =>
          new Promise((resolve) => {
            const id = `agent-req-${nextId++}`;
            pending.set(id, resolve);
            send({ jsonrpc: "2.0", id, method, params });
          }),
        respond: (request, result) => send({ jsonrpc: "2.0", id: request.id, result }),
        close: () => controller.close(),
      };
      return {
        readable,
        writable,
      };
    },
  });
  const plugins = new PluginAgentClientRegistry(logger);
  plugins.replace([registration]);
  const registry = buildProviderRegistry(logger, { pluginProviders: plugins.definitions() });
  const manager = new AgentManager({
    logger,
    clients: { "child-perm-plugin": registry["child-perm-plugin"].createClient(logger) },
    providerDefinitions: { "child-perm-plugin": registry["child-perm-plugin"] },
  });
  try {
    const agent = await manager.createAgent(
      { provider: "child-perm-plugin", cwd: process.cwd() },
      undefined,
      { workspaceId: undefined },
    );
    const run = await startAgentRun(manager, agent.id, "start parent", logger);
    if (run.disposition === "turn_started") await run.started;
    await expect.poll(() => promptRequest).not.toBeNull();

    const parentPermPromise = agentPeer!.request("session/request_permission", {
      sessionId: "root-acp",
      toolCall: { toolCallId: "call_001", title: "Parent edit", status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    const childPermPromise = agentPeer!.request("session/request_permission", {
      sessionId: "child-acp",
      toolCall: { toolCallId: "call_001", title: "Child edit", status: "pending" },
      options: [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    });
    await expect.poll(() => manager.getPendingPermissions(agent.id).length).toBe(2);
    const childPerm = manager
      .getPendingPermissions(agent.id)
      .find((request) => request.title === "Child edit")!;
    expect(childPerm).toBeDefined();

    // Parent turn cancel withdraws only the root permission and leaves the child permission live.
    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    await expect(parentPermPromise).resolves.toEqual({ outcome: { outcome: "cancelled" } });
    expect(manager.getPendingPermissions(agent.id).map((request) => request.id)).toEqual([
      childPerm.id,
    ]);

    await manager.respondToPermission(agent.id, childPerm.id, { behavior: "allow" });
    await expect(childPermPromise).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-once" },
    });
    expect(manager.getPendingPermissions(agent.id)).toEqual([]);

    // Unexpected transport disconnect clears a pending child permission in AgentManager too.
    void agentPeer!.request("session/request_permission", {
      sessionId: "child-acp",
      toolCall: { toolCallId: "child-disconnect", title: "Child disconnect", status: "pending" },
      options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
    });
    await expect
      .poll(() => manager.getPendingPermissions(agent.id).length, { timeout: 10_000 })
      .toBe(1);
    agentPeer!.close();
    await expect
      .poll(() => manager.getPendingPermissions(agent.id), { timeout: 10_000 })
      .toEqual([]);
  } finally {
    await plugins.shutdown();
    await manager.flush();
  }
});

describe("plugin provider tool_call.images materialization and ordering", () => {
  test("preserves strict event order across inline image materialization, updates, turn completion, streamHistory, and close", async () => {
    const logger = createTestLogger();
    const firstMaterializeGate = Promise.withResolvers<{ path: string }>();
    const firstMaterializeStarted = Promise.withResolvers<void>();
    let materializeCalls = 0;

    let sessionId = "";
    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "session.can_stop_runtime"],
      completeTurn: false,
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          sessionId = input.sessionId;
          return false;
        }
        if (input.type === "session.can_stop_runtime") {
          emit({
            type: "session.can_stop_runtime",
            requestId: input.requestId,
            sessionId: input.sessionId,
            canStop: true,
          });
          return true;
        }
        return false;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async ({ mimeType }) => {
        materializeCalls += 1;
        if (materializeCalls === 1) {
          firstMaterializeStarted.resolve();
          return await firstMaterializeGate.promise;
        }
        return {
          path: `/tmp/paseo-attachments/${"b".repeat(64)}.${mimeType === "image/webp" ? "webp" : "png"}`,
        };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });
      const liveEvents: AgentStreamEvent[] = [];
      session.subscribe((event) => liveEvents.push(event));

      // Emit a turn with an inline-image tool call immediately followed by a status update
      // and turn_completed before materialization resolves.
      harness.emit({ type: "session.turn", sessionId, turnId: "turn-1", state: "started" });
      harness.emit({
        type: "timeline.item",
        sessionId,
        timestamp: "2027-01-02T00:00:01.000Z",
        item: {
          id: "call-1",
          type: "tool_call",
          callId: "call-1",
          name: "capture",
          detail: { type: "read", filePath: "/repo/shot.png" },
          images: [
            {
              type: "inline",
              data: Buffer.from("png-bytes").toString("base64"),
              mimeType: "image/png",
              alt: "Shot",
            },
            { type: "path", path: "/repo/keep.webp", mimeType: "image/webp" },
            { type: "url", url: "https://example.com/chart.png" },
            // Unsafe/SVG entries must be dropped at the boundary.
            { type: "url", url: "http://example.com/cleartext.png" },
            { type: "url", url: "data:image/png;base64,YWJj" },
            { type: "url", url: "blob:https://example.com/id" },
            { type: "url", url: "javascript:alert(1)" },
            { type: "path", path: "/repo/icon.svg" },
            {
              type: "inline",
              data: Buffer.from("<svg/>").toString("base64"),
              mimeType: "image/svg+xml",
            },
          ],
          status: "running",
          error: null,
        },
      });
      harness.emit({
        type: "timeline.item",
        sessionId,
        timestamp: "2027-01-02T00:00:02.000Z",
        item: {
          id: "call-1",
          type: "tool_call",
          callId: "call-1",
          name: "capture",
          detail: { type: "read", filePath: "/repo/shot.png" },
          status: "completed",
          error: null,
        },
      });
      harness.emit({ type: "session.turn", sessionId, turnId: "turn-1", state: "completed" });

      await firstMaterializeStarted.promise;

      // While materialization is still pending, later events must wait behind it,
      // and canStopRuntime must veto idle shutdown.
      expect(liveEvents.map((event) => event.type)).toEqual(["turn_started"]);
      expect(await session.canStopRuntime!()).toBe(false);

      // streamHistory() must drain pending materialization before reading history.
      const historyPromise = (async () => {
        const collected: AgentStreamEvent[] = [];
        for await (const event of session.streamHistory()) collected.push(event);
        return collected;
      })();

      const materializedPath = `/tmp/paseo-attachments/${"a".repeat(64)}.png`;
      firstMaterializeGate.resolve({ path: materializedPath });

      const historyEvents = await historyPromise;
      expect(liveEvents.map((event) => event.type)).toEqual([
        "turn_started",
        "timeline",
        "timeline",
        "turn_completed",
      ]);

      const firstToolEvent = liveEvents[1]!;
      expect(firstToolEvent).toMatchObject({
        type: "timeline",
        turnId: "turn-1",
        timestamp: "2027-01-02T00:00:01.000Z",
        item: {
          type: "tool_call",
          callId: "call-1",
          status: "running",
          images: [
            { source: materializedPath, mimeType: "image/png", alt: "Shot" },
            { source: "/repo/keep.webp", mimeType: "image/webp" },
            { source: "https://example.com/chart.png" },
          ],
        },
      });
      expect(liveEvents[2]).toMatchObject({
        type: "timeline",
        turnId: "turn-1",
        item: { type: "tool_call", callId: "call-1", status: "completed" },
      });
      const turnHistory = historyEvents.filter(
        (event) =>
          event.type === "turn_started" ||
          event.type === "timeline" ||
          event.type === "turn_completed",
      );
      expect(turnHistory.map((event) => event.type)).toEqual([
        "turn_started",
        "timeline",
        "turn_completed",
      ]);
      // PluginSessionHistory projects the running + completed updates into one completed
      // tool_call while preserving the materialized images from the earlier update.
      expect(turnHistory[1]).toMatchObject({
        type: "timeline",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          callId: "call-1",
          status: "completed",
          images: [
            { source: materializedPath, mimeType: "image/png", alt: "Shot" },
            { source: "/repo/keep.webp", mimeType: "image/webp" },
            { source: "https://example.com/chart.png" },
          ],
        },
      });
      expect(await session.canStopRuntime!()).toBe(true);

      // close() must drain any in-flight inline image materialization cleanly without emitting after close.
      const closeGate = Promise.withResolvers<{ path: string }>();
      const closeStarted = Promise.withResolvers<void>();
      const secondRegistry = new PluginAgentClientRegistry(logger, {
        materializeImage: async () => {
          closeStarted.resolve();
          return await closeGate.promise;
        },
      });
      let closeSessionId = "";
      const closeHarness = createProviderHarness({
        handleInput: async (input) => {
          if (input.type === "session.open") closeSessionId = input.sessionId;
          return false;
        },
      });
      secondRegistry.replace([closeHarness.registration]);
      try {
        const closeClient = secondRegistry.clients()[closeHarness.registration.id]!;
        const closeSession = await closeClient.createSession({
          provider: closeHarness.registration.id,
          cwd: "/repo",
        });
        const emittedAfterStart: AgentStreamEvent[] = [];
        closeSession.subscribe((event) => emittedAfterStart.push(event));

        closeHarness.emit({
          type: "timeline.item",
          sessionId: closeSessionId,
          item: {
            id: "call-close",
            type: "tool_call",
            callId: "call-close",
            name: "capture",
            detail: { type: "read", filePath: "/repo/shot.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        await closeStarted.promise;

        let closeResolved = false;
        const closing = (async () => {
          await closeSession.close();
          closeResolved = true;
        })();
        await nextTurn();
        expect(closeResolved).toBe(false);

        closeGate.resolve({ path: `/tmp/paseo-attachments/${"c".repeat(64)}.png` });
        await closing;
        expect(closeResolved).toBe(true);
        expect(emittedAfterStart).toEqual([]);
      } finally {
        await secondRegistry.shutdown();
      }

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("drains replayed inline images before importSession returns importedHistory and initialTimeline", async () => {
    const logger = createTestLogger();
    const materializedPath = `/tmp/paseo-attachments/${"d".repeat(64)}.png`;
    const gate = Promise.withResolvers<{ path: string }>();
    const started = Promise.withResolvers<void>();

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "native-1" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          timestamp: "2027-01-02T00:00:00.000Z",
          item: {
            id: "replay-call-1",
            type: "tool_call",
            callId: "replay-call-1",
            name: "capture",
            detail: { type: "read", filePath: "/repo/shot.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png", alt: "Replayed" }],
            status: "completed",
            error: null,
          },
        });
        emit({
          type: "session.notice",
          sessionId: input.sessionId,
          notice: { id: "notice-1", severity: "info", title: "Restored" },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        started.resolve();
        return await gate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const handleId = `plugin:${JSON.stringify({ version: 1, data: { id: "native-1" } })}`;
      const importing = client.importSession!(
        { providerHandleId: handleId, cwd: "/repo" },
        {
          config: { provider: harness.registration.id, cwd: "/repo" },
          storedConfig: { provider: harness.registration.id, cwd: "/repo" },
        },
      );

      await started.promise;
      gate.resolve({ path: materializedPath });

      const imported = await importing;
      expect(imported.timeline).toHaveLength(2);
      expect(imported.timeline[0]?.item).toMatchObject({
        type: "tool_call",
        callId: "replay-call-1",
        images: [{ source: materializedPath, mimeType: "image/png", alt: "Replayed" }],
      });
      expect(imported.timeline[1]?.item).toMatchObject({
        type: "notification",
        message: "Restored",
      });
      expect(imported.session.initialTimeline).toHaveLength(1);
      expect(imported.session.initialTimeline?.[0]?.item).toMatchObject({
        type: "notification",
        message: "Restored",
      });
      await imported.session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("preserves child attach order and drains rewind replay inline images through ensureReplay", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();
    const replayGate = Promise.withResolvers<{ path: string }>();
    const replayStarted = Promise.withResolvers<void>();
    let openCount = 0;
    let currentSessionId = "";

    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "session.revert.conversation"],
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          openCount += 1;
          currentSessionId = input.sessionId;
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: [...CAPABILITIES, "session.revert.conversation"],
            restoration: "core",
            persistence: input.persistence ?? { version: 1, data: { id: "rewind-1" } },
            cwd: input.config.cwd,
          });
          if (openCount === 2 && input.history === "replay") {
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              item: {
                id: "replayed-after-rewind",
                type: "tool_call",
                callId: "replayed-after-rewind",
                name: "capture",
                detail: { type: "read", filePath: "/repo/rewound.png" },
                images: [{ type: "inline", data: "cmVwbGF5", mimeType: "image/png" }],
                status: "completed",
                error: null,
              },
            });
          }
          emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
          return true;
        }
        if (input.type === "session.revert") {
          emit({ type: "request.completed", requestId: input.requestId });
          return true;
        }
        return false;
      },
    });

    const rootImagePath = `/tmp/paseo-attachments/${"e".repeat(64)}.png`;
    const childImagePath = `/tmp/paseo-attachments/${"f".repeat(64)}.webp`;
    const replayImagePath = `/tmp/paseo-attachments/${"1".repeat(64)}.png`;
    let callIndex = 0;
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async ({ data }) => {
        callIndex += 1;
        if (data === "cm9vdA==") {
          rootStarted.resolve();
          return await rootGate.promise;
        }
        if (data === "cmVwbGF5") {
          replayStarted.resolve();
          return await replayGate.promise;
        }
        return { path: childImagePath };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });
      const liveEvents: AgentStreamEvent[] = [];
      session.subscribe((event) => liveEvents.push(event));

      harness.emit({
        type: "timeline.item",
        sessionId: currentSessionId,
        item: {
          id: "user-1",
          revertToken: { turn: 1 },
          type: "user_message",
          text: "hello",
        },
      });
      harness.emit({
        type: "timeline.item",
        sessionId: currentSessionId,
        item: {
          id: "root-call",
          type: "tool_call",
          callId: "root-call",
          name: "capture",
          detail: { type: "read", filePath: "/repo/root.png" },
          images: [{ type: "inline", data: "cm9vdA==", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      // Immediately attach a child session with its own inline image while the root image is pending.
      harness.emit({
        type: "session.opened",
        sessionId: "child-native-1",
        parentSessionId: currentSessionId,
        capabilities: [],
        restoration: "parent",
        title: "Subagent",
        cwd: "/repo",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "child-native-1",
        item: {
          id: "child-call",
          type: "tool_call",
          callId: "child-call",
          name: "capture",
          detail: { type: "read", filePath: "/repo/child.webp" },
          images: [{ type: "inline", data: "Y2hpbGQ=", mimeType: "image/webp" }],
          status: "completed",
          error: null,
        },
      });

      await rootStarted.promise;
      // Child upsert and child timeline must wait behind the pending root tool_call.
      expect(liveEvents.map((event) => event.type)).toEqual(["timeline"]);

      rootGate.resolve({ path: rootImagePath });
      const preRewindHistory: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) preRewindHistory.push(event);

      expect(liveEvents.map((event) => event.type)).toEqual([
        "timeline",
        "timeline",
        "provider_subagent",
        "provider_subagent",
      ]);
      expect(liveEvents[1]).toMatchObject({
        type: "timeline",
        item: { callId: "root-call", images: [{ source: rootImagePath, mimeType: "image/png" }] },
      });
      expect(liveEvents[3]).toMatchObject({
        type: "provider_subagent",
        event: {
          type: "timeline",
          id: "child-native-1",
          item: {
            callId: "child-call",
            images: [{ source: childImagePath, mimeType: "image/webp" }],
          },
        },
      });

      // Rewind triggers ensureReplay() -> replayBinding() which must drain replayed inline images.
      const rewinding = session.revertConversation!({ messageId: "user-1" });
      await replayStarted.promise;
      replayGate.resolve({ path: replayImagePath });
      await rewinding;

      const postRewindHistory: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) postRewindHistory.push(event);
      expect(postRewindHistory).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "replayed-after-rewind",
            images: [{ source: replayImagePath, mimeType: "image/png" }],
          }),
        }),
      );
      expect(callIndex).toBe(3);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("preserves an explicit empty images array to clear an earlier preview", async () => {
    const logger = createTestLogger();
    let sessionId = "";
    const harness = createProviderHarness({
      handleInput: async (input) => {
        if (input.type === "session.open") sessionId = input.sessionId;
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger);
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });

      harness.emit({
        type: "timeline.item",
        sessionId,
        item: {
          id: "clear-call",
          type: "tool_call",
          callId: "clear-call",
          name: "capture",
          detail: { type: "read", filePath: "/repo/shot.png" },
          images: [{ type: "path", path: "/repo/shot.png", mimeType: "image/png" }],
          status: "running",
          error: null,
        },
      });
      harness.emit({
        type: "timeline.item",
        sessionId,
        item: {
          id: "clear-call",
          type: "tool_call",
          callId: "clear-call",
          name: "capture",
          detail: { type: "read", filePath: "/repo/shot.png" },
          images: [],
          status: "completed",
          error: null,
        },
      });

      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) history.push(event);
      const toolEvent = history.find(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "clear-call",
      );
      expect(toolEvent).toMatchObject({
        type: "timeline",
        item: { type: "tool_call", callId: "clear-call", status: "completed", images: [] },
      });

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("delivers a real plugin inline image through AgentManager, SQLite replay, and attachment storage", async () => {
    const logger = createTestLogger();
    const tempHome = await mkdtemp(join(tmpdir(), "paseo-plugin-tool-image-e2e-"));
    const originalPaseoHome = process.env.PASEO_HOME;
    let manager: AgentManager | null = null;
    let plugins: PluginAgentClientRegistry | null = null;
    let storage: AgentStorage | null = null;
    try {
      process.env.PASEO_HOME = tempHome;
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
      const pngBase64 = pngBytes.toString("base64");

      const harness = createProviderHarness({
        completeTurn: false,
        handleInput: async (input, emit) => {
          if (input.type === "session.open" && input.history === "replay") {
            emit({
              type: "session.opened",
              requestId: input.requestId,
              sessionId: input.sessionId,
              capabilities: CAPABILITIES,
              restoration: "core",
              persistence: input.persistence ?? { version: 1, data: { id: "live-image-native" } },
              cwd: input.config.cwd,
            });
            emit({
              type: "timeline.item",
              sessionId: input.sessionId,
              timestamp: "2027-01-02T00:00:01.000Z",
              item: {
                id: "live-shot",
                type: "tool_call",
                callId: "live-shot",
                name: "capture",
                detail: { type: "read", filePath: "/repo/shot.png" },
                images: [
                  { type: "inline", data: pngBase64, mimeType: "image/png", alt: "Live shot" },
                ],
                status: "completed",
                error: null,
              },
            });
            emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
            return true;
          }
          if (input.type !== "session.prompt") return false;
          const turnId = "turn-live-image";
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
            timestamp: "2027-01-02T00:00:01.000Z",
            item: {
              id: "live-shot",
              type: "tool_call",
              callId: "live-shot",
              name: "capture",
              detail: { type: "read", filePath: "/repo/shot.png" },
              images: [
                { type: "inline", data: pngBase64, mimeType: "image/png", alt: "Live shot" },
              ],
              status: "running",
              error: null,
            },
          });
          // Complete without re-sending images; daemon projection must retain the attachment.
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            timestamp: "2027-01-02T00:00:02.000Z",
            item: {
              id: "live-shot",
              type: "tool_call",
              callId: "live-shot",
              name: "capture",
              detail: { type: "read", filePath: "/repo/shot.png" },
              status: "completed",
              error: null,
            },
          });
          emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
          return true;
        },
      });

      storage = new AgentStorage(join(tempHome, "agents"), logger);
      plugins = new PluginAgentClientRegistry(logger);
      plugins.replace([harness.registration]);
      manager = new AgentManager({
        logger,
        clients: plugins.clients(),
        providerDefinitions: plugins.definitions(),
        registry: storage,
      });

      const agent = await manager.createAgent(
        { provider: harness.registration.id, cwd: tempHome },
        undefined,
        { workspaceId: undefined },
      );
      const run = await startAgentRun(manager, agent.id, "Capture a screenshot", logger);
      expect(run.disposition).toBe("turn_started");
      await (run as Extract<typeof run, { disposition: "turn_started" }>).started;
      await expect
        .poll(() => manager!.getAgent(agent.id)?.lifecycle, { timeout: 3_000 })
        .toBe("idle");

      const items = await readAllAgentTimelineItems(manager, agent.id);
      const toolCall = items.find(
        (item) => item.type === "tool_call" && item.callId === "live-shot",
      );
      expect(toolCall).toMatchObject({
        type: "tool_call",
        callId: "live-shot",
        status: "completed",
        images: [{ mimeType: "image/png", alt: "Live shot" }],
      });

      const attachmentPath = (toolCall as Extract<AgentTimelineItem, { type: "tool_call" }>)
        .images![0]!.source;
      expect(isAttachmentFile(tempHome, attachmentPath)).toBe(true);
      const readBack = await readExplorerFileBytes({
        root: dirname(attachmentPath),
        relativePath: basename(attachmentPath),
      });
      expect(readBack.kind).toBe("image");
      expect(readBack.mimeType).toBe("image/png");
      expect(Buffer.from(readBack.bytes).equals(pngBytes)).toBe(true);

      // Replay through reloadAgentSession and confirm the timeline retains the same readable attachment.
      await manager.reloadAgentSession(agent.id, undefined, { rehydrateFromDisk: true });
      const replayedItems = await readAllAgentTimelineItems(manager, agent.id);
      expect(
        replayedItems.find((item) => item.type === "tool_call" && item.callId === "live-shot"),
      ).toEqual(toolCall);
    } finally {
      try {
        if (manager) {
          await Promise.allSettled(
            manager.listAgents().map((item) => manager!.closeAgent(item.id)),
          );
        }
        await plugins?.shutdown().catch(() => undefined);
        await storage?.flush().catch(() => undefined);
      } finally {
        if (originalPaseoHome === undefined) delete process.env.PASEO_HOME;
        else process.env.PASEO_HOME = originalPaseoHome;
        await rm(tempHome, { recursive: true, force: true });
      }
    }
  });

  test("preserves post-ready live events arriving while openSession awaits replayed inline images", async () => {
    const logger = createTestLogger();
    const gate = Promise.withResolvers<{ path: string }>();
    const started = Promise.withResolvers<void>();
    let openedSessionId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        openedSessionId = input.sessionId;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "resume-early-events" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "replayed-img",
            type: "tool_call",
            callId: "replayed-img",
            name: "capture",
            detail: { type: "read", filePath: "/repo/shot.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        started.resolve();
        return await gate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const handle = {
        provider: harness.registration.id,
        sessionId: `plugin:${JSON.stringify({ version: 1, data: { id: "resume-early-events" } })}`,
      };
      const resuming = client.resumeSession(handle, { cwd: "/repo" });
      await started.promise;

      // Live turn arrives after session.ready while openSession is still awaiting image materialization.
      harness.emit({
        type: "session.turn",
        sessionId: openedSessionId,
        turnId: "early-turn",
        state: "started",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: openedSessionId,
        item: { type: "assistant_message", id: "early-msg", text: "Arrived during drain" },
      });

      gate.resolve({ path: `/tmp/paseo-attachments/${"9".repeat(64)}.png` });
      const session = await resuming;

      const received: AgentStreamEvent[] = [];
      const postReadyDelivered = Promise.withResolvers<void>();
      session.subscribe((event) => {
        received.push(event);
        if (event.type === "timeline" && event.item.type === "assistant_message") {
          postReadyDelivered.resolve();
        }
      });
      await postReadyDelivered.promise;

      expect(received).toContainEqual(
        expect.objectContaining({ type: "turn_started", turnId: "early-turn" }),
      );
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "assistant_message",
            text: "Arrived during drain",
          }),
        }),
      );

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("clears prior screenshot through projection when replacement materialization fails or validation rejects all sources", async () => {
    const logger = createTestLogger();
    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.prompt") return false;
        const turnId = "turn-failed-replace";
        emit({
          type: "session.prompt_result",
          requestId: input.requestId,
          sessionId: input.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "turn", turnId },
        });
        emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "started" });
        // First tool call: inline replacement fails on disk write.
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "replace-disk-fail",
            type: "tool_call",
            callId: "replace-disk-fail",
            name: "capture",
            detail: { type: "read", filePath: "/repo/a.png" },
            images: [{ type: "path", path: "/repo/a.png", mimeType: "image/png" }],
            status: "running",
            error: null,
          },
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "replace-disk-fail",
            type: "tool_call",
            callId: "replace-disk-fail",
            name: "capture",
            detail: { type: "read", filePath: "/repo/b.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        // Second tool call: replacement supplies only rejected sources.
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "replace-rejected",
            type: "tool_call",
            callId: "replace-rejected",
            name: "capture",
            detail: { type: "read", filePath: "/repo/c.png" },
            images: [{ type: "path", path: "/repo/c.png", mimeType: "image/png" }],
            status: "running",
            error: null,
          },
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "replace-rejected",
            type: "tool_call",
            callId: "replace-rejected",
            name: "capture",
            detail: { type: "read", filePath: "/repo/d.svg" },
            images: [{ type: "url", url: "http://insecure.example.com/bad.png" }],
            status: "completed",
            error: null,
          },
        });
        emit({ type: "session.turn", sessionId: input.sessionId, turnId, state: "completed" });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        throw new Error("disk full");
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({ cwd: "/repo" });
      const streamed: AgentStreamEvent[] = [];
      const done = Promise.withResolvers<void>();
      session.subscribe((event) => {
        streamed.push(event);
        if (event.type === "turn_completed") done.resolve();
      });

      await session.startTurn("replace images");
      await done.promise;

      const projected = projectTimelineRows({
        rows: streamed.flatMap((event, index) =>
          event.type === "timeline"
            ? [
                {
                  seq: index + 1,
                  timestamp: event.timestamp ?? "2027-01-02T00:00:00.000Z",
                  item: event.item,
                },
              ]
            : [],
        ),
        mode: "projected",
      });
      expect(projected).toEqual([
        expect.objectContaining({
          item: expect.objectContaining({
            type: "tool_call",
            callId: "replace-disk-fail",
            status: "completed",
            images: [],
          }),
        }),
        expect.objectContaining({
          item: expect.objectContaining({
            type: "tool_call",
            callId: "replace-rejected",
            status: "completed",
            images: [],
          }),
        }),
      ]);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("buffers live root events arriving while openSession waits for a pending child inline image", async () => {
    const logger = createTestLogger();
    const childGate = Promise.withResolvers<{ path: string }>();
    const childStarted = Promise.withResolvers<void>();
    let openedRootId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        openedRootId = input.sessionId;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "child-replay-buffer" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "session.opened",
          sessionId: "child-early",
          parentSessionId: input.sessionId,
          toolCallId: "spawn-1",
          capabilities: CAPABILITIES,
          restoration: "parent",
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: "child-early",
          item: {
            id: "child-img",
            type: "tool_call",
            callId: "child-img",
            name: "capture",
            detail: { type: "read", filePath: "/repo/child.png" },
            images: [{ type: "inline", data: "Y2hpbGQ=", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        childStarted.resolve();
        return await childGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const opening = client.createSession({ cwd: "/repo" });
      await childStarted.promise;

      // Live root turn arrives while openSession is still awaiting the pending child's image write.
      harness.emit({
        type: "session.turn",
        sessionId: openedRootId,
        turnId: "live-root-turn",
        state: "started",
      });

      childGate.resolve({ path: `/tmp/paseo-attachments/${"c".repeat(64)}.png` });
      const session = await opening;

      const received: AgentStreamEvent[] = [];
      const turnStarted = Promise.withResolvers<void>();
      session.subscribe((event) => {
        received.push(event);
        if (event.type === "turn_started" && event.turnId === "live-root-turn") {
          turnStarted.resolve();
        }
      });
      await turnStarted.promise;

      expect(received).toContainEqual(
        expect.objectContaining({ type: "turn_started", turnId: "live-root-turn" }),
      );
      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) history.push(event);
      const childTimelineIndex = history.findIndex(
        (event) => event.type === "provider_subagent" && event.event.type === "timeline",
      );
      const rootTurnIndex = history.findIndex(
        (event) => event.type === "turn_started" && event.turnId === "live-root-turn",
      );
      expect(childTimelineIndex).toBeGreaterThanOrEqual(0);
      expect(rootTurnIndex).toBeGreaterThan(childTimelineIndex);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("orders root opening replay and post-ready launch tool ahead of pending child updates", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();
    let openedRootId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        openedRootId = input.sessionId;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "root-before-child" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "root-replayed",
            type: "tool_call",
            callId: "root-replayed",
            name: "capture",
            detail: { type: "read", filePath: "/repo/root.png" },
            images: [{ type: "inline", data: "cm9vdA==", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        rootStarted.resolve();
        return await rootGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const opening = client.createSession({ cwd: "/repo" });
      await rootStarted.promise;

      // Post-ready launch tool, live child, AND root turn completion arrive in order while
      // opening replay still waits on the root image.
      harness.emit({
        type: "timeline.item",
        sessionId: openedRootId,
        item: {
          id: "spawn-tool",
          type: "tool_call",
          callId: "spawn-tool",
          name: "spawn_agent",
          detail: { type: "unknown", input: null, output: null },
          status: "running",
          error: null,
        },
      });
      harness.emit({
        type: "session.opened",
        sessionId: "child-queued",
        parentSessionId: openedRootId,
        toolCallId: "spawn-tool",
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "child-queued",
        item: { type: "assistant_message", id: "child-msg", text: "Child ran" },
      });
      harness.emit({
        type: "session.turn",
        sessionId: openedRootId,
        turnId: "turn-after-child",
        state: "completed",
      });

      const rootImagePath = `/tmp/paseo-attachments/${"d".repeat(64)}.png`;
      rootGate.resolve({ path: rootImagePath });
      const session = await opening;

      const received: AgentStreamEvent[] = [];
      const postReadyCompleted = Promise.withResolvers<void>();
      session.subscribe((event) => {
        received.push(event);
        if (event.type === "turn_completed" && event.turnId === "turn-after-child") {
          postReadyCompleted.resolve();
        }
      });
      await postReadyCompleted.promise;

      const spawnIndex = received.findIndex(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "spawn-tool",
      );
      const childUpsertIndex = received.findIndex(
        (event) => event.type === "provider_subagent" && event.event.type === "upsert",
      );
      const childMsgIndex = received.findIndex(
        (event) => event.type === "provider_subagent" && event.event.type === "timeline",
      );
      const rootDoneIndex = received.findIndex(
        (event) => event.type === "turn_completed" && event.turnId === "turn-after-child",
      );
      expect(spawnIndex).toBeGreaterThanOrEqual(0);
      expect(childUpsertIndex).toBeGreaterThan(spawnIndex);
      expect(childMsgIndex).toBeGreaterThan(childUpsertIndex);
      expect(rootDoneIndex).toBeGreaterThan(childMsgIndex);

      const history: AgentStreamEvent[] = [];
      for await (const event of session.streamHistory()) history.push(event);
      const replayedRootIndex = history.findIndex(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "root-replayed",
      );
      const historySpawnIndex = history.findIndex(
        (event) =>
          event.type === "timeline" &&
          event.item.type === "tool_call" &&
          event.item.callId === "spawn-tool",
      );
      expect(replayedRootIndex).toBeGreaterThanOrEqual(0);
      expect(history[replayedRootIndex]).toMatchObject({
        type: "timeline",
        item: {
          type: "tool_call",
          callId: "root-replayed",
          images: [{ source: rootImagePath, mimeType: "image/png" }],
        },
      });
      expect(historySpawnIndex).toBeGreaterThan(replayedRootIndex);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("delivers post-ready live updates from a pre-ready child while root opening replay writes an inline image", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "pre-ready-child-live" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "root-img",
            type: "tool_call",
            callId: "root-img",
            name: "capture",
            detail: { type: "read", filePath: "/repo/root.png" },
            images: [{ type: "inline", data: "cm9vdA==", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({
          type: "session.opened",
          sessionId: "existing-child",
          parentSessionId: input.sessionId,
          toolCallId: "spawn-existing",
          capabilities: CAPABILITIES,
          restoration: "parent",
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: "existing-child",
          item: { type: "assistant_message", id: "child-initial", text: "Initial child history" },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        rootStarted.resolve();
        return await rootGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const opening = client.createSession({ cwd: "/repo" });
      await rootStarted.promise;

      // The pre-ready child emits its live final message and completion during root image drain.
      harness.emit({
        type: "timeline.item",
        sessionId: "existing-child",
        item: { type: "assistant_message", id: "child-final", text: "Final child result" },
      });
      harness.emit({
        type: "session.turn",
        sessionId: "existing-child",
        turnId: "child-turn-1",
        state: "completed",
      });

      rootGate.resolve({ path: `/tmp/paseo-attachments/${"e".repeat(64)}.png` });
      const session = await opening;

      const received: AgentStreamEvent[] = [];
      const childCompleted = Promise.withResolvers<void>();
      session.subscribe((event) => {
        received.push(event);
        if (
          event.type === "provider_subagent" &&
          event.event.type === "upsert" &&
          event.event.id === "existing-child" &&
          event.event.status === "completed"
        ) {
          childCompleted.resolve();
        }
      });
      await childCompleted.promise;

      // Pre-ready child history must NOT duplicate into live subscribe(), while post-ready
      // live updates from that same child MUST reach the first subscriber in order.
      expect(received).not.toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "existing-child",
            item: expect.objectContaining({ text: "Initial child history" }),
          }),
        }),
      );
      const finalMsgIndex = received.findIndex(
        (event) =>
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.id === "existing-child" &&
          event.event.item.type === "assistant_message" &&
          event.event.item.text === "Final child result",
      );
      const completedIndex = received.findIndex(
        (event) =>
          event.type === "provider_subagent" &&
          event.event.type === "upsert" &&
          event.event.id === "existing-child" &&
          event.event.status === "completed",
      );
      expect(finalMsgIndex).toBeGreaterThanOrEqual(0);
      expect(completedIndex).toBeGreaterThan(finalMsgIndex);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("keeps importedHistory strictly pre-ready and delivers post-ready turn_started and child updates once on subscribe", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();
    let openedRootId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        openedRootId = input.sessionId;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "import-no-dup" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "import-img",
            type: "tool_call",
            callId: "import-img",
            name: "capture",
            detail: { type: "read", filePath: "/repo/shot.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({
          type: "session.opened",
          sessionId: "import-child",
          parentSessionId: input.sessionId,
          toolCallId: "spawn-import",
          capabilities: CAPABILITIES,
          restoration: "parent",
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: "import-child",
          item: { type: "assistant_message", id: "import-child-pre", text: "Pre-ready child" },
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        rootStarted.resolve();
        return await rootGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const importing = client.importSession(
        {
          providerHandleId: `plugin:${JSON.stringify({ version: 1, data: { id: "import-no-dup" } })}`,
          cwd: "/repo",
        },
        {
          config: { provider: harness.registration.id, cwd: "/repo" },
          storedConfig: { provider: harness.registration.id, cwd: "/repo" },
        },
      );
      await rootStarted.promise;

      // Both a live turn start and a post-ready child update arrive after session.ready
      // while the pre-ready inline image is still writing to disk.
      harness.emit({
        type: "session.turn",
        sessionId: openedRootId,
        turnId: "post-ready-import-turn",
        state: "started",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "import-child",
        item: { type: "assistant_message", id: "import-child-msg", text: "Delivered once" },
      });

      const rootImagePath = `/tmp/paseo-attachments/${"f".repeat(64)}.png`;
      rootGate.resolve({ path: rootImagePath });
      const imported = await importing;

      // importedHistory() must contain strictly pre-ready root + child events with materialized images.
      expect(imported.timeline).toContainEqual(
        expect.objectContaining({
          item: expect.objectContaining({
            type: "tool_call",
            callId: "import-img",
            images: [{ source: rootImagePath, mimeType: "image/png" }],
          }),
        }),
      );
      expect(imported.providerSubagentEvents).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "import-child",
            item: expect.objectContaining({ text: "Pre-ready child" }),
          }),
        }),
      );
      expect(imported.providerSubagentEvents).not.toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "import-child",
            item: expect.objectContaining({ text: "Delivered once" }),
          }),
        }),
      );

      // The first subscriber must receive post-ready turn_started and child updates exactly once,
      // without replaying pre-ready child history.
      const liveAfterImport: AgentStreamEvent[] = [];
      const postReadyDelivered = Promise.withResolvers<void>();
      imported.session.subscribe((event) => {
        liveAfterImport.push(event);
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.id === "import-child" &&
          event.event.item.type === "assistant_message" &&
          event.event.item.text === "Delivered once"
        ) {
          postReadyDelivered.resolve();
        }
      });
      await postReadyDelivered.promise;

      expect(liveAfterImport).toEqual([
        expect.objectContaining({ type: "turn_started", turnId: "post-ready-import-turn" }),
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "import-child",
            item: expect.objectContaining({ text: "Delivered once" }),
          }),
        }),
      ]);

      await imported.session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("isolates per-session-tree ingress queues so a slow image write does not stall another session or catalog", async () => {
    const logger = createTestLogger();
    const sessionAGate = Promise.withResolvers<{ path: string }>();
    const sessionAStarted = Promise.withResolvers<void>();
    const openedIds: string[] = [];

    const harness = createProviderHarness({
      capabilities: [...CAPABILITIES, "session.list"],
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          openedIds.push(input.sessionId);
          return false;
        }
        if (input.type === "catalog") {
          emit({
            type: "catalog",
            requestId: input.requestId,
            catalog: { models: [{ id: "m1", label: "M1" }], modes: [] },
          });
          return true;
        }
        if (input.type === "sessions") {
          emit({ type: "sessions", requestId: input.requestId, sessions: [] });
          return true;
        }
        return false;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        sessionAStarted.resolve();
        return await sessionAGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const sessionA = await client.createSession({ provider: harness.registration.id, cwd: "/a" });
      const sessionB = await client.createSession({ provider: harness.registration.id, cwd: "/b" });
      const [sessionAId, sessionBId] = openedIds;

      const eventsA: AgentStreamEvent[] = [];
      const eventsB: AgentStreamEvent[] = [];
      sessionA.subscribe((event) => eventsA.push(event));
      sessionB.subscribe((event) => eventsB.push(event));

      // Stall session A's ingress queue on a slow inline image write.
      harness.emit({
        type: "timeline.item",
        sessionId: sessionAId!,
        item: {
          id: "slow-a",
          type: "tool_call",
          callId: "slow-a",
          name: "capture",
          detail: { type: "read", filePath: "/a/shot.png" },
          images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await sessionAStarted.promise;

      // Session B events, catalog, and session listing must all proceed immediately without waiting on session A.
      harness.emit({
        type: "timeline.item",
        sessionId: sessionBId!,
        item: { type: "assistant_message", id: "msg-b", text: "Unblocked session B" },
      });
      expect(eventsB).toEqual([
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "assistant_message",
            text: "Unblocked session B",
          }),
        }),
      ]);
      expect(eventsA).toEqual([]);

      await expect(client.fetchCatalog({ scope: "global" })).resolves.toMatchObject({
        models: [expect.objectContaining({ id: "m1" })],
      });
      await expect(client.listImportableSessions!()).resolves.toEqual([]);

      // Unblock session A and verify its materialized image arrives cleanly.
      const pathA = `/tmp/paseo-attachments/${"7".repeat(64)}.png`;
      const deliveredA = Promise.withResolvers<void>();
      sessionA.subscribe((event) => {
        if (event.type === "timeline") deliveredA.resolve();
      });
      sessionAGate.resolve({ path: pathA });
      await deliveredA.promise;

      expect(eventsA).toEqual([
        expect.objectContaining({
          type: "timeline",
          item: expect.objectContaining({
            type: "tool_call",
            callId: "slow-a",
            images: [{ source: pathA, mimeType: "image/png" }],
          }),
        }),
      ]);

      await sessionA.close();
      await sessionB.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("applies imported child history before subscribing so a post-ready child completion stays completed in AgentManager", async () => {
    const logger = createTestLogger();
    const tempDir = await mkdtemp(join(tmpdir(), "paseo-plugin-import-child-complete-"));
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        emit({
          type: "session.opened",
          requestId: input.requestId,
          sessionId: input.sessionId,
          capabilities: CAPABILITIES,
          restoration: "core",
          persistence: input.persistence ?? { version: 1, data: { id: "import-child-complete" } },
          cwd: input.config.cwd,
        });
        emit({
          type: "timeline.item",
          sessionId: input.sessionId,
          item: {
            id: "root-import-img",
            type: "tool_call",
            callId: "root-import-img",
            name: "capture",
            detail: { type: "read", filePath: "/repo/shot.png" },
            images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
            status: "completed",
            error: null,
          },
        });
        emit({
          type: "session.opened",
          sessionId: "import-running-child",
          parentSessionId: input.sessionId,
          toolCallId: "spawn-1",
          title: "Background worker",
          capabilities: CAPABILITIES,
          restoration: "parent",
          cwd: input.config.cwd,
        });
        emit({
          type: "session.turn",
          sessionId: "import-running-child",
          turnId: "child-turn-1",
          state: "started",
        });
        emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
        return true;
      },
    });

    const storage = new AgentStorage(join(tempDir, "agents"), logger);
    const plugins = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        rootStarted.resolve();
        return await rootGate.promise;
      },
    });
    plugins.replace([harness.registration]);
    const manager = new AgentManager({
      logger,
      clients: plugins.clients(),
      providerDefinitions: plugins.definitions(),
      registry: storage,
    });

    try {
      const importing = manager.importProviderSession({
        provider: harness.registration.id,
        providerHandleId: `plugin:${JSON.stringify({ version: 1, data: { id: "import-child-complete" } })}`,
        cwd: tempDir,
        assertWorkspaceActive: async () => {},
      });
      await rootStarted.promise;

      // The first live event after session.ready completes the pre-ready running child
      // while the root inline image is still writing to disk.
      harness.emit({
        type: "session.turn",
        sessionId: "import-running-child",
        turnId: "child-turn-1",
        state: "completed",
      });

      rootGate.resolve({ path: `/tmp/paseo-attachments/${"5".repeat(64)}.png` });
      const imported = await importing;

      await expect
        .poll(async () => (await manager.listProviderSubagents(imported.id))[0]?.status, {
          timeout: 3_000,
        })
        .toBe("completed");
    } finally {
      try {
        await Promise.allSettled(manager.listAgents().map((item) => manager.closeAgent(item.id)));
        await plugins.shutdown().catch(() => undefined);
        await storage.flush().catch(() => undefined);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    }
  });

  test("acknowledges prompt_result without waiting on pending image writes and preserves same-root reopened child images", async () => {
    const logger = createTestLogger();
    const firstGate = Promise.withResolvers<{ path: string }>();
    const firstStarted = Promise.withResolvers<void>();
    let materializeCalls = 0;
    let sessionId = "";

    const harness = createProviderHarness({
      completeTurn: false,
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          sessionId = input.sessionId;
          return false;
        }
        if (input.type === "session.prompt") {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "turn", turnId: "turn-fast-ack" },
          });
          return true;
        }
        return false;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        materializeCalls += 1;
        if (materializeCalls === 1) {
          firstStarted.resolve();
          return await firstGate.promise;
        }
        return { path: `/tmp/paseo-attachments/${"8".repeat(64)}.png` };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      // Stall ingress with an active image write, then queue a child close + reopen with the same ID.
      harness.emit({
        type: "timeline.item",
        sessionId,
        item: {
          id: "slow-root",
          type: "tool_call",
          callId: "slow-root",
          name: "capture",
          detail: { type: "read", filePath: "/repo/a.png" },
          images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await firstStarted.promise;

      // prompt_result must bypass the stalled image queue so startTurn resolves immediately.
      await expect(session.startTurn("follow-up")).resolves.toEqual({ turnId: "turn-fast-ack" });

      // Child opens, closes, and reopens with the same providerSessionId while the queue is blocked.
      harness.emit({
        type: "session.opened",
        sessionId: "reused-child",
        parentSessionId: sessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({ type: "session.closed", sessionId: "reused-child" });
      harness.emit({
        type: "session.opened",
        sessionId: "reused-child",
        parentSessionId: sessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "reused-child",
        item: {
          id: "reopened-child-img",
          type: "tool_call",
          callId: "reopened-child-img",
          name: "capture",
          detail: { type: "read", filePath: "/repo/b.png" },
          images: [{ type: "inline", data: "ZGVm", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });

      const reopenedDelivered = Promise.withResolvers<void>();
      session.subscribe((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.id === "reused-child"
        ) {
          reopenedDelivered.resolve();
        }
      });
      firstGate.resolve({ path: `/tmp/paseo-attachments/${"7".repeat(64)}.png` });
      await reopenedDelivered.promise;

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "reused-child",
            item: expect.objectContaining({
              type: "tool_call",
              callId: "reopened-child-img",
              images: [
                { source: `/tmp/paseo-attachments/${"8".repeat(64)}.png`, mimeType: "image/png" },
              ],
            }),
          }),
        }),
      );

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("skips queued-but-not-started inline image writes after runtime shutdown", async () => {
    const logger = createTestLogger();
    const shutdownGate = Promise.withResolvers<{ path: string }>();
    const shutdownStarted = Promise.withResolvers<void>();
    let shutdownWrites = 0;
    let shutdownSessionId = "";

    const shutdownHarness = createProviderHarness({
      handleInput: async (input) => {
        if (input.type === "session.open") shutdownSessionId = input.sessionId;
        return false;
      },
    });
    const shutdownRegistry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        shutdownWrites += 1;
        if (shutdownWrites === 1) {
          shutdownStarted.resolve();
          return await shutdownGate.promise;
        }
        return { path: `/tmp/paseo-attachments/${"6".repeat(64)}.png` };
      },
    });
    shutdownRegistry.replace([shutdownHarness.registration]);

    try {
      const shutdownClient = shutdownRegistry.clients()[shutdownHarness.registration.id]!;
      await shutdownClient.createSession({
        provider: shutdownHarness.registration.id,
        cwd: "/repo",
      });
      shutdownHarness.emit({
        type: "timeline.item",
        sessionId: shutdownSessionId,
        item: {
          id: "active-write",
          type: "tool_call",
          callId: "active-write",
          name: "capture",
          detail: { type: "read", filePath: "/repo/1.png" },
          images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      shutdownHarness.emit({
        type: "timeline.item",
        sessionId: shutdownSessionId,
        item: {
          id: "queued-write",
          type: "tool_call",
          callId: "queued-write",
          name: "capture",
          detail: { type: "read", filePath: "/repo/2.png" },
          images: [{ type: "inline", data: "ZGVm", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await shutdownStarted.promise;
      await shutdownRegistry.shutdown();
      shutdownGate.resolve({ path: `/tmp/paseo-attachments/${"5".repeat(64)}.png` });
      await nextTurn();
      expect(shutdownWrites).toBe(1);
    } finally {
      await shutdownRegistry.shutdown();
    }
  });

  test("isolates child ID reuse across two roots when the first root is stalled on an inline image write", async () => {
    const logger = createTestLogger();
    const rootAGate = Promise.withResolvers<{ path: string }>();
    const rootAStarted = Promise.withResolvers<void>();
    const openedRootIds: string[] = [];

    const harness = createProviderHarness({
      handleInput: async (input) => {
        if (input.type === "session.open") openedRootIds.push(input.sessionId);
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async ({ data }) => {
        if (data === "cm9vdEE=") {
          rootAStarted.resolve();
          return await rootAGate.promise;
        }
        return { path: `/tmp/paseo-attachments/${"4".repeat(64)}.png` };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const sessionA = await client.createSession({ provider: harness.registration.id, cwd: "/a" });
      const sessionB = await client.createSession({ provider: harness.registration.id, cwd: "/b" });
      const [rootAId, rootBId] = openedRootIds;

      const eventsA: AgentStreamEvent[] = [];
      const eventsB: AgentStreamEvent[] = [];
      sessionA.subscribe((event) => eventsA.push(event));
      sessionB.subscribe((event) => eventsB.push(event));

      // Open child C under root A, then stall root A on a slow inline image write.
      harness.emit({
        type: "session.opened",
        sessionId: "shared-child",
        parentSessionId: rootAId!,
        title: "Child under A",
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/a",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: rootAId!,
        item: {
          id: "stall-a",
          type: "tool_call",
          callId: "stall-a",
          name: "capture",
          detail: { type: "read", filePath: "/a/shot.png" },
          images: [{ type: "inline", data: "cm9vdEE=", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await rootAStarted.promise;

      // Provider closes child C under A (queued behind A's image write), then immediately reuses
      // the same child ID under root B and emits timeline events for B's child.
      harness.emit({ type: "session.closed", sessionId: "shared-child" });
      harness.emit({
        type: "session.opened",
        sessionId: "shared-child",
        parentSessionId: rootBId!,
        title: "Child under B",
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/b",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "shared-child",
        item: { type: "assistant_message", id: "b-child-msg", text: "Belongs to B" },
      });

      // Root B receives its child immediately while root A is still stalled.
      expect(eventsB).toEqual([
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "upsert",
            id: "shared-child",
            title: "Child under B",
            status: "running",
          }),
        }),
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "shared-child",
            item: expect.objectContaining({ text: "Belongs to B" }),
          }),
        }),
      ]);

      // Unblock root A so its queued close for the old child runs; root B's child must keep working.
      const rootAClosedChild = Promise.withResolvers<void>();
      sessionA.subscribe((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "upsert" &&
          event.event.id === "shared-child" &&
          event.event.status === "completed"
        ) {
          rootAClosedChild.resolve();
        }
      });
      rootAGate.resolve({ path: `/tmp/paseo-attachments/${"3".repeat(64)}.png` });
      await rootAClosedChild.promise;

      // Subsequent inline image from root B's child must still route to root B and never to root A.
      const bFollowUp = Promise.withResolvers<void>();
      sessionB.subscribe((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "tool_call" &&
          event.event.item.callId === "b-child-img"
        ) {
          bFollowUp.resolve();
        }
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "shared-child",
        item: {
          id: "b-child-img",
          type: "tool_call",
          callId: "b-child-img",
          name: "capture",
          detail: { type: "read", filePath: "/b/shot.png" },
          images: [{ type: "inline", data: "Y2hpbGRC", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await bFollowUp.promise;

      expect(eventsA).not.toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            item: expect.objectContaining({ text: "Belongs to B" }),
          }),
        }),
      );
      expect(eventsA).not.toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            item: expect.objectContaining({ callId: "b-child-img" }),
          }),
        }),
      );
      expect(eventsB).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "shared-child",
            item: expect.objectContaining({
              type: "tool_call",
              callId: "b-child-img",
              images: [
                { source: `/tmp/paseo-attachments/${"4".repeat(64)}.png`, mimeType: "image/png" },
              ],
            }),
          }),
        }),
      );

      await sessionA.close();
      await sessionB.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("releases provisional child routes and skips queued child image writes when session.open fails", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();
    const materializedPayloads: string[] = [];
    let failedOpenRequestId = "";
    let failedOpenRootId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type !== "session.open") return false;
        if (input.config.cwd === "/fail") {
          failedOpenRequestId = input.requestId;
          failedOpenRootId = input.sessionId;
          emit({
            type: "session.opened",
            requestId: input.requestId,
            sessionId: input.sessionId,
            capabilities: CAPABILITIES,
            restoration: "core",
            cwd: input.config.cwd,
          });
          emit({
            type: "timeline.item",
            sessionId: input.sessionId,
            item: {
              id: "stalled-open-img",
              type: "tool_call",
              callId: "stalled-open-img",
              name: "capture",
              detail: { type: "read", filePath: "/fail/root.png" },
              images: [{ type: "inline", data: "cm9vdEZhaWw=", mimeType: "image/png" }],
              status: "completed",
              error: null,
            },
          });
          emit({
            type: "session.opened",
            sessionId: "provisional-child",
            parentSessionId: input.sessionId,
            capabilities: CAPABILITIES,
            restoration: "parent",
            cwd: input.config.cwd,
          });
          emit({
            type: "timeline.item",
            sessionId: "provisional-child",
            item: {
              id: "discarded-child-img",
              type: "tool_call",
              callId: "discarded-child-img",
              name: "capture",
              detail: { type: "read", filePath: "/fail/child.png" },
              images: [{ type: "inline", data: "Y2hpbGRGYWls", mimeType: "image/png" }],
              status: "completed",
              error: null,
            },
          });
          return true;
        }
        return false;
      },
    });

    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async ({ data }) => {
        materializedPayloads.push(data);
        if (data === "cm9vdEZhaWw=") {
          rootStarted.resolve();
          return await rootGate.promise;
        }
        return { path: `/tmp/paseo-attachments/${"2".repeat(64)}.png` };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      // Keep the runtime alive with an unrelated healthy session.
      const healthy = await client.createSession({
        provider: harness.registration.id,
        cwd: "/healthy",
      });

      const failingOpen = client.createSession({
        provider: harness.registration.id,
        cwd: "/fail",
      });
      await rootStarted.promise;

      // Fail the open while the root image write is stalled and the provisional child write is queued.
      harness.emit({
        type: "request.failed",
        requestId: failedOpenRequestId,
        error: { message: "open aborted" },
      });
      await expect(failingOpen).rejects.toThrow("open aborted");

      // Unblock the stalled root write and verify the queued child image write never starts.
      rootGate.resolve({ path: `/tmp/paseo-attachments/${"1".repeat(64)}.png` });
      await nextTurn();
      expect(materializedPayloads).toEqual(["cm9vdEZhaWw="]);

      // A late stray event for the discarded provisional child must not trigger materialization either.
      harness.emit({
        type: "timeline.item",
        sessionId: "provisional-child",
        item: {
          id: "late-child-img",
          type: "tool_call",
          callId: "late-child-img",
          name: "capture",
          detail: { type: "read", filePath: "/fail/late.png" },
          images: [{ type: "inline", data: "bGF0ZQ==", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await nextTurn();
      expect(materializedPayloads).toEqual(["cm9vdEZhaWw="]);
      expect(failedOpenRootId).not.toBe("");

      await healthy.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("keeps a reopened restoration:'core' child routable and closable when the prior child closes via clearBinding", async () => {
    const logger = createTestLogger();
    const childImagePath = `/tmp/paseo-attachments/${"a".repeat(64)}.png`;
    let rootSessionId = "";
    const closedSessionIds: string[] = [];

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          rootSessionId = input.sessionId;
          return false;
        }
        if (input.type === "session.close") {
          closedSessionIds.push(input.sessionId);
          emit({ type: "session.closed", sessionId: input.sessionId });
          return true;
        }
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => ({ path: childImagePath }),
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      // Child #1 opens, closes via provider session.closed (leaving its entry in PluginAgentSession.children),
      // then child #2 opens with the same ID and restoration:"core".
      harness.emit({
        type: "session.opened",
        sessionId: "core-reused-child",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "core",
        cwd: "/repo",
      });
      harness.emit({ type: "session.closed", sessionId: "core-reused-child" });
      harness.emit({
        type: "session.opened",
        sessionId: "core-reused-child",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "core",
        cwd: "/repo",
      });

      const delivered = Promise.withResolvers<void>();
      session.subscribe((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "tool_call" &&
          event.event.item.callId === "core-child-img"
        ) {
          delivered.resolve();
        }
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "core-reused-child",
        item: {
          id: "core-child-img",
          type: "tool_call",
          callId: "core-child-img",
          name: "capture",
          detail: { type: "read", filePath: "/repo/child.png" },
          images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await delivered.promise;

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "core-reused-child",
            item: expect.objectContaining({
              type: "tool_call",
              callId: "core-child-img",
              images: [{ source: childImagePath, mimeType: "image/png" }],
            }),
          }),
        }),
      );

      // Closing the root calls clearBinding(), which closes child #1 (already closed by provider -> idempotent removeSession)
      // before closing child #2 (must still have its route so session.close completes cleanly without hanging).
      await session.close();
      expect(closedSessionIds).toEqual([rootSessionId, "core-reused-child"]);
    } finally {
      await registry.shutdown();
    }
  });

  test("releases provisional member counts when duplicate or orphaned child session.opened events are declined", async () => {
    const logger = createTestLogger();
    const rootGate = Promise.withResolvers<{ path: string }>();
    const rootStarted = Promise.withResolvers<void>();
    const materializedPayloads: string[] = [];
    let rootSessionId = "";

    const harness = createProviderHarness({
      handleInput: async (input) => {
        if (input.type === "session.open") rootSessionId = input.sessionId;
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async ({ data }) => {
        materializedPayloads.push(data);
        if (data === "c3RhbGw=") {
          rootStarted.resolve();
          return await rootGate.promise;
        }
        return { path: `/tmp/paseo-attachments/${"b".repeat(64)}.png` };
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });

      // Open child-1, emit a duplicate session.opened for child-1, then close child-1.
      harness.emit({
        type: "session.opened",
        sessionId: "dup-child",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({
        type: "session.opened",
        sessionId: "dup-child",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({ type: "session.closed", sessionId: "dup-child" });

      // After child-1 closes, a stray inline image for dup-child must not materialize (duplicate open did not leak refcount).
      harness.emit({
        type: "timeline.item",
        sessionId: "dup-child",
        item: {
          id: "after-dup-close",
          type: "tool_call",
          callId: "after-dup-close",
          name: "capture",
          detail: { type: "read", filePath: "/repo/dup.png" },
          images: [{ type: "inline", data: "ZHVw", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await nextTurn();
      expect(materializedPayloads).toEqual([]);

      // Stall root, queue parent child close followed by an orphaned grandchild session.opened referencing the closed parent.
      harness.emit({
        type: "session.opened",
        sessionId: "mid-parent",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({
        type: "timeline.item",
        sessionId: rootSessionId,
        item: {
          id: "stall-root",
          type: "tool_call",
          callId: "stall-root",
          name: "capture",
          detail: { type: "read", filePath: "/repo/stall.png" },
          images: [{ type: "inline", data: "c3RhbGw=", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await rootStarted.promise;

      harness.emit({ type: "session.closed", sessionId: "mid-parent" });
      harness.emit({
        type: "session.opened",
        sessionId: "orphan-grandchild",
        parentSessionId: "mid-parent",
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });

      rootGate.resolve({ path: `/tmp/paseo-attachments/${"c".repeat(64)}.png` });
      for await (const _ of session.streamHistory()) {
        // Drain ingress after root unblocks.
      }

      // Stray inline image for orphan-grandchild must not materialize because its declined open released its route.
      harness.emit({
        type: "timeline.item",
        sessionId: "orphan-grandchild",
        item: {
          id: "orphan-img",
          type: "tool_call",
          callId: "orphan-img",
          name: "capture",
          detail: { type: "read", filePath: "/repo/orphan.png" },
          images: [{ type: "inline", data: "b3JwaGFu", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await nextTurn();
      expect(materializedPayloads).toEqual(["c3RhbGw="]);

      await session.close();
    } finally {
      await registry.shutdown();
    }
  });

  test("keeps a live restoration:'core' child routable and closable when a repeated session.opened arrives after its parent closes", async () => {
    const logger = createTestLogger();
    const childImagePath = `/tmp/paseo-attachments/${"d".repeat(64)}.png`;
    let rootSessionId = "";
    const closedSessionIds: string[] = [];

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          rootSessionId = input.sessionId;
          return false;
        }
        if (input.type === "session.close") {
          closedSessionIds.push(input.sessionId);
          emit({ type: "session.closed", sessionId: input.sessionId });
          return true;
        }
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => ({ path: childImagePath }),
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });
      const events: AgentStreamEvent[] = [];
      session.subscribe((event) => events.push(event));

      // Open mid-parent under root and a restoration:"core" grandchild under mid-parent.
      harness.emit({
        type: "session.opened",
        sessionId: "mid-parent",
        parentSessionId: rootSessionId,
        capabilities: CAPABILITIES,
        restoration: "parent",
        cwd: "/repo",
      });
      harness.emit({
        type: "session.opened",
        sessionId: "surviving-core-child",
        parentSessionId: "mid-parent",
        capabilities: CAPABILITIES,
        restoration: "core",
        cwd: "/repo",
      });

      // Mid-parent closes while surviving-core-child stays open, then a repeated session.opened arrives for surviving-core-child.
      harness.emit({ type: "session.closed", sessionId: "mid-parent" });
      harness.emit({
        type: "session.opened",
        sessionId: "surviving-core-child",
        parentSessionId: "mid-parent",
        capabilities: CAPABILITIES,
        restoration: "core",
        cwd: "/repo",
      });

      const delivered = Promise.withResolvers<void>();
      session.subscribe((event) => {
        if (
          event.type === "provider_subagent" &&
          event.event.type === "timeline" &&
          event.event.item.type === "tool_call" &&
          event.event.item.callId === "surviving-child-img"
        ) {
          delivered.resolve();
        }
      });
      harness.emit({
        type: "timeline.item",
        sessionId: "surviving-core-child",
        item: {
          id: "surviving-child-img",
          type: "tool_call",
          callId: "surviving-child-img",
          name: "capture",
          detail: { type: "read", filePath: "/repo/surviving.png" },
          images: [{ type: "inline", data: "YWJj", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await delivered.promise;

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "provider_subagent",
          event: expect.objectContaining({
            type: "timeline",
            id: "surviving-core-child",
            item: expect.objectContaining({
              type: "tool_call",
              callId: "surviving-child-img",
              images: [{ source: childImagePath, mimeType: "image/png" }],
            }),
          }),
        }),
      );

      // Root teardown must still reach surviving-core-child cleanly without hanging.
      await session.close();
      expect(closedSessionIds).toEqual([rootSessionId, "surviving-core-child"]);
    } finally {
      await registry.shutdown();
    }
  });

  test("acknowledges session.interrupt immediately without waiting behind a stalled inline image write", async () => {
    const logger = createTestLogger();
    const imageGate = Promise.withResolvers<{ path: string }>();
    const imageStarted = Promise.withResolvers<void>();
    let rootSessionId = "";

    const harness = createProviderHarness({
      handleInput: async (input, emit) => {
        if (input.type === "session.open") {
          rootSessionId = input.sessionId;
          return false;
        }
        if (input.type === "session.interrupt") {
          emit({ type: "request.completed", requestId: input.requestId });
          return true;
        }
        return false;
      },
    });
    const registry = new PluginAgentClientRegistry(logger, {
      materializeImage: async () => {
        imageStarted.resolve();
        return await imageGate.promise;
      },
    });
    registry.replace([harness.registration]);

    try {
      const client = registry.clients()[harness.registration.id]!;
      const session = await client.createSession({
        provider: harness.registration.id,
        cwd: "/repo",
      });

      harness.emit({
        type: "timeline.item",
        sessionId: rootSessionId,
        item: {
          id: "slow-img",
          type: "tool_call",
          callId: "slow-img",
          name: "capture",
          detail: { type: "read", filePath: "/repo/slow.png" },
          images: [{ type: "inline", data: "c2xvdw==", mimeType: "image/png" }],
          status: "completed",
          error: null,
        },
      });
      await imageStarted.promise;

      // Interrupt must resolve while the inline image write is still blocked.
      await expect(session.interrupt()).resolves.toBeUndefined();

      imageGate.resolve({ path: `/tmp/paseo-attachments/${"e".repeat(64)}.png` });
      await session.close();
    } finally {
      await registry.shutdown();
    }
  });
});
