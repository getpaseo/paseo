import path from "node:path";
import { describe, expect, test } from "vitest";

import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import {
  createInitMessage,
  createQueryFactoryForTurns,
  createSuccessResult,
} from "./providers/claude/test-utils/query-factory.js";
import { CodexAppServerAgentClient } from "./providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import type { PiModel } from "./providers/pi/rpc-types.js";
import { FakePi, type FakePiSession } from "./providers/pi/test-utils/fake-pi.js";
import { OmpAgentClient } from "./providers/omp/agent.js";
import { FakeOmp, type FakeOmpSession } from "./providers/omp/test-utils/fake-omp.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import {
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./providers/opencode/test-utils/test-opencode-harness.js";
import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";
import { GenericACPAgentClient } from "./providers/generic-acp-agent.js";
import {
  readControllableAcpLog,
  writeControllableAcpScript,
} from "./providers/test-utils/controllable-acp-script.js";

async function withTempStorage<T>(
  prefix: string,
  fn: (ctx: {
    root: string;
    storageDir: string;
    storage: AgentStorage;
    reopenStorage: () => AgentStorage;
    logger: ReturnType<typeof createTestLogger>;
  }) => Promise<T>,
): Promise<T> {
  const root = await createTempDir(prefix);
  const storageDir = path.join(root, "agents");
  const logger = createTestLogger();
  const opened: AgentStorage[] = [];
  const reopenStorage = () => {
    const next = new AgentStorage(storageDir, logger);
    opened.push(next);
    return next;
  };
  const storage = reopenStorage();
  try {
    return await fn({ root, storageDir, storage, reopenStorage, logger });
  } finally {
    await Promise.all(opened.map((store) => store.flush().catch(() => undefined)));
    await removeTempDir(root);
  }
}

async function clearStoredConfigOnDisk(
  storageDir: string,
  logger: ReturnType<typeof createTestLogger>,
  agentId: string,
  options?: {
    providerOptions?: Record<string, unknown>;
    clearModeId?: boolean;
  },
) {
  const disk = new AgentStorage(storageDir, logger);
  const stored = await disk.get(agentId);
  if (!stored) throw new Error(`Missing stored record for ${agentId}`);
  await disk.upsert({
    ...stored,
    lastModeId: options?.clearModeId ? null : stored.lastModeId,
    config: options?.providerOptions ? { providerOptions: options.providerOptions } : {},
  });
  await disk.flush();
}

function withAvailableClient(client: AgentClient): AgentClient {
  return {
    provider: client.provider,
    capabilities: client.capabilities,
    createSession: (config, launch, options) => client.createSession(config, launch, options),
    resumeSession: (handle, overrides, launch, options) =>
      client.resumeSession(handle, overrides, launch, options),
    fetchCatalog: (options, context) => client.fetchCatalog(options, context),
    isAvailable: async () => true,
    checkAvailability: async () => ({ status: "available" }),
  };
}

