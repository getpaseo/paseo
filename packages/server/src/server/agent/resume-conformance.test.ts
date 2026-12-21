import path from "node:path";
import type { SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, test } from "vitest";

import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { AgentStorage } from "./agent-storage.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import type { ClaudeQueryFactory } from "./providers/claude/query.js";
import { CodexAppServerAgentClient } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { FakePi } from "./providers/pi/test-utils/fake-pi.js";
import { OmpAgentClient } from "./providers/omp/agent.js";
import { FakeOmp, type FakeOmpSession } from "./providers/omp/test-utils/fake-omp.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import {
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./providers/opencode/test-utils/test-opencode-harness.js";
import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";

async function withTempStorage<T>(
  prefix: string,
  fn: (ctx: {
    root: string;
    storage: AgentStorage;
    logger: ReturnType<typeof createTestLogger>;
  }) => Promise<T>,
): Promise<T> {
  const root = await createTempDir(prefix);
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  try {
    return await fn({ root, storage, logger });
  } finally {
    await storage.flush().catch(() => undefined);
    await removeTempDir(root);
  }
}

async function clearStoredConfig(
  storage: AgentStorage,
  agentId: string,
  options?: {
    providerOptions?: Record<string, unknown>;
    clearModeId?: boolean;
  },
) {
  const stored = await storage.get(agentId);
  if (!stored) throw new Error(`Missing stored record for ${agentId}`);
  await storage.upsert({
    ...stored,
    lastModeId: options?.clearModeId ? null : stored.lastModeId,
    config: options?.providerOptions ? { providerOptions: options.providerOptions } : {},
  });
  await storage.flush();
}

function findResumedLaunch<T extends { session?: string; noSession?: boolean }>(
  launches: readonly T[],
): T {
  const found = launches.find((launch) => Boolean(launch.session) && !launch.noSession);
  if (!found) {
    throw new Error("Expected a non-probe resumed launch");
  }
  return found;
}

function scheduleTurnCompletion(
  appServer: ReturnType<typeof createFakeCodexAppServer>,
  threadId: string,
) {
  queueMicrotask(() => {
    appServer.completeTurn({ threadId, status: "completed" });
  });
}

function findLastTurnStartParams(
  appServer: ReturnType<typeof createFakeCodexAppServer>,
): Record<string, unknown> {
  const requests = appServer.requests();
  for (let i = requests.length - 1; i >= 0; i -= 1) {
    if (requests[i]?.method === "turn/start") {
      return (requests[i]?.params ?? {}) as Record<string, unknown>;
    }
  }
  throw new Error("Expected a turn/start request");
}