async function runStoredClearResumeJourney(input: {
  prefix: string;
  agentId: string;
  startConfig: Omit<AgentSessionConfig, "cwd">;
  createClient: (ctx: { root: string; logger: ReturnType<typeof createTestLogger> }) => AgentClient;
  clearOptions?: {
    providerOptions?: Record<string, unknown>;
    clearModeId?: boolean;
  };
  beforeClear?: (ctx: {
    root: string;
    storageDir: string;
    logger: ReturnType<typeof createTestLogger>;
    agentId: string;
    stored: NonNullable<Awaited<ReturnType<AgentStorage["get"]>>>;
  }) => Promise<void>;
  verify: (ctx: {
    root: string;
    logger: ReturnType<typeof createTestLogger>;
    client: AgentClient;
    manager: AgentManager;
    resumed: Awaited<ReturnType<AgentManager["loadAgentFromRecord"]>>;
  }) => Promise<void>;
}) {
  await withTempStorage(
    input.prefix,
    async ({ root, storageDir, storage, reopenStorage, logger }) => {
      const client = input.createClient({ root, logger });
      const manager = new AgentManager({
        clients: { [client.provider]: client },
        registry: storage,
        logger,
      });

      await manager.createAgent(
        {
          ...input.startConfig,
          cwd: root,
        },
        input.agentId,
        { workspaceId: "ws-1" },
      );
      await manager.closeAgent(input.agentId);
      await manager.flush();
      await storage.flush();

      const disk = new AgentStorage(storageDir, logger);
      const stored = await disk.get(input.agentId);
      if (!stored) throw new Error(`Missing stored record for ${input.agentId}`);
      await input.beforeClear?.({ root, storageDir, logger, agentId: input.agentId, stored });

      await clearStoredConfigOnDisk(storageDir, logger, input.agentId, input.clearOptions);

      const reloadedManager = new AgentManager({
        clients: { [client.provider]: client },
        registry: reopenStorage(),
        logger,
      });
      const resumed = await reloadedManager.loadAgentFromRecord(input.agentId);
      try {
        await input.verify({ root, logger, client, manager: reloadedManager, resumed });
      } finally {
        await reloadedManager.closeAgent(input.agentId).catch(() => undefined);
      }
    },
  );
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

function createClaudeTurn(sessionId: string): Array<Record<string, unknown>> {
  return [
    createInitMessage(sessionId),
    createSuccessResult({ session_id: sessionId, result: "ok" }),
  ];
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

function configureResetModelRuntime<
  TModel extends { provider: string; id: string },
  TSession extends {
    state: Record<string, unknown>;
    models: TModel[];
    setModelResult?: TModel | null;
  },
  TInput extends { session?: string; noSession?: boolean },
>(
  runtime: { setSessionSetup: (setup: (session: TSession, input: TInput) => void) => void },
  input: {
    sessionId: string;
    root: string;
    defaultModel: TModel;
    oldModel: TModel;
    extraState?: Record<string, unknown>;
  },
): { getResumedSession: () => TSession } {
  let resumedSession!: TSession;
  const sessionFile = path.join(input.root, `${input.sessionId}.jsonl`);
  const baseState = {
    sessionId: input.sessionId,
    sessionFile,
    model: input.oldModel,
    ...input.extraState,
  };
  runtime.setSessionSetup((session, startInput) => {
    session.models = [input.defaultModel, input.oldModel];
    if (startInput.noSession) {
      session.state = { ...session.state, model: input.defaultModel };
      return;
    }
    if (startInput.session) {
      resumedSession = session;
      session.state = {
        ...session.state,
        ...baseState,
        thinkingLevel: "medium",
      };
      session.setModelResult = input.defaultModel;
      return;
    }
    session.state = {
      ...session.state,
      ...baseState,
      thinkingLevel: "high",
    };
  });
  return { getResumedSession: () => resumedSession };
}

function setupPiConformanceSessions(
  pi: FakePi,
  root: string,
  defaultModel: PiModel,
  oldModel: PiModel,
): () => FakePiSession {
  return configureResetModelRuntime(pi, { sessionId: "pi-1", root, defaultModel, oldModel })
    .getResumedSession;
}

function setupOmpConformanceSessions(
  omp: FakeOmp,
  root: string,
  defaultModel: { provider: string; id: string },
  oldModel: { provider: string; id: string },
): () => FakeOmpSession {
  return configureResetModelRuntime(omp, {
    sessionId: "omp-1",
    root,
    defaultModel,
    oldModel,
    extraState: { fastModeEnabled: true, fastModeActive: true },
  }).getResumedSession;
}

async function readRecordedAcpMethods(logPath: string): Promise<string[]> {
  return (await readControllableAcpLog(logPath))
    .map((entry) => entry.method)
    .filter((method) => method !== "initialize");
}

async function runQueuedStoredLoad(input: {
  storageDir: string;
  logger: ReturnType<typeof createTestLogger>;
  client: AgentClient;
  agentId: string;
  mutateRecord: (
    record: NonNullable<Awaited<ReturnType<AgentStorage["get"]>>>,
  ) => NonNullable<Awaited<ReturnType<AgentStorage["get"]>>>;
}) {
  const freshStorage = new AgentStorage(input.storageDir, input.logger);
  let releaseGate!: () => void;
  let gateEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    gateEntered = resolve;
  });
  let holdNextGet = true;
  let gateReleased = false;
  let readsWhileHeld = 0;
  const gatedRegistry = Object.create(freshStorage) as AgentStorage;
  gatedRegistry.get = async (id: string) => {
    if (!gateReleased) {
      readsWhileHeld += 1;
    }
    if (holdNextGet) {
      holdNextGet = false;
      gateEntered();
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
    }
    return await freshStorage.get(id);
  };
  let mutateOnUpsert = true;
  const originalUpsert = freshStorage.upsert.bind(freshStorage);
  gatedRegistry.upsert = async (record) => {
    await originalUpsert(record);
    if (mutateOnUpsert && record.id === input.agentId) {
      mutateOnUpsert = false;
      await originalUpsert(input.mutateRecord(record));
      await freshStorage.flush();
    }
  };

  const manager = new AgentManager({
    clients: { [input.client.provider]: input.client },
    registry: gatedRegistry,
    logger: input.logger,
  });
  const queuedMeta = manager.setMetadata(input.agentId, { afterClose: true });
  await entered;
  const loading = manager.loadAgentFromRecord(input.agentId);
  gateReleased = true;
  releaseGate();
  await queuedMeta;
  const loaded = await loading;
  return { manager, loaded, readsWhileHeld, freshStorage };
}

describe("AgentManager.loadAgentFromRecord", () => {
  test("reads handle, config, timestamps, and attention inside the lane, strips config metadata, and passes authoritativeConfig", async () => {
    await withTempStorage(
      "resume-conformance-lane-",
      async ({ root, storageDir, storage, logger }) => {
        const base = createTestAgentClient("pi");
        const received: Array<{
          handle: AgentPersistenceHandle;
          overrides?: Partial<AgentSessionConfig>;
          options?: AgentResumeSessionOptions;
        }> = [];
        const client: AgentClient = {
          provider: base.provider,
          capabilities: base.capabilities,
          createSession: async (config, ctx) => {
            const session = await base.createSession(config, ctx);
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
            return await base.resumeSession(handle, overrides, ctx, options);
          },
          fetchCatalog: (opts) => base.fetchCatalog(opts),
          isAvailable: () => base.isAvailable(),
        };

        const seedManager = new AgentManager({
          clients: { pi: client },
          registry: storage,
          logger,
        });
        const agentId = "00000000-0000-4000-8000-000000001001";
        await seedManager.createAgent(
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
        await seedManager.closeAgent(agentId);
        await seedManager.flush();
        await storage.flush();

        const updatedAt = "2099-02-02T03:04:05.000Z";
        const {
          manager,
          loaded: resumed,
          readsWhileHeld,
          freshStorage,
        } = await runQueuedStoredLoad({
          storageDir,
          logger,
          client,
          agentId,
          mutateRecord: (record) => ({
            ...record,
            persistence: {
              ...record.persistence!,
              sessionId: "native-updated",
              nativeHandle: "/tmp/native-updated.jsonl",
            },
            lastModeId: null,
            config: {},
            updatedAt,
            lastActivityAt: updatedAt,
            requiresAttention: true,
            attentionReason: "finished",
            attentionTimestamp: updatedAt,
          }),
        });

        const last = received.at(-1)!;
        expect(readsWhileHeld).toBe(1);
        expect(last.options).toMatchObject({ authoritativeConfig: true });
        expect(last.handle.sessionId).toBe("native-updated");
        expect(last.handle.nativeHandle).toBe("/tmp/native-updated.jsonl");
        expect(last.handle.metadata).toEqual({
          cwd: root,
          claudePromptSnapshot: { sessionId: "native-1", hash: "keep-me" },
          bridgedTools: ["tool_a"],
        });
        expect(last.overrides?.model).toBeUndefined();
        expect(last.overrides?.thinkingOptionId).toBeUndefined();
        expect(last.overrides?.modeId).toBeUndefined();
        expect(last.overrides?.systemPrompt).toBeUndefined();
        expect(resumed.attention).toEqual({
          requiresAttention: true,
          attentionReason: "finished",
          attentionTimestamp: new Date(updatedAt),
        });
        expect(resumed.updatedAt.getTime()).toBeGreaterThanOrEqual(Date.parse(updatedAt));
        await manager.closeAgent(agentId);
        await freshStorage.flush();
      },
    );
  });

  test("chooses create vs resume inside the lane when a queued write clears persistence", async () => {
    await withTempStorage(
      "resume-conformance-lane-switch-",
      async ({ root, storageDir, storage, logger }) => {
        const base = createTestAgentClient("pi");
        let createCalls = 0;
        let resumeCalls = 0;
        const client: AgentClient = {
          provider: base.provider,
          capabilities: base.capabilities,
          createSession: async (config, ctx) => {
            createCalls += 1;
            return await base.createSession(config, ctx);
          },
          resumeSession: async (handle, overrides, ctx, options) => {
            resumeCalls += 1;
            return await base.resumeSession(handle, overrides, ctx, options);
          },
          fetchCatalog: (opts) => base.fetchCatalog(opts),
          isAvailable: () => base.isAvailable(),
        };

        const seedManager = new AgentManager({
          clients: { pi: client },
          registry: storage,
          logger,
        });
        const agentId = "00000000-0000-4000-8000-000000001002";
        await seedManager.createAgent({ provider: "pi", cwd: root }, agentId, {
          workspaceId: "ws-1",
        });
        await seedManager.closeAgent(agentId);
        await seedManager.flush();
        await storage.flush();

        createCalls = 0;
        resumeCalls = 0;

        const { manager, readsWhileHeld, freshStorage } = await runQueuedStoredLoad({
          storageDir,
          logger,
          client,
          agentId,
          mutateRecord: (record) => ({ ...record, persistence: null }),
        });

        expect(readsWhileHeld).toBe(1);
        expect(createCalls).toBe(1);
        expect(resumeCalls).toBe(0);
        await manager.closeAgent(agentId);
        await freshStorage.flush();
      },
    );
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
  test("Claude: a resumed agent keeps showing the model its alias resolved to until the model changes", async () => {
    await withTempStorage(
      "resume-claude-model-alias-",
      async ({ root, storage, reopenStorage, logger }) => {
        const sessionId = "claude-alias-session";
        const client = new ClaudeAgentClient({
          logger,
          queryFactory: createQueryFactoryForTurns([
            [
              { ...createInitMessage(sessionId), model: "claude-sonnet-5-6" },
              createSuccessResult({ session_id: sessionId }),
            ],
          ]),
          resolveBinary: async () => "/test/claude/bin",
        });
        const agentId = "00000000-0000-4000-8000-000000001464";
        const manager = new AgentManager({
          clients: { claude: client },
          registry: storage,
          logger,
        });
        await manager.createAgent({ provider: "claude", cwd: root, model: "sonnet" }, agentId, {
          workspaceId: "ws-1",
        });
        await manager.runAgent(agentId, "hi");
        await manager.closeAgent(agentId);
        await manager.flush();
        await storage.flush();

        // Twice: the second resume reads what the first one saved without running a turn.
        for (let resume = 0; resume < 2; resume += 1) {
          const reopened = reopenStorage();
          const resumedManager = new AgentManager({
            clients: { claude: client },
            registry: reopened,
            logger,
          });
          const resumed = await resumedManager.loadAgentFromRecord(agentId);
          expect(resumed.config.model).toBe("sonnet");
          expect(resumed.runtimeInfo?.model).toBe("claude-sonnet-5-6");
          await resumedManager.closeAgent(agentId);
          await resumedManager.flush();
          await reopened.flush();
        }

        const edited = reopenStorage();
        const record = await edited.get(agentId);
        await edited.upsert({ ...record!, config: { ...record!.config, model: "opus" } });
        const changedManager = new AgentManager({
          clients: { claude: client },
          registry: edited,
          logger,
        });
        const changed = await changedManager.loadAgentFromRecord(agentId);
        expect(changed.runtimeInfo?.model).toBe("opus");
        await changedManager.closeAgent(agentId);
      },
    );
  });

  test("Claude: reload, live model switch, default model, and concrete model handle resolved model metadata cleanly", async () => {
    await withTempStorage(
      "resume-claude-model-lifecycle-",
      async ({ root, storage, reopenStorage, logger }) => {
        const createSingleTurnClaudeClient = (sessionId: string, model: string) =>
          new ClaudeAgentClient({
            logger,
            queryFactory: createQueryFactoryForTurns([
              [
                { ...createInitMessage(sessionId), model },
                createSuccessResult({ session_id: sessionId }),
              ],
            ]),
            resolveBinary: async () => "/test/claude/bin",
          });

        // 1. Reload agent keeps resolved model; live switch to opus clears it across resume.
        const aliasClient = createSingleTurnClaudeClient(
          "claude-reload-alias-session",
          "claude-sonnet-5-6",
        );
        const aliasAgentId = "00000000-0000-4000-8000-000000001465";
        const manager = new AgentManager({
          clients: { claude: aliasClient },
          registry: storage,
          logger,
        });
        await manager.createAgent(
          { provider: "claude", cwd: root, model: "sonnet" },
          aliasAgentId,
          {
            workspaceId: "ws-1",
          },
        );
        await manager.runAgent(aliasAgentId, "hi");
        const reloaded = await manager.reloadAgentSession(aliasAgentId);
        expect(reloaded.config.model).toBe("sonnet");
        expect(reloaded.runtimeInfo?.model).toBe("claude-sonnet-5-6");

        await manager.applyAgentConfig(aliasAgentId, { modelId: "opus" });
        await manager.closeAgent(aliasAgentId);
        await manager.flush();
        await storage.flush();

        const afterLiveSwitchStorage = reopenStorage();
        const afterLiveSwitchManager = new AgentManager({
          clients: { claude: aliasClient },
          registry: afterLiveSwitchStorage,
          logger,
        });
        const switched = await afterLiveSwitchManager.loadAgentFromRecord(aliasAgentId);
        expect(switched.config.model).toBe("opus");
        expect(switched.runtimeInfo?.model).toBe("opus");
        expect(switched.persistence?.metadata).not.toHaveProperty("claudeResolvedModel");
        await afterLiveSwitchManager.closeAgent(aliasAgentId);
        await afterLiveSwitchManager.flush();
        await afterLiveSwitchStorage.flush();

        // 2. Default (cleared) model preserves resolved model on resume and yields on asleep switch.
        const defaultClient = createSingleTurnClaudeClient(
          "claude-default-session",
          "claude-haiku-5-5",
        );
        const defaultAgentId = "00000000-0000-4000-8000-000000001466";
        const defaultStorage = reopenStorage();
        const defaultManager = new AgentManager({
          clients: { claude: defaultClient },
          registry: defaultStorage,
          logger,
        });
        await defaultManager.createAgent({ provider: "claude", cwd: root }, defaultAgentId, {
          workspaceId: "ws-1",
        });
        await defaultManager.applyAgentConfig(defaultAgentId, { modelId: null });
        await defaultManager.runAgent(defaultAgentId, "hi");
        await defaultManager.closeAgent(defaultAgentId);
        await defaultManager.flush();
        await defaultStorage.flush();

        const resumedDefaultStorage = reopenStorage();
        const resumedDefaultManager = new AgentManager({
          clients: { claude: defaultClient },
          registry: resumedDefaultStorage,
          logger,
        });
        const resumedDefault = await resumedDefaultManager.loadAgentFromRecord(defaultAgentId);
        expect(resumedDefault.config.model).toBeUndefined();
        expect(resumedDefault.runtimeInfo?.model).toBe("claude-haiku-5-5");
        expect(resumedDefault.persistence?.sessionId).toBe("claude-default-session");
        await resumedDefaultManager.closeAgent(defaultAgentId);
        await resumedDefaultManager.flush();
        await resumedDefaultStorage.flush();

        const asleepSwitchStorage = reopenStorage();
        const asleepSwitchManager = new AgentManager({
          clients: { claude: defaultClient },
          registry: asleepSwitchStorage,
          logger,
        });
        await asleepSwitchManager.applyAgentConfig(defaultAgentId, { modelId: "opus" });
        const afterAsleepSwitch = await asleepSwitchManager.loadAgentFromRecord(defaultAgentId);
        expect(afterAsleepSwitch.config.model).toBe("opus");
        expect(afterAsleepSwitch.runtimeInfo?.model).toBe("opus");
        await asleepSwitchManager.closeAgent(defaultAgentId);
        await asleepSwitchManager.flush();
        await asleepSwitchStorage.flush();

        // 3. Concrete configured model omits redundant claudeResolvedModel metadata.
        const concreteClient = createSingleTurnClaudeClient(
          "claude-concrete-session",
          "claude-sonnet-5-6",
        );
        const concreteAgentId = "00000000-0000-4000-8000-000000001467";
        const concreteStorage = reopenStorage();
        const concreteManager = new AgentManager({
          clients: { claude: concreteClient },
          registry: concreteStorage,
          logger,
        });
        await concreteManager.createAgent(
          { provider: "claude", cwd: root, model: "claude-sonnet-5-6" },
          concreteAgentId,
          { workspaceId: "ws-1" },
        );
        await concreteManager.runAgent(concreteAgentId, "hi");
        const concreteRecord = await concreteStorage.get(concreteAgentId);
        expect(concreteRecord?.persistence?.sessionId).toBe("claude-concrete-session");
        expect(concreteRecord?.persistence?.metadata).not.toHaveProperty("claudeResolvedModel");
        await concreteManager.closeAgent(concreteAgentId);
        await concreteManager.flush();
        await concreteStorage.flush();
      },
    );
  });

  test("Claude: set -> close -> clear -> reload storage -> resume resets fields, invalidates persistence on thinking change, and recovers from bad thinking or stale mode", async () => {
    await withTempStorage(
      "resume-conformance-claude-",
      async ({ root, storageDir, storage, reopenStorage, logger }) => {
        const queryFactory = createQueryFactoryForTurns([
          createClaudeTurn("claude-session-1"),
          createClaudeTurn("claude-session-1"),
          createClaudeTurn("claude-session-1"),
        ]);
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
        await manager.applyAgentConfig(agentId, { thinkingOptionId: "low" });
        expect(manager.getAgent(agentId)?.persistence?.metadata?.thinkingOptionId).toBe("low");

        await manager.applyAgentConfig(agentId, { modelId: null });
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

        const reloadedManager = new AgentManager({
          clients: { claude: client },
          registry: reopenStorage(),
          logger,
        });
        const resumed = await reloadedManager.loadAgentFromRecord(agentId);
        expect(resumed.config.model).toBeUndefined();
        expect(resumed.config.thinkingOptionId).toBeUndefined();
        expect(resumed.config.modeId).toBe("default");
        expect(resumed.runtimeInfo?.model).toBeNull();
        await reloadedManager.closeAgent(agentId);

        // Incompatible (model, thinkingOptionId) must open cleanly, error on prompt, and recover via model switch.
        const disk = new AgentStorage(storageDir, logger);
        const badThinkingRecord = await disk.get(agentId);
        await disk.upsert({
          ...badThinkingRecord!,
          config: { model: "claude-fable-5", thinkingOptionId: "off" },
        });
        await disk.flush();

        const recoveryManager = new AgentManager({
          clients: { claude: client },
          registry: reopenStorage(),
          logger,
        });
        await recoveryManager.loadAgentFromRecord(agentId);
        const thinkingEvents = collectAgentStreamEvents(recoveryManager, agentId);
        try {
          await expect(recoveryManager.runAgent(agentId, "trigger thinking error")).rejects.toThrow(
            "Thinking option 'off' is not available for model 'claude-fable-5'",
          );
        } finally {
          thinkingEvents.unsubscribe();
        }
        expect(thinkingEvents.events).toContainEqual(
          expect.objectContaining({
            type: "turn_failed",
            error: expect.stringContaining(
              "Thinking option 'off' is not available for model 'claude-fable-5'",
            ),
          }),
        );
        await recoveryManager.applyAgentConfig(agentId, { modelId: "claude-sonnet-4-5" });
        await recoveryManager.applyAgentConfig(agentId, { thinkingOptionId: "medium" });
        await recoveryManager.runAgent(agentId, "recovered from thinking");
        await recoveryManager.closeAgent(agentId);

        // Obsolete stored modeId must open cleanly, error on prompt, and recover via setAgentMode("plan").
        const staleModeDisk = new AgentStorage(storageDir, logger);
        const staleModeRecord = await staleModeDisk.get(agentId);
        await staleModeDisk.upsert({
          ...staleModeRecord!,
          lastModeId: "obsolete-mode",
          config: { modeId: "obsolete-mode" },
        });
        await staleModeDisk.flush();

        const modeRecoveryManager = new AgentManager({
          clients: { claude: client },
          registry: reopenStorage(),
          logger,
        });
        await modeRecoveryManager.loadAgentFromRecord(agentId);
        const modeEvents = collectAgentStreamEvents(modeRecoveryManager, agentId);
        try {
          await expect(modeRecoveryManager.runAgent(agentId, "trigger mode error")).rejects.toThrow(
            "Invalid mode 'obsolete-mode' for Claude provider",
          );
        } finally {
          modeEvents.unsubscribe();
        }
        expect(modeEvents.events).toContainEqual(
          expect.objectContaining({
            type: "turn_failed",
            error: expect.stringContaining("Invalid mode 'obsolete-mode' for Claude provider"),
          }),
        );
        await modeRecoveryManager.applyAgentConfig(agentId, { modeId: "plan" });
        await modeRecoveryManager.runAgent(agentId, "recovered from mode");
        expect(modeRecoveryManager.getAgent(agentId)?.config.modeId).toBe("plan");
        await modeRecoveryManager.closeAgent(agentId);
      },
    );
  });

  test("Codex: set -> close -> clear -> reload storage -> resume does not pin stale model or reasoning_effort on resumed thread or collaboration mode", async () => {
    await withTempStorage(
      "resume-conformance-codex-",
      async ({ root, storage, reopenStorage, logger }) => {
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
          "turn/start": () => ({ turn: { id: "turn-1" } }),
        });
        let spawnCount = 0;
        const client = withAvailableClient(
          new CodexAppServerAgentClient(
            logger,
            {
              // Resolves goalsEnabled / autoReviewEnabled through the public command version probe.
              command: {
                mode: "replace",
                argv: [process.execPath, "-e", "console.log('codex-cli 0.100.0')"],
              },
            },
            {
              appServerProcess: {
                resolvePrefix: async () => ({ command: "codex", args: [] }),
                spawn: () => (spawnCount++ === 0 ? createAppServer.child : resumeAppServer.child),
              },
            },
          ),
        );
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

        const reloadedManager = new AgentManager({
          clients: { codex: client },
          registry: reopenStorage(),
          logger,
        });
        await reloadedManager.loadAgentFromRecord(agentId);
        const firstRun = reloadedManager.runAgent(agentId, "after clear");
        const sent = await resumeAppServer.waitForTurnStart(1);
        resumeAppServer.completeTurn({ threadId: "codex-thread-1", status: "completed" });
        await firstRun;
        expect(sent.model).toBe("gpt-default");
        expect(sent.effort).toBe("medium");
        expect(sent.collaborationMode).toMatchObject({
          mode: "plan",
          settings: {
            model: "gpt-default",
            reasoning_effort: "medium",
          },
        });

        await reloadedManager.applyAgentConfig(agentId, { modelId: null });
        await reloadedManager.applyAgentConfig(agentId, { thinkingOptionId: null });
        const secondRun = reloadedManager.runAgent(agentId, "after mid-session clear");
        const afterClear = await resumeAppServer.waitForTurnStart(2);
        resumeAppServer.completeTurn({ threadId: "codex-thread-1", status: "completed" });
        await secondRun;
        expect(afterClear.model).toBeUndefined();
        expect(afterClear.effort).toBeUndefined();
        expect(
          (afterClear.collaborationMode as { settings: Record<string, unknown> }).settings.model,
        ).toBe("gpt-default");
        expect(
          (afterClear.collaborationMode as { settings: Record<string, unknown> }).settings
            .reasoning_effort,
        ).toBeUndefined();
        await reloadedManager.closeAgent(agentId);
      },
    );
  });

  test("Pi: set -> close -> clear -> reload storage -> resume resets model to default, resets --thinking to default, and clears modeId", async () => {
    const pi = new FakePi();
    const defaultModel: PiModel = {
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
    const oldModel: PiModel = { ...defaultModel, id: "old-model", name: "Old" };
    let getResumedSession!: () => FakePiSession;

    await runStoredClearResumeJourney({
      prefix: "resume-conformance-pi-",
      agentId: "00000000-0000-4000-8000-000000001301",
      startConfig: {
        provider: "pi",
        model: "openrouter/old-model",
        thinkingOptionId: "high",
        modeId: "stale-mode",
      },
      createClient: ({ root, logger }) => {
        getResumedSession = setupPiConformanceSessions(pi, root, defaultModel, oldModel);
        return withAvailableClient(new PiRpcAgentClient({ logger, runtime: pi }));
      },
      clearOptions: { clearModeId: true },
      beforeClear: async ({ storageDir, logger, agentId, stored }) => {
        expect(stored.config.modeId).toBe("stale-mode");
        const disk = new AgentStorage(storageDir, logger);
        await disk.upsert({
          ...stored,
          lastModeId: "stale-mode",
          persistence: {
            ...stored.persistence!,
            metadata: {
              ...stored.persistence!.metadata,
              modeId: "stale-mode",
            },
          },
        });
        await disk.flush();
        const seeded = await disk.get(agentId);
        expect(seeded?.lastModeId).toBe("stale-mode");
        expect(seeded?.persistence?.metadata?.modeId).toBe("stale-mode");
      },
      verify: async ({ resumed }) => {
        const resumeLaunch = findResumedLaunch(pi.recordedLaunches);
        expect(resumeLaunch.thinkingOptionId).toBe("medium");
        expect(resumed.config.modeId).toBeUndefined();
        expect(resumed.runtimeInfo?.modeId).toBeNull();
        expect(resumed.runtimeInfo?.model).toBe("openrouter/default-model");
        expect(getResumedSession().setModelRequests).toEqual([
          { provider: "openrouter", modelId: "default-model" },
        ]);
      },
    });
  });

  test("OMP: set -> close -> clear -> reload storage -> resume resets model to default, --thinking to default, modeId, and fast_mode off", async () => {
    const omp = new FakeOmp();
    const defaultModel = { provider: "openrouter", id: "default-model" };
    const oldModel = { provider: "openrouter", id: "old-model" };
    let getResumedSession!: () => FakeOmpSession;

    await runStoredClearResumeJourney({
      prefix: "resume-conformance-omp-",
      agentId: "00000000-0000-4000-8000-000000001401",
      startConfig: {
        provider: "omp",
        model: "openrouter/old-model",
        thinkingOptionId: "high",
        modeId: "write",
        providerOptions: { fast_mode: true },
      },
      createClient: ({ root, logger }) => {
        getResumedSession = setupOmpConformanceSessions(omp, root, defaultModel, oldModel);
        return withAvailableClient(new OmpAgentClient({ logger, runtime: omp }));
      },
      clearOptions: { clearModeId: true },
      verify: async ({ resumed }) => {
        const resumeLaunch = findResumedLaunch(omp.recordedLaunches);
        expect(resumeLaunch.thinkingOptionId).toBe("medium");
        expect(resumeLaunch.modeId).toBe("full");
        expect(resumed.runtimeInfo?.model).toBe("openrouter/default-model");
        expect(getResumedSession().setModelRequests).toEqual([
          { provider: "openrouter", modelId: "default-model" },
        ]);
        expect(getResumedSession().setFastModeRequests).toContain(false);
      },
    });
  });

  const createOpenCodeFixture = (
    logger: ReturnType<typeof createTestLogger>,
    clients: TestOpenCodeClient[],
  ) => {
    const runtime = new TestOpenCodeHarness();
    for (const entry of clients) {
      runtime.enqueueClient(entry);
    }
    return new OpenCodeAgentClient(logger, undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
  };

  const createOpenCodeWakeSetup = (input: {
    sessionId: string;
    root: string;
    logger: ReturnType<typeof createTestLogger>;
    permission: Array<{ permission: string; pattern: string; action: string }>;
    agents: Array<{
      name: string;
      permission: Array<{ permission: string; pattern: string; action: string }>;
    }>;
    defaultAgent?: string;
  }) => {
    const createClient = new TestOpenCodeClient();
    createClient.sessionCreateResponse = {
      data: { id: input.sessionId, directory: input.root, title: null },
    };
    const resumeClient = new TestOpenCodeClient();
    if (input.defaultAgent) {
      resumeClient.configGetResponse = { data: { default_agent: input.defaultAgent } };
    }
    resumeClient.sessionGetResponse = {
      data: {
        id: input.sessionId,
        directory: input.root,
        title: null,
        permission: input.permission,
      },
    };
    resumeClient.appAgentsResponse = { data: input.agents };
    const client = createOpenCodeFixture(input.logger, [createClient, resumeClient]);
    return { client, resumeClient };
  };

  test("OpenCode v1: resets cleared rules on interactive resume and re-aligns Build <-> Plan permissions on live mode switch", async () => {
    const buildRules = [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "doom_loop", pattern: "*", action: "ask" },
    ];
    const planRules = [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
    ];
    let resumeClient!: TestOpenCodeClient;

    await runStoredClearResumeJourney({
      prefix: "resume-conformance-opencode-v1-",
      agentId: "00000000-0000-4000-8000-000000001501",
      startConfig: {
        provider: "opencode",
        model: "test/old",
        thinkingOptionId: "high",
        modeId: "plan",
        providerOptions: { permission: { bash: "deny" } },
      },
      createClient: ({ root, logger }) => {
        const setup = createOpenCodeWakeSetup({
          sessionId: "ses_oc1",
          root,
          logger,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
          agents: [
            { name: "build", permission: buildRules },
            { name: "plan", permission: planRules },
          ],
        });
        resumeClient = setup.resumeClient;
        resumeClient.appendSessionPermissions = true;
        return setup.client;
      },
      clearOptions: { clearModeId: true },
      verify: async ({ manager, resumed }) => {
        expect(resumed.config.model).toBeUndefined();
        expect(resumed.config.thinkingOptionId).toBeUndefined();
        expect(resumed.config.modeId).toBeUndefined();
        expect(resumeClient.calls.sessionUpdate).toEqual([
          expect.objectContaining({
            sessionID: "ses_oc1",
            permission: buildRules,
          }),
        ]);

        // Build -> Plan must append Plan's rules last so edit denies win over Build's allow.
        await manager.applyAgentConfig(resumed.id, { modeId: "plan" });
        expect(resumeClient.calls.sessionUpdate.at(-1)).toMatchObject({
          sessionID: "ses_oc1",
          permission: planRules,
        });

        // Plan -> Build must append Build's rules last so Plan's denies do not stick in Build.
        await manager.applyAgentConfig(resumed.id, { modeId: "build" });
        expect(resumeClient.calls.sessionUpdate.at(-1)).toMatchObject({
          sessionID: "ses_oc1",
          permission: buildRules,
        });
      },
    });
  });

  test("OpenCode v1: waking a chat with omitted mode and default_agent=plan resets using Plan's rules", async () => {
    const buildRules = [{ permission: "*", pattern: "*", action: "allow" }];
    const planRules = [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
    ];
    let resumeClient!: TestOpenCodeClient;

    await runStoredClearResumeJourney({
      prefix: "resume-conformance-opencode-v1-default-plan-",
      agentId: "00000000-0000-4000-8000-000000001502",
      startConfig: {
        provider: "opencode",
        model: "test/old",
        providerOptions: { permission: { bash: "deny" } },
      },
      createClient: ({ root, logger }) => {
        const setup = createOpenCodeWakeSetup({
          sessionId: "ses_oc_plan_default",
          root,
          logger,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
          defaultAgent: "plan",
          agents: [
            { name: "build", permission: buildRules },
            { name: "plan", permission: planRules },
          ],
        });
        resumeClient = setup.resumeClient;
        return setup.client;
      },
      clearOptions: { clearModeId: true },
      verify: async ({ resumed }) => {
        expect(resumed.config.modeId).toBeUndefined();
        expect(resumeClient.calls.sessionUpdate).toEqual([
          expect.objectContaining({
            sessionID: "ses_oc_plan_default",
            permission: planRules,
          }),
        ]);
      },
    });
  });

  test("OpenCode v1: clearing permissions while keeping toolPolicy restores agent defaults before remaining overrides", async () => {
    await withTempStorage(
      "resume-conformance-opencode-v1-tool-policy-",
      async ({ root, logger }) => {
        const buildRules = [{ permission: "*", pattern: "*", action: "ask" }];
        const ocClient = new TestOpenCodeClient();
        ocClient.sessionGetResponse = {
          data: {
            id: "ses_oc_policy",
            directory: root,
            title: null,
            permission: [{ permission: "bash", pattern: "*", action: "allow" }],
          },
        };
        ocClient.appAgentsResponse = {
          data: [{ name: "build", permission: buildRules }],
        };
        const client = createOpenCodeFixture(logger, [ocClient]);
        const session = await client.resumeSession(
          { provider: "opencode", sessionId: "ses_oc_policy", metadata: { cwd: root } },
          {
            provider: "opencode",
            cwd: root,
            toolPolicy: { unmatched: "deny" },
          },
          undefined,
          { purpose: "interactive", authoritativeConfig: true },
        );
        try {
          expect(ocClient.calls.sessionUpdate).toEqual([
            expect.objectContaining({
              sessionID: "ses_oc_policy",
              permission: [...buildRules, { permission: "question", pattern: "*", action: "deny" }],
            }),
          ]);
        } finally {
          await session.close();
        }
      },
    );
  });

  test("OpenCode v1: setMode reconnects after server-exited before syncing permissions", async () => {
    await withTempStorage("resume-conformance-opencode-v1-reconnect-", async ({ root, logger }) => {
      const buildRules = [{ permission: "*", pattern: "*", action: "allow" }];
      const planRules = [
        { permission: "*", pattern: "*", action: "allow" },
        { permission: "edit", pattern: "*", action: "deny" },
      ];
      const initialClient = new TestOpenCodeClient();
      initialClient.sessionGetResponse = {
        data: {
          id: "ses_oc_reconnect",
          directory: root,
          title: null,
          permission: buildRules,
        },
      };
      initialClient.appAgentsResponse = {
        data: [
          { name: "build", permission: buildRules },
          { name: "plan", permission: planRules },
        ],
      };
      const reconnectedClient = new TestOpenCodeClient();
      reconnectedClient.sessionGetResponse = initialClient.sessionGetResponse;
      reconnectedClient.appAgentsResponse = initialClient.appAgentsResponse;
      const client = createOpenCodeFixture(logger, [initialClient, reconnectedClient]);
      const session = await client.resumeSession(
        { provider: "opencode", sessionId: "ses_oc_reconnect", metadata: { cwd: root } },
        { provider: "opencode", cwd: root },
        undefined,
        { purpose: "interactive", authoritativeConfig: true },
      );
      try {
        initialClient.calls.sessionUpdate.length = 0;
        initialClient.emitEvent({ type: "server-exited", error: new Error("server died") });
        await session.setMode!("plan");
        expect(initialClient.calls.sessionUpdate).toEqual([]);
        expect(reconnectedClient.calls.sessionUpdate).toEqual([
          expect.objectContaining({
            sessionID: "ses_oc_reconnect",
            permission: planRules,
          }),
        ]);
      } finally {
        await session.close();
      }
    });
  });

  test("OpenCode v1: history reads leave existing native session permissions untouched", async () => {
    await withTempStorage("resume-conformance-opencode-v1-history-", async ({ root, logger }) => {
      const ocClient = new TestOpenCodeClient();
      ocClient.sessionGetResponse = {
        data: {
          id: "ses_oc1",
          directory: root,
          title: null,
          permission: [{ permission: "bash", pattern: "*", action: "deny" }],
        },
      };
      ocClient.appAgentsResponse = {
        data: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "allow" }] }],
      };
      const client = createOpenCodeFixture(logger, [ocClient]);
      const historySession = await client.resumeSession(
        { provider: "opencode", sessionId: "ses_oc1", metadata: { cwd: root } },
        { provider: "opencode", cwd: root },
        undefined,
        { purpose: "history", authoritativeConfig: true },
      );
      expect(ocClient.calls.sessionUpdate).toEqual([]);
      await historySession.close();
    });
  });

  test("OpenCode v1: failed session lookup rejects instead of treating missing permissions as empty", async () => {
    await withTempStorage("resume-conformance-opencode-v1-get-err-", async ({ root, logger }) => {
      const ocClient = new TestOpenCodeClient();
      ocClient.sessionGetResponse = { error: { message: "session read failed" } };
      ocClient.appAgentsResponse = {
        data: [{ name: "build", permission: [{ permission: "*", pattern: "*", action: "allow" }] }],
      };
      const client = createOpenCodeFixture(logger, [ocClient]);
      await expect(
        client.resumeSession(
          { provider: "opencode", sessionId: "ses_oc1", metadata: { cwd: root } },
          { provider: "opencode", cwd: root },
          undefined,
          { purpose: "interactive", authoritativeConfig: true },
        ),
      ).rejects.toThrow("Failed to read OpenCode session permissions");
    });
  });

  test("OpenCode v1: failed default-agent lookup rejects instead of silently keeping stale rules", async () => {
    await withTempStorage(
      "resume-conformance-opencode-v1-agents-err-",
      async ({ root, logger }) => {
        const ocClient = new TestOpenCodeClient();
        ocClient.sessionGetResponse = {
          data: {
            id: "ses_oc1",
            directory: root,
            title: null,
            permission: [{ permission: "bash", pattern: "*", action: "deny" }],
          },
        };
        ocClient.appAgentsResponse = { error: { message: "agents unavailable" } };
        const client = createOpenCodeFixture(logger, [ocClient]);
        await expect(
          client.resumeSession(
            { provider: "opencode", sessionId: "ses_oc1", metadata: { cwd: root } },
            { provider: "opencode", cwd: root },
            undefined,
            { purpose: "interactive", authoritativeConfig: true },
          ),
        ).rejects.toThrow("Failed to read OpenCode default agent permissions");
      },
    );
  });

  test("OpenCode v2: set -> close -> clear -> reload storage -> resume replaces permissions with [], resets agent to build, resets model to default, and clears variant", async () => {
    const harness = new V2Harness();

    await runStoredClearResumeJourney({
      prefix: "resume-conformance-opencode-v2-",
      agentId: "00000000-0000-4000-8000-000000001601",
      startConfig: {
        provider: "opencode",
        model: "test/old",
        thinkingOptionId: "high",
        modeId: "plan",
        providerOptions: { permission: { bash: "deny" } },
      },
      createClient: ({ root, logger }) => {
        harness.info.location.directory = root;
        harness.info.agent = "plan";
        harness.info.model = { providerID: "test", id: "old", variant: "high" };
        harness.api.model.default = async () => ({
          location: harness.info.location,
          data: { providerID: "test", id: "default" },
        });

        return new OpenCodeV2AgentClient({
          logger,
          runtime: harness.runtime,
        });
      },
      clearOptions: { clearModeId: true },
      verify: async ({ resumed }) => {
        expect(harness.updates).toEqual([{ sessionID: "session", permissions: [] }]);
        expect(harness.agentSwitches).toEqual([{ sessionID: "session", agent: "build" }]);
        expect(harness.modelSwitches).toEqual([
          { sessionID: "session", model: { providerID: "test", id: "default" } },
        ]);
        expect(resumed.config.modeId).toBe("build");
      },
    });
  });

  test("ACP: real GenericACPAgentClient ignores stale config keys in handle.metadata on authoritative resume", async () => {
    await withTempStorage("resume-conformance-acp-", async ({ root, logger }) => {
      const logPath = path.join(root, "acp-requests.jsonl");
      const scriptPath = await writeControllableAcpScript(root, {
        methodLog: logPath,
        resumeMode: "load",
        loadResult: {
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "plan", name: "Plan" },
            ],
          },
          models: {
            currentModelId: "default-acp-model",
            availableModels: [
              { modelId: "default-acp-model", name: "Default" },
              { modelId: "stale-acp-model", name: "Stale" },
            ],
          },
        },
      });
      const client = new GenericACPAgentClient({ logger, command: [process.execPath, scriptPath] });

      const session = await client.resumeSession(
        {
          provider: "acp",
          sessionId: "acp-session-1",
          metadata: {
            cwd: root,
            model: "stale-acp-model",
            thinkingOptionId: "high",
            modeId: "plan",
          },
        },
        { provider: "acp", cwd: root },
        undefined,
        { purpose: "interactive", authoritativeConfig: true },
      );
      try {
        const info = await session.getRuntimeInfo();
        expect(info.model).toBe("default-acp-model");
        expect(info.modeId).toBe("default");
        expect(info.thinkingOptionId ?? null).toBeNull();
        expect(await readRecordedAcpMethods(logPath)).toEqual(["session/load"]);
      } finally {
        await session.close();
      }
    });
  });
});