function createFakeClaudeQueryFactory() {
  const launches: Array<{
    options: Record<string, unknown>;
    setModelCalls: Array<string | undefined>;
    flagSettingsCalls: Array<Record<string, unknown>>;
  }> = [];

  const queryFactory: ClaudeQueryFactory = (params) => {
    const launch = {
      options: params.options as unknown as Record<string, unknown>,
      setModelCalls: [] as Array<string | undefined>,
      flagSettingsCalls: [] as Array<Record<string, unknown>>,
    };
    launches.push(launch);

    const queue: SDKMessage[] = [];
    const state = { closed: false };
    let notify: (() => void) | null = null;

    const push = (msg: SDKMessage) => {
      queue.push(msg);
      notify?.();
      notify = null;
    };

    void (async () => {
      if (typeof params.prompt === "string") return;
      for await (const _message of params.prompt as AsyncIterable<SDKUserMessage>) {
        if (state.closed) break;
        push({
          type: "system",
          subtype: "init",
          session_id: String(params.options.resume ?? "claude-session-1"),
          model: String(params.options.model ?? "claude-sonnet-4-5"),
          permissionMode: "default",
          tools: [],
          mcp_servers: [],
          slash_commands: [],
          apiKeySource: "none",
          claude_code_version: "2.1.0",
          cwd: params.options.cwd ?? process.cwd(),
          uuid: "00000000-0000-4000-8000-000000000010",
        } as unknown as SDKMessage);
        push({
          type: "result",
          subtype: "success",
          session_id: String(params.options.resume ?? "claude-session-1"),
          result: "ok",
          duration_ms: 1,
          duration_api_ms: 1,
          is_error: false,
          num_turns: 1,
          total_cost_usd: 0,
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          uuid: "00000000-0000-4000-8000-000000000011",
        } as unknown as SDKMessage);
      }
    })();

    const iterator: AsyncGenerator<SDKMessage, void> = {
      async next() {
        while (queue.length === 0) {
          if (state.closed) return { done: true, value: undefined };
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
        return { done: false, value: queue.shift()! };
      },
      async return() {
        state.closed = true;
        notify?.();
        return { done: true, value: undefined };
      },
      async throw(error) {
        state.closed = true;
        notify?.();
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    return Object.assign(iterator, {
      setModel: async (model?: string) => {
        launch.setModelCalls.push(model);
      },
      setPermissionMode: async () => {},
      applyFlagSettings: async (settings: Record<string, unknown>) => {
        launch.flagSettingsCalls.push(settings);
      },
      supportedCommands: async () => [],
      supportedModels: async () => [],
      interrupt: async () => {},
      close: () => {
        state.closed = true;
        notify?.();
      },
    }) as unknown as ReturnType<ClaudeQueryFactory>;
  };

  return { queryFactory, launches };
}

function collectAgentStreamEvents(
  manager: AgentManager,
  agentId: string,
): {
  events: AgentStreamEvent[];
  unsubscribe: () => void;
} {
  const events: AgentStreamEvent[] = [];
  const unsubscribe = manager.subscribe((event) => {
    if (event.type === "agent_stream" && event.agentId === agentId) {
      events.push(event.event);
    }
  });
  return { events, unsubscribe };
}

function setupPiConformanceSessions(
  pi: FakePi,
  root: string,
  defaultModel: Parameters<FakePi["queueSessionSetup"]>[0] extends (session: infer S) => void
    ? S extends { models: Array<infer M> }
      ? M
      : never
    : never,
  oldModel: typeof defaultModel,
) {
  pi.queueSessionSetup((session) => {
    session.state = {
      ...session.state,
      sessionId: "pi-1",
      sessionFile: path.join(root, "pi-1.jsonl"),
      model: oldModel,
      thinkingLevel: "high",
    };
    session.models = [defaultModel, oldModel];
  });
  pi.queueSessionSetup((session) => {
    session.state = {
      ...session.state,
      sessionId: "pi-1",
      sessionFile: path.join(root, "pi-1.jsonl"),
      model: oldModel,
      thinkingLevel: "medium",
    };
    session.models = [defaultModel, oldModel];
    session.setModelResult = defaultModel;
  });
  pi.queueSessionSetup((session) => {
    session.state = { ...session.state, model: defaultModel };
  });
}

function setupOmpConformanceSessions(
  omp: FakeOmp,
  root: string,
  defaultModel: { provider: string; id: string },
  oldModel: { provider: string; id: string },
): () => FakeOmpSession {
  let resumedSession!: FakeOmpSession;
  omp.queueSessionSetup((session) => {
    session.state = {
      ...session.state,
      sessionId: "omp-1",
      sessionFile: path.join(root, "omp-1.jsonl"),
      model: oldModel,
      thinkingLevel: "high",
      fastModeEnabled: true,
      fastModeActive: true,
    };
    session.models = [defaultModel, oldModel];
  });
  omp.queueSessionSetup((session) => {
    resumedSession = session;
    session.state = {
      ...session.state,
      sessionId: "omp-1",
      sessionFile: path.join(root, "omp-1.jsonl"),
      model: oldModel,
      thinkingLevel: "medium",
      fastModeEnabled: true,
      fastModeActive: true,
    };
    session.models = [defaultModel, oldModel];
    session.setModelResult = defaultModel;
  });
  omp.queueSessionSetup((session) => {
    session.state = { ...session.state, model: defaultModel };
  });
  return () => resumedSession;
}

describe("AgentManager.resumeAgentFromRecord", () => {
  test("reads handle, config, timestamps, and attention inside the lane, strips config metadata, and passes authoritativeConfig", async () => {
    await withTempStorage("resume-conformance-lane-", async ({ root, storage, logger }) => {
      const base = createTestAgentClient("pi");
      const received: Array<{
        handle: AgentPersistenceHandle;
        overrides?: Partial<AgentSessionConfig>;
        options?: AgentResumeSessionOptions;
      }> = [];
      let releaseClose!: () => void;
      let closeEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        closeEntered = resolve;
      });
      let shouldHoldClose = false;

      const wrapClose = (session: { close: () => Promise<void> }) => {
        const originalClose = session.close.bind(session);
        session.close = async () => {
          if (shouldHoldClose) {
            shouldHoldClose = false;
            closeEntered();
            await new Promise<void>((resolve) => {
              releaseClose = resolve;
            });
          }
          await originalClose();
        };
      };

      const client: AgentClient = {
        provider: base.provider,
        capabilities: base.capabilities,
        createSession: async (config, ctx) => {
          const session = await base.createSession(config, ctx);
          wrapClose(session);
          session.describePersistence = () => ({
            provider: "pi",
            sessionId: "native-1",
            nativeHandle: "/tmp/native-1.jsonl",
            metadata: {
              cwd: root,
              model: "stale-model",
              thinkingOptionId: "high",
              modeId: "plan",
              providerOptions: { stale: true },
              systemPrompt: "stale prompt",
              claudePromptSnapshot: { sessionId: "native-1", hash: "keep-me" },
              bridgedTools: ["tool_a"],
            },
          });
          return session;
        },
        resumeSession: async (handle, overrides, ctx, options) => {
          received.push({ handle, overrides, options });
          const session = await base.resumeSession(handle, overrides, ctx, options);
          wrapClose(session);
          return session;
        },
        fetchCatalog: (opts) => base.fetchCatalog(opts),
        isAvailable: () => base.isAvailable(),
      };

      const manager = new AgentManager({
        clients: { pi: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001001";
      await manager.createAgent(
        {
          provider: "pi",
          cwd: root,
          model: "stale-model",
          thinkingOptionId: "high",
          modeId: "plan",
          systemPrompt: "stale prompt",
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      shouldHoldClose = true;
      await manager.resumeAgentFromRecord(agentId);
      const closing = manager.closeAgent(agentId);
      await entered;

      // Mutate the persisted record right as closeAgent flushes its snapshot inside the lane.
      const originalApplySnapshot = storage.applySnapshot.bind(storage);
      let patchAfterClose = true;
      storage.applySnapshot = async (snapshot) => {
        await originalApplySnapshot(snapshot);
        if (!patchAfterClose) return;
        patchAfterClose = false;
        const stored = await storage.get(agentId);
        if (!stored) throw new Error("Expected stored record");
        await storage.upsert({
          ...stored,
          lastModeId: null,
          config: {},
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: "2026-02-01T00:00:00.000Z",
        });
        await storage.flush();
      };

      const resuming = manager.resumeAgentFromRecord(agentId);
      releaseClose();
      await closing;
      const resumed = await resuming;
      storage.applySnapshot = originalApplySnapshot;

      const last = received.at(-1)!;
      expect(last.options).toMatchObject({ authoritativeConfig: true });
      expect(last.handle.metadata).toEqual({
        cwd: root,
        claudePromptSnapshot: { sessionId: "native-1", hash: "keep-me" },
        bridgedTools: ["tool_a"],
      });
      expect(last.overrides?.model).toBeUndefined();
      expect(last.overrides?.thinkingOptionId).toBeUndefined();
      expect(last.overrides?.modeId).toBeUndefined();
      expect(last.overrides?.systemPrompt).toBeUndefined();
      expect(resumed.attention.requiresAttention).toBe(true);
      await manager.closeAgent(agentId);
    });
  });

  test("explicit handle-based resumeAgentFromPersistence preserves partial-override semantics", async () => {
    await withTempStorage("resume-conformance-partial-", async ({ root, storage, logger }) => {
      const base = createTestAgentClient("pi");
      const received: Array<{
        handle: AgentPersistenceHandle;
        overrides?: Partial<AgentSessionConfig>;
        options?: AgentResumeSessionOptions;
      }> = [];
      const client: AgentClient = {
        provider: base.provider,
        capabilities: base.capabilities,
        createSession: (config, ctx) => base.createSession(config, ctx),
        resumeSession: async (handle, overrides, ctx, options) => {
          received.push({ handle, overrides, options });
          return await base.resumeSession(handle, overrides, ctx, options);
        },
        fetchCatalog: (opts) => base.fetchCatalog(opts),
        isAvailable: () => base.isAvailable(),
      };
      const manager = new AgentManager({
        clients: { pi: client },
        registry: storage,
        logger,
      });

      const handle: AgentPersistenceHandle = {
        provider: "pi",
        sessionId: "native-partial",
        nativeHandle: "/tmp/native-partial.jsonl",
        metadata: {
          cwd: root,
          model: "kept-model",
          thinkingOptionId: "high",
        },
      };
      const agent = await manager.resumeAgentFromPersistence(handle, { cwd: root });
      expect(received[0]?.options?.authoritativeConfig).toBeUndefined();
      expect(received[0]?.handle.metadata).toMatchObject({
        model: "kept-model",
        thinkingOptionId: "high",
      });
      expect(received[0]?.overrides).toMatchObject({
        model: "kept-model",
        thinkingOptionId: "high",
      });
      await manager.closeAgent(agent.id);
    });
  });
});

describe("Provider disk round-trip resume conformance", () => {
  test("Claude: set -> close -> clear -> resume resets model/thinking/mode/options, invalidates persistence on thinking change, and never wedges on incompatible stored config", async () => {
    await withTempStorage("resume-conformance-claude-", async ({ root, storage, logger }) => {
      const { queryFactory, launches } = createFakeClaudeQueryFactory();
      const client = new ClaudeAgentClient({
        logger,
        queryFactory,
        resolveBinary: async () => "/test/claude/bin",
      });
      const manager = new AgentManager({
        clients: { claude: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001101";
      await manager.createAgent(
        {
          provider: "claude",
          cwd: root,
          model: "claude-opus-4-6",
          thinkingOptionId: "high",
          modeId: "acceptEdits",
          providerOptions: { fast_mode: true },
        },
        agentId,
        { workspaceId: "ws-1" },
      );

      await manager.runAgent(agentId, "hi");
      await manager.setAgentThinkingOption(agentId, "low");
      expect(manager.getAgent(agentId)?.persistence?.metadata?.thinkingOptionId).toBe("low");

      await manager.setAgentModel(agentId, null);
      expect(manager.getAgent(agentId)?.runtimeInfo?.model).toBeNull();

      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      const beforeClear = await storage.get(agentId);
      await storage.upsert({
        ...beforeClear!,
        persistence: {
          ...beforeClear!.persistence!,
          metadata: {
            ...beforeClear!.persistence!.metadata,
            model: "claude-opus-4-6",
            thinkingOptionId: "high",
            modeId: "acceptEdits",
          },
        },
        lastModeId: null,
        config: {},
      });
      await storage.flush();

      const resumed = await manager.resumeAgentFromRecord(agentId);
      expect(resumed.config.model).toBeUndefined();
      expect(resumed.config.thinkingOptionId).toBeUndefined();
      expect(resumed.config.modeId).toBe("default");
      expect(resumed.runtimeInfo?.model).toBeNull();
      await manager.closeAgent(agentId);

      // Incompatible stored config must NOT wedge resumeSession / constructor.
      const badStored = await storage.get(agentId);
      await storage.upsert({
        ...badStored!,
        config: {
          model: "claude-fable-5",
          thinkingOptionId: "off",
        },
      });
      await storage.flush();

      await manager.resumeAgentFromRecord(agentId);
      const { events, unsubscribe } = collectAgentStreamEvents(manager, agentId);
      try {
        await manager.runAgent(agentId, "trigger validation");
      } catch {
        // Error may either reject or emit turn_failed.
      } finally {
        unsubscribe();
      }
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn_failed",
          error: expect.stringContaining(
            "Thinking option 'off' is not available for model 'claude-fable-5'",
          ),
        }),
      );

      await manager.setAgentModel(agentId, "claude-sonnet-4-5");
      await manager.setAgentThinkingOption(agentId, "medium");
      await manager.runAgent(agentId, "recovered");
      expect(launches.at(-1)?.options.model).toBe("claude-sonnet-4-5");
      await manager.closeAgent(agentId);
    });
  });

  test("Codex: set -> close -> clear -> resume does not pin stale model or reasoning_effort on resumed thread or collaboration mode", async () => {
    await withTempStorage("resume-conformance-codex-", async ({ root, storage, logger }) => {
      const createAppServer = createFakeCodexAppServer();
      const resumeAppServer = createFakeCodexAppServer({
        "thread/resume": () => ({
          thread: { id: "codex-thread-1" },
          model: "gpt-old-pinned",
          reasoningEffort: "xhigh",
          collaborationMode: {
            mode: "plan",
            settings: {
              model: "gpt-old-pinned",
              reasoning_effort: "xhigh",
            },
          },
        }),
        "model/list": () => ({
          data: [
            {
              id: "gpt-default",
              model: "gpt-default",
              isDefault: true,
              defaultReasoningEffort: "medium",
            },
          ],
        }),
        "collaborationMode/list": () => ({
          data: [
            {
              name: "plan",
              mode: "plan",
              model: "gpt-old-pinned",
              reasoning_effort: "xhigh",
            },
          ],
        }),
        "turn/start": () => {
          scheduleTurnCompletion(resumeAppServer, "codex-thread-1");
          return { turn: { id: "turn-1" } };
        },
      });
      let spawnCount = 0;
      const client = new CodexAppServerAgentClient(logger, undefined, {
        appServerProcess: {
          resolvePrefix: async () => ({ command: "codex", args: [] }),
          spawn: () => (spawnCount++ === 0 ? createAppServer.child : resumeAppServer.child),
        },
      });
      const internalClient = client as unknown as {
        goalsEnabledPromise: Promise<boolean> | null;
        autoReviewEnabledPromise: Promise<boolean> | null;
      };
      internalClient.goalsEnabledPromise = Promise.resolve(false);
      internalClient.autoReviewEnabledPromise = Promise.resolve(false);
      const manager = new AgentManager({
        clients: { codex: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001201";
      await manager.createAgent(
        {
          provider: "codex",
          cwd: root,
          model: "gpt-old-pinned",
          thinkingOptionId: "xhigh",
          providerOptions: { plan_mode: true },
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      const stored = await storage.get(agentId);
      await storage.upsert({
        ...stored!,
        persistence: {
          provider: "codex",
          sessionId: "codex-thread-1",
          nativeHandle: "codex-thread-1",
          metadata: {
            cwd: root,
            model: "gpt-old-pinned",
            thinkingOptionId: "xhigh",
          },
        },
        config: {
          providerOptions: { plan_mode: true },
        },
      });
      await storage.flush();

      await manager.resumeAgentFromRecord(agentId);
      await manager.runAgent(agentId, "after clear");
      const sent = findLastTurnStartParams(resumeAppServer);
      expect(sent.model).toBe("gpt-default");
      expect(sent.effort).toBe("medium");
      expect(sent.collaborationMode).toMatchObject({
        mode: "plan",
        settings: {
          model: "gpt-default",
          reasoning_effort: "medium",
        },
      });

      await manager.setAgentModel(agentId, null);
      await manager.setAgentThinkingOption(agentId, null);
      await manager.runAgent(agentId, "after mid-session clear");
      const afterClear = findLastTurnStartParams(resumeAppServer);
      expect(afterClear.model).toBeUndefined();
      expect(afterClear.effort).toBeUndefined();
      expect(
        (afterClear.collaborationMode as { settings: Record<string, unknown> }).settings.model,
      ).toBe("gpt-default");
      expect(
        (afterClear.collaborationMode as { settings: Record<string, unknown> }).settings
          .reasoning_effort,
      ).toBeUndefined();
      await manager.closeAgent(agentId);
    });
  });

  test("Pi: set -> close -> clear -> resume resets model to default, resets --thinking to default, and clears modeId", async () => {
    await withTempStorage("resume-conformance-pi-", async ({ root, storage, logger }) => {
      const pi = new FakePi();
      const defaultModel = {
        provider: "openrouter",
        id: "default-model",
        name: "Default",
        api: "openai",
        baseUrl: "https://example.invalid",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8_192,
      };
      const oldModel = { ...defaultModel, id: "old-model", name: "Old" };
      setupPiConformanceSessions(pi, root, defaultModel, oldModel);

      const client = new PiRpcAgentClient({ logger, runtime: pi });
      const manager = new AgentManager({
        clients: { pi: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001301";
      await manager.createAgent(
        {
          provider: "pi",
          cwd: root,
          model: "openrouter/old-model",
          thinkingOptionId: "high",
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      await clearStoredConfig(storage, agentId, { clearModeId: true });

      const resumed = await manager.resumeAgentFromRecord(agentId);
      const resumeLaunch = findResumedLaunch(pi.recordedLaunches);
      expect(resumeLaunch.thinkingOptionId).toBe("medium");
      expect(resumed.config.modeId).toBeUndefined();
      expect(resumed.runtimeInfo?.model).toBe("openrouter/default-model");
      await manager.closeAgent(agentId);
    });
  });

  test("OMP: set -> close -> clear -> resume resets model to default, --thinking to default, modeId, and fast_mode off", async () => {
    await withTempStorage("resume-conformance-omp-", async ({ root, storage, logger }) => {
      const omp = new FakeOmp();
      const defaultModel = { provider: "openrouter", id: "default-model" };
      const oldModel = { provider: "openrouter", id: "old-model" };
      const getResumedSession = setupOmpConformanceSessions(omp, root, defaultModel, oldModel);

      const client = new OmpAgentClient({ logger, runtime: omp });
      const manager = new AgentManager({
        clients: { omp: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001401";
      await manager.createAgent(
        {
          provider: "omp",
          cwd: root,
          model: "openrouter/old-model",
          thinkingOptionId: "high",
          modeId: "write",
          providerOptions: { fast_mode: true },
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      await clearStoredConfig(storage, agentId, { clearModeId: true });

      const resumed = await manager.resumeAgentFromRecord(agentId);
      const resumeLaunch = findResumedLaunch(omp.recordedLaunches);
      expect(resumeLaunch.thinkingOptionId).toBe("medium");
      expect(resumeLaunch.modeId).toBe("full");
      expect(resumed.runtimeInfo?.model).toBe("openrouter/default-model");
      expect(getResumedSession().setFastModeRequests).toContain(false);
      await manager.closeAgent(agentId);
    });
  });

  test("OpenCode v1: set -> close -> clear -> resume appends active agent default rules instead of no-op []", async () => {
    await withTempStorage("resume-conformance-opencode-v1-", async ({ root, storage, logger }) => {
      const runtime = new TestOpenCodeHarness();
      const createClient = new TestOpenCodeClient();
      createClient.sessionCreateResponse = {
        data: { id: "ses_oc1", directory: root, title: null },
      };
      const defaultRules = [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "doom_loop", pattern: "*", action: "ask" },
      ];
      const resumeClient = new TestOpenCodeClient();
      resumeClient.sessionGetResponse = {
        data: {
          id: "ses_oc1",
          directory: root,
          title: null,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
        },
      };
      resumeClient.appAgentsResponse = {
        data: [{ name: "build", permission: defaultRules }],
      };
      runtime.enqueueClient(createClient);
      runtime.enqueueClient(resumeClient);

      const client = new OpenCodeAgentClient(logger, undefined, {
        serverManager: runtime,
        createClient: runtime.createClient,
      });
      const manager = new AgentManager({
        clients: { opencode: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001501";
      await manager.createAgent(
        {
          provider: "opencode",
          cwd: root,
          model: "test/old",
          thinkingOptionId: "high",
          modeId: "plan",
          providerOptions: { permission: { bash: "deny" } },
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      await clearStoredConfig(storage, agentId, { clearModeId: true });

      const resumed = await manager.resumeAgentFromRecord(agentId);
      expect(resumed.config.model).toBeUndefined();
      expect(resumed.config.thinkingOptionId).toBeUndefined();
      expect(resumed.config.modeId).toBeUndefined();
      expect(resumeClient.calls.sessionUpdate).toEqual([
        expect.objectContaining({
          sessionID: "ses_oc1",
          permission: defaultRules,
        }),
      ]);
      await manager.closeAgent(agentId);
    });
  });

  test("OpenCode v2: set -> close -> clear -> resume replaces permissions with [], resets model to default, and clears variant", async () => {
    await withTempStorage("resume-conformance-opencode-v2-", async ({ root, storage, logger }) => {
      const harness = new V2Harness();
      harness.info.location.directory = root;
      harness.info.model = { providerID: "test", id: "old", variant: "high" };
      const updates: Array<{ sessionID: string; permissions?: unknown }> = [];
      const modelSwitches: Array<{ sessionID: string; model: unknown }> = [];
      (
        harness.api.session as {
          update: (input: { sessionID: string; permissions?: unknown }) => Promise<void>;
        }
      ).update = async (input) => {
        updates.push(input);
      };
      harness.api.session.switchModel = async (input) => {
        modelSwitches.push(input);
      };
      harness.api.model.default = async () => ({
        location: harness.info.location,
        data: { providerID: "test", id: "default" },
      });

      const client = new OpenCodeV2AgentClient({
        logger,
        runtime: harness.runtime,
      });
      const manager = new AgentManager({
        clients: { opencode: client },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001601";
      await manager.createAgent(
        {
          provider: "opencode",
          cwd: root,
          model: "test/old",
          thinkingOptionId: "high",
          providerOptions: { permission: { bash: "deny" } },
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(agentId);
      await manager.flush();
      await storage.flush();

      await clearStoredConfig(storage, agentId, { clearModeId: true });

      await manager.resumeAgentFromRecord(agentId);
      expect(updates).toEqual([{ sessionID: "session", permissions: [] }]);
      expect(modelSwitches).toEqual([
        { sessionID: "session", model: { providerID: "test", id: "default" } },
      ]);
      await manager.closeAgent(agentId);
    });
  });

  test("ACP: authoritative resume ignores stale config keys in handle.metadata", async () => {
    await withTempStorage("resume-conformance-acp-", async ({ root, storage, logger }) => {
      const seenConfigs: Array<AgentSessionConfig | undefined> = [];
      const fakeSession = createTestAgentClient("copilot");
      const acpLike: AgentClient = {
        provider: "copilot",
        capabilities: fakeSession.capabilities,
        createSession: (config, ctx) => fakeSession.createSession(config, ctx),
        resumeSession: async (handle, overrides, ctx, options) => {
          seenConfigs.push(overrides as AgentSessionConfig);
          expect(options?.authoritativeConfig).toBe(true);
          return fakeSession.resumeSession(handle, overrides, ctx, options);
        },
        fetchCatalog: (opts) => fakeSession.fetchCatalog(opts),
        isAvailable: () => fakeSession.isAvailable(),
      };
      const testManager = new AgentManager({
        clients: { copilot: acpLike },
        registry: storage,
        logger,
      });

      const agentId = "00000000-0000-4000-8000-000000001701";
      await testManager.createAgent(
        {
          provider: "copilot",
          cwd: root,
          model: "stale-acp-model",
          thinkingOptionId: "high",
          modeId: "plan",
        },
        agentId,
        { workspaceId: "ws-1" },
      );
      await testManager.closeAgent(agentId);
      await testManager.flush();
      await storage.flush();

      await clearStoredConfig(storage, agentId, { clearModeId: true });

      const resumed = await testManager.resumeAgentFromRecord(agentId);
      expect(seenConfigs.at(-1)?.model).toBeUndefined();
      expect(seenConfigs.at(-1)?.thinkingOptionId).toBeUndefined();
      expect(seenConfigs.at(-1)?.modeId).toBeUndefined();
      expect(resumed.config.model).toBeUndefined();
      await testManager.closeAgent(agentId);
    });
  });
});
