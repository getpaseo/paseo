import type { AttachedAgentTool, PluginSessionsRuntime } from "../plugins/agent-tools.js";
import { createIdleRuntimeCleanup } from "./idle-runtime-cleanup/index.js";
import {
  prepareAgentMessage,
  formatAgentMessage,
  formatSystemNotificationPrompt,
} from "./agent-messages/index.js";
import { envelopeMessage } from "./agent-messages/envelope.js";
import { createImagePathsAttachment } from "./prompt-attachments.js";
import { describe, expect, test, vi, onTestFinished } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import pino from "pino";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { countRecordWrites } from "../test-utils/record-writes.js";
import {
  AgentManager,
  AgentManagerShuttingDownError,
  commandMayHaveChangedExternalState,
  type AgentManagerEvent,
  type ManagedAgent,
} from "./agent-manager.js";
import { agentStorageSchema, parseStoredAgentRecord } from "./agent-storage.js";
import {
  TestAgentStorage as AgentStorage,
  readAllTestAgentRecords,
} from "../test-utils/agent-storage.js";
import { openDaemonDatabase } from "../database/index.js";
import { interceptDatabase } from "../test-utils/database.js";
import { AgentMcpTokenRegistry } from "./mcp-token-registry.js";
import { AgentTimeline, createStoredAgentTimeline } from "./timeline/index.js";
import { seedCommittedProviderSwitch } from "./test-utils/agent-loading.js";
import {
  DeferredTimelineBackend,
  openTestTimelineDatabase,
  readAllAgentTimelineItems,
  readAllAgentTimelineRows,
  TIMELINE_CONTRACT_BACKENDS,
} from "./timeline/testing.js";
import { AgentTurnStartCanceledError } from "./agent-sdk-types.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import {
  CodexAppServerAgentClient,
  CodexAppServerAgentSession,
} from "./providers/codex-app-server-agent.js";
import { spawnProcess } from "../../utils/spawn.js";
import { createFakeCodexAppServer } from "./providers/codex/test-utils/fake-app-server.js";
import { CopilotACPAgentClient } from "./providers/copilot-acp-agent.js";
import { OpenCodeRuntimeClient } from "./providers/opencode/runtime-client.js";
import { PiRpcAgentClient } from "./providers/pi/agent.js";
import { FakePi } from "./providers/pi/test-utils/fake-pi.js";
import { limitAgentTimelineItemContent } from "./agent-timeline-content.js";
import { toAgentPayload } from "./agent-projections.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import { createChangeRequestWatches } from "./change-request-watches/index.js";
import { deriveAgentStateBucket } from "@getpaseo/protocol/agent-state-bucket";
import type { ChangeRequestRouter } from "../../services/change-request-router.js";
import type {
  ChangeRequestSnapshot,
  ChangeRequestSource,
} from "../../services/change-request-source.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { projectTimelineRows } from "./timeline-projection.js";
import { getOpenAgentTabLabel, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import {
  createAgentMessageDelivery,
  createMemoryAgentMessageQueueStore,
} from "./agent-messages/index.js";
import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  sendPreparedPromptToAgent,
  startAgentRun,
  startCreatedAgentInitialPrompt,
} from "./agent-prompt.js";
import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import { AgentNotFoundError, ensureAgentLoaded, loadAgentHistory } from "./agent-loading.js";
import type { PluginLifecycle } from "../plugins/lifecycle/index.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentCreateSessionOptions,
  AgentDraftControls,
  AgentMode,
  AgentOptionControl,
  AgentLaunchContext,
  AgentMetric,
  AgentPromptInput,
  AgentProvider,
  AgentProviderNotice,
  AgentPersistenceHandle,
  AgentRunOptions,
  AgentResumeSessionOptions,
  AgentRunResult,
  AgentRuntimeInfo,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
  ImportProviderSessionInput,
  ImportProviderSessionContext,
  ResolveAgentDefaultModeInput,
} from "./agent-sdk-types.js";
import type { PaseoToolCatalog } from "./tools/types.js";
import { buildProviderRegistry, type ProviderDefinition } from "./provider-registry.js";
import { mergeProviderOptions } from "./provider-options.js";

import { OpenCodeV2AgentClient } from "./providers/opencode/v2/agent.js";
import { CursorACPAgentClient } from "./providers/cursor-acp-agent.js";
import { fileURLToPath } from "node:url";
import { V2Harness } from "./providers/opencode/test-utils/v2-harness.js";

const DESKTOP_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("desktop-client");
const MOBILE_OPEN_AGENT_TAB_LABEL = getOpenAgentTabLabel("mobile-client");

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainAsyncGenerator<T>(generator: AsyncGenerator<T>): Promise<void> {
  for await (const _ of generator) {
    // Drain provider events while AgentManager subscribers observe them.
  }
}

function makeCaps(overrides: Partial<AgentCapabilityFlags> = {}): AgentCapabilityFlags {
  return {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
    ...overrides,
  };
}

function disableLiveOptions(session: AgentSession): void {
  Object.defineProperty(session, "applyOptions", { value: undefined });
}

function waitForAgentLifecycle(
  manager: AgentManager,
  agentId: string,
  lifecycle: ManagedAgent["lifecycle"],
): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === agentId &&
          event.agent.lifecycle === lifecycle
        ) {
          unsubscribe();
          resolve();
        }
      },
      { agentId, replayState: false },
    );
  });
}

const TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

function createControl(args: { key: string; label: string }): AgentOptionControl {
  return { type: "toggle", key: args.key, label: args.label };
}

function expectArchivedAgentRecord(
  record: StoredAgentRecord | null,
  expectedLastStatus: "closed" | "idle",
): void {
  expect(record).not.toBeNull();
  expect(record?.archivedAt).toEqual(
    expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
  );
  expect(record?.lastStatus).toBe(expectedLastStatus);
  expect(record?.requiresAttention).toBe(false);
  expect(record?.attentionReason).toBeNull();
  expect(record?.attentionTimestamp).toBeNull();
}

class TestAgentClient implements AgentClient {
  readonly provider: AgentProvider;
  readonly capabilities: AgentCapabilityFlags = TEST_CAPABILITIES;
  readonly createdConfigs: AgentSessionConfig[] = [];
  readonly resumeOverrides: Array<Partial<AgentSessionConfig> | undefined> = [];

  constructor(provider: AgentProvider = "codex") {
    this.provider = provider;
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new TestAgentSession(config);
  }

  async fetchCatalog() {
    return {
      models: [
        {
          provider: this.provider,
          id: "gpt-5.4",
          label: "GPT-5.4",
          isDefault: true,
        },
        {
          provider: this.provider,
          id: "gpt-5.4-mini",
          label: "GPT-5.4 Mini",
        },
        {
          provider: this.provider,
          id: "gpt-5.2-codex",
          label: "GPT-5.2 Codex",
        },
      ],
      modes: [],
    };
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
    _launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new TestAgentSession({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }
}

class SessionRecordingAgentClient extends TestAgentClient {
  readonly sessions: TestAgentSession[] = [];

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const session = new TestAgentSession(config);
    this.sessions.push(session);
    return session;
  }
}

class HeldAgentCreationClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  createdSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const recordSessionClosed = () => {
      this.createdSessionClosed = true;
    };
    const session = new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordSessionClosed();
      }
    })(config);
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    return session;
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }
}

class HeldAgentCreationAndCloseClient extends TestAgentClient {
  private readonly creationStarted = deferred<void>();
  private readonly creationAllowed = deferred<void>();
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.creationStarted.resolve();
    await this.creationAllowed.promise;
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
      }
    })(config);
  }

  waitForCreationToStart(): Promise<void> {
    return this.creationStarted.promise;
  }

  finishCreating(): void {
    this.creationAllowed.resolve();
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class HeldReloadCloseClient extends TestAgentClient {
  private readonly closeStarted = deferred<void>();
  private readonly closeAllowed = deferred<void>();
  originalSessionClosed = false;
  replacementSessionClosed = false;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const signalCloseStarted = () => this.closeStarted.resolve();
    const waitForClose = () => this.closeAllowed.promise;
    const recordOriginalClosed = () => {
      this.originalSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        signalCloseStarted();
        await waitForClose();
        recordOriginalClosed();
      }
    })(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const recordReplacementClosed = () => {
      this.replacementSessionClosed = true;
    };
    return new (class extends TestAgentSession {
      override async close(): Promise<void> {
        recordReplacementClosed();
      }
    })({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }

  waitForCloseToStart(): Promise<void> {
    return this.closeStarted.promise;
  }

  finishClosing(): void {
    this.closeAllowed.resolve();
  }
}

class NativeArchiveRecordingClient extends TestAgentClient {
  readonly archivedHandles: AgentPersistenceHandle[] = [];
  readonly unarchivedHandles: AgentPersistenceHandle[] = [];
  readArchivedAtDuringUnarchive: (() => Promise<string | null | undefined>) | null = null;
  archivedAtDuringUnarchive: string | null | undefined;
  unarchiveFailure: Error | null = null;

  async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.archivedHandles.push(handle);
  }

  async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    this.unarchivedHandles.push(handle);
    if (this.readArchivedAtDuringUnarchive) {
      this.archivedAtDuringUnarchive = await this.readArchivedAtDuringUnarchive();
    }
    if (this.unarchiveFailure) {
      throw this.unarchiveFailure;
    }
  }
}

class EnvProbeAgentClient extends TestAgentClient {
  probe: Promise<{ probe: string | null; agentId: string | null }> | null = null;

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const script = `
      process.stdout.write(JSON.stringify({
        probe: process.env.CHUNK14_PROBE ?? null,
        agentId: process.env.PASEO_AGENT_ID ?? null
      }));
    `;
    const child = spawn(process.execPath, ["-e", script], {
      cwd: config.cwd,
      env: { ...process.env, ...launchContext?.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.probe = new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`env probe exited ${code}: ${stderr}`));
          return;
        }
        resolve(JSON.parse(stdout) as { probe: string | null; agentId: string | null });
      });
    });
    return new TestAgentSession(config);
  }
}

class TestAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private runtimeModel: string | null = null;
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;
  private interrupted = false;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id ?? this.config.provider,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    this.interrupted = false;
    const turnId = `turn-${this.id}-${++this.turnIdCounter}`;
    // Use setTimeout so events arrive after the caller sets up the foreground waiter
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      this.runtimeModel = "gpt-5.2-codex";
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  pushEvent(event: AgentStreamEvent): void {
    for (const cb of this.subscribers) {
      try {
        cb(event);
      } catch {
        // error isolation per design
      }
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.runtimeModel ?? this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle | null {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  async close(): Promise<void> {}
}

class ResumeTrackingTestAgentClient extends TestAgentClient {
  private readonly retryStarted = deferred<void>();

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    const signalRetryStarted = () => this.retryStarted.resolve();
    return new (class extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        signalRetryStarted();
        return await super.startTurn();
      }
    })({
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
      daemonAppendSystemPrompt: config?.daemonAppendSystemPrompt,
    });
  }

  waitForRetryStart(): Promise<void> {
    return this.retryStarted.promise;
  }
}

class McpCapableTestAgentSession extends TestAgentSession {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };
}

class CloseRecordingTestAgentSession extends TestAgentSession {
  closed = false;

  override async close(): Promise<void> {
    this.closed = true;
  }
}

class SteeringTestSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;
  steerCount = 0;
  steerResult: "accepted" | "unavailable" | Error = "accepted";
  startPrompts: AgentPromptInput[] = [];

  override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.startPrompts.push(prompt);
    const turnId = `active-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `active-turn-${this.startCount}`,
    });
  }

  async steerActiveTurn(
    prompt: AgentPromptInput,
    options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
  ): Promise<import("./agent-sdk-types.js").SteerResult> {
    this.steerCount += 1;
    if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
      return { status: "unavailable" };
    }
    if (this.steerResult instanceof Error) throw this.steerResult;
    if (this.steerResult === "unavailable") return { status: "unavailable" };
    this.pushEvent({
      type: "timeline",
      provider: this.provider,
      item: {
        type: "user_message",
        text: typeof prompt === "string" ? prompt : "structured",
        clientMessageId: options.clientMessageId,
        messageId: `provider-${options.clientMessageId}`,
      },
    });
    return { status: "accepted" };
  }
}

class UnsupportedSteeringSession extends TestAgentSession {
  interruptCount = 0;
  startCount = 0;

  override async startTurn(): Promise<{ turnId: string }> {
    const turnId = `unsupported-turn-${++this.startCount}`;
    setTimeout(() => this.pushEvent({ type: "turn_started", provider: this.provider, turnId }), 0);
    return { turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCount += 1;
    this.pushEvent({
      type: "turn_canceled",
      provider: this.provider,
      turnId: `unsupported-turn-${this.startCount}`,
    });
  }
}

async function startAndSteerThroughManager(
  session: AgentSession,
  behavior: "steer" | "interrupt" = "steer",
): Promise<{ manager: AgentManager; agentId: string; workdir: string }> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-dispatch-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const run = manager.streamAgent(agent.id, "initial");
  void (async () => {
    for await (const _event of run) {
    }
  })();
  await manager.waitForAgentRunStart(agent.id);
  await startAgentRun(manager, agent.id, "replacement", logger, {
    replaceRunning: true,
    activeTurnBehavior: behavior,
    runOptions: { clientMessageId: "replacement-client" },
  });
  return { manager, agentId: agent.id, workdir };
}

/** Plugin sessions whose only plugin appends the given instructions to every open. */
function instructionPluginSessions(instructions: () => string[]): PluginSessionsRuntime {
  return {
    openSession: async (request) => ({
      ...request,
      appendSystemPrompt: instructions(),
      tools: [],
      mcpServerOwners: {},
    }),
    sessionLaunched: () => {},
    sessionLaunchFailed: () => {},
    refreshSession: async () => ({ stale: false }),
    sessionTools: () => [],
    closeSession: () => {},
    callTool: async () => ({ isError: true, text: "No plugin tools" }),
  };
}

test("OpenCode persistence excludes launch-only instructions from storage and clients", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-plugin-persistence-"));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({
    clients: { opencode: client },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon instruction",
    pluginSessions: instructionPluginSessions(() => ["Plugin instruction"]),
  });
  const agent = await manager.createAgent({ provider: "opencode", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(harness.instructions.get("paseo")).toBe("Daemon instruction\n\nPlugin instruction");
    await manager.flush();
    const record = await storage.get(agent.id);
    expect(record?.persistence?.metadata).not.toHaveProperty("pluginAppendSystemPrompt");
    expect(record?.persistence?.metadata).not.toHaveProperty("daemonAppendSystemPrompt");
    const live = manager.getAgent(agent.id)!;
    expect(toAgentPayload(live).persistence?.metadata).not.toHaveProperty(
      "pluginAppendSystemPrompt",
    );
    expect(toAgentPayload(live).persistence?.metadata).not.toHaveProperty(
      "daemonAppendSystemPrompt",
    );
  } finally {
    await manager.closeAgent(agent.id);
    await client.shutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("stops an OpenCode execution already active when its conversation is reopened", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-resume-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  harness.startExecution();
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({ clients: { opencode: client }, logger });
  const agent = await manager.resumeAgentFromPersistence({
    provider: "opencode",
    sessionId: "session",
    nativeHandle: "session",
    metadata: { cwd: workdir },
  });
  try {
    expect(await manager.cancelAgentRun(agent.id)).toEqual({ status: "settled" });
    expect(harness.active).toBe(false);
    for await (const _event of manager.streamAgent(agent.id, "continue after restart")) {
      // Drain the next turn through the same interface used by callers.
    }
    expect(harness.prompts).toEqual(["continue after restart"]);
  } finally {
    await manager.closeAgent(agent.id);
    await client.shutdown();
  }
});

test("a completed OpenCode model switch does not depend on another session read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-opencode-model-"));
  const harness = new V2Harness();
  harness.info.location.directory = workdir;
  harness.info.model = { providerID: "provider", id: "source" };
  let observationUnavailable = false;
  harness.api.model.list = async () => ({
    location: { directory: workdir },
    data: [
      {
        providerID: "provider",
        id: "target",
        modelID: "target",
        name: "Target",
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        enabled: true,
        variants: [],
        time: { released: 1 },
        cost: [],
        status: "active",
        limit: { context: 200000, output: 10000 },
      },
    ],
  });
  harness.api.session.switchModel = async ({ model }) => {
    harness.info.model = model;
    observationUnavailable = true;
  };
  harness.api.session.get = async () => {
    if (observationUnavailable) throw new Error("Transport");
    return harness.info;
  };
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new OpenCodeV2AgentClient({ logger, runtime: harness.runtime });
  const manager = new AgentManager({ clients: { opencode: client }, registry: storage, logger });
  const agent = await manager.resumeAgentFromPersistence({
    provider: "opencode",
    sessionId: "session",
    nativeHandle: "session",
    metadata: { cwd: workdir },
  });
  try {
    await manager.applyAgentConfig(agent.id, { modelId: "provider/target" });
    await manager.flush();
    expect(harness.info.model?.id).toBe("target");
    expect(manager.getAgent(agent.id)?.config.model).toBe("provider/target");
    expect(manager.getAgent(agent.id)?.runtimeInfo?.model).toBe("provider/target");
    const stored = await storage.get(agent.id);
    expect(stored?.config?.model).toBe("provider/target");
    expect(stored?.runtimeInfo?.model).toBe("provider/target");
    expect(stored?.persistence?.metadata?.model).toBe("provider/target");
    observationUnavailable = false;
    for await (const _event of manager.streamAgent(agent.id, "continue after switching")) {
      // A successful mutation leaves a usable session.
    }
    expect(harness.prompts).toEqual(["continue after switching"]);
  } finally {
    observationUnavailable = false;
    await manager.closeAgent(agent.id);
    await manager.flush();
    await client.shutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("commits timeline items through an injected asynchronous backend", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-store-"));
  const backend = new DeferredTimelineBackend();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    timeline: new AgentTimeline(backend),
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "stored" });
    await manager.flush();

    expect(backend.appends.flat()).toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
    await expect(readAllAgentTimelineRows(manager, agent.id)).resolves.toContainEqual(
      expect.objectContaining({ item: { type: "assistant_message", text: "stored" } }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a closed agent leaves no resident timeline size behind and keeps its history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-size-"));
  const timeline = new AgentTimeline();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    timeline,
    logger,
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "stored" });
    await manager.flush();
    expect(timeline.residentSize({ agentId: agent.id })).toBe(1);

    await manager.closeAgent(agent.id);

    expect(timeline.residentSize({ agentId: agent.id })).toBeNull();
    expect((await timeline.describe({ agentId: agent.id }))?.size).toBe(1);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a subscriber that throws on publication leaves the committed item in history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-publish-failure-"));
  const logs: Array<Record<string, unknown>> = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger: pino({ level: "error" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
  });
  let throwOnTimeline = true;
  manager.subscribe(
    (event) => {
      if (throwOnTimeline && event.type === "agent_stream" && event.event.type === "timeline") {
        throwOnTimeline = false;
        throw new Error("subscriber failed");
      }
    },
    { replayState: false },
  );
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await expect(
      manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "kept" }),
    ).resolves.toMatchObject({ seq: 1 });
    await expect(
      manager.appendTimelineItem(agent.id, { type: "assistant_message", text: " and next" }),
    ).resolves.toMatchObject({ seq: 2 });
    expect(await manager.getLastAssistantMessage(agent.id)).toBe("kept and next");
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: "Failed to publish committed timeline item",
        agentId: agent.id,
        err: expect.objectContaining({ message: "subscriber failed" }),
      }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an accepted prompt the timeline fails to commit surfaces a history error", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-failure-"));
  const backend = new DeferredTimelineBackend();
  const logs: Array<Record<string, unknown>> = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    timeline: new AgentTimeline(backend),
    logger: pino({ level: "error" }, { write: (line: string) => logs.push(JSON.parse(line)) }),
  });
  const published: AgentTimelineItem[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_stream" && event.event.type === "timeline") {
        published.push(event.event.item);
      }
    },
    { replayState: false },
  );
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const earlier: AgentTimelineItem = { type: "assistant_message", text: "Earlier reply" };
    await manager.appendTimelineItem(agent.id, earlier);
    await manager.flush();
    backend.failNextAppend = true;
    await manager.runAgent(agent.id, "hello", { clientMessageId: "hello-client" });
    await manager.flush();

    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "error",
      lastError: "Conversation history could not be saved: disk full",
      attention: { requiresAttention: true, attentionReason: "error" },
    });
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([earlier]);
    expect(published).toEqual([earlier]);
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: "Failed to record timeline item",
        agentId: agent.id,
        err: expect.objectContaining({ message: "disk full" }),
      }),
    );

    // The next run clears the error and records normally.
    await manager.runAgent(agent.id, "again", { clientMessageId: "again-client" });
    await manager.flush();
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle" });
    expect(manager.getAgent(agent.id)?.lastError).toBeUndefined();
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
      earlier,
      expect.objectContaining({ type: "user_message", clientMessageId: "again-client" }),
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** What the Reload agent action does for a loaded agent. */
async function reloadAgent(manager: AgentManager, agentId: string) {
  await manager.reloadAgentSession(agentId);
  return manager.reconcileProviderHistory(agentId);
}

test("Reload agent keeps the history and its identity, and adds only what the provider continued", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-reload-"));
  const providerHistory: AgentTimelineItem[] = [
    { type: "user_message", text: "continue", messageId: "provider-1" },
    { type: "assistant_message", text: "done" },
  ];
  let completed = false;
  let misplaced = false;
  let stale = true;
  const starting = deferred<void>();
  const release = deferred<void>();
  class HistorySession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      starting.resolve();
      await release.promise;
      if (stale) throw new StaleProviderSessionError("stale-bridge");
      throw new Error("start failed");
    }

    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      for (const item of providerHistory) {
        let messageId: string | undefined;
        if (item.type === "assistant_message") {
          if (misplaced && item.text === "more") messageId = "answer-3";
          else if (completed) messageId = item.messageId;
        }
        yield {
          type: "timeline",
          provider: "codex",
          item,
          historyReply: messageId ? { messageId, status: "completed" } : undefined,
        };
      }
      // A terminal event on its own does not identify a replayed reply.
      yield { type: "turn_completed", provider: "codex", turnId: stale ? "turn-3" : "turn-4" };
    }
  }
  class HistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new HistoryClient() },
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const created = await manager.fetchTimeline(agent.id);
    const published: AgentManagerEvent[] = [];
    manager.subscribe((event) => published.push(event), {
      agentId: agent.id,
      replayState: false,
    });
    const timelineEvents = () =>
      published.filter((event) => event.type === "agent_stream" && event.event.type === "timeline");

    // The provider has a turn this new agent does not.
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    await manager.flush();
    expect(timelineEvents()).toHaveLength(2);

    // Nothing changed at the provider: nothing is written or sent.
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "unchanged" });
    await manager.flush();
    expect(timelineEvents()).toHaveLength(2);

    // The conversation was continued outside Paseo: only the new turn arrives.
    providerHistory.push(
      { type: "user_message", text: "next", messageId: "provider-2" },
      { type: "assistant_message", text: "more" },
    );
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    await manager.flush();
    expect(timelineEvents()).toHaveLength(4);

    const page = await manager.fetchTimeline(agent.id);
    expect(page.rows.map((row) => row.item)).toEqual(providerHistory);
    expect(page.rows.map((row) => row.seqStart)).toEqual([1, 2, 3, 4]);
    expect(page).toMatchObject({ epoch: created.epoch, retirementCount: 0 });

    providerHistory.push({ type: "user_message", text: "last", messageId: "provider-3" });
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    providerHistory.push({ type: "assistant_message", text: "recovered", messageId: "answer-3" });
    expect(await reloadAgent(manager, agent.id)).toMatchObject({ kind: "diverged" });
    misplaced = true;
    expect(await reloadAgent(manager, agent.id)).toMatchObject({ kind: "diverged" });
    misplaced = false;
    completed = true;
    const pending = manager.streamAgent(agent.id, "new prompt").next();
    try {
      await starting.promise;
      expect(manager.hasInFlightRun(agent.id)).toBe(true);
      expect(await manager.reconcileProviderHistory(agent.id)).toMatchObject({ kind: "diverged" });
      expect((await manager.fetchTimeline(agent.id)).rows).toHaveLength(5);
    } finally {
      release.resolve();
      await expect(pending).rejects.toThrow(StaleProviderSessionError);
    }
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "unchanged" });
    await manager.flush();
    expect(timelineEvents()).toHaveLength(6);
    expect((await manager.fetchTimeline(agent.id)).rows.map((row) => row.item)).toEqual(
      providerHistory,
    );

    // A terminal failure leaves an assistant row that must not be mistaken for a gap.
    completed = false;
    stale = false;
    providerHistory.push({ type: "user_message", text: "another", messageId: "provider-4" });
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    await expect(manager.streamAgent(agent.id, "failed prompt").next()).rejects.toThrow(
      "start failed",
    );
    const failed = await manager.fetchTimeline(agent.id);
    expect(failed.rows.at(-1)?.item).toMatchObject({
      type: "assistant_message",
      text: expect.stringContaining("start failed"),
    });
    providerHistory.push({ type: "assistant_message", text: "later", messageId: "answer-4" });
    completed = true;
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "unchanged" });
    expect((await manager.fetchTimeline(agent.id)).rows).toEqual(failed.rows);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("records the provider that wrote each row, live or from provider history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-row-provider-"));
  class HistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "continue", messageId: "provider-1" },
      };
    }
  }
  class HistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new HistoryClient() },
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });
    await manager.appendTimelineItem(agent.id, { type: "assistant_message", text: "live" });
    await manager.flush();

    const page = await manager.fetchTimeline(agent.id);
    expect(page.rows.map((row) => row.provider)).toEqual(["codex", "codex"]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Reload agent adds the provider children of new turns and leaves the children Paseo shows alone", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-reload-children-"));
  const providerHistory: AgentStreamEvent[] = [
    {
      type: "timeline",
      provider: "codex",
      item: { type: "user_message", text: "explore", messageId: "provider-1" },
    },
    {
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "explorer", title: "Explorer", status: "completed" },
    },
    {
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "timeline",
        id: "explorer",
        item: { type: "assistant_message", text: "found it" },
      },
    },
    { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "done" } },
  ];
  class HistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield* providerHistory;
    }
  }
  class HistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({ clients: { codex: new HistoryClient() }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });

    // The conversation was continued outside Paseo, with a second child in the new turn.
    providerHistory.push(
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "review", messageId: "provider-2" },
      },
      {
        type: "provider_subagent",
        provider: "codex",
        event: { type: "upsert", id: "reviewer", title: "Reviewer", status: "completed" },
      },
      {
        type: "provider_subagent",
        provider: "codex",
        event: {
          type: "timeline",
          id: "reviewer",
          item: { type: "assistant_message", text: "looks good" },
        },
      },
    );
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "appended" });

    const childTexts = async (subagentId: string) =>
      (await manager.fetchProviderSubagentTimeline(agent.id, subagentId)).rows.map((row) =>
        row.item.type === "assistant_message" ? row.item.text : row.item.type,
      );
    expect((await manager.listProviderSubagents(agent.id)).map((child) => child.id)).toEqual([
      "explorer",
      "reviewer",
    ]);
    expect(await childTexts("explorer")).toEqual(["found it"]);
    expect(await childTexts("reviewer")).toEqual(["looks good"]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("batches synchronous provider_subagent timeline bursts into one write and keeps fetchTimeline responsive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-subagent-batch-"));
  let sessionRef: TestAgentSession | null = null;
  class BurstSession extends TestAgentSession {
    emitRaw(event: AgentStreamEvent) {
      this.pushEvent(event);
    }
  }
  class BurstClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      sessionRef = new BurstSession(config);
      return sessionRef;
    }
  }
  const timeline = new AgentTimeline();
  let childWriteBatches = 0;
  const origRecord = timeline.recordChildEntries.bind(timeline);
  timeline.recordChildEntries = ((scope, entries) => {
    childWriteBatches += 1;
    return origRecord(scope, entries);
  }) as typeof timeline.recordChildEntries;

  const manager = new AgentManager({
    clients: { opencode: new BurstClient() },
    logger,
    timeline,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "opencode", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const session = sessionRef as unknown as BurstSession;
    const publishedTimelineRows: number[] = [];
    const unsubscribe = manager.subscribe((event) => {
      if (event.type === "provider_subagent" && event.event.type === "timeline") {
        publishedTimelineRows.push(event.event.row.seq);
      }
    });
    try {
      session.emitRaw({
        type: "provider_subagent",
        provider: "opencode",
        event: { type: "upsert", id: "worker-1", title: "Worker 1", status: "running" },
      });
      for (let i = 0; i < 80; i++) {
        session.emitRaw({
          type: "provider_subagent",
          provider: "opencode",
          event: {
            type: "timeline",
            id: "worker-1",
            item: { type: "assistant_message", text: `line-${i}`, messageId: `m-${i}` },
          },
        });
      }
      session.emitRaw({
        type: "provider_subagent",
        provider: "opencode",
        event: { type: "upsert", id: "worker-1", title: "Worker 1", status: "completed" },
      });

      const parentTimeline = await manager.fetchTimeline(agent.id);
      expect(parentTimeline.rows).toEqual([]);
      await expect.poll(() => publishedTimelineRows.length).toBe(80);
      expect(childWriteBatches).toBe(1);
      expect((await manager.fetchProviderSubagentTimeline(agent.id, "worker-1")).rows).toHaveLength(
        80,
      );
      await expect
        .poll(async () => (await manager.listProviderSubagents(agent.id))[0]?.status)
        .toBe("completed");
    } finally {
      unsubscribe();
    }
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Reload agent keeps the history when the provider history differs or cannot be read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-reload-fail-"));
  let providerHistory: AgentTimelineItem[] = [
    { type: "user_message", text: "continue", messageId: "provider-1" },
    { type: "assistant_message", text: "done" },
  ];
  let failRead = false;
  class FlakyHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield { type: "timeline", provider: "codex", item: providerHistory[0]! };
      if (failRead) throw new Error("history stream closed");
      for (const item of providerHistory.slice(1)) {
        yield { type: "timeline", provider: "codex", item };
      }
    }
  }
  class FlakyHistoryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FlakyHistorySession(config);
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new FlakyHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FlakyHistoryClient() },
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await reloadAgent(manager, agent.id);
    const committed = await manager.fetchTimeline(agent.id);

    failRead = true;
    await expect(reloadAgent(manager, agent.id)).rejects.toThrow("history stream closed");
    expect(await manager.fetchTimeline(agent.id)).toEqual(committed);

    // A replayed answer can differ from what Paseo recorded. Keep the owned answer.
    failRead = false;
    providerHistory = [providerHistory[0]!, { type: "assistant_message", text: "rewritten" }];
    expect(await reloadAgent(manager, agent.id)).toEqual({ kind: "unchanged" });
    expect(await manager.fetchTimeline(agent.id)).toEqual(committed);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resuming retries the history import after a stream failure and imports it once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-retry-"));
  let attempts = 0;
  class RetryingHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      attempts += 1;
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "hello", messageId: "provider-1" },
      };
      if (attempts === 1) throw new Error("history interrupted");
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "provider history" },
      };
    }
  }
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async resumeSession(
          _handle: AgentPersistenceHandle,
          config?: Partial<AgentSessionConfig>,
        ): Promise<AgentSession> {
          return new RetryingHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
        }
      })(),
    },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });
  const handle = { provider: "codex", sessionId: "retry-history" } as const;
  try {
    await expect(manager.resumeAgentFromPersistence(handle, { cwd: workdir })).rejects.toThrow(
      "history interrupted",
    );
    // A failed import leaves no history behind that a later read would trust.
    expect(manager.getAgent("00000000-0000-4000-8000-000000000120")).toBeNull();
    expect(await manager.hasStoredHistory("00000000-0000-4000-8000-000000000120")).toBe(false);

    const agent = await manager.resumeAgentFromPersistence(handle, { cwd: workdir });
    await manager.closeAgent(agent.id);
    await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, agent.id);

    // The second resume found the history and did not read the provider's again.
    expect(attempts).toBe(2);
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
      { type: "user_message", text: "hello", messageId: "provider-1" },
      { type: "assistant_message", text: "provider history" },
    ]);
  } finally {
    await manager.closeAgent("00000000-0000-4000-8000-000000000120").catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("notification batches share the run they start or join", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-notification-turns-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const batch = (prefix: string) =>
    ["one", "two"]
      .map((id) =>
        formatAgentMessage({
          id: `${prefix}-${id}`,
          source: { kind: "agent-notification", agentId: "worker", event: "finished" },
          text: "Worker finished",
        }),
      )
      .join("\n\n");
  const consume = async (prompt: string, clientMessageId: string) => {
    for await (const _event of manager.streamAgent(agent.id, prompt, { clientMessageId })) {
    }
  };
  try {
    const first = consume("human", "human");
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      manager.steerAgentRun(agent.id, batch("joined"), { clientMessageId: "joined-one" }),
    ).resolves.toEqual({ status: "accepted" });
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await first;
    const second = consume(batch("idle"), "idle-one");
    await manager.waitForAgentRunStart(agent.id);
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-2" });
    await second;
    expect(
      (await manager.fetchTimeline(agent.id, { limit: 0 })).rows.map((row) => ({
        turnId: row.turnId,
        id: row.item.type === "tool_call" ? row.item.callId : row.item.type,
      })),
    ).toEqual([
      { turnId: "active-turn-1", id: "user_message" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-one" },
      { turnId: "active-turn-1", id: "paseo-agent-message:joined-two" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-one" },
      { turnId: "active-turn-2", id: "paseo-agent-message:idle-two" },
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unavailable steer interrupts once and starts one replacement turn", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    await manager.waitForAgentRunStart(agentId);
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(await readAllAgentTimelineItems(manager, agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a send that arrives while the previous turn is still starting", async () => {
  const startHeld = deferred<void>();
  class SlowStartSteeringSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      await startHeld.promise;
      return await super.startTurn(prompt);
    }
  }
  const session = new SlowStartSteeringSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-starting-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toEqual({ disposition: "steered" });

    expect(session.startPrompts).toEqual(["FIRST"]);
    expect(session.interruptCount).toBe(0);
    expect(
      (await manager.fetchTimeline(agent.id, { limit: 0 })).rows
        .filter((row) => row.item.type === "user_message")
        .map((row) => ({
          text: row.item.type === "user_message" ? row.item.text : null,
          turnId: row.turnId,
        })),
    ).toEqual([
      { text: "FIRST", turnId: "active-turn-1" },
      { text: "SECOND", turnId: "active-turn-1" },
    ]);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an aborted wait ends while the provider is still starting the turn", async () => {
  const startHeld = deferred<void>();
  class StalledStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await startHeld.promise;
      throw new Error("start released by the test");
    }
  }
  const session = new StalledStartSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-wait-stalled-start-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    await startAgentRun(manager, agent.id, "stalls", logger, {});
    const controller = new AbortController();
    const wait = manager.waitForAgentEvent(agent.id, { signal: controller.signal });
    controller.abort(new Error("wait timeout"));
    await expect(wait).rejects.toThrow("wait timeout");
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("starts its own turn when the previous turn fails to start under a steer send", async () => {
  const startHeld = deferred<void>();
  class FailingFirstStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "FIRST") {
        this.startPrompts.push(prompt);
        await startHeld.promise;
        throw new Error("first start failed");
      }
      return await super.startTurn(prompt);
    }
  }
  const session = new FailingFirstStartSession({
    provider: "codex",
    cwd: process.cwd(),
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-failed-start-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const steerOptions = (clientMessageId: string) => ({
      replaceRunning: true,
      activeTurnBehavior: "steer" as const,
      runOptions: { clientMessageId },
    });
    await startAgentRun(manager, agent.id, "FIRST", logger, steerOptions("first-client"));
    const second = startAgentRun(
      manager,
      agent.id,
      "SECOND",
      logger,
      steerOptions("second-client"),
    );

    startHeld.resolve();
    await expect(second).resolves.toMatchObject({ disposition: "turn_started" });
    await vi.waitFor(() => expect(session.startPrompts).toEqual(["FIRST", "SECOND"]));
    expect(session.interruptCount).toBe(0);
  } finally {
    startHeld.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("answers whether an agent's session can steer a running turn", async () => {
  const steering = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const plain = new TestAgentSession({ provider: "claude", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-can-steer-"));
  const clientFor = (session: AgentSession) =>
    new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
  const manager = new AgentManager({
    clients: { codex: clientFor(steering), claude: clientFor(plain) },
    logger,
  });
  try {
    const steerable = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const unsteerable = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    expect(manager.canSteer(steerable.id)).toBe(true);
    expect(manager.canSteer(unsteerable.id)).toBe(false);
    expect(manager.canSteer("00000000-0000-4000-8000-000000000000")).toBe(false);
    await manager.closeAgent(steerable.id);
    await manager.closeAgent(unsteerable.id);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders an accepted steer before output emitted while acknowledgement is pending", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      expect(options.expectedTurnId).toBe("active-turn-1");
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    const consume = (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "terminal output" },
    });
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "active-turn-1",
    });
    expect(await readAllAgentTimelineItems(manager, agent.id)).not.toContainEqual(
      expect.objectContaining({ type: "assistant_message", text: "terminal output" }),
    );

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    await consume;
    const rows = (await manager.fetchTimeline(agent.id, { limit: 0 })).rows.filter((row) => {
      return (
        (row.item.type === "user_message" && row.item.text === "hello") ||
        (row.item.type === "assistant_message" && row.item.text === "terminal output")
      );
    });
    expect(rows).toMatchObject([
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
      {
        item: { type: "assistant_message", text: "terminal output" },
        turnId: "active-turn-1",
      },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders buffered pre-steer output before an immediately accepted steer", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-buffer-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    agentStreamCoalesceWindowMs: 60_000,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "pre-steer output" },
    });
    await expect(
      manager.steerAgentRun(agent.id, "hello", { clientMessageId: "hello-client" }),
    ).resolves.toEqual({ status: "accepted" });

    const rows = (await manager.fetchTimeline(agent.id, { limit: 0 })).rows.filter((row) => {
      return (
        (row.item.type === "assistant_message" && row.item.text === "pre-steer output") ||
        (row.item.type === "user_message" && row.item.text === "hello")
      );
    });
    expect(rows).toMatchObject([
      {
        item: { type: "assistant_message", text: "pre-steer output" },
        turnId: "active-turn-1",
      },
      { item: { type: "user_message", text: "hello" }, turnId: "active-turn-1" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a steer the provider names without echoing it can be rewound to", async () => {
  // Claude takes a steered message into the running turn without echoing it back as a user
  // message, so the id it minted for the message reaches the manager only through the admission.
  class SilentSteeringSession extends SteeringTestSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
    };
    rewindMessageIds: string[] = [];

    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      if (options.expectedTurnId !== `active-turn-${this.startCount}`) {
        return { status: "unavailable" };
      }
      return { status: "accepted", providerMessageId: `provider-${options.clientMessageId}` };
    }

    override async revertFiles({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }
  const session = new SilentSteeringSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-rewind-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    await expect(
      manager.steerAgentRun(agent.id, "steered", { clientMessageId: "steer-client" }),
    ).resolves.toMatchObject({ status: "accepted" });
    const row = (await manager.fetchTimeline(agent.id, { limit: 0 })).rows.find(
      (candidate) => candidate.item.type === "user_message",
    );
    expect(row).toMatchObject({
      providerMessageId: "provider-steer-client",
      item: { text: "steered", clientMessageId: "steer-client" },
    });

    await manager.rewind(agent.id, "steer-client", "files");
    expect(session.rewindMessageIds).toEqual(["provider-steer-client"]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("keeps assistant chunks separate across a steering user message in persisted history", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-split-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    // Zero window: every streamed chunk flushes on the coalescer's leading edge,
    // so the timeline reaches its next state without waiting on a timer.
    agentStreamCoalesceWindowMs: 0,
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const conversation = async () =>
      (await manager.fetchTimeline(agent.id, { limit: 0 })).rows
        .filter((row) => row.item.type === "assistant_message" || row.item.type === "user_message")
        .map((row) => row.item);

    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
    });
    await expect
      .poll(conversation)
      .toMatchObject([
        { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      ]);
    await expect(
      manager.steerAgentRun(agent.id, "keep going", { clientMessageId: "keep-going-client" }),
    ).resolves.toEqual({ status: "accepted" });
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId: "active-turn-1",
      item: { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
    });

    await expect.poll(conversation).toMatchObject([
      { type: "assistant_message", text: "with the uncommit", messageId: "msg-1" },
      { type: "user_message", text: "keep going" },
      { type: "assistant_message", text: "ted changes.", messageId: "msg-1" },
    ]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("orders a concurrent replacement after a pending accepted steer", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class HeldAcceptedSteerSession extends SteeringTestSession {
    override async steerActiveTurn(
      _prompt: AgentPromptInput,
      _options: import("./agent-sdk-types.js").SteerActiveTurnOptions,
    ): Promise<import("./agent-sdk-types.js").SteerResult> {
      this.steerCount += 1;
      entered.resolve();
      await release.promise;
      return { status: "accepted" };
    }
  }
  const session = new HeldAcceptedSteerSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-replace-order-"));
  const manager = new AgentManager({
    clients: {
      codex: new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return session;
        }
      })(),
    },
    logger,
  });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const initial = manager.streamAgent(agent.id, "initial");
    const consumeInitial = (async () => {
      for await (const _event of initial) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);

    const steer = manager.steerAgentRun(agent.id, "hello", {
      clientMessageId: "hello-client",
    });
    await entered.promise;
    const replacement = manager.replaceAgentRun(agent.id, "replacement", {
      clientMessageId: "replacement-client",
    });
    await Promise.resolve();
    expect(session.interruptCount).toBe(0);

    release.resolve();
    await expect(steer).resolves.toEqual({ status: "accepted" });
    const replacementRun = await replacement;
    void (async () => {
      for await (const _event of replacementRun) {
      }
    })();
    await consumeInitial;
    await vi.waitFor(() => expect(session.startCount).toBe(2));

    expect(session.interruptCount).toBe(1);
    expect(
      (await manager.fetchTimeline(agent.id, { limit: 0 })).rows
        .filter((row) => row.item.type === "user_message")
        .map((row) => row.item),
    ).toMatchObject([
      { text: "hello", clientMessageId: "hello-client" },
      { text: "replacement", clientMessageId: "replacement-client" },
    ]);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("does not replace a newer foreground turn after unavailable steer fallback is admitted", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    beforeSteerUnavailableFallback: async () => {
      entered.resolve();
      await release.promise;
    },
    logger,
  });
  let agentId: string | null = null;
  let consumeB: Promise<void> | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const a = manager.streamAgent(agent.id, "A");
    const consumeA = (async () => {
      for await (const _ of a) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    const send = startAgentRun(manager, agent.id, "hello", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "hello-client" },
    });
    const rejected = expect(send).rejects.toThrow(
      "Active turn changed before steering could be delivered",
    );
    await entered.promise;
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await consumeA;
    const b = manager.streamAgent(agent.id, "B");
    consumeB = (async () => {
      for await (const _ of b) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    release.resolve();
    await rejected;
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBe("active-turn-2");
    expect(session.interruptCount).toBe(0);
    expect(session.startPrompts).not.toContain("hello");
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).some(
        (item) => item.type === "user_message" && item.clientMessageId === "hello-client",
      ),
    ).toBe(false);
  } finally {
    release.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    await Promise.race([
      consumeB ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 100)),
    ]);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent interrupting sends each start their own turn in order", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session, "interrupt");
  try {
    const prompts = ["first interrupt", "second interrupt", "third interrupt"];
    await Promise.all(
      prompts.map((prompt) =>
        startAgentRun(manager, agentId, prompt, logger, {
          replaceRunning: true,
          activeTurnBehavior: "interrupt",
          runOptions: { clientMessageId: prompt },
        }),
      ),
    );
    await manager.waitForAgentRunStart(agentId);
    expect(session.startPrompts.slice(-3)).toEqual(prompts);
    expect(manager.getAgent(agentId)?.activeForegroundTurnId).toBe(
      `active-turn-${session.startCount}`,
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("Stop can cancel startup while an interrupting send waits behind it", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  class SlowStartSession extends SteeringTestSession {
    starting = false;
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "slow startup") {
        this.starting = true;
        entered.resolve();
        await release.promise;
        this.starting = false;
      }
      return super.startTurn(prompt);
    }
    override async interrupt(): Promise<void> {
      if (this.starting) release.resolve();
      await super.interrupt();
    }
  }
  const session = new SlowStartSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session, "interrupt");
  try {
    await startAgentRun(manager, agentId, "slow startup", logger, { replaceRunning: true });
    await entered.promise;
    const replacement = startAgentRun(manager, agentId, "queued replacement", logger, {
      replaceRunning: true,
    });
    void replacement.catch(() => undefined);
    const stop = manager.cancelAgentRun(agentId);
    await vi.waitFor(() => expect(session.interruptCount).toBe(3), { timeout: 1000 });
    await stop;
    await replacement;
    await manager.waitForAgentRunStart(agentId);
    expect(session.startPrompts.slice(-2)).toEqual(["slow startup", "queued replacement"]);
  } finally {
    release.resolve();
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an interrupting send replaces a turn whose start never finishes", async () => {
  class StalledStartSession extends SteeringTestSession {
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      if (prompt === "stalled start") {
        this.startPrompts.push(prompt);
        return new Promise(() => {});
      }
      return super.startTurn(prompt);
    }
  }
  const session = new StalledStartSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stalled-start-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await startAgentRun(manager, agent.id, "stalled start", logger, { replaceRunning: true });
    await startAgentRun(manager, agent.id, "recovery", logger, {
      replaceRunning: true,
      activeTurnBehavior: "interrupt",
    });
    await manager.waitForAgentRunStart(agent.id);
    expect(session.startPrompts).toEqual(["stalled start", "recovery"]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a tracked autonomous turn without creating a replacement run", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-autonomous-steer-"));
  const client = new (class extends TestAgentClient {
    override async createSession() {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { claude: client }, logger });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    session.pushEvent({ type: "turn_started", provider: "claude", turnId: "active-turn-0" });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0"));

    const result = await startAgentRun(manager, agent.id, "autonomous follow-up", logger, {
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "autonomous-follow-up-client" },
    });

    expect(result).toEqual({ disposition: "steered" });
    expect(session.steerCount).toBe(1);
    expect(session.interruptCount).toBe(0);
    expect(manager.getAgent(agent.id)?.activeTurnId).toBe("active-turn-0");
    expect(manager.getAgent(agent.id)?.activeForegroundTurnId).toBeNull();
    expect(await readAllAgentTimelineItems(manager, agent.id)).toContainEqual(
      expect.objectContaining({
        type: "user_message",
        text: "autonomous follow-up",
        clientMessageId: "autonomous-follow-up-client",
      }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steers a run Pi started by itself instead of aborting it", async () => {
  const runtime = new FakePi();
  const manager = new AgentManager({
    clients: {
      pi: new PiRpcAgentClient({
        runtime,
        logger,
        runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
      }),
    },
    logger,
  });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-pi-autonomous-steer-"));
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const fakeSession = runtime.latestSession();
    // An extension message or a process exit notice starts a run without a Paseo prompt.
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    await vi.waitFor(() =>
      expect(manager.getAgent(agent.id)?.activeTurnId).toEqual(expect.any(String)),
    );

    const result = await startAgentRun(manager, agent.id, "message from another agent", logger, {
      activeTurnBehavior: "steer",
      replaceRunning: true,
    });

    expect(result).toEqual({ disposition: "steered" });
    expect(fakeSession.steerCalls).toEqual([
      { message: "message from another agent", imageCount: 0 },
    ]);
    expect(fakeSession.controlRequests).toEqual([]);
    expect(fakeSession.prompts).toEqual([]);
  } finally {
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  { behavior: "interrupt", options: {} },
  { behavior: "steer", options: { activeTurnBehavior: "steer" as const } },
])(
  "runs a Pi extension command sent mid-turn ($behavior) without aborting the turn",
  async ({ options }) => {
    const runtime = new FakePi();
    const manager = new AgentManager({
      clients: {
        pi: new PiRpcAgentClient({
          runtime,
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      logger,
    });
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-pi-extension-command-"));
    let agentId: string | null = null;

    try {
      const agent = await manager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = agent.id;
      const fakeSession = runtime.latestSession();
      fakeSession.commands = [{ name: "keepwarm", description: "Keep warm", source: "extension" }];
      await startAgentRun(manager, agent.id, "long task", logger);
      await vi.waitFor(() =>
        expect(fakeSession.prompts).toEqual([{ message: "long task", imageCount: 0 }]),
      );
      const turnId = manager.getAgent(agent.id)?.activeTurnId;
      expect(turnId).toEqual(expect.any(String));

      const result = await startAgentRun(manager, agent.id, "/keepwarm on", logger, {
        ...options,
        replaceRunning: true,
        runOptions: { clientMessageId: "keepwarm-client" },
      });

      expect(result).toEqual({ disposition: "out_of_band" });
      await vi.waitFor(() =>
        expect(fakeSession.prompts).toEqual([
          { message: "long task", imageCount: 0 },
          { message: "/keepwarm on", imageCount: 0 },
        ]),
      );
      expect(fakeSession.controlRequests).toEqual([]);
      expect(fakeSession.steerCalls).toEqual([]);
      expect(manager.getAgent(agent.id)?.activeTurnId).toBe(turnId);
      expect(await readAllAgentTimelineItems(manager, agent.id)).toContainEqual(
        expect.objectContaining({
          type: "user_message",
          text: "/keepwarm on",
          clientMessageId: "keepwarm-client",
        }),
      );
    } finally {
      if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("isolated rewind falls back from steering to the normal replacement path", async () => {
  const session = new SteeringTestSession({ provider: "claude", cwd: process.cwd() });
  session.steerResult = "unavailable";
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    await startAgentRun(manager, agentId, "/rewind submitted-message-id", logger, {
      replaceRunning: true,
      activeTurnBehavior: "steer",
      runOptions: { clientMessageId: "rewind-client" },
    });
    await manager.waitForAgentRunStart(agentId);
    expect(session.interruptCount).toBe(2);
    expect(session.startPrompts).toContain("/rewind submitted-message-id");
    expect(await readAllAgentTimelineItems(manager, agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "rewind-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("missing steer operation interrupts once and starts one replacement turn", async () => {
  const session = new UnsupportedSteeringSession({ provider: "codex", cwd: process.cwd() });
  const { manager, agentId, workdir } = await startAndSteerThroughManager(session);
  try {
    await manager.waitForAgentRunStart(agentId);
    expect(session.interruptCount).toBe(1);
    expect(session.startCount).toBe(2);
    expect(await readAllAgentTimelineItems(manager, agentId)).toContainEqual(
      expect.objectContaining({ type: "user_message", clientMessageId: "replacement-client" }),
    );
  } finally {
    await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("ambiguous steer failure leaves the active turn untouched", async () => {
  const session = new SteeringTestSession({ provider: "codex", cwd: process.cwd() });
  session.steerResult = new Error("connection lost after delivery");
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-ambiguous-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const run = manager.streamAgent(agent.id, "initial");
    void (async () => {
      for await (const _event of run) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await expect(
      startAgentRun(manager, agent.id, "must not resend", logger, {
        replaceRunning: true,
        activeTurnBehavior: "steer",
        runOptions: { clientMessageId: "ambiguous-client" },
      }),
    ).rejects.toThrow("connection lost after delivery");
    expect(session.interruptCount).toBe(0);
    expect(session.startCount).toBe(1);
    expect(await readAllAgentTimelineItems(manager, agent.id)).not.toContainEqual(
      expect.objectContaining({ clientMessageId: "ambiguous-client" }),
    );
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("steering records concurrent early echoes as canonical submitted prompts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-steer-"));
  const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  let agentId: string | null = null;
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = agent.id;
    const stream = manager.streamAgent(agent.id, "start");
    void (async () => {
      for await (const _event of stream) {
      }
    })();
    await manager.waitForAgentRunStart(agent.id);
    await Promise.all([
      manager.steerAgentRun(agent.id, "one", { clientMessageId: "client-one" }),
      manager.steerAgentRun(agent.id, "two", { clientMessageId: "client-two" }),
    ]);
    const rows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item) => item.type === "user_message",
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ messageId: "client-one", clientMessageId: "client-one" }),
        expect.objectContaining({ messageId: "client-two", clientMessageId: "client-two" }),
      ]),
    );
    expect(rows.filter((item) => item.clientMessageId === "client-one")).toHaveLength(1);
    expect(rows.filter((item) => item.clientMessageId === "client-two")).toHaveLength(1);
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    rmSync(workdir, { recursive: true, force: true });
  }
});

class McpCapableTestAgentClient extends TestAgentClient {
  override readonly capabilities = {
    ...TEST_CAPABILITIES,
    supportsMcpServers: true,
  };

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.createdConfigs.push(config);
    return new McpCapableTestAgentSession(config);
  }

  override async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeOverrides.push(config);
    return new McpCapableTestAgentSession({
      ...config,
      provider: this.provider,
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

class ControlledInterruptSession extends TestAgentSession {
  interruptCalled = false;

  constructor(
    config: AgentSessionConfig,
    readonly turnId: string,
    private readonly interruptBehavior: (session: ControlledInterruptSession) => Promise<void>,
  ) {
    super(config);
  }

  override async startTurn(): Promise<{ turnId: string }> {
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId: this.turnId });
    }, 0);
    return { turnId: this.turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCalled = true;
    await this.interruptBehavior(this);
  }
}

interface ControlledInterruptFixture {
  agentId: string;
  manager: AgentManager;
  session: ControlledInterruptSession;
  startForegroundRun(): Promise<void>;
  cleanup(): Promise<void>;
}

async function createControlledInterruptFixture(options: {
  name: string;
  agentId: string;
  turnId: string;
  interrupt: (session: ControlledInterruptSession) => Promise<void>;
}): Promise<ControlledInterruptFixture> {
  const workdir = mkdtempSync(join(tmpdir(), `agent-manager-${options.name}-`));
  const session = new ControlledInterruptSession(
    { provider: "codex", cwd: workdir },
    options.turnId,
    options.interrupt,
  );
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => options.agentId,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  return {
    agentId: agent.id,
    manager,
    session,
    async startForegroundRun() {
      const run = manager.streamAgent(agent.id, "exercise cancellation");
      void (async () => {
        for await (const _event of run) {
          // Keep the foreground stream subscribed until the controlled turn settles.
        }
      })();
      await manager.waitForAgentRunStart(agent.id);
    },
    async cleanup() {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test("a recorded submitted prompt persists and publishes its time while the turn runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-submitted-prompt-time-"));
  const session = new ControlledInterruptSession(
    { provider: "codex", cwd: workdir },
    "turn-submitted-prompt-time",
    async () => undefined,
  );
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const states: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") states.push(event.agent);
    },
    { replayState: false },
  );
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const run = manager.streamAgent(agent.id, "keep working", {
      clientMessageId: "submitted-prompt",
    });
    void drainAsyncGenerator(run).catch(() => undefined);
    await manager.waitForAgentRunStart(agent.id);
    await manager.flush();

    const live = manager.getAgent(agent.id);
    expect(live?.lifecycle).toBe("running");
    const recordedAt = live?.lastUserMessageAt;
    expect(recordedAt).toBeInstanceOf(Date);
    expect((await storage.get(agent.id))?.lastUserMessageAt).toBe(recordedAt?.toISOString());
    expect(states.at(-1)?.lastUserMessageAt).toEqual(recordedAt);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

class HeldRuntimeInfoSession extends TestAgentSession {
  private readonly runtimeInfoRequested = deferred<void>();
  private readonly runtimeInfoAllowed = deferred<void>();

  override async getRuntimeInfo() {
    this.runtimeInfoRequested.resolve();
    await this.runtimeInfoAllowed.promise;
    return await super.getRuntimeInfo();
  }

  waitForRuntimeInfo(): Promise<void> {
    return this.runtimeInfoRequested.promise;
  }

  finishRuntimeInfo(): void {
    this.runtimeInfoAllowed.resolve();
  }
}

class HeldRuntimeInfoClient extends TestAgentClient {
  private readonly sessionCreated = deferred<HeldRuntimeInfoSession>();
  private session: HeldRuntimeInfoSession | null = null;

  override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    this.session = new HeldRuntimeInfoSession(config);
    this.sessionCreated.resolve(this.session);
    return this.session;
  }

  async waitForRuntimeInfo(): Promise<void> {
    const session = await this.sessionCreated.promise;
    await session.waitForRuntimeInfo();
  }

  finishRuntimeInfo(): void {
    this.requireSession().finishRuntimeInfo();
  }

  private requireSession(): HeldRuntimeInfoSession {
    if (!this.session) {
      throw new Error("Expected a created session");
    }
    return this.session;
  }
}

class StreamingAssistantSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;
  readonly id = randomUUID();
  private subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnIdCounter = 0;

  constructor(private readonly config: AgentSessionConfig) {}

  async run(): Promise<AgentRunResult> {
    return {
      sessionId: this.id,
      finalText: "",
      timeline: [],
    };
  }

  async startTurn(): Promise<{ turnId: string }> {
    const turnId = `turn-${++this.turnIdCounter}`;
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "final " },
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        turnId,
        item: { type: "assistant_message", text: "reply" },
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private pushEvent(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return {
      provider: this.provider,
      sessionId: this.id,
    };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class StreamingAssistantClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = TEST_CAPABILITIES;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new StreamingAssistantSession(config);
  }

  async resumeSession(
    _handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    return new StreamingAssistantSession({
      provider: "codex",
      cwd: config?.cwd ?? process.cwd(),
    });
  }
}

interface FakeCodexEmitterArgs {
  turnItems?: AgentTimelineItem[];
  historyItems?: AgentTimelineItem[];
  /** Metrics the provider attaches to the turn it completes. */
  turnMetrics?: AgentMetric[];
  /** A raw replay, for history that is more than timeline items. */
  history?: AgentStreamEvent[];
  /** Raw events emitted during the turn, for signals that are not timeline items. */
  turnEvents?: AgentStreamEvent[];
}

function fakeCodexEmitting(args: FakeCodexEmitterArgs): AgentClient {
  const turnItems = args.turnItems ?? [];
  const historyItems = args.historyItems ?? [];

  class FakeCodexSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-fake-codex";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        for (const item of turnItems) {
          this.pushEvent({ type: "timeline", provider: this.provider, item, turnId });
        }
        for (const event of args.turnEvents ?? []) this.pushEvent(event);
        this.pushEvent({
          type: "turn_completed",
          provider: this.provider,
          turnId,
          ...(args.turnMetrics ? { metrics: args.turnMetrics } : {}),
        });
      }, 0);
      return { turnId };
    }

    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield* args.history ?? [];
      for (const item of historyItems) {
        yield { type: "timeline", provider: this.provider, item };
      }
    }
  }

  return {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession(config: AgentSessionConfig) {
      return new FakeCodexSession(config);
    },
    async resumeSession(_handle: AgentPersistenceHandle, config?: Partial<AgentSessionConfig>) {
      return new FakeCodexSession({ provider: "codex", cwd: config?.cwd ?? tmpdir() });
    },
  };
}

/** Resumes a codex agent whose history Paseo does not hold, so it imports the provider's. */
function runtimeIsCollectable(manager: AgentManager, agentId: string): boolean {
  const candidate = manager
    .getRuntimeCleanupCandidates()
    .find((runtime) => runtime.agentId === agentId);
  if (!candidate) throw new Error(`No runtime for agent '${agentId}'`);
  return candidate.isEligible();
}

function resumeWithProviderHistory(manager: AgentManager, cwd: string) {
  return manager.resumeAgentFromPersistence(
    { provider: "codex", sessionId: "provider-history" },
    { cwd },
  );
}

const logger = createTestLogger();

test("does not register a session that finishes starting after shutdown begins", async () => {
  const client = new HeldAgentCreationClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000100",
  });

  const creation = manager.createAgent(
    {
      provider: "codex",
      cwd: process.cwd(),
    },
    undefined,
    { workspaceId: undefined },
  );
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  client.finishCreating();

  await expect(creation).rejects.toThrow("Agent manager is shutting down");
  expect({ agents: manager.listAgents(), sessionClosed: client.createdSessionClosed }).toEqual({
    agents: [],
    sessionClosed: true,
  });
});

test("flush waits for rejected session cleanup that starts after shutdown", async () => {
  const client = new HeldAgentCreationAndCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000098",
  });

  const creation = manager
    .createAgent(
      {
        provider: "codex",
        cwd: process.cwd(),
      },
      undefined,
      { workspaceId: undefined },
    )
    .catch((error: unknown) => error);
  await client.waitForCreationToStart();

  manager.prepareForShutdown();
  let flushResolved = false;
  const flushing = manager.flushForShutdown().then(() => {
    flushResolved = true;
    return undefined;
  });
  client.finishCreating();
  await client.waitForCloseToStart();

  try {
    expect(flushResolved).toBe(false);
  } finally {
    client.finishClosing();
  }

  expect(await creation).toBeInstanceOf(AgentManagerShuttingDownError);
  await flushing;
  expect(manager.listAgents()).toEqual([]);
});

test("does not persist an initializing session after shutdown closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-register-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldRuntimeInfoClient();
  const agentId = "00000000-0000-4000-8000-000000000099";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    const creation = manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await client.waitForRuntimeInfo();

    manager.prepareForShutdown();
    const closing = manager.closeAgent(agentId);
    client.finishRuntimeInfo();

    await expect(creation).rejects.toBeInstanceOf(AgentManagerShuttingDownError);
    await closing;
    await storage.flush();
    expect({ agents: manager.listAgents(), record: await storage.get(agentId) }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload leaves a closed durable snapshot when shutdown starts during the swap", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-reload-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000097";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();

    manager.prepareForShutdown();
    const closing = Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    client.finishClosing();

    await closing;
    expect(await reload).toBeInstanceOf(AgentManagerShuttingDownError);
    await manager.flush();
    await storage.flush();
    expect({
      agents: manager.listAgents(),
      record: await storage.get(agentId),
      replacementSessionClosed: client.replacementSessionClosed,
    }).toMatchObject({
      agents: [],
      record: { lastStatus: "closed" },
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reload does not create a replacement when the closed snapshot cannot be persisted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-persist-failure-test-"));
  const storagePath = join(workdir, "agents");
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [agentStorageSchema],
    logger,
  });
  let failWrites = false;
  const storage = new AgentStorage(storagePath, logger, {
    database: interceptDatabase(database, {
      beforeWrite: () => {
        if (failWrites) throw new Error("Simulated write failure");
      },
    }),
  });
  const client = new HeldReloadCloseClient();
  const agentId = "00000000-0000-4000-8000-000000000096";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );
    await storage.flush();
    failWrites = true;

    const reload = manager.reloadAgentSession(agentId).catch((error: unknown) => error);
    await client.waitForCloseToStart();
    client.finishClosing();

    expect(await reload).toBeInstanceOf(Error);
    await manager.flushForShutdown();
    expect({
      agents: manager.listAgents(),
      originalSessionClosed: client.originalSessionClosed,
      replacementSessionClosed: client.replacementSessionClosed,
    }).toEqual({
      agents: [],
      originalSessionClosed: true,
      replacementSessionClosed: false,
    });
  } finally {
    client.finishClosing();
    await manager.flushForShutdown().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    database.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig injects the provider default model while leaving mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000101",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig leaves Claude mode omitted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-claude-default-test-"));
  const manager = new AgentManager({
    clients: { claude: new TestAgentClient("claude") },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  expect(snapshot.config.modeId).toBeUndefined();
});

test("normalizeConfig does not ask the provider to synthesize an omitted mode", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mode-default-test-"));
  class CapabilityAwareClient extends TestAgentClient {
    resolveDefaultModeCalls = 0;

    override async resolveDefaultModeId(input: ResolveAgentDefaultModeInput): Promise<string> {
      this.resolveDefaultModeCalls += 1;
      return input.env?.CLAUDE_CODE_USE_BEDROCK === "1" ? "default" : "auto";
    }
  }
  const client = new CapabilityAwareClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
    env: { CLAUDE_CODE_USE_BEDROCK: "1" },
  });

  expect(snapshot.config.modeId).toBeUndefined();
  expect(client.resolveDefaultModeCalls).toBe(0);
});

test("createAgent forwards request env into the spawned provider process", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-env-test-"));
  const client = new EnvProbeAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    logger,
    idFactory: () => "00000000-0000-4000-8000-00000000e001",
  });

  try {
    await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      {
        env: {
          CHUNK14_PROBE: "expected",
        },
        workspaceId: undefined,
      },
    );

    await expect(client.probe).resolves.toEqual({
      probe: "expected",
      agentId: "00000000-0000-4000-8000-00000000e001",
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("normalizeConfig strips legacy 'default' model id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  let catalogReads = 0;
  const client = new (class extends TestAgentClient {
    override async fetchCatalog() {
      catalogReads += 1;
      return super.fetchCatalog();
    }
  })();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000102",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "default",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.model).toBe("gpt-5.4");
  expect(snapshot.config.modeId).toBeUndefined();
  expect(catalogReads).toBe(1);
});

test("createAgent keeps an explicit default model the provider's catalog lists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-router-model-"));
  const client = new (class extends TestAgentClient {
    override async fetchCatalog() {
      return {
        models: [
          { provider: this.provider, id: "default", label: "Auto" },
          { provider: this.provider, id: "gpt-5.4", label: "GPT-5.4", isDefault: true },
        ],
        modes: [],
      };
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  try {
    const snapshot = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "default" },
      undefined,
      { workspaceId: undefined },
    );

    expect(snapshot.config.model).toBe("default");
    expect(client.createdConfigs.map((config) => config.model)).toEqual(["default"]);
  } finally {
    await manager.closeAgent("00000000-0000-4000-8000-000000000103").catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent drops the default model placeholder when the catalog cannot be read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unreadable-catalog-"));
  const client = new (class extends TestAgentClient {
    override async fetchCatalog(): Promise<never> {
      throw new Error("catalog refresh failed");
    }
  })();
  const agentId = "00000000-0000-4000-8000-000000000104";
  const manager = new AgentManager({
    clients: { codex: client },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => agentId,
  });

  try {
    const snapshot = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "default" },
      undefined,
      { workspaceId: undefined },
    );

    expect(snapshot.config.model).toBeUndefined();
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("listDraftCommands returns no commands without guessing a missing model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftCommands({ provider: "codex", cwd: workdir })).resolves.toEqual([]);

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftCommands uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-commands-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftCommand: AgentSlashCommand = {
    name: "review",
    description: "Review changes",
    argumentHint: "",
    kind: "command",
  };
  class DraftCommandSession extends TestAgentSession {
    override async listCommands(): Promise<AgentSlashCommand[]> {
      return [draftCommand];
    }
  }
  class DraftCommandClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly commandConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      this.commandConfigs.push(config);
      return new DraftCommandSession(config);
    }
  }
  const client = new DraftCommandClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const commands = await manager.listDraftCommands({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(commands).toEqual([draftCommand]);
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(1);
  expect(client.commandConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("listDraftControls does not start a fallback session without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(manager.listDraftControls({ provider: "codex", cwd: workdir })).resolves.toEqual({
    controls: [],
    options: {},
  });

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(0);
});

test("listDraftControls uses client feature listing without a model", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftControl = createControl({ key: "auto_accept", label: "Auto Accept" });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    availabilityCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async isAvailable(): Promise<boolean> {
      this.availabilityCalls += 1;
      return true;
    }

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
      this.featureConfigs.push(config);
      return { controls: [draftControl], options: config.providerOptions ?? {} };
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.listDraftControls({
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true },
    }),
  ).resolves.toEqual({ controls: [draftControl], options: { auto_accept: true } });

  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.availabilityCalls).toBe(1);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true },
    },
  ]);

  // Options without a control come back too.
  await expect(
    manager.listDraftControls({
      provider: "codex",
      cwd: workdir,
      providerOptions: { auto_accept: true, sandbox_mode: "workspace-write" },
    }),
  ).resolves.toEqual({
    controls: [draftControl],
    options: { auto_accept: true, sandbox_mode: "workspace-write" },
  });
});

test("listDraftControls uses explicit model config without default model fetching", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-features-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const draftControl = createControl({ key: "web_search", label: "Fast mode" });
  class DraftFeatureClient extends TestAgentClient {
    fetchCatalogCalls = 0;
    createSessionCalls = 0;
    readonly featureConfigs: AgentSessionConfig[] = [];

    override async fetchCatalog() {
      this.fetchCatalogCalls += 1;
      return await super.fetchCatalog();
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }

    async listControls(config: AgentSessionConfig): Promise<AgentDraftControls> {
      this.featureConfigs.push(config);
      return { controls: [draftControl], options: config.providerOptions ?? {} };
    }
  }
  const client = new DraftFeatureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  const draft = await manager.listDraftControls({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });

  expect(draft).toEqual({ controls: [draftControl], options: {} });
  expect(client.fetchCatalogCalls).toBe(0);
  expect(client.createSessionCalls).toBe(0);
  expect(client.featureConfigs).toEqual([
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.4",
    },
  ]);
});

test("listDraftControls reports the Fast selection a fresh Cursor draft opens with", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-draft-cursor-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const fakeAgentPath = fileURLToPath(
    new URL("./providers/test-utils/fake-acp-agent.mjs", import.meta.url),
  );
  const scenario = {
    options: [
      {
        id: "fast",
        name: "Fast",
        type: "select",
        currentValue: "true",
        options: [
          { value: "false", name: "Off" },
          { value: "true", name: "Fast" },
        ],
      },
    ],
  };
  // The registry maps "cursor" onto the generic ACP provider id; this manager has no registry.
  const client = new CursorACPAgentClient({
    logger,
    command: [process.execPath, fakeAgentPath, JSON.stringify(scenario)],
  });
  const manager = new AgentManager({ clients: { acp: client }, registry: storage, logger });
  const controls = [
    expect.objectContaining({ type: "toggle", key: "auto_accept" }),
    expect.objectContaining({
      type: "select",
      key: "fast",
      choices: [
        { value: "false", label: "Off" },
        { value: "true", label: "Fast" },
      ],
    }),
  ];

  // Nobody set Fast, so the draft shows the value the agent opens with.
  await expect(manager.listDraftControls({ provider: "acp", cwd: workdir })).resolves.toEqual({
    controls,
    options: { fast: "true" },
  });

  // A set value stands over the probe's reading.
  await expect(
    manager.listDraftControls({
      provider: "acp",
      cwd: workdir,
      providerOptions: { fast: "false" },
    }),
  ).resolves.toEqual({ controls, options: { fast: "false" } });
});

test("createAgent injects daemon append system prompt at runtime only", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    appendSystemPrompt: "  Daemon instructions.  ",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );
  const record = await storage.get(snapshot.id);

  expect(client.createdConfigs[0]?.systemPrompt).toBe("Agent instructions.");
  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe("Daemon instructions.");
  expect(snapshot.config).not.toHaveProperty("daemonAppendSystemPrompt");
  expect(record?.config?.systemPrompt).toBe("Agent instructions.");
  expect(record?.config).not.toHaveProperty("daemonAppendSystemPrompt");
});

test("daemon append system prompt is injected into Pi configs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      pi: client as unknown as AgentClient,
    },
    providerDefinitions: {
      pi: { enabled: true },
    },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon instructions.",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "pi",
      cwd: workdir,
      systemPrompt: "Agent instructions.",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.createdConfigs[0]?.daemonAppendSystemPrompt).toBe("Daemon instructions.");
});

test("setAgentMode persists the selected mode across session reload", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ModeAwareSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private currentMode: string | null;

    constructor(private readonly config: AgentSessionConfig) {
      this.currentMode = config.modeId ?? null;
    }

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      return { turnId: "turn-1" };
    }

    subscribe(): () => void {
      return () => {};
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: this.config.model ?? null,
        modeId: this.currentMode,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return this.currentMode;
    }

    async setMode(modeId: string): Promise<void> {
      this.currentMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return {
        provider: this.provider,
        sessionId: this.id,
        metadata: { modeId: this.currentMode ?? undefined },
      };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class ModeAwareClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ModeAwareSession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ModeAwareSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
        modeId: config?.modeId,
        model: config?.model,
      });
    }

    async fetchCatalog() {
      return {
        models: [{ provider: "codex", id: "gpt-5.4", label: "GPT-5.4", isDefault: true }],
        modes: [],
      };
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ModeAwareClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000301",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "auto",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.applyAgentConfig(snapshot.id, { modeId: "full-access" });

  const beforeReload = manager.getAgent(snapshot.id);
  expect(beforeReload?.config.modeId).toBe("full-access");
  expect(beforeReload?.currentModeId).toBe("full-access");
  expect(beforeReload?.runtimeInfo?.modeId).toBe("full-access");
  expect(beforeReload?.persistence?.metadata?.modeId).toBe("full-access");

  await manager.flush();
  const stored = await storage.get(snapshot.id);
  expect(stored?.persistence?.metadata?.modeId).toBe("full-access");

  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("full-access");
  expect(reloaded.currentModeId).toBe("full-access");
});

test("reload releases the original writer before resuming the same session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-writer-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ExclusiveWriterClient extends TestAgentClient {
    current: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.current = new CloseRecordingTestAgentSession(config);
      return this.current;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.current && !this.current.closed) {
        throw new Error("thread already has an active writer");
      }
      this.current = new CloseRecordingTestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
      this.current.describePersistence = () => ({ provider: "codex", sessionId: handle.sessionId });
      return this.current;
    }
  }
  const client = new ExclusiveWriterClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    for (let i = 0; i < 3; i++) {
      const reloaded = await manager.reloadAgentSession(created.id);
      expect(reloaded.id).toBe(created.id);
      expect(reloaded.persistence?.sessionId).toBe(created.persistence?.sessionId);
    }
    await manager.closeAgent(created.id);
  } finally {
    await client.current?.close();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("opening during reload waits for the replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-open-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    let opened = false;
    const opening = ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    }).then((agent) => {
      opened = true;
      return agent;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(opened).toBe(false);
    client.finishClosing();
    const replacement = await reloading;
    expect((await opening).session).toBe(replacement.session);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("clearing attention during reload waits for the replacement", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-clear-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.markAgentUnread(created.id);
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    let cleared = false;
    const clearing = manager.clearAgentAttention(created.id).then(() => {
      cleared = true;
      return true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cleared).toBe(false);
    client.finishClosing();
    await Promise.all([reloading, clearing]);
    expect(manager.getAgent(created.id)?.attention.requiresAttention).toBe(false);
    expect((await storage.get(created.id))?.requiresAttention).toBe(false);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resuming after a queued attention clear keeps the agent read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-clear-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const handle = manager.getAgent(created.id)!.persistence!;
    await manager.closeAgent(created.id);
    await manager.markAgentUnread(created.id);
    // A loader read the record before the clear landed, then queued the resume behind it.
    const unreadAttention = {
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date(),
    } as const;
    const clearing = manager.clearAgentAttention(created.id);
    const resumed = await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, created.id, {
      attention: unreadAttention,
    });
    await clearing;
    expect(resumed.attention.requiresAttention).toBe(false);
    expect((await storage.get(created.id))?.requiresAttention).toBe(false);
    await manager.closeAgent(created.id);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("closing during reload leaves the replacement closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const reloading = manager.reloadAgentSession(created.id);
    await client.waitForCloseToStart();
    const closing = manager.closeAgent(created.id);
    client.finishClosing();
    await Promise.all([reloading, closing]);
    expect(manager.getAgent(created.id)).toBeNull();
    expect(client.replacementSessionClosed).toBe(true);
    expect(await storage.get(created.id)).toMatchObject({ lastStatus: "closed" });
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("every failed reload raises error attention, replacing unread finished attention", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-error-attention-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
    onAgentAttention: ({ reason }) => attentionReasons.push(reason),
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.markAgentUnread(created.id);
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      attentionReason: "finished",
    });

    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");

    expect(manager.getAgent(created.id)?.lifecycle).toBe("error");
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "error",
    });
    expect(attentionReasons).toEqual(["error"]);

    await manager.clearAgentAttention(created.id);
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    expect(manager.getAgent(created.id)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "error",
    });
    expect(attentionReasons).toEqual(["error", "error"]);

    client.finishClosing();
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("retrying a timed-out reload waits for the original close to finish", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-late-close-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 10 },
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("Timed out closing");
    expect(manager.getAgent(created.id)?.lifecycle).toBe("error");
    const retry = manager.reloadAgentSession(created.id);
    client.finishClosing();
    expect((await retry).id).toBe(created.id);
    expect(client.originalSessionClosed).toBe(true);
    await manager.closeAgent(created.id);
  } finally {
    client.finishClosing();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed reload retains the closed agent for a later resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-recovery-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class FailingResumeClient extends TestAgentClient {
    fail = true;
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      if (this.fail) throw new Error("resume unavailable");
      return super.resumeSession(handle, config);
    }
  }
  const client = new FailingResumeClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Keep me" },
      undefined,
      { workspaceId: undefined },
    );
    await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("resume unavailable");
    expect(manager.getAgent(created.id)).toBeNull();
    expect(await storage.get(created.id)).toMatchObject({
      lastStatus: "closed",
      title: "Keep me",
      persistence: created.persistence,
    });
    client.fail = false;
    const recovered = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(recovered.id).toBe(created.id);
    expect((await storage.get(created.id))?.title).toBe("Keep me");
    await manager.closeAgent(created.id);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["hang", "reject"])(
  "reload does not resume when the previous session close fails: %s",
  async (failure) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-close-timeout-"));
    const storagePath = join(workdir, "agents");
    const storage = new AgentStorage(storagePath, logger);

    class HangingCloseSession extends TestAgentSession {
      closeCalled = false;

      override async close(): Promise<void> {
        this.closeCalled = true;
        if (failure === "reject") throw new Error("close rejected");
        await new Promise(() => {});
      }
    }

    class HangingCloseClient extends TestAgentClient {
      readonly firstSession = new HangingCloseSession({
        provider: "codex",
        cwd: workdir,
      });
      resumeSessionCalls = 0;

      override async createSession(): Promise<AgentSession> {
        return this.firstSession;
      }

      override async resumeSession(
        _handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
      ): Promise<AgentSession> {
        this.resumeSessionCalls += 1;
        return new TestAgentSession({
          provider: "codex",
          cwd: config?.cwd ?? workdir,
        });
      }
    }

    const client = new HangingCloseClient();
    const manager = new AgentManager({
      clients: {
        codex: client,
      },
      registry: storage,
      logger,
      rescueTimeouts: { reloadSessionCloseMs: 10 },
      idFactory: () => "00000000-0000-4000-8000-000000000302",
    });

    try {
      const snapshot = await manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
        },
        undefined,
        { workspaceId: undefined },
      );

      for (let i = 0; i < 2; i++) {
        await expect(manager.reloadAgentSession(snapshot.id)).rejects.toThrow(
          failure === "hang" ? "Timed out closing previous session" : "close rejected",
        );
      }
      expect(client.firstSession.closeCalled).toBe(true);
      expect(client.resumeSessionCalls).toBe(0);
      expect(manager.getAgent(snapshot.id)?.session).toBe(client.firstSession);
    } finally {
      await manager.flush();
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("cancelAgentRun preserves running state when the provider interrupt hangs", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-timeout",
    agentId: "00000000-0000-4000-8000-000000000303",
    turnId: "hanging-interrupt-turn",
    interrupt: async () => await new Promise(() => {}),
  });

  try {
    const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
    fixture.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "hanging-interrupt-turn",
    });
    await running;

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.session.interruptCalled).toBe(true);
    expect(fixture.manager.getAgent(fixture.agentId)?.lifecycle).toBe("running");
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun preserves the active turn when the provider rejects the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-rejected",
    agentId: "00000000-0000-4000-8000-000000000304",
    turnId: "provider-still-active-turn",
    interrupt: async () => {
      throw new Error("A foreground turn is already active");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "refused",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: "provider-still-active-turn",
    });

    fixture.session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "provider-still-active-turn",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the foreground turn finishes before the provider rejects the interrupt", async () => {
  let fixture!: ControlledInterruptFixture;
  fixture = await createControlledInterruptFixture({
    name: "interrupt-after-completion",
    agentId: "00000000-0000-4000-8000-000000000305",
    turnId: "naturally-completed-turn",
    interrupt: async (session) => {
      const settled = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "naturally-completed-turn",
      });
      await settled;
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test("cancelAgentRun succeeds when the provider queues completion before rejecting the interrupt", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-queued-completion",
    agentId: "00000000-0000-4000-8000-000000000306",
    turnId: "queued-completion-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_completed",
        provider: session.provider,
        turnId: "queued-completion-turn",
      });
      throw new Error("turn already completed");
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
  } finally {
    await fixture.cleanup();
  }
});

test.each([
  { binding: "foreground", agentId: "00000000-0000-4000-8000-000000000307" },
  { binding: "autonomous", agentId: "00000000-0000-4000-8000-000000000308" },
] as const)(
  "cancelAgentRun settles a $binding run bound to an already finalized turn",
  async ({ binding, agentId }) => {
    const fixture = await createControlledInterruptFixture({
      name: `interrupt-finalized-${binding}`,
      agentId,
      turnId: "finalized-turn",
      interrupt: async () => {},
    });

    try {
      await fixture.startForegroundRun();
      await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
        status: "settled",
      });

      if (binding === "foreground") {
        await fixture.startForegroundRun();
      } else {
        const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
        fixture.session.pushEvent({
          type: "turn_started",
          provider: "codex",
          turnId: "finalized-turn",
        });
        await running;
      }

      const cancellation = await Promise.race([
        fixture.manager.cancelAgentRun(fixture.agentId),
        new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 3_000)),
      ]);
      expect(cancellation).toEqual({ status: "settled" });
      expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
        lifecycle: "idle",
        activeForegroundTurnId: null,
      });

      await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
        status: "not_running",
      });
      await fixture.startForegroundRun();
      expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
        lifecycle: "running",
        activeForegroundTurnId: "finalized-turn",
      });
    } finally {
      await fixture.cleanup();
    }
  },
  10_000,
);

test("the provider's terminal for a run bound to an already finalized turn settles the run", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "interrupt-finalized-provider-terminal",
    agentId: "00000000-0000-4000-8000-000000000309",
    turnId: "finalized-provider-terminal-turn",
    interrupt: async () => {},
  });

  try {
    await fixture.startForegroundRun();
    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });

    await fixture.startForegroundRun();
    const idle = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
    fixture.session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: "finalized-provider-terminal-turn",
    });
    const settlement = await Promise.race([
      idle.then(() => "idle" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 1_000)),
    ]);

    expect(settlement).toBe("idle");
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      activeForegroundTurnId: null,
    });
    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "not_running",
    });
  } finally {
    await fixture.cleanup();
  }
}, 10_000);

test("a canceled foreground turn asks for no attention, and the next completed turn does", async () => {
  const fixture = await createControlledInterruptFixture({
    name: "cancel-attention",
    agentId: "00000000-0000-4000-8000-000000000310",
    turnId: "canceled-foreground-turn",
    interrupt: async (session) => {
      session.pushEvent({
        type: "turn_canceled",
        provider: session.provider,
        reason: "interrupted",
        turnId: "canceled-foreground-turn",
      });
    },
  });

  try {
    await fixture.startForegroundRun();

    await expect(fixture.manager.cancelAgentRun(fixture.agentId)).resolves.toEqual({
      status: "settled",
    });
    expect(fixture.manager.getAgent(fixture.agentId)).toMatchObject({
      lifecycle: "idle",
      attention: { requiresAttention: false },
    });

    const running = waitForAgentLifecycle(fixture.manager, fixture.agentId, "running");
    fixture.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "next-turn" });
    await running;
    const settled = waitForAgentLifecycle(fixture.manager, fixture.agentId, "idle");
    fixture.session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "next-turn" });
    await settled;

    expect(fixture.manager.getAgent(fixture.agentId)?.attention).toMatchObject({
      requiresAttention: true,
      attentionReason: "finished",
    });
  } finally {
    await fixture.cleanup();
  }
});

test("listProviderAvailability uses registered client keys, including custom providers", async () => {
  const customClient: AgentClient = {
    provider: "zai",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession() {
      throw new Error("not implemented");
    },
    async resumeSession() {
      throw new Error("not implemented");
    },
  };

  const manager = new AgentManager({
    clients: {
      zai: customClient,
    },
    logger,
  });

  await expect(manager.listProviderAvailability()).resolves.toEqual([
    {
      provider: "zai",
      available: true,
      error: null,
    },
  ]);
});

test("createAgent passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig).toEqual({
    provider: "codex",
    cwd: workdir,
    model: "gpt-5.4",
  });
  expect(client.lastLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test.each([
  { provider: "codex", hasHandle: true },
  { provider: "opencode", hasHandle: true },
  { provider: "codex", hasHandle: false },
  { provider: "opencode", hasHandle: false },
])(
  "$provider preserves explicit launch env across reloads and storage-backed resumes (handle: $hasHandle)",
  async ({ provider, hasHandle }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-launch-env-"));
    const storagePath = join(workdir, "agents");
    class LaunchEnvClient extends TestAgentClient {
      lastLaunchContext: AgentLaunchContext | undefined;

      override async createSession(
        config: AgentSessionConfig,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.createSession(config);
        session.describePersistence = () => ({ provider, sessionId: session.id });
        return session;
      }

      override async resumeSession(
        handle: AgentPersistenceHandle,
        config?: Partial<AgentSessionConfig>,
        context?: AgentLaunchContext,
      ): Promise<AgentSession> {
        this.lastLaunchContext = context;
        const session = await super.resumeSession(handle, config, context);
        session.describePersistence = () => ({ provider, sessionId: handle.sessionId });
        return session;
      }
    }

    const client = new LaunchEnvClient(provider);
    let storage = new AgentStorage(storagePath, logger);
    let manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
    const env = { XDG_DATA_HOME: join(workdir, "agent-data"), CUSTOM_EMPTY: "" };
    const expectedEnv = { ...env };
    const agent = await manager.createAgent({ provider, cwd: workdir }, undefined, {
      workspaceId: undefined,
      env,
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    env.XDG_DATA_HOME = "caller-mutated";

    await manager.closeAgent(agent.id);
    await manager.flush();

    if (!hasHandle) {
      const record = await storage.get(agent.id);
      if (!record) throw new Error("Created agent was not persisted");
      await storage.upsert({ ...record, persistence: null });
    }

    // Fresh storage and manager instances must read the environment from disk.
    for (let restart = 0; restart < 2; restart += 1) {
      storage = new AgentStorage(storagePath, logger);
      manager = new AgentManager({ clients: { [provider]: client }, registry: storage, logger });
      const resumed = await ensureAgentLoaded(agent.id, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      });
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      await manager.reloadAgentSession(agent.id);
      expect(client.lastLaunchContext).toEqual({
        agentId: agent.id,
        env: { ...expectedEnv, PASEO_AGENT_ID: agent.id, PASEO_AGENT_CWD: workdir },
      });
      expect(toAgentPayload(resumed)).not.toHaveProperty("launchEnv");
      expect(toAgentPayload(resumed).persistence?.metadata).not.toHaveProperty("launchEnv");
      await manager.closeAgent(agent.id);
      await manager.flush();
    }
  },
);

test("createAgent and resume give the agent its workspace id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-workspace-env-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    createLaunchContext: AgentLaunchContext | undefined;
    resumeLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.createLaunchContext = launchContext;
      return new TestAgentSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.resumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      return new TestAgentSession({ ...metadata, ...overrides, provider: "codex", cwd: workdir });
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000140",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: "ws-agent-home",
  });
  expect(client.createLaunchContext?.env).toEqual({
    PASEO_AGENT_ID: snapshot.id,
    PASEO_AGENT_CWD: workdir,
    PASEO_WORKSPACE_ID: "ws-agent-home",
  });

  // The stored record supplies the workspace when the caller doesn't.
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "workspace-env-session",
    metadata: { provider: "codex", cwd: workdir },
  };
  const expectedEnv = {
    PASEO_AGENT_ID: snapshot.id,
    PASEO_AGENT_CWD: workdir,
    PASEO_WORKSPACE_ID: "ws-agent-home",
  };

  await manager.closeAgent(snapshot.id);
  const resumed = await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, snapshot.id);
  expect(client.resumeLaunchContext?.env).toEqual(expectedEnv);
  expect(resumed.workspaceId).toBe("ws-agent-home");
  expect((await storage.get(snapshot.id))?.workspaceId).toBe("ws-agent-home");

  // Each restart reads what the previous resume stored.
  client.resumeLaunchContext = undefined;
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(handle, { cwd: workdir }, snapshot.id);
  expect(client.resumeLaunchContext?.env).toEqual(expectedEnv);
});

test("gates project-resource approval by trusted workspaceId across session boundaries", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-project-trust-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class ProjectTrustSession extends TestAgentSession {
    override describePersistence(): AgentPersistenceHandle {
      return { provider: "pi", sessionId: this.id };
    }
  }

  class ProjectTrustCaptureClient extends TestAgentClient {
    constructor() {
      super("pi");
    }

    readonly launchContexts: AgentLaunchContext[] = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.launchContexts.push(launchContext ?? {});
      return new ProjectTrustSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.launchContexts.push(launchContext ?? {});
      return new ProjectTrustSession({
        provider: this.provider,
        cwd: config?.cwd ?? (handle.metadata?.cwd as string) ?? process.cwd(),
      });
    }

    override async importSession(
      input: ImportProviderSessionInput,
      context: ImportProviderSessionContext,
    ) {
      this.launchContexts.push(context.launchContext ?? {});
      return {
        session: new ProjectTrustSession(context.config),
        config: context.storedConfig,
        persistence: {
          provider: this.provider,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
        },
        timeline: [],
      };
    }
  }

  const client = new ProjectTrustCaptureClient();
  const manager = new AgentManager({
    clients: { pi: client },
    registry: storage,
    resolveWorkspaceProjectResourceApproval: async (workspaceId) => workspaceId === "trusted",
    logger,
  });

  const trusted = await manager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: "trusted",
    approveProjectResources: true,
  });
  const untrusted = await manager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: "untrusted",
    approveProjectResources: true,
  });

  expect(client.launchContexts[0]?.approveProjectResources).toBe(true);
  expect(client.launchContexts[1]?.approveProjectResources).toBeUndefined();
  expect(trusted.config).not.toHaveProperty("approveProjectResources");

  const resumed = await manager.resumeAgentFromPersistence(
    trusted.persistence!,
    undefined,
    undefined,
    { workspaceId: "trusted", approveProjectResources: true },
  );
  expect(client.launchContexts[2]?.approveProjectResources).toBe(true);

  const reloaded = await manager.reloadAgentSession(untrusted.id);
  expect(client.launchContexts[3]?.approveProjectResources).toBeUndefined();

  const imported = await manager.importProviderSession({
    provider: "pi",
    providerHandleId: "imported-untrusted",
    cwd: workdir,
    workspaceId: "untrusted",
    assertWorkspaceActive: async () => {},
  });
  expect(client.launchContexts[4]?.approveProjectResources).toBeUndefined();

  const firstSessionId = "00000000-0000-4000-8000-000000000495";
  const record = (await storage.get(trusted.id))!;
  await storage.upsert({ ...record, id: firstSessionId, persistence: null });
  const firstSession = await manager.loadAgentFromRecord(firstSessionId);
  expect(client.launchContexts[5]?.approveProjectResources).toBe(true);
  await firstSession.session.close();

  await trusted.session.close();
  await untrusted.session.close();
  await resumed.session.close();
  await reloaded.session.close();
  await imported.session.close();
  rmSync(workdir, { recursive: true, force: true });
});

test("starts a configured Pi provider with project resources in a trusted workspace", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "derived-pi-project-trust-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = join(cwd, "pi-cli.cjs");
  writeFileSync(
    cli,
    `const { createInterface } = require("node:readline");
const state = {
  sessionId: "test-session",
  thinkingLevel: "off",
  isStreaming: false,
  isCompacting: false,
  messageCount: 0,
  pendingMessageCount: 0,
};
const commands = process.argv.includes("--approve")
  ? [{ name: "skill:project", source: "skill" }]
  : [];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, type } = JSON.parse(line);
  const data = type === "get_state" ? state : { commands };
  console.log(JSON.stringify({ id, type: "response", command: type, success: true, data }));
});`,
  );
  const providers = buildProviderRegistry(logger, {
    providerOverrides: {
      "project-pi": { extends: "pi", label: "Project Pi", command: [process.execPath, cli] },
    },
  });
  const manager = new AgentManager({
    clients: { "project-pi": providers["project-pi"]!.createClient(logger) },
    resolveWorkspaceProjectResourceApproval: async (id) => id === "trusted",
    logger,
  });
  const agent = await manager.createAgent({ provider: "project-pi", cwd }, undefined, {
    workspaceId: "trusted",
    approveProjectResources: true,
  });
  try {
    await expect(agent.session.listCommands!()).resolves.toContainEqual(
      expect.objectContaining({ name: "skill:project" }),
    );
  } finally {
    await manager.closeAgent(agent.id);
  }
});

test("propagates workspace-trust resolution failures instead of launching unapproved", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-project-trust-error-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  const manager = new AgentManager({
    clients: { pi: new TestAgentClient("pi") },
    registry: storage,
    resolveWorkspaceProjectResourceApproval: async () => {
      throw new Error("workspace registry unavailable");
    },
    logger,
  });

  await expect(
    manager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
      workspaceId: "some-workspace",
      approveProjectResources: true,
    }),
  ).rejects.toThrow("workspace registry unavailable");

  rmSync(workdir, { recursive: true, force: true });
});

test("createAgent passes persistSession to provider create options", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastCreateOptions: AgentCreateSessionOptions | undefined;

    override async createSession(
      config: AgentSessionConfig,
      _launchContext?: AgentLaunchContext,
      options?: AgentCreateSessionOptions,
    ): Promise<AgentSession> {
      this.lastCreateOptions = options;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { persistSession: false, workspaceId: undefined },
  );

  expect(client.lastCreateOptions).toEqual({ persistSession: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("createAgent persists workspaceId on the stored record and emits it in the snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000000a1",
  });

  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: "wks_owner" },
    );

    expect(agent.workspaceId).toBe("wks_owner");
    expect(toAgentPayload(agent).workspaceId).toBe("wks_owner");

    const record = await storage.get(agent.id);
    expect(record?.workspaceId).toBe("wks_owner");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent injects paseo MCP server only into provider launch config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=${snapshot.id}`,
      headers: { Authorization: `Bearer ${manager.getAgentMcpToken(snapshot.id)}` },
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("createAgent closes and rejects a provider session that cannot honor MCP servers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let sessionClosed = false;
  let promptStarted = false;

  class UnsupportedMcpSession extends TestAgentSession {
    override async run(): Promise<AgentRunResult> {
      promptStarted = true;
      return super.run();
    }

    override async startTurn(): Promise<{ turnId: string }> {
      promptStarted = true;
      return super.startTurn();
    }

    override async close(): Promise<void> {
      sessionClosed = true;
    }
  }

  class UnsupportedMcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnsupportedMcpSession(config);
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000107";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedMcpClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  try {
    await expect(
      manager.createAgent(
        {
          provider: "codex",
          cwd: workdir,
          mcpServers: {
            hub: {
              type: "http",
              url: "http://127.0.0.1:3000/api/executions/test/mcp",
            },
          },
        },
        undefined,
        { workspaceId: undefined },
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(sessionClosed).toBe(true);
    expect(promptStarted).toBe(false);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resumeAgentFromPersistence closes and rejects a session that cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedResumeClient extends TestAgentClient {
    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  const agentId = "00000000-0000-4000-8000-000000000108";
  const manager = new AgentManager({
    clients: { codex: new UnsupportedResumeClient() },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "persist-unsupported-mcp",
    metadata: { cwd: workdir },
  };

  try {
    await expect(
      manager.resumeAgentFromPersistence(
        handle,
        {
          cwd: workdir,
          mcpServers: {
            hub: { type: "http", url: "https://hub.test/mcp/executions/resume" },
          },
        },
        agentId,
      ),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(true);
    expect(manager.getAgent(agentId)).toBeNull();
    expect(await storage.get(agentId)).toBeNull();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reloadAgentSession preserves the live session when its replacement cannot honor external MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const original = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });
  const replacement = new CloseRecordingTestAgentSession({ provider: "codex", cwd: workdir });

  class UnsupportedReloadClient extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return original;
    }

    override async resumeSession(): Promise<AgentSession> {
      return replacement;
    }
  }

  let paseoToolPolicy = { disabledTools: ["list_agents"] };
  const manager = new AgentManager({
    clients: { codex: new UnsupportedReloadClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    resolvePaseoToolPolicy: () => paseoToolPolicy,
  });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000109",
      { workspaceId: undefined },
    );
    paseoToolPolicy = { disabledTools: ["create_agent"] };

    await expect(
      manager.reloadAgentSession(created.id, {
        mcpServers: {
          hub: { type: "http", url: "https://hub.test/mcp/executions/reload" },
        },
      }),
    ).rejects.toThrow("Provider 'codex' does not support MCP servers");

    expect(replacement.closed).toBe(false);
    expect(original.closed).toBe(false);
    expect(manager.getAgent(created.id)?.session).toBe(original);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
    expect(manager.getPaseoToolPolicy(created.id)).toEqual({
      disabledTools: ["list_agents"],
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes native Paseo tools through launch context without internal MCP", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };

  class NativeToolsClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    lastConfig: AgentSessionConfig | null = null;
    lastLaunchContext: AgentLaunchContext | undefined;

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastConfig = config;
      this.lastLaunchContext = launchContext;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new NativeToolsClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    paseoToolCatalogFactory: () => paseoTools,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        custom: {
          type: "stdio",
          command: "custom-mcp",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastLaunchContext?.paseoTools).toBe(paseoTools);
  expect(client.lastConfig?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });

  const stored = await storage.get(snapshot.id);
  expect(stored?.config?.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("createAgent and resumeAgent mint zero MCP tokens for native Paseo tools, custom paseo servers, and internal sessions", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };

  class PersistableMcpSession extends McpCapableTestAgentSession {
    override readonly provider: AgentProvider;

    constructor(config: AgentSessionConfig) {
      super(config);
      this.provider = config.provider;
    }

    override describePersistence(): AgentPersistenceHandle {
      return {
        provider: this.provider,
        sessionId: this.id,
        metadata: { cwd: workdir },
      };
    }
  }

  class NativeToolsClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    readonly configs: AgentSessionConfig[] = [];
    readonly launchContexts: Array<AgentLaunchContext | undefined> = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.configs.push(config);
      this.launchContexts.push(launchContext);
      return new PersistableMcpSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      const config = {
        provider: handle.provider,
        cwd: workdir,
        ...overrides,
      } as AgentSessionConfig;
      this.configs.push(config);
      this.launchContexts.push(launchContext);
      return new PersistableMcpSession(config);
    }
  }

  class HttpMcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    readonly configs: AgentSessionConfig[] = [];

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.configs.push(config);
      return new PersistableMcpSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const config = {
        provider: handle.provider,
        cwd: workdir,
        ...overrides,
      } as AgentSessionConfig;
      this.configs.push(config);
      return new PersistableMcpSession(config);
    }
  }

  class TrackingTokenRegistry extends AgentMcpTokenRegistry {
    issuedAgentIds: string[] = [];

    override issue(agentId: string): string {
      this.issuedAgentIds.push(agentId);
      return super.issue(agentId);
    }
  }

  const client = new NativeToolsClient("claude");
  const codexClient = new HttpMcpClient("codex");
  const mcpTokenRegistry = new TrackingTokenRegistry();
  let nextId = 1;
  const manager = new AgentManager({
    clients: { claude: client, codex: codexClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    mcpTokenRegistry,
    paseoToolCatalogFactory: () => paseoTools,
    idFactory: () => `00000000-0000-4000-8000-00000000030${nextId++}`,
  });

  try {
    const regular = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    expect(client.launchContexts[0]?.paseoTools).toBe(paseoTools);
    expect(client.configs[0]?.mcpServers).toBeUndefined();
    expect(manager.getAgentMcpToken(regular.id)).toBeNull();
    expect(mcpTokenRegistry.issuedAgentIds).toEqual([]);

    // User-configured mcpServers.paseo suppresses native Paseo tools and stays intact.
    const customPaseoServer = { type: "http" as const, url: "http://127.0.0.1:9999/custom-paseo" };
    const withCustomPaseo = await manager.createAgent(
      {
        provider: "claude",
        cwd: workdir,
        mcpServers: { paseo: customPaseoServer },
      },
      undefined,
      { workspaceId: undefined },
    );
    expect(client.launchContexts[1]?.paseoTools).toBeUndefined();
    expect(client.configs[1]?.mcpServers).toEqual({ paseo: customPaseoServer });
    expect(manager.getAgentMcpToken(withCustomPaseo.id)).toBeNull();
    expect(mcpTokenRegistry.issuedAgentIds).toEqual([]);

    const internal = await manager.createAgent(
      { provider: "claude", cwd: workdir, internal: true },
      undefined,
      { workspaceId: undefined },
    );
    expect(client.launchContexts[2]?.paseoTools).toBeUndefined();
    expect(client.configs[2]?.mcpServers).toBeUndefined();
    expect(manager.getAgentMcpToken(internal.id)).toBeNull();
    expect(mcpTokenRegistry.issuedAgentIds).toEqual([]);

    // Resuming an internal agent whose stored record has internal: true (without repeating
    // internal in overrides or options) skips both native and HTTP Paseo tools.
    await storage.flush();
    const templateRecord = await storage.get(regular.id);
    if (!templateRecord) {
      throw new Error("Expected stored record for regular agent");
    }
    const resumedNativeId = "00000000-0000-4000-8000-000000000391";
    const resumedNativeHandle: AgentPersistenceHandle = {
      provider: "claude",
      sessionId: "internal-native-session",
      metadata: { cwd: workdir },
    };
    await storage.upsert({
      ...templateRecord,
      id: resumedNativeId,
      provider: "claude",
      internal: true,
      persistence: resumedNativeHandle,
    });
    await manager.resumeAgentFromPersistence(
      resumedNativeHandle,
      { cwd: workdir },
      resumedNativeId,
      { workspaceId: undefined },
    );
    expect(client.launchContexts[3]?.paseoTools).toBeUndefined();
    expect(client.configs[3]?.mcpServers).toBeUndefined();
    expect(manager.getAgentMcpToken(resumedNativeId)).toBeNull();

    const resumedHttpId = "00000000-0000-4000-8000-000000000392";
    const resumedHttpHandle: AgentPersistenceHandle = {
      provider: "codex",
      sessionId: "internal-http-session",
      metadata: { cwd: workdir },
    };
    await storage.upsert({
      ...templateRecord,
      id: resumedHttpId,
      provider: "codex",
      internal: true,
      persistence: resumedHttpHandle,
    });
    await manager.resumeAgentFromPersistence(resumedHttpHandle, { cwd: workdir }, resumedHttpId, {
      workspaceId: undefined,
    });
    expect(codexClient.configs.at(-1)?.mcpServers).toBeUndefined();
    expect(manager.getAgentMcpToken(resumedHttpId)).toBeNull();
    expect(mcpTokenRegistry.issuedAgentIds).toEqual([]);
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent allows best-effort internal MCP when the provider session reports no support", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const token = manager.getAgentMcpToken(snapshot.id);
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(client.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=${snapshot.id}`,
    headers: { Authorization: `Bearer ${token!}` },
  });

  rmSync(workdir, { recursive: true, force: true });
});

test("createAgent skips injecting internal Paseo MCP server and minting a token for internal sessions", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    configs: AgentSessionConfig[] = [];

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.configs.push(config);
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  let nextId = 1;
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/mcp/agents",
    idFactory: () => `00000000-0000-4000-8000-00000000020${nextId++}`,
  });

  try {
    const internalBare = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        internal: true,
      },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgentMcpToken(internalBare.id)).toBeNull();
    expect(client.configs[0]?.mcpServers).toBeUndefined();

    const internalWithCustomMcp = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        internal: true,
        mcpServers: {
          custom: {
            type: "stdio",
            command: "custom-mcp",
          },
        },
      },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgentMcpToken(internalWithCustomMcp.id)).toBeNull();
    expect(client.configs[1]?.mcpServers).toEqual({
      custom: {
        type: "stdio",
        command: "custom-mcp",
      },
    });
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("uses each provider's current policy for new sessions and snapshots it by agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const policies = new Map<AgentProvider, { enabled?: boolean; disabledTools?: string[] }>([
    ["codex", { disabledTools: ["list_agents"] }],
    ["claude", { enabled: false }],
  ]);

  class CaptureClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
    readonly launchContexts: AgentLaunchContext[] = [];
    readonly configs: AgentSessionConfig[] = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.configs.push(config);
      if (launchContext) this.launchContexts.push(launchContext);
      return new TestAgentSession(config);
    }
  }

  const codex = new CaptureClient("codex");
  const claude = new CaptureClient("claude");
  const policyInputs: Array<{ callerAgentId?: string; paseoToolPolicy?: unknown }> = [];
  const paseoTools: PaseoToolCatalog = {
    tools: new Map(),
    getTool: () => undefined,
    executeTool: async () => {
      throw new Error("No tools registered in test catalog");
    },
  };
  const manager = new AgentManager({
    clients: { codex, claude },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    resolvePaseoToolPolicy: (provider) => policies.get(provider),
    paseoToolCatalogFactory: async (context) => {
      policyInputs.push(context);
      return paseoTools;
    },
  });

  const codexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000107",
    { workspaceId: undefined },
  );
  const claudeAgent = await manager.createAgent(
    { provider: "claude", cwd: workdir },
    "00000000-0000-4000-8000-000000000108",
    { workspaceId: undefined },
  );

  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
  ]);
  expect(codex.launchContexts[0]?.paseoTools).toBe(paseoTools);
  expect(claude.launchContexts[0]?.paseoTools).toBeUndefined();
  expect(codex.configs[0]?.mcpServers?.paseo).toBeUndefined();
  expect(claude.configs[0]?.mcpServers).toBeUndefined();
  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toEqual({ enabled: false });

  policies.set("codex", { disabledTools: ["create_agent"] });
  const nextCodexAgent = await manager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000111",
    { workspaceId: undefined },
  );

  expect(manager.getPaseoToolPolicy(codexAgent.id)).toEqual({
    disabledTools: ["list_agents"],
  });
  expect(manager.getPaseoToolPolicy(nextCodexAgent.id)).toEqual({
    disabledTools: ["create_agent"],
  });
  expect(policyInputs).toEqual([
    { callerAgentId: codexAgent.id, paseoToolPolicy: { disabledTools: ["list_agents"] } },
    {
      callerAgentId: nextCodexAgent.id,
      paseoToolPolicy: { disabledTools: ["create_agent"] },
    },
  ]);

  await manager.archiveAgent(claudeAgent.id);
  expect(manager.getPaseoToolPolicy(claudeAgent.id)).toBeUndefined();

  rmSync(workdir, { recursive: true, force: true });
});

test("keeps the global Paseo-tools gate outside provider policy and MCP injection", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class McpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }

  const enabledClient = new McpClient();
  const enabledManager = new AgentManager({
    clients: { codex: enabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    resolvePaseoToolPolicy: () => ({ disabledTools: ["list_agents"] }),
  });
  const enabledAgent = await enabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000109",
    { workspaceId: undefined },
  );

  expect(enabledClient.lastConfig?.mcpServers?.paseo).toEqual({
    type: "http",
    url: `http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=${enabledAgent.id}`,
    headers: { Authorization: `Bearer ${enabledManager.getAgentMcpToken(enabledAgent.id)}` },
  });

  const disabledClient = new McpClient();
  let catalogFactoryCalls = 0;
  const disabledManager = new AgentManager({
    clients: { codex: disabledClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    paseoToolsEnabled: false,
    resolvePaseoToolPolicy: () => ({ enabled: true }),
    paseoToolCatalogFactory: () => {
      catalogFactoryCalls += 1;
      return paseoTools;
    },
  });
  const disabledAgent = await disabledManager.createAgent(
    { provider: "codex", cwd: workdir },
    "00000000-0000-4000-8000-000000000110",
    { workspaceId: undefined },
  );

  expect(disabledClient.lastConfig?.mcpServers).toBeUndefined();
  expect(catalogFactoryCalls).toBe(0);
  expect(disabledManager.getPaseoToolPolicy(disabledAgent.id)).toEqual({ enabled: false });

  rmSync(workdir, { recursive: true, force: true });
});

test("voice-only delivery injects internal paseo MCP and native voiceOnly catalog even when Paseo tools are disabled", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const voiceActiveAgents = new Set<string>();

  class VoiceMcpSession extends McpCapableTestAgentSession {
    override readonly provider: AgentProvider;

    constructor(config: AgentSessionConfig) {
      super(config);
      this.provider = config.provider;
    }

    override describePersistence(): AgentPersistenceHandle {
      return {
        provider: this.provider,
        sessionId: this.id,
        metadata: { cwd: workdir },
      };
    }
  }

  class VoiceMcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    readonly configs: AgentSessionConfig[] = [];
    readonly launchContexts: Array<AgentLaunchContext | undefined> = [];

    override async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.configs.push(config);
      this.launchContexts.push(launchContext);
      return new VoiceMcpSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      const config = {
        provider: handle.provider,
        cwd: workdir,
        ...overrides,
      } as AgentSessionConfig;
      this.configs.push(config);
      this.launchContexts.push(launchContext);
      return new VoiceMcpSession(config);
    }
  }

  class VoiceNativeClient extends VoiceMcpClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsNativePaseoTools: true,
    };
  }

  const speakCatalog: PaseoToolCatalog = {
    tools: new Map([
      [
        "speak",
        {
          name: "speak",
          description: "Speak text",
          handler: async () => ({ content: [], structuredContent: { ok: true } }),
        },
      ],
    ]),
    getTool: (name) => (name === "speak" ? speakCatalog.tools.get("speak") : undefined),
    executeTool: async () => ({ content: [], structuredContent: { ok: true } }),
  };

  const mcpClient = new VoiceMcpClient("claude");
  const nativeClient = new VoiceNativeClient("opencode");
  const catalogCalls: Array<{
    callerAgentId?: string;
    paseoToolPolicy?: unknown;
    voiceOnly?: boolean;
  }> = [];

  const manager = new AgentManager({
    clients: { claude: mcpClient, opencode: nativeClient },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    paseoToolsEnabled: false,
    hasActiveVoiceTools: (agentId) => voiceActiveAgents.has(agentId),
    paseoToolCatalogFactory: (context) => {
      catalogCalls.push(context);
      return speakCatalog;
    },
  });

  try {
    const claudeAgent = await manager.createAgent(
      { provider: "claude", cwd: workdir },
      "00000000-0000-4000-8000-000000000201",
      { workspaceId: undefined },
    );
    const opencodeAgent = await manager.createAgent(
      { provider: "opencode", cwd: workdir },
      "00000000-0000-4000-8000-000000000202",
      { workspaceId: undefined },
    );

    // Non-voice sessions receive zero Paseo MCP servers and zero native Paseo tools.
    expect(mcpClient.configs.at(-1)?.mcpServers).toBeUndefined();
    expect(nativeClient.configs.at(-1)?.mcpServers).toBeUndefined();
    expect(nativeClient.launchContexts.at(-1)?.paseoTools).toBeUndefined();
    expect(catalogCalls).toEqual([]);

    // Enabling voice mode on MCP provider injects loopback paseo MCP.
    voiceActiveAgents.add(claudeAgent.id);
    await manager.reloadAgentSession(
      claudeAgent.id,
      { systemPrompt: "voice prompt" },
      { requireVoiceSpeak: true },
    );
    const voiceToken = manager.getAgentMcpToken(claudeAgent.id);
    expect(voiceToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mcpClient.configs.at(-1)?.mcpServers?.paseo).toEqual({
      type: "http",
      url: `http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=${claudeAgent.id}`,
      headers: { Authorization: `Bearer ${voiceToken!}` },
    });

    // Enabling voice mode on native-tools provider builds a voiceOnly catalog with speak only.
    voiceActiveAgents.add(opencodeAgent.id);
    await manager.reloadAgentSession(
      opencodeAgent.id,
      { systemPrompt: "voice prompt" },
      { requireVoiceSpeak: true },
    );
    expect(catalogCalls).toEqual([
      {
        callerAgentId: opencodeAgent.id,
        paseoToolPolicy: { enabled: false },
        voiceOnly: true,
      },
    ]);
    expect(nativeClient.launchContexts.at(-1)?.paseoTools).toBe(speakCatalog);
    expect(nativeClient.configs.at(-1)?.mcpServers?.paseo).toBeUndefined();

    // Disabling voice mode removes paseo MCP again.
    voiceActiveAgents.delete(claudeAgent.id);
    await manager.reloadAgentSession(claudeAgent.id, { systemPrompt: "normal prompt" });
    expect(mcpClient.configs.at(-1)?.mcpServers).toBeUndefined();
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reloadAgentSession rejects voice mode when the session cannot mount speak and preserves the live session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class PiNoMcpSession extends CloseRecordingTestAgentSession {
    override readonly provider = "pi" as const;

    override describePersistence(): AgentPersistenceHandle {
      return {
        provider: "pi",
        sessionId: this.id,
        metadata: { cwd: workdir },
      };
    }
  }
  const original = new PiNoMcpSession({ provider: "pi", cwd: workdir });
  const reopened = new PiNoMcpSession({ provider: "pi", cwd: workdir });
  let voiceActive = false;

  class NoMcpPiClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: false,
      supportsNativePaseoTools: false,
    };

    override async createSession(): Promise<AgentSession> {
      return original;
    }

    override async resumeSession(): Promise<AgentSession> {
      return reopened;
    }
  }

  class StdioOnlyAcpSession extends CloseRecordingTestAgentSession {
    override readonly provider = "acp-stdio" as const;
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
      supportsHttpMcpServers: false,
    };

    override describePersistence(): AgentPersistenceHandle {
      return {
        provider: "acp-stdio",
        sessionId: this.id,
        metadata: { cwd: workdir },
      };
    }
  }

  const acpOriginal = new StdioOnlyAcpSession({ provider: "acp-stdio", cwd: workdir });
  const acpReopened = new StdioOnlyAcpSession({ provider: "acp-stdio", cwd: workdir });

  class StdioOnlyAcpClient extends TestAgentClient {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };

    override async createSession(): Promise<AgentSession> {
      return acpOriginal;
    }

    override async resumeSession(): Promise<AgentSession> {
      return acpReopened;
    }
  }

  const manager = new AgentManager({
    clients: {
      pi: new NoMcpPiClient("pi"),
      "acp-stdio": new StdioOnlyAcpClient("acp-stdio"),
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    paseoToolsEnabled: false,
    hasActiveVoiceTools: () => voiceActive,
  });

  try {
    const created = await manager.createAgent(
      { provider: "pi", cwd: workdir, systemPrompt: "base prompt" },
      "00000000-0000-4000-8000-000000000203",
      { workspaceId: undefined },
    );
    voiceActive = true;

    await expect(
      manager.reloadAgentSession(
        created.id,
        { systemPrompt: "voice prompt" },
        { requireVoiceSpeak: true },
      ),
    ).rejects.toThrow(/speak/i);

    expect(original.closed).toBe(false);
    expect(reopened.closed).toBe(false);
    expect(manager.getAgent(created.id)?.session).toBe(original);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
    const stored = await storage.get(created.id);
    expect(stored?.config?.systemPrompt).toBe("base prompt");

    // ACP with mcpCapabilities.http=false still launches with stdio MCP servers,
    // while rejecting voice mode cleanly without closing the live session.
    voiceActive = false;
    const acpAgent = await manager.createAgent(
      {
        provider: "acp-stdio",
        cwd: workdir,
        mcpServers: {
          local: { type: "stdio", command: "node", args: ["mcp.js"] },
        },
      },
      "00000000-0000-4000-8000-000000000204",
      { workspaceId: undefined },
    );
    expect(manager.getAgent(acpAgent.id)?.lifecycle).toBe("idle");

    voiceActive = true;
    await expect(
      manager.reloadAgentSession(
        acpAgent.id,
        { systemPrompt: "voice prompt" },
        { requireVoiceSpeak: true },
      ),
    ).rejects.toThrow(/speak/i);
    expect(acpOriginal.closed).toBe(false);
    expect(acpReopened.closed).toBe(false);
    expect(manager.getAgent(acpAgent.id)?.session).toBe(acpOriginal);
    expect(manager.getAgent(acpAgent.id)?.lifecycle).toBe("idle");
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("resumeAgentFromPersistence replaces stored internal paseo MCP with current runtime URL", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new McpCapableTestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6768/_internal/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000105",
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
      custom: {
        type: "stdio",
        command: "custom-mcp",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: `http://127.0.0.1:6768/_internal/mcp/agents?callerAgentId=${snapshot.id}`,
      headers: { Authorization: `Bearer ${manager.getAgentMcpToken(snapshot.id)}` },
    },
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
  expect(snapshot.config.mcpServers).toEqual({
    custom: {
      type: "stdio",
      command: "custom-mcp",
    },
  });
});

test("resumeAgentFromPersistence drops stored internal paseo MCP when runtime injection is disabled", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "session-123",
    metadata: {
      cwd: workdir,
    },
  };

  const snapshot = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    mcpServers: {
      paseo: {
        type: "http",
        url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=stale-agent",
      },
    },
  });

  expect(client.resumeOverrides[0]?.mcpServers).toBeUndefined();
  expect(snapshot.config.mcpServers).toBeUndefined();
});

test("createAgent preserves a user-provided paseo MCP config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CaptureClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new McpCapableTestAgentSession(config);
    }
  }

  const client = new CaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    mcpBaseUrl: "http://127.0.0.1:6767/_internal/mcp/agents",
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      mcpServers: {
        paseo: {
          type: "http",
          url: "https://example.com/custom-paseo",
        },
      },
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.config.mcpServers).toEqual({
    paseo: {
      type: "http",
      url: "https://example.com/custom-paseo",
    },
  });
  expect(client.lastConfig?.mcpServers).toEqual(snapshot.config.mcpServers);
});

test("createAgent fails when cwd does not exist", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: join(workdir, "does-not-exist"),
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Working directory does not exist");
});

test("createAgent reports configured providers when provider is unknown", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "missing-provider",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Unknown provider 'missing-provider'. Configured providers: codex.");
});

test("createAgent reports available providers when selected provider is unavailable", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class UnavailableCodexClient extends TestAgentClient {
    override async isAvailable(): Promise<boolean> {
      return false;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new UnavailableCodexClient(),
      claude: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow(
    "Provider 'codex' is not available. Available providers: claude. Use one of those providers, or install/configure 'codex'.",
  );
});

test("createAgent rejects a disabled provider without creating a session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DisabledCodexClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const disabledClient = new DisabledCodexClient();
  const providerDefinitions = {
    codex: {
      enabled: false,
    },
  } satisfies Partial<Record<AgentProvider, Pick<ProviderDefinition, "enabled">>>;
  const manager = new AgentManager({
    clients: {
      codex: disabledClient,
    },
    providerDefinitions,
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("Provider 'codex' is disabled");
  expect(disabledClient.createSessionCalls).toBe(0);
  expect(await storage.countAll()).toBe(0);
});

test("updateProviderRegistry re-enables a previously disabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: false },
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: client },
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry disables a previously enabled provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    providerDefinitions: {
      codex: { enabled: true },
    },
    registry: storage,
    logger,
  });

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: false } },
    clients: { codex: client },
  });

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Provider 'codex' is disabled");
});

test("updateProviderRegistry registers a previously unknown provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {},
    providerDefinitions: {},
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).not.toContain("codex");

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).toContain("codex");
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(snapshot.config.provider).toBe("codex");
});

test("updateProviderRegistry removes providers omitted from the next registry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const removedProvider = "zai-claude" as AgentProvider;
  class RemovedProviderClient extends TestAgentClient {
    createSessionCalls = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.createSessionCalls += 1;
      return await super.createSession(config);
    }
  }

  const removedClient = new RemovedProviderClient();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient(), [removedProvider]: removedClient },
    providerDefinitions: {
      codex: { enabled: true },
      [removedProvider]: { enabled: true },
    },
    registry: storage,
    logger,
  });

  expect(manager.getRegisteredProviderIds()).toContain(removedProvider);

  manager.updateProviderRegistry({
    providerDefinitions: { codex: { enabled: true } },
    clients: { codex: new TestAgentClient() },
  });

  expect(manager.getRegisteredProviderIds()).not.toContain(removedProvider);
  await expect(
    manager.createAgent({ provider: removedProvider, cwd: workdir }, undefined, {
      workspaceId: undefined,
    }),
  ).rejects.toThrow("Unknown provider 'zai-claude'");
  expect(removedClient.createSessionCalls).toBe(0);
});

test("retires loaded agents when their plugin provider is replaced", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-plugin-provider-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class OriginalPluginClient extends TestAgentClient {
    session: CloseRecordingTestAgentSession | null = null;

    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new CloseRecordingTestAgentSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      this.session = session;
      return session;
    }
  }

  const original = new OriginalPluginClient();
  const replacement = new TestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: original },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
      retiredProviders: [provider],
    });

    await manager.waitForAgentClose(created.id);
    expect(original.session?.closed).toBe(true);
    expect(manager.getAgent(created.id)).toBeNull();

    const resumed = await ensureAgentLoaded(created.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(created.id);
    expect(replacement.resumeOverrides).toEqual([
      expect.objectContaining({ cwd: workdir, provider }),
    ]);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt after provider replacement reopens the stale session", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StalePluginSession extends CloseRecordingTestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }

  class StalePluginClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StalePluginSession(config);
      session.describePersistence = () => ({
        provider,
        sessionId: "plugin-session",
      });
      return session;
    }
  }

  const staleClient = new StalePluginClient();
  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: staleClient },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const dispatch = await startAgentRun(manager, created.id, "continue after reload", logger, {
      runOptions: { clientMessageId: "stale-session-retry" },
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
    const timeline = await readAllAgentTimelineItems(manager, created.id);
    expect(timeline.filter((item) => item.type === "user_message")).toMatchObject([
      { text: "continue after reload", clientMessageId: "stale-session-retry" },
    ]);
    expect(
      timeline.some(
        (item) => item.type === "assistant_message" && item.text.includes("[System Error]"),
      ),
    ).toBe(false);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

/** Plugin sessions that report a changed launch from `markStale()` until the session reopens. */
function stalePluginSessions() {
  let stale = false;
  const sessions: PluginSessionsRuntime = {
    openSession: async (request) => {
      stale = false;
      return { ...request, tools: [], mcpServerOwners: {} };
    },
    sessionLaunched: () => {},
    sessionLaunchFailed: () => {},
    refreshSession: async () => ({ stale }),
    sessionTools: () => [],
    closeSession: () => {},
    callTool: async () => ({ isError: true, text: "No plugin tools" }),
  };
  return {
    sessions,
    markStale: () => {
      stale = true;
    },
  };
}

async function createPluginChangeHarness(canStopRuntime?: () => Promise<boolean>) {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-plugin-change-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessions: CloseRecordingTestAgentSession[] = [];
  class RecordingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new CloseRecordingTestAgentSession(config);
      Object.assign(session, { canStopRuntime });
      sessions.push(session);
      return session;
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return this.createSession({ provider: "codex", cwd: workdir, ...config });
    }
  }
  const plugins = stalePluginSessions();
  const manager = new AgentManager({
    clients: { codex: new RecordingClient() },
    registry: storage,
    logger,
    pluginSessions: plugins.sessions,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  return {
    manager,
    agentId: agent.id,
    markStale: plugins.markStale,
    firstSession: () => sessions[0],
    closedSessions: () => sessions.map((session) => session.closed),
    prompt: async (text: string) => {
      await startAgentRun(manager, agent.id, text, logger);
      await manager.waitForAgentEvent(agent.id);
    },
  };
}

const backgroundWorkEvents: Record<string, { started: AgentStreamEvent; ended: AgentStreamEvent }> =
  {
    "provider subagent": {
      started: {
        type: "provider_subagent",
        provider: "codex",
        event: { type: "upsert", id: "child-1", title: "Child", status: "running" },
      },
      ended: {
        type: "provider_subagent",
        provider: "codex",
        event: { type: "upsert", id: "child-1", title: "Child", status: "completed" },
      },
    },
    "background shell": {
      started: {
        type: "background_work",
        provider: "codex",
        items: [{ id: "bash-1", kind: "shell", description: "npm test" }],
      },
      ended: { type: "background_work", provider: "codex", items: [] },
    },
  };

test.each(Object.keys(backgroundWorkEvents))(
  "a plugin change that alters the launch reopens an agent with a running %s at the first prompt after it ends",
  async (kind) => {
    const { started, ended } = backgroundWorkEvents[kind];
    const h = await createPluginChangeHarness();
    const session = h.firstSession();
    const workIsActive = async () =>
      h.manager.listAgentBackgroundWork(h.agentId).length > 0 ||
      (await h.manager.listProviderSubagents(h.agentId)).some(
        (subagent) => subagent.status === "running",
      );

    session.pushEvent(started);
    await vi.waitFor(async () => expect(await workIsActive()).toBe(true));
    h.markStale();
    await h.prompt("while the work runs");

    expect(h.closedSessions()).toEqual([false]);
    expect(await workIsActive()).toBe(true);

    session.pushEvent(ended);
    await vi.waitFor(async () => expect(await workIsActive()).toBe(false));
    await h.prompt("after the work ended");

    expect(h.closedSessions()).toEqual([true, false]);
    await h.prompt("after the reopen");
    expect(h.closedSessions()).toEqual([true, false]);
  },
);

test("a plugin launch change waits for provider work absent from the background inventory", async () => {
  let safeToStop = false;
  const h = await createPluginChangeHarness(async () => safeToStop);

  h.markStale();
  await h.prompt("while provider work runs");
  expect(h.manager.listAgentBackgroundWork(h.agentId)).toEqual([]);
  expect(h.closedSessions()).toEqual([false]);

  safeToStop = true;
  await h.prompt("after provider work ends");
  expect(h.closedSessions()).toEqual([true, false]);
});

test("a failed provider safety probe keeps the session open and lets the prompt run", async () => {
  const h = await createPluginChangeHarness(async () => {
    throw new Error("Provider inventory is unavailable");
  });

  h.markStale();
  await h.prompt("while provider runtime safety is unknown");
  expect(h.closedSessions()).toEqual([false]);
});

test("a plugin change that alters the launch reopens an agent whose only background work is a heartbeat", async () => {
  const h = await createPluginChangeHarness();
  h.manager.setDaemonBackgroundWork({
    agentId: h.agentId,
    namespace: "heartbeat",
    id: "schedule-1",
    kind: "heartbeat",
    countsAsRunning: false,
    description: "Check build",
    startedAt: "2026-10-06T10:00:00.000Z",
    stop: async () => undefined,
  });
  expect(h.manager.listAgentBackgroundWork(h.agentId)).toHaveLength(1);

  h.markStale();
  await h.prompt("after the plugin change");

  expect(h.closedSessions()).toEqual([true, false]);
});

test("a replacement prompt recovers when the retired session fails to start", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-replacement-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const provider = "plugin-provider";

  class StaleReplacementSession extends TestAgentSession {
    private starts = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.starts += 1;
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      return { turnId: "initial-turn" };
    }

    override async interrupt(): Promise<void> {
      if (this.starts > 1) throw new StaleProviderSessionError("stale-bridge");
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "initial-turn",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    constructor() {
      super(provider);
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new StaleReplacementSession(config);
      session.describePersistence = () => ({ provider, sessionId: "plugin-session" });
      return session;
    }
  }

  const replacement = new ResumeTrackingTestAgentClient(provider);
  const manager = new AgentManager({
    clients: { [provider]: new StaleReplacementClient() },
    providerDefinitions: { [provider]: { enabled: true } },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 20 },
  });
  const created = await manager.createAgent({ provider, cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  try {
    const initial = manager.streamAgent(created.id, "initial");
    void drainAsyncGenerator(initial);
    await manager.waitForAgentRunStart(created.id);

    manager.updateProviderRegistry({
      providerDefinitions: { [provider]: { enabled: true } },
      clients: { [provider]: replacement },
    });

    const dispatch = await startAgentRun(manager, created.id, "replacement", logger, {
      replaceRunning: true,
    });
    expect(dispatch.disposition).toBe("turn_started");
    await replacement.waitForRetryStart();
    const result = await manager.waitForAgentEvent(created.id);
    expect(result.status).toBe("idle");
    expect(replacement.resumeOverrides).toHaveLength(1);
  } finally {
    await manager.closeAgent(created.id).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("createAgent passes explicit model strings through to the provider", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  class CaptureModelClient extends TestAgentClient {
    lastConfig: AgentSessionConfig | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.lastConfig = config;
      return new TestAgentSession(config);
    }
  }
  const client = new CaptureModelClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "not-a-real-model",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastConfig?.model).toBe("not-a-real-model");
});

test("resumeAgentFromPersistence keeps metadata config, applies overrides, and passes launch env", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ResumeCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: true,
    };
    lastResumeOverrides: Partial<AgentSessionConfig> | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TestAgentSession(config);
    }

    async fetchCatalog() {
      return {
        models: [
          {
            provider: "codex",
            id: "gpt-5.4",
            label: "GPT-5.4",
            isDefault: true,
          },
        ],
        modes: [],
      };
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeOverrides = overrides;
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new McpCapableTestAgentSession(merged);
    }
  }

  const client = new ResumeCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000106",
  });

  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "resume-session-1",
    metadata: {
      provider: "codex",
      cwd: workdir,
      systemPrompt: "old prompt",
      mcpServers: {
        legacy: {
          type: "stdio",
          command: "legacy-bridge",
          args: ["/tmp/legacy.sock"],
        },
      },
    },
  };

  const resumed = await manager.resumeAgentFromPersistence(handle, {
    cwd: workdir,
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });

  expect(resumed.config.systemPrompt).toBe("new prompt");
  expect(resumed.config.mcpServers).toEqual({
    paseo: {
      type: "stdio",
      command: "node",
      args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
    },
  });
  expect(client.lastResumeOverrides).toMatchObject({
    model: "gpt-5.4",
    systemPrompt: "new prompt",
    mcpServers: {
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-bridge.mjs", "--socket", "/tmp/paseo.sock"],
      },
    },
  });
  expect(client.lastResumeOverrides).not.toHaveProperty("modeId");
  expect(client.lastResumeLaunchContext).toEqual({
    agentId: resumed.id,
    env: {
      PASEO_AGENT_ID: resumed.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("importProviderSession reports the defaults the session launched with, not defaults edited during the import", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-options-"));
  let tier = "default";
  class ImportClient extends TestAgentClient {
    effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
      return { service_tier: tier, ...own };
    }

    async importSession(input: ImportProviderSessionInput) {
      // The user edits the default in config.json after the provider has launched.
      tier = "fast";
      return {
        session: new TestAgentSession({ provider: "codex", cwd: workdir }),
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [],
      };
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ImportClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });

  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
    assertWorkspaceActive: async () => {},
  });

  expect(imported.effectiveOptions).toEqual({ service_tier: "default" });
});

test("importProviderSession preserves the native model instead of applying the new-session default", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-model-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const nativeModel = "native-selected-model";

  class ImportClient extends TestAgentClient {
    importConfig: AgentSessionConfig | undefined;

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      this.importConfig = context.config;
      // A resumable provider applies explicit selections but otherwise retains its model.
      const session = new TestAgentSession({
        ...context.config,
        model: context.config.model ?? nativeModel,
      });
      return {
        session,
        config: context.storedConfig,
        persistence: { provider: this.provider, sessionId: input.providerHandleId },
        timeline: [],
      };
    }
  }

  const client = new ImportClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "native-session",
    cwd: workdir,
    workspaceId: "import-model",
    assertWorkspaceActive: async () => {},
  });
  await manager.flush();

  expect(imported.runtimeInfo?.model).toBe(nativeModel);
  expect(imported.config.model).toBe(nativeModel);
  expect(client.importConfig?.model).toBeUndefined();
  expect((await storage.get(imported.id))?.config.model).toBe(nativeModel);

  await manager.reloadAgentSession(imported.id);
  expect(client.resumeOverrides.at(-1)?.model).toBe(nativeModel);
  await manager.getAgent(imported.id)?.session?.close();
});

test("importProviderSession imports the selected session without listing and publishes ready state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-session-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const events: AgentManagerEvent[] = [];

  class ImportClient extends TestAgentClient {
    listCalls = 0;
    importInput: unknown = null;
    importLaunchContext: AgentLaunchContext | undefined;

    async listImportableSessions() {
      this.listCalls += 1;
      return [];
    }

    async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
      this.importInput = input;
      this.importLaunchContext = context.launchContext;
      return {
        session,
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [
          {
            item: { type: "user_message" as const, text: "Trace provider imports" },
            timestamp: "2026-01-02T00:00:00.000Z",
          },
          {
            item: { type: "assistant_message" as const, text: "Done" },
            timestamp: "2026-01-02T00:00:01.000Z",
          },
          {
            item: {
              type: "tool_call" as const,
              callId: "large-shell-result",
              name: "shell",
              status: "completed" as const,
              error: null,
              detail: {
                type: "shell" as const,
                command: "print output",
                output: "x".repeat(1024 * 1024),
                exitCode: 0,
              },
            },
            timestamp: "2026-01-02T00:00:02.000Z",
          },
        ],
        providerSubagentEvents: [
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "upsert" as const,
              id: "thread-child",
              title: "Imported child",
              status: "completed" as const,
            },
          },
          {
            type: "provider_subagent" as const,
            provider: "codex" as const,
            event: {
              type: "timeline" as const,
              id: "thread-child",
              item: { type: "assistant_message" as const, text: "Child result" },
            },
          },
        ],
      };
    }
  }

  const client = new ImportClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  manager.subscribe((event) => events.push(event), { replayState: false });

  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
    assertWorkspaceActive: async () => {},
  });

  expect(client.listCalls).toBe(0);
  expect(client.importInput).toEqual({ providerHandleId: "thread-selected", cwd: workdir });
  expect(client.importLaunchContext).toEqual({
    agentId: imported.id,
    env: {
      PASEO_AGENT_ID: imported.id,
      PASEO_AGENT_CWD: workdir,
      PASEO_WORKSPACE_ID: "ws-imported",
    },
  });
  expect(imported.lifecycle).toBe("idle");
  expect(await readAllAgentTimelineItems(manager, imported.id)).toEqual([
    { type: "user_message", text: "Trace provider imports" },
    { type: "assistant_message", text: "Done" },
    limitAgentTimelineItemContent({
      type: "tool_call",
      callId: "large-shell-result",
      name: "shell",
      status: "completed",
      error: null,
      detail: {
        type: "shell",
        command: "print output",
        output: "x".repeat(1024 * 1024),
        exitCode: 0,
      },
    }),
  ]);
  expect(await manager.listProviderSubagents(imported.id)).toEqual([
    expect.objectContaining({ id: "thread-child", title: "Imported child", status: "completed" }),
  ]);
  expect((await manager.fetchProviderSubagentTimeline(imported.id, "thread-child")).rows).toEqual([
    expect.objectContaining({ item: { type: "assistant_message", text: "Child result" } }),
  ]);
  expect(events).toHaveLength(3);
  expect(events[0]).toMatchObject({
    type: "agent_state",
    agent: {
      id: imported.id,
      lifecycle: "idle",
      persistence: { nativeHandle: "thread-selected" },
    },
  });
  expect((await storage.get(imported.id))?.title).toBe("Trace provider imports");
});

test.each([
  { name: "Named Codex thread", prompt: "First prompt", expected: "Named Codex thread" },
  { name: null, prompt: "First prompt", expected: "First prompt" },
  { name: "Empty history", prompt: null, expected: "Empty history" },
])(
  "imports a Codex thread title and retains local renames on reload: $name",
  async ({ name, prompt, expected }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-import-title-"));
    onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const id = "codex-thread";
    const turns = prompt
      ? [
          {
            id: "turn-1",
            items: [
              { type: "userMessage", id: "user-1", content: [{ type: "text", text: prompt }] },
            ],
          },
        ]
      : [];
    const codex = new CodexAppServerAgentClient(
      logger,
      { command: { mode: "replace", argv: [process.execPath] } },
      {
        appServerProcess: {
          resolvePrefix: async () => ({ command: "codex", args: [] }),
          spawn: () => {
            const server = createFakeCodexAppServer({
              "thread/resume": () => ({
                thread: { id, name },
                model: "gpt-5.4",
                reasoningEffort: "medium",
              }),
              "thread/read": () => ({ thread: { id, turns } }),
            });
            onTestFinished(() => server.assertNoErrors());
            return server.child;
          },
        },
      },
    );
    const manager = new AgentManager({ clients: { codex }, registry: storage, logger });
    const imported = await manager.importProviderSession({
      provider: "codex",
      providerHandleId: id,
      cwd: workdir,
      workspaceId: "ws-codex-import",
      assertWorkspaceActive: async () => {},
    });
    try {
      expect((await storage.get(imported.id))?.title).toBe(expected);
      await manager.setTitle(imported.id, "Renamed in Paseo");
      await manager.reloadAgentSession(imported.id);
      expect((await storage.get(imported.id))?.title).toBe("Renamed in Paseo");
    } finally {
      await manager.closeAgent(imported.id);
      await manager.flush();
      await storage.flush();
    }
  },
);

test.each([
  { nativeName: "Named Pi session", expectedTitle: "Named Pi session" },
  { nativeName: undefined, expectedTitle: "First prompt fallback" },
  { nativeName: "Generated", expectedTitle: "First prompt fallback" },
])(
  "imports a Pi title and retains local renames on reload: $nativeName",
  async ({ nativeName, expectedTitle }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-pi-import-title-"));
    const sessionFile = join(workdir, "session.jsonl");
    writeFileSync(
      sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: "named-pi-session", cwd: workdir })}\n` +
        JSON.stringify({
          type: "session_info",
          name: nativeName,
          autoTitle: nativeName === "Generated",
        }) +
        "\n",
    );
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const runtime = new FakePi();
    runtime.queueSessionSetup((session) => {
      session.state.sessionName = nativeName;
      session.messages = [{ role: "user", content: "First prompt fallback" }];
    });
    const manager = new AgentManager({
      clients: {
        pi: new PiRpcAgentClient({
          runtime,
          logger,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    let agentId: string | undefined;
    try {
      const imported = await manager.importProviderSession({
        provider: "pi",
        providerHandleId: sessionFile,
        cwd: workdir,
        workspaceId: "ws-pi-import-title",
        assertWorkspaceActive: async () => {},
      });
      agentId = imported.id;
      expect((await storage.get(agentId))?.title).toBe(expectedTitle);

      await manager.setTitle(agentId, "Local Paseo title");
      runtime.queueSessionSetup((session) => {
        session.state.sessionName = "Later native rename";
        session.messages = [{ role: "user", content: "First prompt fallback" }];
      });
      await manager.reloadAgentSession(agentId);
      expect((await storage.get(agentId))?.title).toBe("Local Paseo title");
      expect(runtime.latestSession().sessionNameRequests).toEqual([]);
    } finally {
      if (agentId) await manager.closeAgent(agentId);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("reloadAgentSession passes daemon launch env through the provider launch context", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-context-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReloadCaptureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    lastCreateLaunchContext: AgentLaunchContext | undefined;
    lastResumeLaunchContext: AgentLaunchContext | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastCreateLaunchContext = launchContext;
      return new TestAgentSession(config);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      this.lastResumeLaunchContext = launchContext;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new TestAgentSession(merged);
    }
  }

  const client = new ReloadCaptureClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000108",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(client.lastCreateLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });

  expect(client.lastResumeLaunchContext).toEqual({
    agentId: snapshot.id,
    env: {
      PASEO_AGENT_ID: snapshot.id,
      PASEO_AGENT_CWD: workdir,
    },
  });
});

test("reloadAgentSession preserves timeline and does not force history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryProbeSession extends TestAgentSession {
    constructor(
      config: AgentSessionConfig,
      private readonly historyText: string | null,
    ) {
      super(config);
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      if (!this.historyText) {
        return;
      }
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: this.historyText },
      };
    }
  }

  class HistoryProbeClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryProbeSession(config, null);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new HistoryProbeSession(merged, "history replay from provider");
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryProbeClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "keep this timeline in memory",
  });
  const beforeReload = await readAllAgentTimelineItems(manager, snapshot.id);
  expect(beforeReload).toHaveLength(1);

  await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "reloaded prompt",
  });
  const afterReload = await readAllAgentTimelineItems(manager, snapshot.id);
  expect(afterReload).toEqual(beforeReload);

  expect(await manager.reconcileProviderHistory(snapshot.id)).toEqual({ kind: "unchanged" });
  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual(beforeReload);
});

test("Reload agent keeps provider children and ends the running ones", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000116",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "stale-child", title: "Stale child", status: "running" },
  });
  await vi.waitFor(async () =>
    expect(await manager.listProviderSubagents(snapshot.id)).toHaveLength(1),
  );

  await reloadAgent(manager, snapshot.id);

  expect(await manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({ id: "stale-child", status: "canceled" }),
  ]);
});

test("reloadAgentSession terminalizes running provider children when preserving history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-hot-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class ProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }

    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TestAgentSession({
        provider: "codex",
        cwd: config?.cwd ?? workdir,
      });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "running-child", title: "Running child", status: "running" },
  });
  await vi.waitFor(async () =>
    expect(await manager.listProviderSubagents(snapshot.id)).toHaveLength(1),
  );

  await manager.reloadAgentSession(snapshot.id);

  expect(await manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({ id: "running-child", status: "canceled" }),
  ]);
});

test("resuming without stored history restores provider children from the provider history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-child-history-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ProviderChildHistorySession extends TestAgentSession {
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      // The history's last report on this child is that it started.
      yield {
        type: "provider_subagent",
        provider: "codex",
        event: {
          type: "upsert",
          id: "restored-child",
          title: "Restored child",
          status: "running",
        },
      };
    }
  }
  class ProviderChildHistoryClient extends TestAgentClient {
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ProviderChildHistorySession({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ProviderChildHistoryClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000117",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);

  expect(await manager.listProviderSubagents(snapshot.id)).toEqual([
    expect.objectContaining({
      id: "restored-child",
      parentAgentId: snapshot.id,
      title: "Restored child",
      status: "running",
    }),
  ]);
  // A history report is not the runtime's report: it does not keep the workspace or runtime busy.
  expect(await manager.listProviderSubagentActivity()).toEqual([]);
  expect(runtimeIsCollectable(manager, snapshot.id)).toBe(true);

  // Closing the runtime does not invent an outcome for a child that runtime never reported.
  await manager.closeAgent(snapshot.id);
  expect((await manager.getProviderSubagent(snapshot.id, "restored-child"))?.status).toBe(
    "running",
  );
  await storage.flush();
});

test("reloadAgentSession preserves current title when config title is unset", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-title-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.setTitle(snapshot.id, "Generated title");

  const beforeReload = await storage.get(snapshot.id);
  expect(beforeReload?.title).toBe("Generated title");
  expect(beforeReload?.config?.title).toBeUndefined();

  await manager.reloadAgentSession(snapshot.id);

  const afterReload = await storage.get(snapshot.id);
  expect(afterReload?.title).toBe("Generated title");
  expect(afterReload?.config?.title).toBeUndefined();
});

test("setTitle bumps updatedAt and persists title in the same snapshot write", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-title-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const before = await storage.get(snapshot.id);
  expect(before).not.toBeNull();

  const published: string[] = [];
  const unsubscribe = storage.onRecordChange(() => {
    published.push(manager.getAgent(snapshot.id)!.updatedAt.toISOString());
  });
  const rename = manager.setTitle(snapshot.id, "Generated title");
  expect(manager.getAgent(snapshot.id)?.updatedAt.toISOString()).toBe(before!.updatedAt);
  await rename;
  unsubscribe();

  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Generated title");
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));
  expect(published).toEqual([after!.updatedAt]);

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  expect(live!.updatedAt.getTime()).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("a rejected rename leaves live and stored activity unchanged through shutdown", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  const before = (await storage.get(agentId))!;
  storage.testDatabase.write((sql) =>
    sql.exec(`CREATE TRIGGER reject_rename BEFORE UPDATE ON agents
      WHEN NEW.title = 'Rejected'
      BEGIN SELECT RAISE(ABORT, 'rename rejected'); END`),
  );
  const changes: string[] = [];
  const unsubscribe = storage.onRecordChange(({ next }) => {
    if (next) changes.push(next.updatedAt);
  });
  await expect(manager.updateAgentMetadata(agentId, { title: "Rejected" })).rejects.toThrow(
    "rename rejected",
  );
  unsubscribe();
  expect(changes).toEqual([]);
  expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(before.updatedAt);
  expect(await storage.get(agentId)).toEqual(before);

  manager.prepareForShutdown();
  await manager.closeAgent(agentId);
  await manager.flushForShutdown();
  expect(await readAllTestAgentRecords(storage)).toMatchObject([
    {
      id: agentId,
      title: before.title,
      updatedAt: before.updatedAt,
      lastActivityAt: before.lastActivityAt,
      lastStatus: "closed",
    },
  ]);
});

test("a queued rename advances from the latest live activity", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  const frozenNow = manager.getAgent(agentId)!.updatedAt.getTime();
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(frozenNow);
  try {
    const rename = manager.setTitle(agentId, "Renamed");
    manager.notifyAgentState(agentId);
    const activity = manager.getAgent(agentId)!.updatedAt;
    expect(activity.getTime()).toBe(frozenNow + 1);
    await rename;
    await manager.flush();
    const renamed = manager.getAgent(agentId)!;
    expect(renamed.updatedAt.getTime()).toBe(frozenNow + 2);
    expect(await storage.get(agentId)).toMatchObject({
      title: "Renamed",
      updatedAt: renamed.updatedAt.toISOString(),
    });
  } finally {
    nowSpy.mockRestore();
  }
});

test("updateAgentMetadata bumps updatedAt for stored agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stored-metadata-updated-at-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(snapshot.id);

  const closed = await storage.get(snapshot.id);
  expect(closed).not.toBeNull();
  const before = { ...closed!, labels: { surface: "mobile" } };
  await storage.upsert(before);
  expect(manager.getAgent(snapshot.id)).toBeNull();

  const upsertSpy = vi.spyOn(storage, "upsert");

  await manager.updateAgentMetadata(snapshot.id, {
    title: "Stored title",
    labels: { role: "worker" },
  });

  expect(upsertSpy).toHaveBeenCalledTimes(1);
  const after = await storage.get(snapshot.id);
  expect(after?.title).toBe("Stored title");
  expect(after?.labels).toEqual({ surface: "mobile", role: "worker" });
  expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt));
});

test("persists live mode, model, and thinking changes without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.applyAgentConfig(snapshot.id, { modeId: "build" });
  await manager.applyAgentConfig(snapshot.id, { modelId: "gpt-5.4" });
  await manager.applyAgentConfig(snapshot.id, { thinkingOptionId: "high" });
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted).not.toBeNull();
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.model).toBe("gpt-5.4");
  expect(persisted?.config?.thinkingOptionId).toBe("high");
  expect(persisted?.runtimeInfo?.modeId).toBe("build");
  expect(persisted?.runtimeInfo?.model).toBe("gpt-5.4");
});

test("model changes persist the resolved thinking and fresh provider handle before another turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-model-selection-"));
  class ModelSession extends TestAgentSession {
    selection = { model: "source", thinkingOptionId: "medium" as string | undefined };
    async setModel(model: string | null) {
      this.selection = { model: model ?? "default", thinkingOptionId: undefined };
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: null,
      });
    }
    override async getRuntimeInfo() {
      return { ...(await super.getRuntimeInfo()), ...this.selection };
    }
    describePersistence() {
      return { provider: "codex" as const, sessionId: this.id, metadata: { ...this.selection } };
    }
  }
  class ModelClient extends TestAgentClient {
    async createSession(config: AgentSessionConfig) {
      return new ModelSession(config);
    }
  }
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ModelClient() },
    registry: storage,
    logger,
  });
  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, model: "source", thinkingOptionId: "medium" },
      undefined,
      { workspaceId: undefined },
    );
    await manager.applyAgentConfig(agent.id, { modelId: "target" });
    await manager.flush();
    const stored = await storage.get(agent.id);
    expect(stored?.config?.model).toBe("target");
    expect(stored?.config?.thinkingOptionId).toBeUndefined();
    expect(stored?.persistence?.metadata?.model).toBe("target");
    expect(stored?.persistence?.metadata?.thinkingOptionId).toBeUndefined();
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("later explicit config mutations win over events emitted by earlier mutations", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-config-mutation-order-"));
  class ConfigMutationSession extends TestAgentSession {
    async setModel(): Promise<void> {
      this.pushEvent({
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "model changed" },
      });
      this.pushEvent({
        type: "thinking_option_changed",
        provider: "codex",
        thinkingOptionId: "low",
      });
    }

    async setThinkingOption(): Promise<void> {}
  }
  class ConfigMutationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ConfigMutationSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ConfigMutationClient() },
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      thinkingOptionId: "off",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.applyAgentConfig(snapshot.id, { modelId: "gpt-5.4" });
  await manager.applyAgentConfig(snapshot.id, { thinkingOptionId: "high" });
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("high");
});

test("a running agent's model and thinking option changes reach the session unchecked", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-selection-unchecked-"));
  const received: Array<[string, string | null]> = [];
  class RecordingSession extends TestAgentSession {
    async setModel(modelId: string | null): Promise<void> {
      received.push(["model", modelId]);
    }
    async setThinkingOption(thinkingOptionId: string | null): Promise<null> {
      received.push(["thinking", thinkingOptionId]);
      return null;
    }
  }
  class RecordingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RecordingSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new RecordingClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent(
    { provider: "codex", cwd: workdir, model: "gpt-5.4" },
    undefined,
    { workspaceId: undefined },
  );

  await manager.applyAgentConfig(snapshot.id, { modelId: "not-in-any-catalog" });
  await manager.applyAgentConfig(snapshot.id, { thinkingOptionId: "not-a-level" });

  expect(received).toEqual([
    ["model", "not-in-any-catalog"],
    ["thinking", "not-a-level"],
  ]);
  expect(manager.getAgent(snapshot.id)?.config.model).toBe("not-in-any-catalog");
});

test.each([
  { requested: "unavailable", effective: "source" },
  { requested: "alias", effective: "canonical" },
  { requested: null, effective: null },
])(
  "setAgentModel stores effective selections and preserves resets for $requested",
  async ({ requested, effective }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-effective-model-"));
    class SelectingSession extends TestAgentSession {
      private model: string | null = "source";

      async setModel(model: string | null) {
        if (model && model !== "unavailable") this.model = model === "alias" ? "canonical" : model;
        return { model: this.model };
      }

      override async getRuntimeInfo() {
        return { ...(await super.getRuntimeInfo()), model: this.model };
      }
    }
    class SelectingClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new SelectingSession(config);
      }
    }
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new SelectingClient() },
      registry: storage,
      logger,
    });
    try {
      const snapshot = await manager.createAgent(
        { provider: "codex", cwd: workdir, model: "source" },
        undefined,
        { workspaceId: undefined },
      );
      await manager.applyAgentConfig(snapshot.id, { modelId: requested });
      await manager.flush();

      expect(manager.getAgent(snapshot.id)?.config.model).toBe(effective ?? undefined);
      expect(manager.getAgent(snapshot.id)?.runtimeInfo?.model).toBe(effective);
      const persisted = await storage.get(snapshot.id);
      expect(persisted?.config?.model).toBe(effective ?? undefined);
      expect(persisted?.runtimeInfo?.model).toBe(effective);

      await manager.applyAgentConfig(snapshot.id, { modelId: "target" });
      expect(manager.getAgent(snapshot.id)?.config.model).toBe("target");
      expect(manager.getAgent(snapshot.id)?.runtimeInfo?.model).toBe("target");
    } finally {
      for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("setAgentThinkingOption adopts the session's effective clamped level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-clamp-"));
  class ClampingSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo() {
      return {
        ...(await super.getRuntimeInfo()),
        thinkingOptionId: "high",
      };
    }
  }
  class ClampingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ClampingSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new ClampingClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.applyAgentConfig(snapshot.id, { thinkingOptionId: "medium" });
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.runtimeInfo?.thinkingOptionId).toBe("high");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("high");
});

test("setAgentThinkingOption surfaces a failed state read and keeps the previous level", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-thinking-read-failure-"));
  class UnreadableStateSession extends TestAgentSession {
    async setThinkingOption(): Promise<void> {}

    override async getRuntimeInfo(): Promise<never> {
      throw new Error("state unavailable");
    }
  }
  class UnreadableStateClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnreadableStateSession(config);
    }
  }

  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new UnreadableStateClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(
    manager.applyAgentConfig(snapshot.id, { thinkingOptionId: "medium" }),
  ).rejects.toThrow("state unavailable");
  await manager.flush();

  expect(manager.getAgent(snapshot.id)?.config.thinkingOptionId).toBe("low");
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.thinkingOptionId).toBe("low");
});

test("session config drift events update state through the stream channel", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-session-config-events-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;
  class ConfigEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ConfigEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
      model: "gpt-5.2-codex",
      thinkingOptionId: "low",
    },
    undefined,
    { workspaceId: undefined },
  );
  const streams: AgentStreamEvent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") {
        streams.push(event.event);
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  capturedSession?.pushEvent({
    type: "mode_changed",
    provider: "codex",
    currentModeId: "build",
    availableModes: [
      { id: "plan", label: "Plan" },
      { id: "build", label: "Build" },
    ],
  });
  capturedSession?.pushEvent({
    type: "model_changed",
    provider: "codex",
    runtimeInfo: {
      provider: "codex",
      sessionId: capturedSession.id,
      model: "gpt-5.4",
      modeId: "build",
      thinkingOptionId: "low",
    },
  });
  capturedSession?.pushEvent({
    type: "thinking_option_changed",
    provider: "codex",
    thinkingOptionId: "high",
  });
  await manager.flush();

  const agent = manager.getAgent(snapshot.id);
  expect(agent?.currentModeId).toBe("build");
  expect(agent?.config.modeId).toBe("build");
  expect(agent?.config.thinkingOptionId).toBe("high");
  expect(agent?.availableModes).toEqual([
    { id: "plan", label: "Plan" },
    { id: "build", label: "Build" },
  ]);
  expect(agent?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    modeId: "build",
    thinkingOptionId: "high",
  });
  expect(streams.map((event) => event.type)).toEqual([]);

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("build");
  expect(persisted?.config?.modeId).toBe("build");
});

test("provider-side model switch survives reload and is stored on disk", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-model-switch-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;
  class ModelSwitchClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }
  const client = new ModelSwitchClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    { provider: "codex", cwd: workdir, model: "gpt-5.2-codex" },
    undefined,
    { workspaceId: undefined },
  );
  capturedSession!.pushEvent({
    type: "model_changed",
    provider: "codex",
    runtimeInfo: { provider: "codex", sessionId: capturedSession!.id, model: "gpt-5.4" },
  });
  await manager.flush();

  await manager.reloadAgentSession(snapshot.id);
  expect(client.resumeOverrides.at(-1)?.model).toBe("gpt-5.4");
  const reopenedStorage = new AgentStorage(join(workdir, "agents"), logger);
  expect((await reopenedStorage.get(snapshot.id))?.config?.model).toBe("gpt-5.4");
  rmSync(workdir, { recursive: true, force: true });
});

test.each(["metadata", "labels"] as const)(
  "a rejected %s patch stays out of live reads, queued writes and close snapshots",
  async (field) => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-rejected-patch-"));
    const database = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema],
      logger,
    });
    onTestFinished(() => database.close());
    let observeWrite: (() => void) | undefined;
    const storage = new AgentStorage(join(cwd, "agents"), logger, {
      database: interceptDatabase(database, { beforeWrite: () => observeWrite?.() }),
    });
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      logger,
    });
    const { id } = await manager.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId: undefined,
      metadata: { probe: "base" },
      labels: { probe: "base" },
    });
    await storage.flush();
    const before = manager.getAgent(id)!;
    const other = field === "metadata" ? "labels" : "metadata";
    const changes: unknown[] = [];
    const unsubscribe = storage.onRecordChange(({ next }) => {
      changes.push([next?.[field].probe, manager.getAgent(id)?.[field].probe]);
    });
    try {
      const condition =
        field === "metadata"
          ? "json_type(NEW.record_json, '$.metadata.probe') IS NULL"
          : "json_extract(NEW.record_json, '$.labels.probe') = 'rejected'";
      database.write((sql) =>
        sql.exec(`CREATE TRIGGER reject_patch BEFORE UPDATE ON agents
          WHEN NEW.id = '${id}' AND ${condition}
          BEGIN SELECT RAISE(ABORT, 'patch rejected'); END`),
      );
      const patch = () =>
        field === "metadata"
          ? manager.setMetadata(id, { probe: null })
          : manager.setLabels(id, { probe: "rejected" });
      let liveAtWrite: [unknown, Date] | undefined;
      observeWrite = () => {
        const live = manager.getAgent(id)!;
        liveAtWrite = [live[field].probe, live.updatedAt];
      };
      await expect(patch()).rejects.toThrow("patch rejected");
      observeWrite = undefined;
      expect(liveAtWrite).toEqual(["base", before.updatedAt]);
      expect(manager.getAgent(id)?.[field].probe).toBe("base");
      expect(manager.getAgent(id)?.updatedAt).toEqual(before.updatedAt);
      expect(changes).toEqual([]);

      const rejected = patch();
      const queued =
        field === "metadata"
          ? manager.setLabels(id, { other: "accepted" })
          : manager.setMetadata(id, { other: "accepted" });
      await Promise.all([expect(rejected).rejects.toThrow("patch rejected"), queued]);
      expect(changes).toEqual([["base", "base"]]);
      expect((await storage.get(id))?.[field].probe).toBe("base");
      expect(manager.getAgent(id)?.[other].other).toBe("accepted");
      await manager.closeAgent(id);
      const stored = await storage.get(id);
      expect(stored?.[field].probe).toBe("base");
      expect(stored?.[other].other).toBe("accepted");
    } finally {
      unsubscribe();
      await manager.flushForShutdown();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("a failed delete fences stale writes during close and then accepts fresh edits", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-delete-close-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const { id } = await manager.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId: undefined,
    });
    const stale = (await storage.get(id))!;
    await manager.updateAgentMetadata(id, { title: "Saved", labels: { saved: "yes" } });
    await manager.flush();
    const before = await storage.get(id);
    expect(before).toMatchObject({ title: "Saved", labels: { saved: "yes" } });
    storage.testDatabase.write((sql) =>
      sql.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON agents
        BEGIN SELECT RAISE(ABORT, 'record delete failed'); END`),
    );

    const deleting = manager.deleteAgent(id);
    await client.waitForCloseToStart();
    await storage.upsert(stale);
    expect(await storage.get(id)).toBe(before);
    client.finishClosing();
    await expect(deleting).rejects.toThrow("record delete failed");
    const readStored = () => new AgentStorage(join(cwd, "agents"), logger).get(id);
    expect(await readStored()).toEqual(before);
    await manager.updateAgentMetadata(id, { title: "Fresh", labels: { retry: "yes" } });
    expect(await readStored()).toMatchObject({
      title: "Fresh",
      labels: { saved: "yes", retry: "yes" },
    });
  } finally {
    client.finishClosing();
    await manager.flushForShutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("overlapping deletes publish one removal and serialize queued edits and opens", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-delete-overlap-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const client = new HeldReloadCloseClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger,
  });
  const removed: string[] = [];
  const unsubscribe = manager.subscribe((event) => {
    if (event.type === "agent_removed") removed.push(event.agentId);
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId: undefined,
    });
    const first = manager.deleteAgent(agent.id);
    await client.waitForCloseToStart();
    const second = manager.deleteAgent(agent.id);
    const edit = manager.updateAgentMetadata(agent.id, { title: "late" });
    const reopen = manager.loadAgentFromRecord(agent.id);
    client.finishClosing();
    await Promise.all([
      first,
      second,
      expect(edit).rejects.toThrow("Agent not found"),
      expect(reopen).rejects.toThrow("Agent not found"),
    ]);
    expect(removed).toEqual([agent.id]);
    expect(manager.getAgent(agent.id)).toBeNull();
    await storage.applySnapshot(agent);
    expect(await storage.get(agent.id)).toBeNull();
  } finally {
    client.finishClosing();
    unsubscribe();
    await manager.flushForShutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a canceled deletion allows retry without publishing the rejected patch", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-delete-retry-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const { id } = await manager.createAgent({ provider: "codex", cwd }, undefined, {
      workspaceId: undefined,
    });
    await storage.flush();
    const before = await storage.get(id);
    storage.beginDelete(id);
    await storage.applySnapshot(manager.getAgent(id)!, { title: "Ignored during deletion" });
    expect(await storage.get(id)).toEqual(before);
    await expect(manager.setTitle(id, "Rejected")).rejects.toThrow("being deleted");
    expect(manager.getAgent(id)?.updatedAt.toISOString()).toBe(before!.updatedAt);
    await expect(manager.setLabels(id, { stale: "rejected" })).rejects.toThrow("being deleted");
    storage.abandonDelete(id);
    await manager.setTitle(id, "Retried");
    expect((await storage.get(id))?.title).toBe("Retried");
    await manager.setLabels(id, { fresh: "accepted" });
    expect(manager.getAgent(id)?.labels).toEqual({ fresh: "accepted" });
    expect((await storage.get(id))?.labels).toEqual({ fresh: "accepted" });
  } finally {
    await manager.flushForShutdown();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.each(["no registry", "internal agent"] as const)(
  "live patches advance updatedAt without a stored snapshot (%s)",
  async (scenario) => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-live-patch-"));
    const internal = scenario === "internal agent";
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: internal ? new AgentStorage(join(cwd, "agents"), logger) : undefined,
      logger,
    });
    try {
      const { id, updatedAt } = await manager.createAgent(
        { provider: "codex", cwd, internal },
        undefined,
        { workspaceId: undefined },
      );
      await manager.setMetadata(id, { probe: "live" });
      const patched = manager.getAgent(id)!;
      expect(patched.metadata.probe).toBe("live");
      expect(patched.updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
      await manager.setLabels(id, { surface: "mobile" });
      const labeled = manager.getAgent(id)!;
      expect(labeled.labels.surface).toBe("mobile");
      expect(labeled.updatedAt.getTime()).toBeGreaterThan(patched.updatedAt.getTime());
      await manager.setTitle(id, "Renamed");
      const renamed = manager.getAgent(id)!;
      expect(renamed.updatedAt.getTime()).toBeGreaterThan(labeled.updatedAt.getTime());
    } finally {
      await manager.flushForShutdown();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("setLabels merges and persists labels", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-set-labels-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Label test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.setLabels(snapshot.id, { surface: "mobile" });
  await manager.setLabels(snapshot.id, { phase: "1a" });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.labels).toEqual({
    surface: "mobile",
    phase: "1a",
  });
});

test("reopening a closed agent keeps metadata saved while the loader was reading its record", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-metadata-reopen-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Metadata reopen" },
    undefined,
    { workspaceId: undefined, metadata: { first: 1 } },
  );
  const agentId = created.id;
  await manager.closeAgent(agentId);

  // The loader reads the record, then a setMetadata is queued before its resume runs.
  const readByLoader = await storage.get(agentId);
  const saved = manager.setMetadata(agentId, { second: 2 });
  const reopened = manager.resumeAgentFromPersistence(
    { provider: "codex", sessionId: "session-metadata", metadata: { cwd: workdir } },
    { cwd: workdir },
    agentId,
    { metadata: readByLoader?.metadata },
  );

  expect(await saved).toEqual({ first: 1, second: 2 });
  expect((await reopened).metadata).toEqual({ first: 1, second: 2 });
  expect((await storage.get(agentId))?.metadata).toEqual({ first: 1, second: 2 });
});

test("detachAgent removes relationship lifecycle labels from a live agent and emits state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        team: "infra",
      },
      workspaceId: undefined,
    },
  );
  const emittedLabels: Array<Record<string, string>> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        emittedLabels.push(event.agent.labels);
      }
    },
    { agentId: child.id, replayState: false },
  );

  const result = await manager.detachAgent(child.id);
  await manager.flush();
  unsubscribe();

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(true);
  expect(result.record.labels).toEqual({ team: "infra" });
  expect(manager.getAgent(child.id)?.labels).toEqual({ team: "infra" });
  expect((await storage.get(child.id))?.labels).toEqual({ team: "infra" });
  expect(emittedLabels).toContainEqual({ team: "infra" });
});

test("detachAgent removes relationship lifecycle labels from a stored-only agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-stored-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored child",
    },
    undefined,
    {
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "true",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
        role: "reviewer",
      },
      workspaceId: undefined,
    },
  );
  await manager.closeAgent(child.id);

  const result = await manager.detachAgent(child.id);

  expect(result.previousParentAgentId).toBe(parent.id);
  expect(result.live).toBe(false);
  expect(result.record.labels).toEqual({ role: "reviewer" });
  expect((await storage.get(child.id))?.labels).toEqual({ role: "reviewer" });
});

test("archiveAgent does not cascade to a detached former child", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-detach-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );

  await manager.detachAgent(child.id);
  await manager.archiveAgent(parent.id);

  expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
  expect((await storage.get(child.id))?.archivedAt).toBeFalsy();
});

test("runAgent persists finished attention and idle status without an external snapshot subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-finished-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Finished attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.runAgent(snapshot.id, "say hello");
  await manager.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastStatus).toBe("idle");
  expect(persisted?.requiresAttention).toBe(true);
  expect(persisted?.attentionReason).toBe("finished");
  expect(persisted?.attentionTimestamp).toEqual(expect.any(String));
});

test("archiveSnapshot clears persisted attention and normalizes running status", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive attention test",
    },
    undefined,
    { workspaceId: undefined },
  );

  const live = manager.getAgent(snapshot.id);
  expect(live).not.toBeNull();
  live!.lifecycle = "running";
  live!.attention = {
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: new Date("2025-01-02T00:00:00.000Z"),
  };

  const archivedAt = "2025-01-03T00:00:00.000Z";
  const archivedRecord = await manager.archiveSnapshot(snapshot.id, archivedAt);

  expect(archivedRecord.archivedAt).toBe(archivedAt);
  expect(archivedRecord.lastStatus).toBe("closed");
  expect(archivedRecord.requiresAttention).toBe(false);
  expect(archivedRecord.attentionReason).toBeNull();
  expect(archivedRecord.attentionTimestamp).toBeNull();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.archivedAt).toBe(archivedAt);
  expect(persisted?.lastStatus).toBe("closed");
  expect(persisted?.requiresAttention).toBe(false);
  expect(persisted?.attentionReason).toBeNull();
  expect(persisted?.attentionTimestamp).toBeNull();
});

test("archiveSnapshot dispatches archived state for stored-only agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-dispatch-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored archive dispatch",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);

  const storedUpdates: StoredAgentRecord[] = [];
  const syntheticStates: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "stored_agent_updated" && event.record.id === created.id) {
        storedUpdates.push(event.record);
      }
      if (event.type === "agent_state" && event.agent.id === created.id) {
        syntheticStates.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  await manager.archiveSnapshot(created.id, new Date().toISOString());

  expect(syntheticStates).toHaveLength(0);
  expect(storedUpdates.length).toBeGreaterThanOrEqual(1);
  const last = storedUpdates[storedUpdates.length - 1];
  expect(last.id).toBe(created.id);
  expect(last.archivedAt).toEqual(expect.any(String));
  expect(last.lastStatus).toBe("closed");
});

test("archiveSnapshot moves a stored-only agent's updatedAt to its archive time, as a live archive does", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-updated-at-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Stored archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);
  const before = await storage.get(created.id);
  expect(before?.updatedAt).toEqual(expect.any(String));

  // Later than anything the agent did: lists sorted by updated_at put it first, as they do
  // for an agent archived while loaded.
  const archivedAt = new Date(Date.parse(before!.updatedAt) + 60_000).toISOString();
  const archived = await manager.archiveSnapshot(created.id, archivedAt);

  expect(archived.updatedAt).toBe(archivedAt);
  expect((await storage.get(created.id))?.updatedAt).toBe(archivedAt);
});

test("archiveSnapshot restoring an earlier archive time keeps updatedAt at the unarchive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-restore-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Restore archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(created.id);
  const originalArchivedAt = (await manager.archiveSnapshot(created.id, new Date().toISOString()))
    .archivedAt!;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await manager.unarchiveSnapshot(created.id);
  const unarchivedAt = (await storage.get(created.id))!.updatedAt;

  const events: StoredAgentRecord[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "stored_agent_updated" && event.record.id === created.id) {
        events.push(event.record);
      }
    },
    { agentId: created.id, replayState: false },
  );

  // A send that could not load the agent puts its original archive back.
  await manager.archiveSnapshot(created.id, originalArchivedAt);

  // Clients keep the newer of two updates, so an older updatedAt would leave them showing it active.
  const stored = await storage.get(created.id);
  expect(stored?.archivedAt).toBe(originalArchivedAt);
  expect(stored?.updatedAt).toBe(unarchivedAt);
  expect(events.at(-1)?.updatedAt).toBe(unarchivedAt);
});

test("archiveSnapshot restoring an earlier archive time on a loaded agent keeps updatedAt at the unarchive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-snapshot-restore-loaded-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Restore loaded archive updatedAt" },
    undefined,
    { workspaceId: undefined },
  );
  const { archivedAt: originalArchivedAt } = await manager.archiveAgent(created.id);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await manager.unarchiveSnapshot(created.id);
  const unarchivedAt = Date.parse((await storage.get(created.id))!.updatedAt);
  // The send resumed the agent before a later loading step failed, so it is still loaded.
  await ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger });
  expect(manager.getAgent(created.id)).not.toBeNull();

  const events: ManagedAgent[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === created.id) {
        events.push(event.agent);
      }
    },
    { agentId: created.id, replayState: false },
  );

  await manager.archiveSnapshot(created.id, originalArchivedAt);

  const stored = await storage.get(created.id);
  expect(stored?.archivedAt).toBe(originalArchivedAt);
  expect(Date.parse(stored!.updatedAt)).toBeGreaterThanOrEqual(unarchivedAt);
  expect(events.at(-1)?.updatedAt.getTime()).toBeGreaterThanOrEqual(unarchivedAt);
});

test("a turn ends even when the timeline fails to record how it ended", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-terminal-record-failure-"));
  class FailingTurnClient extends TestAgentClient {
    readonly session = new TestAgentSession({ provider: "codex", cwd: workdir });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }
  const client = new FailingTurnClient();
  const backend = new DeferredTimelineBackend();
  const manager = new AgentManager({
    clients: { codex: client },
    timeline: new AgentTimeline(backend),
    logger,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const running = waitForAgentLifecycle(manager, agent.id, "running");
  client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
  await running;
  const failed = waitForAgentLifecycle(manager, agent.id, "error");
  // The turn's error message is the write that fails.
  backend.failNextAppend = true;
  client.session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "failed-turn",
    error: "Selected model is at capacity.",
  });
  await failed;
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("error");
  // The failed turn no longer holds the agent: its next turn runs and records.
  const runningAgain = waitForAgentLifecycle(manager, agent.id, "running");
  client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "next-turn" });
  await runningAgain;
});

test("a run's caller hears how its turn ended even when the timeline fails to record it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-run-record-failure-"));
  const turnId = "failing-run";
  class HeldTurnSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      setTimeout(() => this.pushEvent({ type: "turn_started", provider: "codex", turnId }), 0);
      return { turnId };
    }
  }
  const session = new HeldTurnSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const backend = new DeferredTimelineBackend();
  const manager = new AgentManager({
    clients: { codex: client },
    timeline: new AgentTimeline(backend),
    logger,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const running = waitForAgentLifecycle(manager, agent.id, "running");
  const run = manager.runAgent(agent.id, "hello");
  await running;
  await manager.flush();
  // The turn's error message is the write that fails.
  const failed = waitForAgentLifecycle(manager, agent.id, "error");
  backend.failNextAppend = true;
  session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId,
    error: "Selected model is at capacity.",
  });
  await expect(run).rejects.toThrow("Selected model is at capacity.");
  await failed;
});

test("a turn the provider started ends even when the timeline fails to record its metrics", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-metrics-record-failure-"));
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const backend = new DeferredTimelineBackend();
  const manager = new AgentManager({
    clients: { codex: client },
    timeline: new AgentTimeline(backend),
    logger,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent(
    { provider: "codex", cwd: workdir, model: "gpt-5.2-codex" },
    undefined,
    { workspaceId: undefined },
  );
  const running = waitForAgentLifecycle(manager, agent.id, "running");
  session.pushEvent({ type: "turn_started", provider: "codex", turnId: "provider-turn" });
  await running;
  const idle = waitForAgentLifecycle(manager, agent.id, "idle");
  backend.failNextStampTurnMetrics = true;
  session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "provider-turn" });
  await idle;
  expect(backend.failNextStampTurnMetrics).toBe(false);
});

test("an internal agent's history stays out of the daemon database", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-internal-timeline-"));
  const database = openTestTimelineDatabase();
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    timeline: createStoredAgentTimeline(database),
    logger,
  });
  onTestFinished(async () => {
    await manager.closeAgent(internal.id);
    await manager.closeAgent(visible.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const internal = await manager.createAgent(
    { provider: "codex", cwd: workdir, internal: true },
    undefined,
    { workspaceId: undefined },
  );
  const visible = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const reply: AgentTimelineItem = { type: "assistant_message", text: "a commit message" };
  await manager.appendTimelineItem(internal.id, reply);
  await manager.appendTimelineItem(visible.id, reply);
  await manager.flush();

  expect(await readAllAgentTimelineItems(manager, internal.id)).toEqual([reply]);
  const storedAgents = database.read((sql) =>
    sql
      .all<{ agent_id: string }>("SELECT agent_id FROM timeline_scopes")
      .map((row) => row.agent_id),
  );
  expect(storedAgents).toEqual([visible.id]);
});

test("reopening an agent the provider never gave a session keeps its saved history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reopen-without-session-"));
  const storagePath = join(workdir, "agents");
  const database = openTestTimelineDatabase();
  function startDaemon(): { manager: AgentManager; storage: AgentStorage } {
    const storage = new AgentStorage(storagePath, logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      timeline: createStoredAgentTimeline(database),
      logger,
    });
    return { manager, storage };
  }
  const first = startDaemon();
  const agent = await first.manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const reply: AgentTimelineItem = { type: "assistant_message", text: "kept across restarts" };
  await first.manager.appendTimelineItem(agent.id, reply);
  await first.manager.closeAgent(agent.id);
  await first.manager.flush();
  const record = await first.storage.get(agent.id);
  if (!record) throw new Error("Created agent was not persisted");
  await first.storage.upsert({ ...record, persistence: null });

  const second = startDaemon();
  onTestFinished(async () => {
    await second.manager.closeAgent(agent.id);
    await second.manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  await ensureAgentLoaded(agent.id, {
    agentManager: second.manager,
    agentStorage: second.storage,
    logger,
  });

  expect(await readAllAgentTimelineItems(second.manager, agent.id)).toEqual([reply]);
});

test("markAgentUnread restores error attention on a read errored agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mark-unread-error-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ErrorClient extends TestAgentClient {
    readonly session = new TestAgentSession({ provider: "codex", cwd: workdir });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }
  const client = new ErrorClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const running = waitForAgentLifecycle(manager, agent.id, "running");
  client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
  await running;
  const failed = waitForAgentLifecycle(manager, agent.id, "error");
  client.session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "failed-turn",
    error: "Selected model is at capacity.",
  });
  await failed;
  await manager.clearAgentAttention(agent.id);

  await manager.markAgentUnread(agent.id);

  expect(manager.getAgent(agent.id)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(await storage.get(agent.id)).toMatchObject({
    lastStatus: "error",
    requiresAttention: true,
    attentionReason: "error",
  });
});

test("markAgentUnread dispatches stored attention to every subscriber", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-mark-unread-dispatch-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const created = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Stored unread dispatch" },
    undefined,
    { workspaceId: "workspace-1" },
  );
  await manager.closeAgent(created.id);

  const firstClientEvents: StoredAgentRecord[] = [];
  const secondClientEvents: StoredAgentRecord[] = [];
  for (const events of [firstClientEvents, secondClientEvents]) {
    manager.subscribe(
      (event) => {
        if (event.type === "stored_agent_updated" && event.record.id === created.id) {
          events.push(event.record);
        }
      },
      { replayState: false },
    );
  }

  await manager.markAgentUnread(created.id);

  for (const events of [firstClientEvents, secondClientEvents]) {
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: created.id,
      lastStatus: "closed",
      workspaceId: "workspace-1",
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: expect.any(String),
    });
  }
  expect(await storage.get(created.id)).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: expect.any(String),
  });
});

test("reloadAgentSession cancels active run and resumes existing session once thread_started is observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-reload-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DelayedPersistenceSession extends TestAgentSession {
    private persistenceReady = false;
    private delayedInterrupted = false;
    private releaseGate: (() => void) | null = null;
    private readonly gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
    private activeTurnId: string | null = null;

    constructor(
      config: AgentSessionConfig,
      private readonly stableSessionId: string,
      initiallyReady = false,
    ) {
      super(config);
      this.persistenceReady = initiallyReady;
    }

    override async startTurn(): Promise<{ turnId: string }> {
      this.delayedInterrupted = false;
      const turnId = `delayed-turn-${Date.now()}`;
      this.activeTurnId = turnId;
      // Push turn_started, then thread_started, then wait on gate
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.persistenceReady = true;
        this.pushEvent({
          type: "thread_started",
          provider: this.provider,
          sessionId: this.stableSessionId,
        });
        await this.gate;
        if (this.delayedInterrupted) {
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "Interrupted",
            turnId,
          });
        } else {
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.persistenceReady ? this.stableSessionId : null,
        model: null,
        modeId: null,
      };
    }

    describePersistence() {
      if (!this.persistenceReady) {
        return null;
      }
      return {
        provider: this.provider,
        sessionId: this.stableSessionId,
      };
    }

    override async interrupt(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }

    async close(): Promise<void> {
      this.delayedInterrupted = true;
      this.releaseGate?.();
    }
  }

  class DelayedPersistenceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    createSessionCalls = 0;
    resumeSessionCalls = 0;
    private nextSessionNumber = 1;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const sessionId = `delayed-session-${this.nextSessionNumber++}`;
      this.createSessionCalls += 1;
      return new DelayedPersistenceSession(config, sessionId);
    }

    async resumeSession(
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeSessionCalls += 1;
      const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
      const merged: AgentSessionConfig = {
        ...metadata,
        ...overrides,
        provider: "codex",
        cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
      };
      return new DelayedPersistenceSession(merged, handle.sessionId, true);
    }
  }

  const client = new DelayedPersistenceClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000114",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );
  expect(snapshot.persistence).toBeNull();

  const stream = manager.streamAgent(snapshot.id, "hello");
  const first = await stream.next();
  expect(first.done).toBe(false);
  expect(first.value?.type).toBe("turn_started");

  // Wait for the thread_started event to propagate through subscribe
  // (it's a session-level event, not forwarded to the foreground stream)
  await vi.waitFor(() => {
    const active = manager.getAgent(snapshot.id);
    expect(active?.persistence?.sessionId).toBe("delayed-session-1");
  });

  const active = manager.getAgent(snapshot.id);
  expect(active?.lifecycle).toBe("running");

  const reloaded = await manager.reloadAgentSession(snapshot.id, {
    systemPrompt: "voice mode on",
  });

  expect(client.createSessionCalls).toBe(1);
  expect(client.resumeSessionCalls).toBe(1);
  expect(reloaded.persistence?.sessionId).toBe("delayed-session-1");

  // Drain stream after cancellation to ensure clean shutdown.
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }
});

test("fetchTimeline returns a bounded reset window when cursor epoch is stale", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-stale-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000118",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "one",
    text: "one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "two",
    text: "two",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "three",
    text: "three",
  });

  const baseline = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 2,
  });
  expect(baseline.rows).toHaveLength(2);

  const result = await manager.fetchTimeline(snapshot.id, {
    direction: "after",
    cursor: {
      epoch: "stale-epoch",
      seq: baseline.rows[baseline.rows.length - 1].seq,
    },
    limit: 1,
  });

  expect(result.reset).toBe(true);
  expect(result.staleCursor).toBe(true);
  expect(result.gap).toBe(false);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[result.rows.length - 1]?.seq).toBe(3);
  expect(result.hasOlder).toBe(true);

  const older = await manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: result.epoch,
      seq: result.rows[0]?.seq ?? 0,
    },
    limit: 1,
  });

  expect(older.reset).toBe(false);
  expect(older.rows).toHaveLength(1);
  expect(older.rows[0]?.seq).toBe(2);
  expect(older.hasOlder).toBe(true);
});

test("walkTimelineBack falls back to the in-memory timeline when no durable store is configured", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-rows-fallback-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000140",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row one",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "row two",
  });

  await expect(readAllAgentTimelineRows(manager, snapshot.id)).resolves.toEqual([
    {
      seq: 2,
      seqStart: 1,
      seqEnd: 2,
      sourceSeqRanges: [{ startSeq: 1, endSeq: 2 }],
      collapsed: ["assistant_merge"],
      timestamp: expect.any(String),
      provider: "codex",
      item: { type: "assistant_message", text: "row onerow two" },
    },
  ]);
});

test("getAgent does not expose committed history internals once manager owns the seam", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-boundary-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000138",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "user_message",
    text: "hello boundary",
    messageId: "msg-boundary-1",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    text: "history stays behind manager",
  });

  const live = manager.getAgent(snapshot.id) as Record<string, unknown>;
  expect(live).not.toBeNull();
  expect("timeline" in live).toBe(false);
  expect("timelineRows" in live).toBe(false);
  expect("timelineNextSeq" in live).toBe(false);

  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual([
    {
      type: "user_message",
      text: "hello boundary",
      messageId: "msg-boundary-1",
    },
    {
      type: "assistant_message",
      text: "history stays behind manager",
    },
  ]);

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows.map((row) => row.seq)).toEqual([1, 2]);
});

test("streams coalesced assistant chunks and retains the projected message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provisional-timeline-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new StreamingAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const streamEvents: Array<{
    seq?: number;
    epoch?: string;
    eventType?: string;
    itemType?: string;
    text?: string;
  }> = [];
  manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream") {
        return;
      }
      streamEvents.push({
        seq: event.seq,
        epoch: event.epoch,
        eventType: event.event.type,
        itemType: event.event.type === "timeline" ? event.event.item.type : undefined,
        text:
          event.event.type === "timeline" && event.event.item.type === "assistant_message"
            ? event.event.item.text
            : undefined,
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  // The coalescer flushes the first chunk on the leading edge, so "final " ships
  // as its own event and "reply" follows on the trailing window. History retains
  // their complete projected assistant message.
  const assistantTimelineEvents = streamEvents.filter(
    (event) => event.itemType === "assistant_message",
  );
  expect(assistantTimelineEvents).toHaveLength(2);
  expect(assistantTimelineEvents[0]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "final ",
    seq: 1,
    epoch: expect.any(String),
  });
  expect(assistantTimelineEvents[1]).toMatchObject({
    eventType: "timeline",
    itemType: "assistant_message",
    text: "reply",
    seq: 2,
    epoch: expect.any(String),
  });

  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "final reply",
    },
  ]);
  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(1);
  expect(fetched.rows[0]).toMatchObject({ seqStart: 1, seqEnd: 2 });
  expect(assistantTimelineEvents[0]?.epoch).toBe(fetched.epoch);
  expect(projectTimelineRows({ rows: fetched.rows, mode: "projected" }).map((e) => e.item)).toEqual(
    [
      {
        type: "assistant_message",
        text: "final reply",
      },
    ],
  );
});

test("fetchTimeline supports older-history pagination with before seq", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-before-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000119",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fourth",
    text: "fourth",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "fifth",
    text: "fifth",
  });

  const result = await manager.fetchTimeline(snapshot.id, {
    direction: "before",
    cursor: {
      epoch: (await manager.fetchTimeline(snapshot.id)).epoch,
      seq: 5,
    },
    limit: 2,
  });

  expect(result.rows).toHaveLength(2);
  expect(result.rows[0]?.seq).toBe(3);
  expect(result.rows[1]?.seq).toBe(4);
  expect(result.hasOlder).toBe(true);
  expect(result.hasNewer).toBe(true);
});

test("does not trim committed history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-timeline-unbounded-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "first",
    text: "first",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "second",
    text: "second",
  });
  await manager.appendTimelineItem(snapshot.id, {
    type: "assistant_message",
    messageId: "third",
    text: "third",
  });

  const fetched = await manager.fetchTimeline(snapshot.id, {
    direction: "tail",
    limit: 0,
  });
  expect(fetched.rows).toHaveLength(3);
  expect(fetched.window.minSeq).toBe(1);
  expect(fetched.window.maxSeq).toBe(3);
});

test("history import preserves assistant chunk, reasoning, and tool timeline history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-canonical-assistant-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ChunkedAssistantHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk one " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "chunk two" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: {
          type: "tool_call",
          callId: "call-history-1",
          name: "shell",
          status: "completed",
          detail: {
            type: "shell",
            command: "echo hi",
            output: "hi\n",
            exitCode: 0,
          },
          error: null,
        },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "final answer" },
      };
    }
  }

  class ChunkedAssistantHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ChunkedAssistantHistorySession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ChunkedAssistantHistorySession({
        provider: "codex",
        cwd: config?.cwd ?? tmpdir(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000121",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);

  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual([
    { type: "assistant_message", text: "chunk one chunk two" },
    { type: "reasoning", text: "internal" },
    {
      type: "tool_call",
      callId: "call-history-1",
      name: "shell",
      status: "completed",
      detail: {
        type: "shell",
        command: "echo hi",
        output: "hi\n",
        exitCode: 0,
      },
      error: null,
    },
    { type: "assistant_message", text: "final answer" },
  ]);
});

test("history import preserves reasoning between assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-reasoning-interleave-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class ReasoningInterleavedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "before reasoning " },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "reasoning", text: "internal step" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "after reasoning" },
      };
    }
  }

  class ReasoningInterleavedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReasoningInterleavedHistorySession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new ReasoningInterleavedHistorySession({
        provider: "codex",
        cwd: config?.cwd ?? tmpdir(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReasoningInterleavedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000122",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);

  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual([
    {
      type: "assistant_message",
      text: "before reasoning ",
    },
    { type: "reasoning", text: "internal step" },
    { type: "assistant_message", text: "after reasoning" },
  ]);
});

test("createAgent fails when generated agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "not-a-uuid",
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent fails when explicit agent ID is not a UUID", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  await expect(
    manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      "not-a-uuid",
      { workspaceId: undefined },
    ),
  ).rejects.toThrow("createAgent: agentId must be a UUID");
});

test("createAgent persists provided title before returning", async () => {
  const agentId = "00000000-0000-4000-8000-000000000102";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => agentId,
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Fix Login Bug",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.id).toBe(agentId);
  expect(snapshot.lifecycle).toBe("idle");

  const persisted = await storage.get(agentId);
  expect(persisted?.title).toBe("Fix Login Bug");
  expect(persisted?.id).toBe(agentId);
});

test("createAgent populates runtimeInfo after session creation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000103",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      model: "gpt-5.2-codex",
      modeId: "full-access",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo).toBeDefined();
  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.2-codex");
  expect(snapshot.runtimeInfo?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("runAgent refreshes runtimeInfo after completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000104",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.runtimeInfo?.model).toBe("gpt-5.4");

  await manager.runAgent(snapshot.id, "hello");

  const refreshed = manager.getAgent(snapshot.id);
  expect(refreshed?.runtimeInfo?.model).toBe("gpt-5.2-codex");
});

test("waitForAgentEvent does not resolve idle until foreground turn is finalized", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-wait-coherence-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseTurnCompleted = deferred<void>();

  class SlowTerminalSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseTurnCompleted.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class SlowTerminalClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new SlowTerminalSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new SlowTerminalClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  const consumePromise = (async () => {
    for await (const _event of stream) {
      // Drain events so manager lifecycle progresses naturally.
    }
  })();

  // Wait for the turn to start
  await new Promise<void>((resolve) => setTimeout(resolve, 20));

  const waitPromise = manager.waitForAgentEvent(snapshot.id);

  // Should still be pending because turn_completed hasn't arrived
  const earlyResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(earlyResolution).toBe("pending");

  // Release the turn_completed event
  releaseTurnCompleted.resolve();
  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await consumePromise;
});

test("waitForAgentRunStart resolves while a foreground run is still only pending", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-fast-start-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000124",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const run = manager.streamAgent(snapshot.id, "fast");
  const drainRun = (async () => {
    for await (const _event of run) {
      // Drain the fast foreground turn.
    }
  })();

  await expect(manager.waitForAgentRunStart(snapshot.id)).resolves.toBeUndefined();

  await drainRun;
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("waitForAgentRunStart ignores a prior turn error while the next run starts", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-error-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const retryStartEntered = deferred<void>();
  const releaseRetryStart = deferred<void>();

  class ErrorThenResumeSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      if (this.turnIdCounter === 1) {
        void (async () => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
          this.pushEvent({
            type: "turn_failed",
            provider: this.provider,
            turnId,
            error: "model at capacity",
          });
        })();
        return { turnId };
      }

      retryStartEntered.resolve();
      await releaseRetryStart.promise;
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }
  }

  class ErrorThenResumeClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ErrorThenResumeSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ErrorThenResumeClient() },
    registry: storage,
    logger,
  });
  let agentId: string | null = null;

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = snapshot.id;

    await manager.runAgent(agentId, "fail").catch(() => undefined);
    expect(manager.getAgent(agentId)?.lifecycle).toBe("error");

    const dispatch = await startAgentRun(manager, agentId, "resume", logger);
    expect(dispatch.disposition).toBe("turn_started");
    const wait = manager.waitForAgentRunStart(agentId);
    let earlyResult: "pending" | "resolved" | "rejected" = "pending";
    void wait.then(
      () => {
        earlyResult = "resolved";
        return earlyResult;
      },
      () => {
        earlyResult = "rejected";
        return earlyResult;
      },
    );
    await retryStartEntered.promise;
    await Promise.resolve();

    expect(earlyResult).toBe("pending");
    releaseRetryStart.resolve();
    await expect(wait).resolves.toBeUndefined();
    await manager.waitForAgentEvent(agentId);
  } finally {
    releaseRetryStart.resolve();
    if (agentId) await manager.closeAgent(agentId).catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun does not emit idle or resolve waiters between interrupted and replacement runs", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-run-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowFirstRunToEnd = deferred<void>();
  const allowSecondRunToEnd = deferred<void>();

  class ReplaceRunSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          await allowFirstRunToEnd.promise;
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            reason: "interrupted",
            turnId,
          });
        } else {
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      })();
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      allowFirstRunToEnd.resolve();
    }
  }

  class ReplaceRunClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ReplaceRunSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ReplaceRunClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      lifecycleUpdates.push(event.agent.lifecycle);
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const waitPromise = manager.waitForAgentEvent(snapshot.id);
  const secondRun = await manager.replaceAgentRun(snapshot.id, "second run");
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const prematureResolution = await Promise.race([
    waitPromise.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureResolution).toBe("pending");

  const runningIndexes = lifecycleUpdates.reduce<number[]>((indexes, status, index) => {
    if (status === "running") {
      indexes.push(index);
    }
    return indexes;
  }, []);
  expect(runningIndexes.length).toBeGreaterThanOrEqual(2);

  const firstReplacementRunningIndex = runningIndexes[1];
  expect(lifecycleUpdates.slice(0, firstReplacementRunningIndex).includes("idle")).toBe(false);

  allowSecondRunToEnd.resolve();

  const waited = await waitPromise;
  expect(waited.status).toBe("idle");

  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("onStop hears a stop before the agent settles and ignores a replacing prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-on-stop-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));

  class HeldTurnSession extends TestAgentSession {
    private turns = 0;
    private activeTurnId: string | null = null;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `held-turn-${++this.turns}`;
      this.activeTurnId = turnId;
      setTimeout(() => {
        if (this.activeTurnId === turnId)
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      const turnId = this.activeTurnId;
      if (!turnId) return;
      this.activeTurnId = null;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        reason: "interrupted",
        turnId,
      });
    }
  }

  class HeldTurnClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HeldTurnSession(config);
    }
  }

  const manager = new AgentManager({ clients: { codex: new HeldTurnClient() }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const stops: Array<{ agentId: string; lifecycle: string | undefined }> = [];
  const unsubscribe = manager.onStop((agentId) => {
    stops.push({ agentId, lifecycle: manager.getAgent(agentId)?.lifecycle });
  });
  const drain = async (run: AsyncGenerator<AgentStreamEvent>) => {
    for await (const _event of run) {
      // Drain events so lifecycle updates are applied.
    }
  };

  const first = drain(manager.streamAgent(agent.id, "first run"));
  await manager.waitForAgentRunStart(agent.id);
  const second = drain(await manager.replaceAgentRun(agent.id, "second run"));
  await manager.waitForAgentRunStart(agent.id);
  expect(stops).toEqual([]);

  await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
  expect(stops).toEqual([{ agentId: agent.id, lifecycle: "running" }]);
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

  // Nothing is running, so there is no turn to stop.
  await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "not_running" });
  expect(stops).toHaveLength(1);

  unsubscribe();
  await Promise.all([first, second]);
});

test("replaceAgentRun stays running when a stale old terminal arrives before the replacement turn is current", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-replace-stale-terminal-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const secondStartEntered = deferred<void>();
  const interruptStarted = deferred<void>();
  const allowInterruptToFinish = deferred<void>();
  const allowSecondStartToResolve = deferred<void>();
  const allowSecondTurnToComplete = deferred<void>();
  let capturedSession: StaleReplacementSession | null = null;

  class StaleReplacementSession extends TestAgentSession {
    private localTurnCounter = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.localTurnCounter}`;
      const turnNum = this.localTurnCounter;

      if (turnNum === 1) {
        setTimeout(() => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        }, 0);
        return { turnId };
      }

      secondStartEntered.resolve();
      await allowSecondStartToResolve.promise;
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await allowSecondTurnToComplete.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptStarted.resolve();
      await allowInterruptToFinish.promise;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        reason: "Interrupted",
        turnId: "turn-1",
      });
    }
  }

  class StaleReplacementClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new StaleReplacementSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new StaleReplacementClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stateUpdates: Array<{ lifecycle: string; updatedAt: number }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_state" || event.agent.id !== snapshot.id) {
        return;
      }
      stateUpdates.push({
        lifecycle: event.agent.lifecycle,
        updatedAt: event.agent.updatedAt.getTime(),
      });
    },
    { agentId: snapshot.id, replayState: false },
  );

  const firstRun = manager.streamAgent(snapshot.id, "first run", {
    clientMessageId: "first-client-message",
  });
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Drain events so lifecycle updates are applied.
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const replaceUpdatesStart = stateUpdates.length;
  const beforeReplaceUpdatedAt = manager.getAgent(snapshot.id)?.updatedAt.getTime() ?? 0;
  const secondRunPromise = manager.replaceAgentRun(snapshot.id, "replacement run", {
    clientMessageId: "replacement-client-message",
  });

  await interruptStarted.promise;
  const replacementUpdates = stateUpdates.slice(replaceUpdatesStart);
  expect(
    replacementUpdates.some(
      (update) => update.lifecycle === "running" && update.updatedAt > beforeReplaceUpdatedAt,
    ),
  ).toBe(true);
  expect(replacementUpdates.map((update) => update.lifecycle)).not.toContain("idle");
  allowInterruptToFinish.resolve();

  const secondRun = await secondRunPromise;
  const secondRunDrain = (async () => {
    for await (const _event of secondRun) {
      // Drain replacement run.
    }
  })();
  await secondStartEntered.promise;

  const replaceGapSnapshot = manager.getAgent(snapshot.id) as
    | {
        pendingTurnClaim: "replacement" | "queued_follow_up" | null;
        activeForegroundTurnId: string | null;
        lifecycle: string;
      }
    | undefined;
  expect(replaceGapSnapshot?.pendingTurnClaim).toBe("replacement");
  expect(replaceGapSnapshot?.activeForegroundTurnId).toBeNull();
  expect(replaceGapSnapshot?.lifecycle).toBe("running");

  const replacementStart = manager.waitForAgentRunStart(snapshot.id);
  const prematureStart = await Promise.race([
    replacementStart.then(() => "resolved"),
    new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 50)),
  ]);
  expect(prematureStart).toBe("pending");

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("running");
  expect(stateUpdates.at(-1)?.lifecycle).toBe("running");
  expect(stateUpdates.slice(replaceUpdatesStart).map((update) => update.lifecycle)).not.toContain(
    "idle",
  );

  allowSecondStartToResolve.resolve();

  await replacementStart;
  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(
    (await manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 0 })).rows.find(
      (row) =>
        row.item.type === "user_message" &&
        row.item.clientMessageId === "replacement-client-message",
    )?.item,
  ).toMatchObject({ messageId: "replacement-client-message" });
  allowSecondTurnToComplete.resolve();
  await firstRunDrain;
  await secondRunDrain;
  unsubscribe();
});

test("applies live autonomous events and preserves usage omitted from completion", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-events-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000125",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycleUpdates: string[] = [];
  let sawRunningState = false;
  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === snapshot.id) {
        lifecycleUpdates.push(event.agent.lifecycle);
        if (event.agent.lifecycle === "running") {
          sawRunningState = true;
        }
        if (sawRunningState && event.agent.lifecycle === "idle") {
          resolveSettled();
        }
      }
    },
    { agentId: snapshot.id, replayState: false },
  );

  // Push autonomous events through the session's subscribe() callbacks
  const autonomousTurnId = "autonomous-turn-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn : null).toEqual({
      turnId: autonomousTurnId,
      startedAt: expect.any(String),
    });
  });
  capturedSession!.pushEvent({
    type: "usage_updated",
    provider: "codex",
    usage: {
      inputTokens: 10,
      contextWindowMaxTokens: 200_000,
      contextWindowUsedTokens: 175,
    },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_PUMP_MESSAGE" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await settled;

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.lifecycle).toBe("idle");
  expect(updated ? toAgentPayload(updated).activeTurn : null).toBeNull();
  expect(updated?.lastUsage).toEqual({
    inputTokens: 10,
    contextWindowMaxTokens: 200_000,
    contextWindowUsedTokens: 175,
  });
  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_PUMP_MESSAGE",
  });
  expect(lifecycleUpdates).toContain("running");
  expect(lifecycleUpdates).toContain("idle");
});

test("ignores stale autonomous terminals without lowering the active turn lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-autonomous-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000135",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    usage: { inputTokens: 7 },
  });
  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "prior-untracked-turn",
    error: "turn-b marker",
  });
  await vi.waitFor(() => {
    const priorFailure = manager.getAgent(snapshot.id);
    expect(priorFailure?.lastError).toBe("turn-b marker");
    expect(priorFailure?.lastUsage).toEqual({ inputTokens: 7 });
  });

  capturedSession!.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("turn-b");
    expect(running?.lastError).toBeUndefined();
  });

  const active = manager.getAgent(snapshot.id)!;
  active.pendingPermissions.set("turn-b-permission", {
    id: "turn-b-permission",
    provider: "codex",
    name: "Current turn permission",
    kind: "tool",
  });
  const timelineBeforeStaleTerminals = await readAllAgentTimelineItems(manager, snapshot.id);

  const staleTerminals: AgentStreamEvent[] = [
    {
      type: "turn_completed",
      provider: "codex",
      turnId: "turn-a",
      usage: { inputTokens: 99 },
    },
    { type: "turn_failed", provider: "codex", turnId: "turn-a", error: "late failure" },
    { type: "turn_canceled", provider: "codex", turnId: "turn-a", reason: "late cancel" },
  ];
  for (const terminal of staleTerminals) {
    const processed = new Promise<void>((resolve) => {
      const unsubscribe = manager.subscribe(
        (event) => {
          if (
            event.type === "agent_stream" &&
            event.agentId === snapshot.id &&
            event.event.type === terminal.type
          ) {
            unsubscribe();
            resolve();
          }
        },
        { agentId: snapshot.id, replayState: false },
      );
    });
    capturedSession!.pushEvent(terminal);
    await processed;
    const stillRunning = manager.getAgent(snapshot.id);
    expect(stillRunning?.lifecycle).toBe("running");
    expect(stillRunning ? toAgentPayload(stillRunning).activeTurn?.turnId : null).toBe("turn-b");
    expect(stillRunning?.lastError).toBeUndefined();
    expect(stillRunning?.lastUsage).toEqual({ inputTokens: 7 });
    expect(stillRunning?.pendingPermissions.has("turn-b-permission")).toBe(true);
    expect(await readAllAgentTimelineItems(manager, snapshot.id)).toEqual(
      timelineBeforeStaleTerminals,
    );
  }

  capturedSession!.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-b" });
  await vi.waitFor(() => {
    const settled = manager.getAgent(snapshot.id);
    expect(settled?.lifecycle).toBe("idle");
    expect(settled ? toAgentPayload(settled).activeTurn : null).toBeNull();
  });
});

test("preserves terminal fallback when no active turn identity was observed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-untracked-terminal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      capturedSession = new TestAgentSession(config);
      return capturedSession;
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LiveEventClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000136",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  capturedSession!.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "untracked-turn",
    error: "untracked failure",
  });

  await vi.waitFor(() => {
    const failed = manager.getAgent(snapshot.id);
    expect(failed?.lifecycle).toBe("error");
    expect(failed?.lastError).toBe("untracked failure");
  });
  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toContainEqual(
    expect.objectContaining({
      type: "assistant_message",
      text: expect.stringContaining("untracked failure"),
    }),
  );
});

async function startIdleAgentForRuntimeExit(label: string) {
  const workdir = mkdtempSync(join(tmpdir(), `agent-manager-${label}-`));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let session: TestAgentSession | null = null;
  class CapturingClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      session = new TestAgentSession(config);
      return session;
    }
  }
  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: { codex: new CapturingClient() },
    registry: storage,
    logger,
    onAgentAttention: ({ reason }) => attentionReasons.push(reason),
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.runAgent(agent.id, "finish a task");
  await manager.flush();
  expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  // Reading the finished turn clears its unread attention, like a user who saw it complete.
  await manager.clearAgentAttention(agent.id);
  await manager.flush();
  attentionReasons.length = 0;
  const dispatchedStreamTypes: string[] = [];
  const dispatchedStateEvents: Array<{ lifecycle: string; lastSettledTurnId: string | null }> = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") dispatchedStreamTypes.push(event.event.type);
      if (event.type === "agent_state") {
        dispatchedStateEvents.push({
          lifecycle: event.agent.lifecycle,
          lastSettledTurnId: event.agent.lastSettledTurnId ?? null,
        });
      }
    },
    { agentId: agent.id, replayState: false },
  );
  onTestFinished(async () => {
    await manager.closeAgent(agent.id).catch(() => undefined);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const runtimeExited = async () => {
    // Providers like Claude and OMP report an idle runtime death as a turn failure with no turn of its own.
    session!.pushEvent({
      type: "turn_failed",
      provider: "codex",
      error: "Claude stopped unexpectedly (signal SIGTERM).",
    });
    await manager.flush();
  };
  const systemErrors = async () =>
    (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item) => item.type === "assistant_message" && item.text.includes("[System Error]"),
    );
  return {
    manager,
    storage,
    session: session!,
    agentId: agent.id,
    attentionReasons,
    dispatchedStreamTypes,
    dispatchedStateEvents,
    runtimeExited,
    systemErrors,
  };
}

test("an idle runtime that exits during daemon shutdown does not fail the agent", async () => {
  const idle = await startIdleAgentForRuntimeExit("shutdown-idle-exit");
  const warnSpy = vi.spyOn(logger, "warn");
  onTestFinished(() => warnSpy.mockRestore());

  const before = idle.manager.getAgent(idle.agentId);
  const updatedAtBefore = before?.updatedAt.getTime();
  const settledTurnIdBefore = before?.lastSettledTurnId ?? null;

  idle.manager.beginShutdown();
  await idle.runtimeExited();

  expect(warnSpy).not.toHaveBeenCalled();

  const agent = idle.manager.getAgent(idle.agentId);
  expect(agent?.lifecycle).toBe("idle");
  expect(agent?.lastError).toBeUndefined();
  expect(agent?.attention).toEqual({ requiresAttention: false });
  expect(agent?.updatedAt.getTime()).toBe(updatedAtBefore);
  expect(agent?.lastSettledTurnId ?? null).toBe(settledTurnIdBefore);
  expect(await idle.systemErrors()).toEqual([]);
  expect(idle.dispatchedStreamTypes).not.toContain("turn_failed");
  expect(idle.dispatchedStateEvents).toEqual([]);
  expect(idle.attentionReasons).toEqual([]);
  const persisted = await idle.storage.get(idle.agentId);
  expect(persisted).toMatchObject({
    lastStatus: "idle",
    requiresAttention: false,
    attentionReason: null,
  });
  expect(persisted?.lastError ?? undefined).toBeUndefined();
});

test("an idle runtime that exits outside daemon shutdown still fails the agent", async () => {
  const idle = await startIdleAgentForRuntimeExit("idle-exit");

  await idle.runtimeExited();

  const agent = idle.manager.getAgent(idle.agentId);
  expect(agent?.lifecycle).toBe("error");
  expect(agent?.lastError).toBe("Claude stopped unexpectedly (signal SIGTERM).");
  expect(agent?.attention).toMatchObject({ requiresAttention: true, attentionReason: "error" });
  expect(await idle.systemErrors()).toHaveLength(1);
  expect(idle.dispatchedStreamTypes).toContain("turn_failed");
  expect(idle.attentionReasons).toEqual(["error"]);
  expect(await idle.storage.get(idle.agentId)).toMatchObject({
    lastStatus: "error",
    lastError: "Claude stopped unexpectedly (signal SIGTERM).",
    requiresAttention: true,
    attentionReason: "error",
  });
});

test("a foreground turn that fails during daemon shutdown still fails the agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-foreground-failure-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const turnStarted = deferred<void>();
  let session: FailingTurnSession | null = null;
  class FailingTurnSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "shutdown-foreground-turn";
      turnStarted.resolve();
      return { turnId };
    }

    failTurn(turnId: string): void {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      this.pushEvent({
        type: "turn_failed",
        provider: this.provider,
        turnId,
        error: "Claude stopped mid-turn.",
      });
    }
  }
  class FailingTurnClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      session = new FailingTurnSession(config);
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new FailingTurnClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id).catch(() => undefined);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });

  manager.beginShutdown();
  const runPromise = manager.runAgent(agent.id, "keep working");
  const expectedRejection = expect(runPromise).rejects.toThrow("Claude stopped mid-turn.");
  await turnStarted.promise;
  session!.failTurn("shutdown-foreground-turn");
  await expectedRejection;
  await manager.flush();

  const failed = manager.getAgent(agent.id);
  expect(failed?.lifecycle).toBe("error");
  expect(failed?.lastError).toBe("Claude stopped mid-turn.");
  expect(failed?.attention).toMatchObject({ requiresAttention: true, attentionReason: "error" });
  expect(await readAllAgentTimelineItems(manager, agent.id)).toContainEqual(
    expect.objectContaining({
      type: "assistant_message",
      text: expect.stringContaining("Claude stopped mid-turn."),
    }),
  );
  expect(await storage.get(agent.id)).toMatchObject({
    lastStatus: "error",
    requiresAttention: true,
    attentionReason: "error",
  });
});

test("a pending foreground turn that fails before returning a turnId during daemon shutdown still fails the agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shutdown-pending-start-failure-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class RejectingStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new Error("Codex stopped before returning a turnId.");
    }
  }
  class RejectingStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RejectingStartSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new RejectingStartClient() },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id).catch(() => undefined);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });

  manager.beginShutdown();
  await expect(manager.runAgent(agent.id, "keep working")).rejects.toThrow(
    "Codex stopped before returning a turnId.",
  );
  await manager.flush();

  const failed = manager.getAgent(agent.id);
  expect(failed?.lifecycle).toBe("error");
  expect(failed?.lastError).toBe("Codex stopped before returning a turnId.");
  expect(failed?.attention).toMatchObject({ requiresAttention: true, attentionReason: "error" });
  expect(await readAllAgentTimelineItems(manager, agent.id)).toContainEqual(
    expect.objectContaining({
      type: "assistant_message",
      text: expect.stringContaining("Codex stopped before returning a turnId."),
    }),
  );
});

test("an autonomous turn that fails during daemon shutdown still fails the agent", async () => {
  const idle = await startIdleAgentForRuntimeExit("shutdown-autonomous-failure");

  idle.session.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: "autonomous-turn-1",
  });
  await idle.manager.flush();
  expect(idle.manager.getAgent(idle.agentId)?.lifecycle).toBe("running");

  idle.manager.beginShutdown();
  idle.session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "autonomous-turn-1",
    error: "Claude stopped during an autonomous turn.",
  });
  await idle.manager.flush();

  const failed = idle.manager.getAgent(idle.agentId);
  expect(failed?.lifecycle).toBe("error");
  expect(failed?.lastError).toBe("Claude stopped during an autonomous turn.");
  expect(failed?.attention).toMatchObject({ requiresAttention: true, attentionReason: "error" });
  expect(await idle.systemErrors()).toHaveLength(1);
  expect(idle.dispatchedStreamTypes).toContain("turn_failed");
  expect(await idle.storage.get(idle.agentId)).toMatchObject({
    lastStatus: "error",
    requiresAttention: true,
    attentionReason: "error",
  });
});

test("cancelAgentRun waits for an acknowledged autonomous interrupt to settle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-cancel-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class LiveInterruptSession extends TestAgentSession {
    public interruptCount = 0;
    readonly interruptCalled = deferred<void>();

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.interruptCalled.resolve(undefined);
    }
  }

  class LiveInterruptClient extends TestAgentClient {
    lastSession: LiveInterruptSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new LiveInterruptSession(config);
      this.lastSession = session;
      return session;
    }
  }

  const client = new LiveInterruptClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000129",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const capturedSession = client.lastSession!;

  await new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type !== "agent_state") {
          return;
        }
        if (event.agent.id !== snapshot.id) {
          return;
        }
        if (event.agent.lifecycle !== "running") {
          return;
        }
        unsubscribe();
        resolve();
      },
      { agentId: snapshot.id, replayState: false },
    );
    capturedSession.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-cancel-1",
    });
  });

  const beforeCancel = manager.getAgent(snapshot.id);
  expect(beforeCancel?.lifecycle).toBe("running");
  expect(beforeCancel?.activeForegroundTurnId).toBeNull();

  let cancelSettled = false;
  const cancelPromise = manager.cancelAgentRun(snapshot.id).finally(() => {
    cancelSettled = true;
  });
  await capturedSession.interruptCalled.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(cancelSettled).toBe(false);
  expect(client.lastSession?.interruptCount).toBe(1);

  capturedSession.pushEvent({
    type: "turn_canceled",
    provider: "codex",
    turnId: "autonomous-cancel-1",
    reason: "interrupted",
  });

  await expect(cancelPromise).resolves.toEqual({ status: "settled" });
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
});

test("failed replacement cancellation preserves an autonomous running state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-replace-rejected-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class RejectingLiveInterruptSession extends TestAgentSession {
    override async interrupt(): Promise<void> {
      throw new Error("provider still owns the autonomous turn");
    }
  }

  class RejectingLiveInterruptClient extends TestAgentClient {
    readonly session = new RejectingLiveInterruptSession({
      provider: "codex",
      cwd: workdir,
    });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const client = new RejectingLiveInterruptClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
    idFactory: () => "00000000-0000-4000-8000-000000000130",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const running = waitForAgentLifecycle(manager, agent.id, "running");

    client.session.pushEvent({
      type: "turn_started",
      provider: "codex",
      turnId: "autonomous-replace-1",
    });
    await running;

    await expect(manager.replaceAgentRun(agent.id, "replacement prompt")).rejects.toThrow(
      `Cannot replace agent ${agent.id} because its active run cancellation was not acknowledged`,
    );
    expect(manager.getAgent(agent.id)).toMatchObject({
      lifecycle: "running",
      activeForegroundTurnId: null,
    });
  } finally {
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("waitForAgentEvent waitForActive resolves for autonomous live-event run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-wait-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class LiveEventClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new LiveEventClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000126",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const autonomousTurnId = "autonomous-wait-1";
  const waitPromise = manager.waitForAgentEvent(snapshot.id, { waitForActive: true });
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  const result = await waitPromise;
  expect(result.status).toBe("idle");
});

test("autonomous events arriving during foreground run are processed via subscribe", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-live-during-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const releaseForeground = deferred<void>();

  let capturedSession: TestAgentSession | null = null;

  class ForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "fg-turn-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await releaseForeground.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class ForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new ForegroundSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ForegroundClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000127",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const foreground = manager.streamAgent(snapshot.id, "foreground run");
  const foregroundResults = (async () => {
    const events: AgentStreamEvent[] = [];
    for await (const event of foreground) {
      events.push(event);
    }
    return events;
  })();

  // Wait for the foreground turn to start (lifecycle -> running)
  await new Promise<void>((resolve) => {
    const unsub = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "running"
        ) {
          unsub();
          resolve();
        }
      },
      { agentId: snapshot.id, replayState: true },
    );
  });

  // Push autonomous events while foreground is active
  const autonomousTurnId = "autonomous-during-fg-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  await vi.waitFor(() => {
    const running = manager.getAgent(snapshot.id);
    expect(running?.lifecycle).toBe("running");
    expect(running ? toAgentPayload(running).activeTurn?.turnId : null).toBe("fg-turn-1");
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "AUTONOMOUS_DURING_FOREGROUND" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await vi.waitFor(async () =>
    expect(await readAllAgentTimelineItems(manager, snapshot.id)).toContainEqual({
      type: "assistant_message",
      text: "AUTONOMOUS_DURING_FOREGROUND",
    }),
  );
  const stillForeground = manager.getAgent(snapshot.id);
  expect(stillForeground?.lifecycle).toBe("running");
  expect(stillForeground ? toAgentPayload(stillForeground).activeTurn?.turnId : null).toBe(
    "fg-turn-1",
  );

  releaseForeground.resolve();
  const foregroundEvents = await foregroundResults;

  // Foreground stream should contain its own turn events but NOT autonomous events
  expect(foregroundEvents.some((event) => event.type === "turn_completed")).toBe(true);
  expect(
    foregroundEvents.some(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "assistant_message" &&
        event.item.text.includes("AUTONOMOUS_DURING_FOREGROUND"),
    ),
  ).toBe(false);

  // Autonomous timeline item should still be recorded in the agent timeline
  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "AUTONOMOUS_DURING_FOREGROUND",
  });
});

test("subscribe error isolation: throwing subscriber does not break event flow", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-subscribe-isolation-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  let capturedSession: TestAgentSession | null = null;

  class IsolationClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      capturedSession = session;
      return session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new IsolationClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000128",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const receivedEvents: string[] = [];
  const settled = new Promise<void>((resolve) => {
    manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === snapshot.id &&
          event.agent.lifecycle === "idle"
        ) {
          resolve();
        }
        if (event.type === "agent_stream" && event.agentId === snapshot.id) {
          receivedEvents.push(event.event.type);
        }
      },
      { agentId: snapshot.id, replayState: false },
    );
  });

  const autonomousTurnId = "autonomous-isolation-1";
  capturedSession!.pushEvent({
    type: "turn_started",
    provider: "codex",
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "timeline",
    provider: "codex",
    item: { type: "assistant_message", text: "EVENT_AFTER_ERROR" },
    turnId: autonomousTurnId,
  });
  capturedSession!.pushEvent({
    type: "turn_completed",
    provider: "codex",
    turnId: autonomousTurnId,
  });

  await settled;

  expect(receivedEvents).toContain("turn_started");
  expect(receivedEvents).toContain("timeline");
  expect(receivedEvents).toContain("turn_completed");
  expect(await readAllAgentTimelineItems(manager, snapshot.id)).toContainEqual({
    type: "assistant_message",
    text: "EVENT_AFTER_ERROR",
  });
});

test("keeps updatedAt monotonic when user message and run start happen in the same millisecond", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000120",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_750_000_000_000);
  try {
    await manager.appendTimelineItem(snapshot.id, { type: "user_message", text: "hello" });
    const afterMessage = manager.getAgent(snapshot.id);
    expect(afterMessage).toBeDefined();
    const messageUpdatedAt = afterMessage!.updatedAt.getTime();

    const stream = manager.streamAgent(snapshot.id, "hello");
    // Advance the generator so startTurn runs and lifecycle transitions to running
    await stream.next();
    const afterRunStart = manager.getAgent(snapshot.id);
    expect(afterRunStart).toBeDefined();
    expect(afterRunStart!.updatedAt.getTime()).toBeGreaterThan(messageUpdatedAt);

    // Drain the rest of the stream
    while (true) {
      const next = await stream.next();
      if (next.done) break;
    }
  } finally {
    nowSpy.mockRestore();
  }
});

test("runAgent assembles finalText from trailing assistant chunks", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const expectedFinalText =
    '```json\n{"message":"Reserve space for archive button in sidebar agent list"}\n```';

  class ChunkedAssistantSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return {
        sessionId: this.id,
        finalText: "",
        timeline: [],
      };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `chunked-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: '```json\n{"message":"Reserve space for archive button in side',
            },
            turnId,
          });
          cb({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "assistant_message",
              text: 'bar agent list"}\n```',
            },
            turnId,
          });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      return {
        provider: this.provider,
        sessionId: this.id,
      };
    }

    async interrupt(): Promise<void> {}

    async close(): Promise<void> {}
  }

  class ChunkedAssistantClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new ChunkedAssistantSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new ChunkedAssistantClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const result = await manager.runAgent(snapshot.id, "generate commit message");
  expect(result.finalText).toBe(expectedFinalText);
});

test("listAgents excludes internal agents", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000105",
    "00000000-0000-4000-8000-000000000106",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  // Create a normal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agents = manager.listAgents();
  expect(agents).toHaveLength(1);
  expect(agents[0]?.config.title).toBe("Normal Agent");

  // Opting in lists both, and the internal one is marked.
  const everyAgent = manager.listAgents({ includeInternal: true });
  expect(everyAgent.map((agent) => [agent.config.title, agent.internal])).toEqual([
    ["Normal Agent", false],
    ["Internal Agent", true],
  ]);
});

test("workspace ownership does not turn an ordinary agent into a disposable helper", async () => {
  const agentId = "00000000-0000-4000-8000-000000000115";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const beforeHookCalls: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => agentId,
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        beforeHookCalls.push(name);
        return request;
      },
    },
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Helper" }, undefined, {
    workspaceId: "wks_internal",
  });

  expect(manager.getAgent(agentId)?.internal).toBe(false);
  expect(manager.listAgents().map((agent) => agent.id)).toEqual([agentId]);
  expect(await storage.get(agentId)).not.toBeNull();
  // Workspace ownership preserves ordinary agent lifecycle hooks.
  expect(beforeHookCalls).toContain("agent.create.before");
});

test("global subscribers receive internal agent events only when they opt in", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000116";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );

  const hidden: string[] = [];
  const optedIn: string[] = [];
  const unsubscribeHidden = manager.subscribe((event) => {
    if (event.type === "agent_state") hidden.push(event.agent.id);
  });
  const unsubscribeOptedIn = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") optedIn.push(event.agent.id);
    },
    { includeInternal: true },
  );

  expect(hidden).toEqual([]);
  expect(optedIn).toEqual([internalAgentId]);

  await manager.archiveAgent(internalAgentId);
  expect(hidden).toEqual([]);
  expect(optedIn.length).toBeGreaterThan(1);
  unsubscribeHidden();
  unsubscribeOptedIn();
});

test("agent removal notifications respect scoped subscriptions and internal visibility", () => {
  const manager = new AgentManager({ clients: {}, logger });
  const removedId = "00000000-0000-4000-8000-000000000901";
  const internalId = "00000000-0000-4000-8000-000000000902";
  const otherId = "00000000-0000-4000-8000-000000000903";
  const publicEvents: AgentManagerEvent[] = [];
  const allEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  const internalEvents: AgentManagerEvent[] = [];
  const unrelatedEvents: AgentManagerEvent[] = [];
  const releases = [
    manager.subscribe((event) => publicEvents.push(event), { replayState: false }),
    manager.subscribe((event) => allEvents.push(event), {
      replayState: false,
      includeInternal: true,
    }),
    manager.subscribe((event) => scopedEvents.push(event), {
      replayState: false,
      agentId: removedId,
    }),
    manager.subscribe((event) => internalEvents.push(event), {
      replayState: false,
      agentId: internalId,
    }),
    manager.subscribe((event) => unrelatedEvents.push(event), {
      replayState: false,
      agentId: otherId,
    }),
  ];
  try {
    manager.notifyAgentRemoved({ id: removedId, workspaceId: "workspace" });
    manager.notifyAgentRemoved({ id: internalId, workspaceId: "workspace", internal: true });
    const publicRemoval = {
      type: "agent_removed",
      agentId: removedId,
      workspaceId: "workspace",
      internal: false,
    };
    const internalRemoval = {
      type: "agent_removed",
      agentId: internalId,
      workspaceId: "workspace",
      internal: true,
    };
    expect(publicEvents).toEqual([publicRemoval]);
    expect(allEvents).toEqual([publicRemoval, internalRemoval]);
    expect(scopedEvents).toEqual([publicRemoval]);
    expect(internalEvents).toEqual([internalRemoval]);
    expect(unrelatedEvents).toEqual([]);
  } finally {
    for (const release of releases) release();
  }
});

test("getAgent returns internal agents by ID", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000107";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(internalAgentId);
  expect(agent).not.toBeNull();
  expect(agent?.internal).toBe(true);
});

test("archiveAgent closes an internal agent without writing a record", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000108";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  const { archivedAt } = await manager.archiveAgent(internalAgentId);

  expect(Number.isNaN(Date.parse(archivedAt))).toBe(false);
  expect(manager.getAgent(internalAgentId)).toBeNull();
  expect(await storage.get(internalAgentId)).toBeNull();
  expect(await storage.countAll()).toBe(0);
  expect(manager.getRetiredInternalAgent(internalAgentId)).toEqual({
    record: expect.objectContaining({
      id: internalAgentId,
      title: "Internal Agent",
      internal: true,
      archivedAt,
      lastStatus: "idle",
    }),
    lastMessage: null,
  });
  expect(manager.getRetiredInternalAgent("00000000-0000-4000-8000-000000000999")).toBeNull();
});

test("archiveAgent on an internal parent still archives its attached children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000109";
  const childAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Parent", internal: true },
    undefined,
    { workspaceId: undefined },
  );
  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Child" }, undefined, {
    workspaceId: undefined,
    labels: { "paseo.parent-agent-id": parentAgentId },
  });

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  const child = await storage.get(childAgentId);
  expect(child?.archivedAt).toEqual(expect.any(String));
  expect(await storage.get(parentAgentId)).toBeNull();
});

test("archiveAgent on a parent archives its live internal children", async () => {
  const parentAgentId = "00000000-0000-4000-8000-000000000111";
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const ids = [parentAgentId, childAgentId];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => ids[agentCounter++] ?? randomUUID(),
  });

  await manager.createAgent({ provider: "codex", cwd: workdir, title: "Parent" }, undefined, {
    workspaceId: undefined,
  });
  // An internal child is never in storage, so only the live scan can reach it.
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Child", internal: true },
    undefined,
    { workspaceId: undefined, labels: { "paseo.parent-agent-id": parentAgentId } },
  );
  expect(manager.getAgent(childAgentId)).not.toBeNull();

  await manager.archiveAgent(parentAgentId);

  expect(manager.getAgent(parentAgentId)).toBeNull();
  expect(manager.getAgent(childAgentId)).toBeNull();
  expect(manager.getRetiredInternalAgent(childAgentId)?.record.archivedAt).toEqual(
    expect.any(String),
  );
  expect(await storage.get(childAgentId)).toBeNull();
});

test("subscribe does not emit state events for internal agents to global subscribers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const generatedAgentIds = [
    "00000000-0000-4000-8000-000000000108",
    "00000000-0000-4000-8000-000000000109",
  ];
  let agentCounter = 0;
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => generatedAgentIds[agentCounter++] ?? randomUUID(),
  });

  const receivedEvents: string[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_state") {
      receivedEvents.push(event.agent.id);
    }
  });

  // Create a normal agent - should emit
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Normal Agent",
    },
    undefined,
    { workspaceId: undefined },
  );

  // Create an internal agent - should NOT emit to global subscriber
  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should only have events from the normal agent
  expect(receivedEvents.filter((id) => id === generatedAgentIds[0]).length).toBeGreaterThan(0);
  expect(receivedEvents.filter((id) => id === generatedAgentIds[1]).length).toBe(0);
});

test("subscribe hides provider subagents of internal parents from global subscribers", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000117";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-internal-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const sessionHolder: { current: TestAgentSession | null } = { current: null };
  class InternalProviderChildClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      sessionHolder.current = new TestAgentSession(config);
      return sessionHolder.current;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new InternalProviderChildClient() },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });
  const globalEvents: AgentManagerEvent[] = [];
  const scopedEvents: AgentManagerEvent[] = [];
  manager.subscribe((event) => globalEvents.push(event), { replayState: false });
  await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Internal Agent", internal: true },
    undefined,
    { workspaceId: undefined },
  );
  manager.subscribe((event) => scopedEvents.push(event), {
    agentId: internalAgentId,
    replayState: false,
  });

  sessionHolder.current?.pushEvent({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "hidden-child", title: "Hidden child", status: "running" },
  });
  await manager.flush();

  expect(globalEvents.filter((event) => event.type === "provider_subagent")).toEqual([]);
  expect(scopedEvents).toContainEqual(
    expect.objectContaining({
      type: "provider_subagent",
      event: expect.objectContaining({
        type: "upsert",
        subagent: expect.objectContaining({
          id: "hidden-child",
          parentAgentId: internalAgentId,
        }),
      }),
    }),
  );
  await expect(manager.listProviderSubagents(internalAgentId)).rejects.toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  await expect(manager.getProviderSubagent(internalAgentId, "hidden-child")).rejects.toThrow(
    `Unknown agent '${internalAgentId}'`,
  );
  await expect(
    manager.fetchProviderSubagentTimeline(internalAgentId, "hidden-child"),
  ).rejects.toThrow(`Unknown agent '${internalAgentId}'`);
  expect(await manager.listProviderSubagentActivity()).toEqual([]);
});

test("subscribe emits state events for internal agents when subscribed by agentId", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000110";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
  });

  const receivedEvents: string[] = [];
  // Subscribe specifically to the internal agent
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        receivedEvents.push(event.agent.id);
      }
    },
    { agentId: internalAgentId, replayState: false },
  );

  await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Should receive events when subscribed by specific agentId
  expect(receivedEvents.filter((id) => id === internalAgentId).length).toBeGreaterThan(0);
});

test("subscribe fails when filter agentId is not a UUID", () => {
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    logger,
  });

  expect(() =>
    manager.subscribe(() => {}, {
      agentId: "invalid-agent-id",
    }),
  ).toThrow("subscribe: agentId must be a UUID");
});

test("onAgentAttention is not called for internal agents", async () => {
  const internalAgentId = "00000000-0000-4000-8000-000000000111";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => internalAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Internal Agent",
      internal: true,
    },
    undefined,
    { workspaceId: undefined },
  );

  // Run and complete the agent (which normally triggers attention)
  await manager.runAgent(agent.id, "hello");

  // Should NOT have triggered attention callback for internal agent
  expect(attentionCalls).toHaveLength(0);
});

test("onAgentAttention is not called for delegated child agents", async () => {
  const childAgentId = "00000000-0000-4000-8000-000000000112";
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const attentionCalls: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => childAgentId,
    onAgentAttention: ({ agentId }) => {
      attentionCalls.push(agentId);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Delegated Child Agent",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: "parent-agent" }, workspaceId: undefined },
  );

  await manager.runAgent(agent.id, "hello");

  expect(attentionCalls).toEqual([]);
});

test("clearAgentAttention on errored agent stays cleared until a new error transition", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-error-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class FailingSession extends TestAgentSession {
    private attempt = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.attempt += 1;
      const attempt = this.attempt;
      const turnId = `fail-turn-${attempt}`;
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: `boom-${attempt}`,
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class FailingClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new FailingSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new FailingSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new FailingClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000130",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Attention transition test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "fail once")).rejects.toThrow("boom-1");
  await manager.flush();

  const afterFirstFailure = manager.getAgent(agent.id);
  expect(afterFirstFailure?.lifecycle).toBe("error");
  expect(afterFirstFailure?.attention.requiresAttention).toBe(true);
  expect(afterFirstFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });

  const persistedAfterFirstFailure = await storage.get(agent.id);
  expect(persistedAfterFirstFailure?.lastStatus).toBe("error");
  expect(persistedAfterFirstFailure?.requiresAttention).toBe(true);
  expect(persistedAfterFirstFailure?.attentionReason).toBe("error");

  await manager.clearAgentAttention(agent.id);
  manager.notifyAgentState(agent.id);
  await manager.flush();

  const afterClear = manager.getAgent(agent.id);
  expect(afterClear?.lifecycle).toBe("error");
  expect(afterClear?.attention).toEqual({ requiresAttention: false });

  const persistedAfterClear = await storage.get(agent.id);
  expect(persistedAfterClear?.lastStatus).toBe("error");
  expect(persistedAfterClear?.requiresAttention).toBe(false);
  expect(persistedAfterClear?.attentionReason).toBeNull();

  await expect(manager.runAgent(agent.id, "fail again")).rejects.toThrow("boom-2");
  await manager.flush();

  const afterSecondFailure = manager.getAgent(agent.id);
  expect(afterSecondFailure?.lifecycle).toBe("error");
  expect(afterSecondFailure?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(attentionReasons).toEqual(["error", "error"]);

  const persistedAfterSecondFailure = await storage.get(agent.id);
  expect(persistedAfterSecondFailure?.lastStatus).toBe("error");
  expect(persistedAfterSecondFailure?.requiresAttention).toBe(true);
  expect(persistedAfterSecondFailure?.attentionReason).toBe("error");
});

test.each([
  ["autonomous", "turn_completed", "idle", "finished", undefined],
  ["autonomous", "turn_failed", "error", "error", "Retry failed."],
  ["foreground", "turn_completed", "idle", "finished", undefined],
  ["foreground", "turn_failed", "error", "error", "Retry failed."],
] as const)(
  "%s recovery clears error attention before %s",
  async (mode, terminal, status, expectedReason, lastError) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-recovery-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    class RecoverySession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        return { turnId: "recovered-turn" };
      }
    }

    class RecoveryClient extends TestAgentClient {
      readonly session = new RecoverySession({ provider: "codex", cwd: workdir });

      override async createSession(): Promise<AgentSession> {
        return this.session;
      }
    }

    const client = new RecoveryClient();
    const attentionReasons: Array<"finished" | "error" | "permission"> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      onAgentAttention: ({ reason }) => attentionReasons.push(reason),
    });
    onTestFinished(async () => {
      await manager.closeAgent(agent.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const running = waitForAgentLifecycle(manager, agent.id, "running");
    client.session.pushEvent({ type: "turn_started", provider: "codex", turnId: "failed-turn" });
    await running;
    const failed = waitForAgentLifecycle(manager, agent.id, "error");
    client.session.pushEvent({
      type: "turn_failed",
      provider: "codex",
      turnId: "failed-turn",
      error: "Selected model is at capacity.",
    });
    await failed;
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "error",
      attentionReason: "error",
      lastError: "Selected model is at capacity.",
    });

    const recovered = waitForAgentLifecycle(manager, agent.id, "running");
    const stream =
      mode === "foreground"
        ? drainAsyncGenerator(manager.streamAgent(agent.id, "Continue after capacity recovers."))
        : null;
    if (mode === "autonomous") {
      client.session.pushEvent({
        type: "turn_started",
        provider: "codex",
        turnId: "recovered-turn",
      });
    }
    await recovered;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBeUndefined();
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: "running",
      requiresAttention: false,
      attentionReason: null,
    });
    expect((await storage.get(agent.id))?.lastError).toBeUndefined();

    const settled = waitForAgentLifecycle(manager, agent.id, status);
    client.session.pushEvent({
      type: terminal,
      provider: "codex",
      turnId: "recovered-turn",
      ...(terminal === "turn_failed" ? { error: "Retry failed." } : {}),
    });
    await settled;
    await stream;
    await manager.flush();
    expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
      status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect(manager.getAgent(agent.id)?.lastError).toBe(lastError);
    expect(await storage.get(agent.id)).toMatchObject({
      lastStatus: status,
      requiresAttention: true,
      attentionReason: expectedReason,
    });
    expect((await storage.get(agent.id))?.lastError).toBe(lastError);
    expect(attentionReasons).toEqual(["error", expectedReason]);
  },
);

test("turns an agent starts on its own keep its finish unread until it is read", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-autonomous-finish-unread-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class AutonomousClient extends TestAgentClient {
    readonly session = new TestAgentSession({ provider: "codex", cwd: workdir });

    override async createSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const client = new AutonomousClient();
  const attention: Array<{ reason: string; attentionTimestamp: Date | null }> = [];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    onAgentAttention: ({ reason, attentionTimestamp }) =>
      attention.push({ reason, attentionTimestamp }),
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  async function runAutonomousTurn(
    turnId: string,
    outcome: "turn_completed" | "turn_canceled" = "turn_completed",
  ): Promise<void> {
    const running = waitForAgentLifecycle(manager, agent.id, "running");
    client.session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    await running;
    const idle = waitForAgentLifecycle(manager, agent.id, "idle");
    client.session.pushEvent(
      outcome === "turn_canceled"
        ? { type: outcome, provider: "codex", turnId, reason: "interrupted" }
        : { type: outcome, provider: "codex", turnId },
    );
    await idle;
  }

  await runAutonomousTurn("clean-stop", "turn_canceled");
  expect(manager.getAgent(agent.id)?.attention).toEqual({ requiresAttention: false });
  expect(attention).toHaveLength(0);

  // A background task's output wakes the agent three times while nobody reads it.
  await runAutonomousTurn("wake-1");
  await runAutonomousTurn("wake-2");
  await runAutonomousTurn("wake-3");
  await runAutonomousTurn("unread-stop", "turn_canceled");
  expect(manager.getAgent(agent.id)?.attention.attentionTimestamp).toEqual(
    attention[0]?.attentionTimestamp,
  );
  // Each finish is reported, and all three belong to the same unread finish.
  const unreadFinish = attention[0]?.attentionTimestamp;
  expect(unreadFinish).toBeInstanceOf(Date);
  expect(attention).toEqual([
    { reason: "finished", attentionTimestamp: unreadFinish },
    { reason: "finished", attentionTimestamp: unreadFinish },
    { reason: "finished", attentionTimestamp: unreadFinish },
  ]);
  expect(toAgentPayload(manager.getAgent(agent.id)!)).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
  });

  // After the user reads the agent, its next finish is a new unread finish.
  await manager.clearAgentAttention(agent.id);
  await runAutonomousTurn("wake-4");
  expect(attention).toHaveLength(4);
  expect(attention[3]?.reason).toBe("finished");
  expect(attention[3]?.attentionTimestamp).not.toBe(unreadFinish);
});

test("streamAgent clears pending run when startTurn fails before a turn id exists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-start-turn-failure-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class FailsOnceBeforeTurnSession extends TestAgentSession {
    private attempt = 0;

    override async startTurn(): Promise<{ turnId: string }> {
      this.attempt += 1;
      if (this.attempt === 1) {
        throw new Error("Invalid request: missing field `text`");
      }
      return super.startTurn();
    }
  }

  class FailsOnceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly session = new FailsOnceBeforeTurnSession({
      provider: "codex",
      cwd: workdir,
    });

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return this.session;
    }

    async resumeSession(): Promise<AgentSession> {
      return this.session;
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new FailsOnceClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Start turn failure cleanup",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(
    manager.runAgent(agent.id, "fail before turn id", {
      clientMessageId: "rejected-prompt",
    }),
  ).rejects.toThrow("Invalid request: missing field `text`");
  expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
    {
      type: "user_message",
      text: "fail before turn id",
      clientMessageId: "rejected-prompt",
      messageId: "rejected-prompt",
    },
    { type: "assistant_message", text: "[System Error] Invalid request: missing field `text`" },
  ]);

  await expect(manager.runAgent(agent.id, "second turn")).resolves.toEqual(
    expect.objectContaining({
      sessionId: expect.any(String),
      canceled: false,
    }),
  );
});

test("canceling a pending Codex start settles as canceled without accepting its prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-cold-cancel-"));
  const threadLoaded = deferred<{ data: string[] }>();
  const appServer = createFakeCodexAppServer({ "thread/loaded/list": () => threadLoaded.promise });
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CodexAppServerAgentSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  const events: AgentStreamEvent[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_stream") events.push(event.event);
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    // Drain the stream: a fresh Codex agent has no session handle for runAgent before its first turn.
    const senderStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(
        agent.id,
        "Canceled prompt",
        { clientMessageId: "canceled-prompt" },
        senderStart,
      ),
    );
    void firstRun.catch(() => undefined);
    await appServer.waitForRequest("thread/loaded/list");
    const senderRejection = expect(senderStart.started).rejects.toThrow(
      "its prompt was not delivered",
    );
    const cancel = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    threadLoaded.resolve({ data: ["thread-1"] });
    await expect(cancel).resolves.toEqual({ status: "settled" });
    await expect(firstRun).resolves.toBeUndefined();
    await senderRejection;
    expect(manager.getAgent(agent.id)).toMatchObject({ lifecycle: "idle", lastError: undefined });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(events.map((event) => event.type)).toEqual(["timeline", "turn_canceled"]);
    // The canceled attempt stays in history like a rejected one, without being delivered.
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
      {
        type: "user_message",
        text: "Canceled prompt",
        clientMessageId: "canceled-prompt",
        messageId: "canceled-prompt",
      },
    ]);
    expect(appServer.requests().some((request) => request.method === "turn/start")).toBe(false);

    const nextRun = manager.runAgent(agent.id, "Next prompt", { clientMessageId: "next-prompt" });
    await appServer.waitForRequest("turn/start");
    appServer.startsTurn({ threadId: "thread-1", turnId: "next-turn" });
    appServer.completeTurn();
    await expect(nextRun).resolves.toMatchObject({ canceled: false });
    appServer.assertNoErrors();
  } finally {
    threadLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("stopping a Codex replacement of a stalled start clears replacement activity", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-replacement-cancel-"));
  const firstLoaded = deferred<{ data: string[] }>();
  const firstInterruptRequested = deferred<void>();
  const replacementLoaded = deferred<{ data: string[] }>();
  const replacementEntered = deferred<void>();
  let loadCount = 0;
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => {
      loadCount += 1;
      if (loadCount === 1) return firstLoaded.promise;
      replacementEntered.resolve();
      return replacementLoaded.promise;
    },
  });
  class ColdStartSession extends CodexAppServerAgentSession {
    override async interrupt(): Promise<void> {
      const interruption = super.interrupt();
      firstInterruptRequested.resolve();
      await interruption;
    }
  }
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ColdStartSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstRun = drainAsyncGenerator(manager.streamAgent(agent.id, "Original prompt"));
    await appServer.waitForRequest("thread/loaded/list");
    const replacement = manager.replaceAgentRun(agent.id, "Replacement prompt");
    await firstInterruptRequested.promise;
    firstLoaded.resolve({ data: ["thread-1"] });
    const replacementStream = await replacement;
    await expect(firstRun).resolves.toBeUndefined();
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("running");
    const replacementEvent = replacementStream.next();
    await replacementEntered.promise;
    const cancel = manager.cancelAgentRun(agent.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    replacementLoaded.resolve({ data: ["thread-1"] });
    await expect(cancel).resolves.toEqual({ status: "settled" });
    await expect(replacementEvent).resolves.toMatchObject({
      value: { type: "turn_canceled" },
    });
    await expect(replacementStream.next()).resolves.toMatchObject({ done: true });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(appServer.requests().some((request) => request.method === "turn/start")).toBe(false);
    appServer.assertNoErrors();
  } finally {
    firstLoaded.resolve({ data: ["thread-1"] });
    replacementLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stalled Codex start canceled by its replacement rejects its sender's start wait", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-codex-replaced-start-wait-"));
  const firstLoaded = deferred<{ data: string[] }>();
  const firstInterruptRequested = deferred<void>();
  let loadCount = 0;
  const appServer = createFakeCodexAppServer({
    "thread/loaded/list": () => {
      loadCount += 1;
      return loadCount === 1 ? firstLoaded.promise : { data: ["thread-1"] };
    },
  });
  class ColdStartSession extends CodexAppServerAgentSession {
    override async interrupt(): Promise<void> {
      const interruption = super.interrupt();
      firstInterruptRequested.resolve();
      await interruption;
    }
  }
  class ColdStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ColdStartSession(config, null, logger, async () => appServer.child);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ColdStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    rescueTimeouts: { interruptSessionMs: 10 },
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstStart = new ForegroundPromptStart(agent.id);
    const secondStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(agent.id, "First prompt", undefined, firstStart),
    );
    await appServer.waitForRequest("thread/loaded/list");
    const firstWait = firstStart.started;
    const replacement = manager.replaceAgentRun(agent.id, "Second prompt", undefined, secondStart);
    await firstInterruptRequested.promise;
    firstLoaded.resolve({ data: ["thread-1"] });
    const replacementStream = await replacement;
    await expect(firstRun).resolves.toBeUndefined();

    const secondWait = secondStart.started;
    const replacementDrained = drainAsyncGenerator(replacementStream);
    await appServer.waitForRequest("turn/start");
    appServer.startsTurn({ threadId: "thread-1", turnId: "second-turn" });
    await expect(secondWait).resolves.toBeUndefined();
    await expect(firstWait).rejects.toThrow("its prompt was not delivered");
    appServer.completeTurn();
    await replacementDrained;
    expect(appServer.requests().filter((request) => request.method === "turn/start")).toEqual([
      expect.objectContaining({
        params: expect.objectContaining({
          input: [expect.objectContaining({ text: "Second prompt" })],
        }),
      }),
    ]);
    appServer.assertNoErrors();
  } finally {
    firstLoaded.resolve({ data: ["thread-1"] });
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait follows its prompt across a stale-session retry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-start-wait-"));
  const releaseStart = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class StaleStartClient extends ResumeTrackingTestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
  }
  const client = new StaleStartClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const startedTurns: AgentStreamEvent[] = [];
  manager.subscribe((event) => {
    if (event.type === "agent_stream" && event.event.type === "turn_started") {
      startedTurns.push(event.event);
    }
  });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderWait = dispatchStarted(
      await startAgentRun(manager, agent.id, "Retry this prompt", logger, {
        runOptions: { clientMessageId: "stale-start-wait" },
      }),
    );
    releaseStart.resolve();
    await client.waitForRetryStart();
    await manager.waitForAgentEvent(agent.id);
    expect(client.resumeOverrides).toHaveLength(1);
    expect(startedTurns).toHaveLength(1);
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (item) => item.type === "user_message",
      ),
    ).toEqual([
      expect.objectContaining({ text: "Retry this prompt", clientMessageId: "stale-start-wait" }),
    ]);
    await expect(senderWait).resolves.toBeUndefined();
  } finally {
    releaseStart.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait follows its prompt when the session is stale before the wait begins", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-immediate-stale-start-"));
  const resumeEntered = deferred<void>();
  const releaseResume = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class StaleStartClient extends ResumeTrackingTestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      resumeEntered.resolve();
      await releaseResume.promise;
      return await super.resumeSession(handle, config);
    }
  }
  const client = new StaleStartClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const dispatch = await startAgentRun(manager, agent.id, "Retry this prompt", logger, {
      runOptions: { clientMessageId: "immediate-stale-start" },
    });
    // The stale start has failed and been cleared before the sender begins waiting.
    await resumeEntered.promise;
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    const senderWait = dispatchStarted(dispatch);
    releaseResume.resolve();
    await expect(senderWait).resolves.toBeUndefined();
    await client.waitForRetryStart();
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (item) => item.type === "user_message",
      ),
    ).toEqual([
      expect.objectContaining({
        text: "Retry this prompt",
        clientMessageId: "immediate-stale-start",
      }),
    ]);
  } finally {
    releaseResume.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["reload", "retry", "stale retry"])(
  "a sender's start wait rejects when its stale-session %s fails",
  async (failure) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-start-failure-"));
    const releaseStart = deferred<void>();
    class StaleStartSession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        await releaseStart.promise;
        throw new StaleProviderSessionError("stale-bridge");
      }
    }
    class FailedRetrySession extends TestAgentSession {
      override async startTurn(): Promise<{ turnId: string }> {
        if (failure === "stale retry") throw new StaleProviderSessionError("retry-bridge");
        throw new Error("retry failed");
      }
    }
    class FailedRetryClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new StaleStartSession(config);
      }
      override async resumeSession(): Promise<AgentSession> {
        if (failure === "reload") throw new Error("reload failed");
        return new FailedRetrySession({ provider: "codex", cwd: workdir });
      }
    }
    const manager = new AgentManager({ clients: { codex: new FailedRetryClient() }, logger });
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      const senderWait = dispatchStarted(
        await startAgentRun(manager, agent.id, "Retry this prompt", logger),
      );
      const rejection = expect(senderWait).rejects.toThrow(
        failure === "retry" ? "retry failed" : "is stale after its plugin reloaded",
      );
      releaseStart.resolve();
      await rejection;
    } finally {
      releaseStart.resolve();
      manager.prepareForShutdown();
      await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
      await manager.flushForShutdown();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a sender's start wait rejects when Stop cancels its pending stale-session retry", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-retry-stop-"));
  const releaseStart = deferred<void>();
  const retryEntered = deferred<void>();
  const retryCanceled = deferred<void>();
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw new StaleProviderSessionError("stale-bridge");
    }
  }
  class CanceledRetrySession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      retryEntered.resolve();
      await retryCanceled.promise;
      throw new AgentTurnStartCanceledError();
    }
    override async interrupt(): Promise<void> {
      retryCanceled.resolve();
    }
  }
  class RetryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
    override async resumeSession(): Promise<AgentSession> {
      return new CanceledRetrySession({ provider: "codex", cwd: workdir });
    }
  }
  const manager = new AgentManager({ clients: { codex: new RetryClient() }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderWait = dispatchStarted(
      await startAgentRun(manager, agent.id, "Retry this prompt", logger),
    );
    const rejection = expect(senderWait).rejects.toThrow("its prompt was not delivered");
    releaseStart.resolve();
    await retryEntered.promise;
    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    await rejection;
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([]);
  } finally {
    releaseStart.resolve();
    retryCanceled.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a sender's start wait never adopts an unlinked run after a stale start", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unlinked-start-"));
  const releaseStart = deferred<void>();
  const staleError = new StaleProviderSessionError("stale-bridge");
  class StaleStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      await releaseStart.promise;
      throw staleError;
    }
  }
  class RetryClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleStartSession(config);
    }
  }
  const manager = new AgentManager({ clients: { codex: new RetryClient() }, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const senderStart = new ForegroundPromptStart(agent.id);
    const firstRun = drainAsyncGenerator(
      manager.streamAgent(agent.id, "First prompt", undefined, senderStart),
    );
    const firstFailure = expect(firstRun).rejects.toBe(staleError);
    const rejection = expect(senderStart.started).rejects.toThrow(staleError.message);
    releaseStart.resolve();
    await firstFailure;
    try {
      await manager.reloadAgentSession(agent.id);
      const otherStart = new ForegroundPromptStart(agent.id);
      const otherRun = drainAsyncGenerator(
        manager.streamAgent(agent.id, "Another sender", undefined, otherStart),
      );
      await expect(otherStart.started).resolves.toBeUndefined();
      await otherRun;
    } finally {
      senderStart.end();
    }
    await rejection;
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (item) => item.type === "user_message",
      ),
    ).toEqual([]);
  } finally {
    releaseStart.resolve();
    manager.prepareForShutdown();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await manager.flushForShutdown();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("acknowledged cancellation settles a pending run before it has a turn id", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cancel-pending-start-"));
  const startEntered = deferred<void>();
  let rejectStart!: (error: Error) => void;
  const stalledStart = new Promise<{ turnId: string }>((_resolve, reject) => {
    rejectStart = reject;
  });

  class PendingStartSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      startEntered.resolve();
      return await stalledStart;
    }

    override async interrupt(): Promise<void> {}
  }

  class PendingStartClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PendingStartSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new PendingStartClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstRun = manager.runAgent(agent.id, "start a turn");
    void firstRun.catch(() => undefined);
    await startEntered.promise;

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.hasInFlightRun(agent.id)).toBe(true);

    await expect(manager.cancelAgentRun(agent.id)).resolves.toEqual({ status: "settled" });
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");

    rejectStart(new Error("released canceled start"));
    await expect(firstRun).rejects.toThrow("released canceled start");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    rejectStart(new Error("test cleanup"));
    if (manager.getAgent("00000000-0000-4000-8000-000000000132")) {
      await manager.closeAgent("00000000-0000-4000-8000-000000000132");
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiveAgent persists archivedAt and updatedAt before emitting closed state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const lifecycles: string[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agent.id) {
        lifecycles.push(event.agent.lifecycle);
      }
    },
    { agentId: agent.id, replayState: false },
  );

  const { archivedAt } = await manager.archiveAgent(agent.id);
  const stored = await storage.get(agent.id);

  expect(stored).toMatchObject({
    id: agent.id,
    archivedAt,
    lastStatus: "closed",
    requiresAttention: false,
    attentionReason: null,
    attentionTimestamp: null,
  });
  expect(
    Math.abs(new Date(stored!.updatedAt).getTime() - new Date(archivedAt).getTime()),
  ).toBeLessThanOrEqual(5);
  expect(lifecycles.slice(-2)).toEqual(["idle", "closed"]);
});

test("fires onAgentArchived for archived parent and cascaded children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-cascade-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const liveParent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const liveChild = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Child" },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: liveParent.id }, workspaceId: undefined },
  );

  await manager.archiveAgent(liveParent.id);
  expect([...archivedIds].sort()).toEqual([liveChild.id, liveParent.id].sort());
});

test("fires onAgentArchived for stored-only snapshot archives", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-hook-snapshot-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const archivedIds: string[] = [];
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  manager.setAgentArchivedCallback((agentId) => {
    archivedIds.push(agentId);
  });

  const storedOnly = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Stored only",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.closeAgent(storedOnly.id);

  await manager.archiveSnapshot(storedOnly.id, new Date().toISOString());
  expect(archivedIds).toEqual([storedOnly.id]);
});

test("AgentManager owns archivedQueueIds across failed clear, racing reopen, and startup cleanup", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-queue-ids-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  let clearAttempt = 0;
  let releaseFailedClear!: () => void;
  let clearStarted!: () => void;
  const clearInFlight = new Promise<void>((resolve) => {
    clearStarted = resolve;
  });
  manager.setArchivedQueueBoundary({
    pendingIds: () => ["m-initial"],
    clearArchived: async () => {
      clearAttempt += 1;
      if (clearAttempt === 1) {
        clearStarted();
        await new Promise<void>((resolve) => {
          releaseFailedClear = resolve;
        });
        return { cleared: false, unclearedIds: ["m-initial", "m-racing"] };
      }
      return { cleared: true };
    },
  });

  const agent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Target" },
    undefined,
    { workspaceId: undefined },
  );

  // Start archive whose SQLite clear fails while an unarchiveSnapshot races behind it.
  const archivePromise = manager.archiveAgent(agent.id);
  await clearInFlight;
  const unarchivePromise = manager.unarchiveSnapshot(agent.id);
  releaseFailedClear();
  await archivePromise;
  expect(await unarchivePromise).toBe(true);

  // Disk stays unarchived (archivedAt: null) while retaining both initial and racing uncleared IDs.
  const afterReopen = await storage.get(agent.id);
  expect(afterReopen?.archivedAt).toBeNull();
  expect(afterReopen?.archivedQueueIds).toEqual(["m-initial", "m-racing"]);

  // Startup purge cleanup removes only the confirmed purged IDs without clobbering active state.
  await manager.removeArchivedQueueIds(agent.id, ["m-initial", "m-racing"]);
  const afterStartupCleanup = await storage.get(agent.id);
  expect(afterStartupCleanup?.archivedAt).toBeNull();
  expect(afterStartupCleanup?.archivedQueueIds).toBeUndefined();

  // Normal archive with successful clear leaves no lingering archivedQueueIds on disk.
  await manager.archiveAgent(agent.id);
  const afterCleanArchive = await storage.get(agent.id);
  expect(afterCleanArchive?.archivedAt).not.toBeNull();
  expect(afterCleanArchive?.archivedQueueIds).toBeUndefined();
});

test("startup purge cleanup removes only confirmed purged IDs and never wipes a concurrent failed archive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-startup-purge-ids-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  manager.setArchivedQueueBoundary({
    pendingIds: () => ["m-new-failed"],
    clearArchived: async () => ({ cleared: false, unclearedIds: ["m-new-failed"] }),
  });

  const agent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Concurrent Archive Target" },
    undefined,
    { workspaceId: undefined },
  );
  // Pre-restart stale ID sits on disk before startup; a post-start archive then fails to clear m-new-failed.
  await storage.setArchivedQueueIds(agent.id, ["m-old-purged"]);
  await manager.archiveAgent(agent.id);
  expect((await storage.get(agent.id))?.archivedQueueIds).toEqual(["m-old-purged", "m-new-failed"]);

  // Startup cleanup for the old purged ID must remove only m-old-purged and preserve m-new-failed.
  await manager.removeArchivedQueueIds(agent.id, ["m-old-purged"]);
  expect((await storage.get(agent.id))?.archivedQueueIds).toEqual(["m-new-failed"]);
});

test("native archive and restore release the loaded session writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-native-archive-writer-"));
  class WriterClient extends NativeArchiveRecordingClient {
    session: CloseRecordingTestAgentSession | undefined;
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new CloseRecordingTestAgentSession(config);
      return this.session;
    }
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return this.createSession({ provider: "codex", cwd: workdir, ...config });
    }
    override async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.archiveNativeSession(handle);
    }
    override async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      if (!this.session?.closed) throw new Error("native thread has an active writer");
      await super.unarchiveNativeSession(handle);
    }
  }
  const client = new WriterClient();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.archiveAgent(agent.id);
    expect(client.archivedHandles).toHaveLength(1);
    // Opening archived history can retain a writer, including records archived by older daemons.
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
    await manager.unarchiveSnapshot(agent.id);
    expect(client.unarchivedHandles).toHaveLength(1);
    expect((await storage.get(agent.id))?.archivedAt).toBeNull();
    expect(client.session?.closed).toBe(true);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    expect(client.session?.closed).toBe(false);
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("importing archived history preserves the last effective thinking option", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "agent-archived-history-thinking-"));
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const agentId = randomUUID();
  const sessionId = "archived-thread";
  const timestamp = new Date().toISOString();
  const runtimeInfo = { provider: "codex", sessionId, thinkingOptionId: "low" };
  const reply = { type: "assistant_message", text: "Archived reply" } as const;

  class HistorySession extends TestAgentSession {
    override async getRuntimeInfo() {
      return { ...(await super.getRuntimeInfo()), thinkingOptionId: null };
    }

    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield { type: "timeline", provider: "codex", item: reply };
    }
  }

  class HistoryClient extends TestAgentClient {
    override async resumeSession(): Promise<AgentSession> {
      return new HistorySession({ provider: "codex", cwd });
    }
  }

  const manager = new AgentManager({
    clients: { codex: new HistoryClient() },
    registry: storage,
    logger,
  });
  try {
    await storage.upsert({
      id: agentId,
      provider: "codex",
      cwd,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: timestamp,
      lastStatus: "closed",
      labels: {},
      metadata: {},
      config: { provider: "codex", cwd },
      persistence: { provider: "codex", sessionId },
      runtimeInfo,
    });

    const source = await loadAgentHistory(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
      purpose: "history",
    });

    expect(await readAllAgentTimelineItems(manager, agentId)).toEqual([reply]);
    expect(source.kind === "live" && toAgentPayload(source.agent).effectiveThinkingOptionId).toBe(
      "low",
    );
    expect((await storage.get(agentId))?.runtimeInfo).toEqual(runtimeInfo);
  } finally {
    await manager.closeAgent(agentId);
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe("native archive across Codex profiles sharing a thread", () => {
  const SHARED_STORE_KEY = "codex:shared";

  class SharedStoreProfileClient extends NativeArchiveRecordingClient {
    private readonly pauseOnArchive?: (handle: AgentPersistenceHandle) => Promise<void> | undefined;
    private readonly liveHandle?: Omit<AgentPersistenceHandle, "provider">;

    constructor(
      provider: AgentProvider,
      options?: {
        pauseOnArchive?: (handle: AgentPersistenceHandle) => Promise<void> | undefined;
        liveHandle?: Omit<AgentPersistenceHandle, "provider">;
      },
    ) {
      super(provider);
      this.pauseOnArchive = options?.pauseOnArchive;
      this.liveHandle = options?.liveHandle;
    }

    nativeSessionStoreKey() {
      return SHARED_STORE_KEY;
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const liveHandle = this.liveHandle;
      if (!liveHandle) return super.createSession(config);
      const provider = this.provider;
      return new (class extends TestAgentSession {
        override describePersistence(): AgentPersistenceHandle {
          return { provider, ...liveHandle };
        }
      })(config);
    }

    override async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
      await this.pauseOnArchive?.(handle);
      await super.archiveNativeSession(handle);
    }
  }

  async function setup(
    pauseAt?: "archive" | "restore write",
    previous = false,
    options?: {
      pauseOnArchive?: (handle: AgentPersistenceHandle) => Promise<void> | undefined;
      liveFirst?: boolean;
      extraClients?: Record<string, AgentClient>;
    },
  ) {
    const cwd = mkdtempSync(join(tmpdir(), "agent-shared-thread-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    const paused = deferred<void>();
    const resume = deferred<void>();
    onTestFinished(() => resume.resolve());

    const pauseOnArchive =
      options?.pauseOnArchive ??
      (pauseAt === "archive"
        ? async (handle: AgentPersistenceHandle) => {
            if (handle.nativeHandle === "shared") {
              paused.resolve();
              await resume.promise;
            }
          }
        : undefined);

    class RestoreStorage extends AgentStorage {
      override async upsert(record: StoredAgentRecord): Promise<void> {
        if (pauseAt === "restore write" && record.archivedAt === null) {
          paused.resolve();
          await resume.promise;
        }
        await super.upsert(record);
      }
    }

    const storage = new RestoreStorage(join(cwd, "agents"), logger);
    const personal = new SharedStoreProfileClient("codex", {
      pauseOnArchive,
      liveHandle: options?.liveFirst
        ? { sessionId: "live-session", nativeHandle: "shared" }
        : undefined,
    });
    const work = new SharedStoreProfileClient("codex-work", { pauseOnArchive });
    const manager = new AgentManager({
      clients: { codex: personal, "codex-work": work, ...options?.extraClients },
      registry: storage,
      logger,
    });
    const stamp = "2026-01-01T00:00:00.000Z";
    const base = {
      cwd,
      createdAt: stamp,
      updatedAt: stamp,
      labels: {},
      metadata: {},
      lastStatus: "closed",
    } as const;
    const first = options?.liveFirst
      ? (
          await manager.createAgent({ provider: "codex", cwd }, undefined, {
            workspaceId: undefined,
          })
        ).id
      : randomUUID();
    const second = randomUUID();
    const other = randomUUID();
    const shared = { provider: work.provider, sessionId: "work-session", nativeHandle: "shared" };
    if (!options?.liveFirst) {
      await storage.upsert({
        ...base,
        id: first,
        archivedAt: pauseAt === "restore write" ? stamp : undefined,
        provider: personal.provider,
        persistence: {
          provider: personal.provider,
          sessionId: "personal-session",
          nativeHandle: "shared",
        },
      });
    }
    await storage.upsert({
      ...base,
      id: second,
      archivedAt: stamp,
      provider: work.provider,
      persistence: previous ? { provider: work.provider, sessionId: "new" } : shared,
      previousSessions: previous ? [shared] : undefined,
    });
    await storage.upsert({
      ...base,
      id: other,
      provider: work.provider,
      persistence: { provider: work.provider, sessionId: "other" },
    });
    return {
      cwd,
      stamp,
      base,
      manager,
      storage,
      personal,
      work,
      first,
      second,
      other,
      paused,
      resume,
      shared,
    };
  }

  test("restore waits for native archive without blocking another thread", async () => {
    const f = await setup("archive");
    const archive = f.manager.archiveAgent(f.first);
    await f.paused.promise;
    const restore = f.manager.unarchiveSnapshot(f.second);
    await f.manager.archiveAgent(f.other);
    const duringArchive = await f.storage.get(f.second);
    const earlyRestores = [...f.work.unarchivedHandles];
    f.resume.resolve();
    await Promise.all([archive, restore]);

    expect(f.work.archivedHandles).toEqual([{ provider: "codex-work", sessionId: "other" }]);
    expect(duringArchive?.archivedAt).toEqual(expect.any(String));
    expect(earlyRestores).toEqual([]);
    expect(f.personal.archivedHandles).toHaveLength(1);
    expect(f.work.unarchivedHandles).toEqual([f.shared]);
    expect((await f.storage.get(f.second))?.archivedAt).toBeNull();
  });

  test.each(["current", "previous"])(
    "archive respects a restored %s session while its owner is being persisted",
    async (owner) => {
      const f = await setup("restore write", owner === "previous");
      const restore = f.manager.unarchiveSnapshot(f.second);
      await f.paused.promise;
      const archive = f.manager.archiveSnapshot(f.first, new Date().toISOString());
      await f.manager.archiveAgent(f.other);
      f.resume.resolve();
      await Promise.all([restore, archive]);

      expect(f.work.unarchivedHandles).toContainEqual(f.shared);
      expect(f.personal.archivedHandles).toEqual([]);
      expect((await f.storage.get(f.first))?.archivedAt).toEqual(expect.any(String));
      expect((await f.storage.get(f.second))?.archivedAt).toBeNull();
    },
  );

  test.each(["disabled", "remapped"])(
    "rejects a queued restore when its profile is %s",
    async (change) => {
      const f = await setup("archive");
      const archive = f.manager.archiveAgent(f.first);
      await f.paused.promise;
      const restore = f.manager.unarchiveSnapshot(f.second);
      await f.manager.archiveAgent(f.other);
      const replacement = new NativeArchiveRecordingClient("codex-work");
      f.manager.updateProviderRegistry({
        providerDefinitions: {},
        clients: {
          codex: f.personal,
          ...(change === "disabled" ? {} : { "codex-work": replacement }),
        },
      });
      f.resume.resolve();
      await expect(restore).rejects.toThrow("Native session store changed");
      await archive;
      expect(replacement.unarchivedHandles).toEqual([]);
      expect((await f.storage.get(f.second))?.archivedAt).toEqual(expect.any(String));
      f.manager.updateProviderRegistry({
        providerDefinitions: {},
        clients: { codex: f.personal, "codex-work": f.work },
      });
      await expect(f.manager.unarchiveSnapshot(f.second)).resolves.toBe(true);
    },
  );

  test("failed native restore leaves the shared thread available for retry", async () => {
    const f = await setup();
    await f.manager.archiveAgent(f.first);
    f.work.unarchiveFailure = new Error("restore failed");
    await expect(f.manager.unarchiveSnapshot(f.second)).rejects.toThrow("restore failed");
    expect((await f.storage.get(f.second))?.archivedAt).toEqual(expect.any(String));

    f.work.unarchiveFailure = null;
    await expect(f.manager.unarchiveSnapshot(f.second)).resolves.toBe(true);
    expect(f.work.unarchivedHandles).toEqual([f.shared, f.shared]);
    expect((await f.storage.get(f.second))?.archivedAt).toBeNull();
  });

  test("disabling a previous profile while waiting still archives the unchanged current profile", async () => {
    const f = await setup("archive");
    const firstArchive = f.manager.archiveAgent(f.first);
    await f.paused.promise;

    const switched = randomUUID();
    const currentHandle = {
      provider: f.personal.provider,
      sessionId: "switched-current",
      nativeHandle: "current-only",
    };
    const previousHandle = {
      provider: f.work.provider,
      sessionId: "switched-previous",
      nativeHandle: "shared",
    };
    await f.storage.upsert({
      ...f.base,
      id: switched,
      provider: f.personal.provider,
      persistence: currentHandle,
      previousSessions: [previousHandle],
    });

    const queuedArchive = f.manager.archiveAgent(switched);
    await f.manager.archiveAgent(f.other);
    f.manager.updateProviderRegistry({
      providerDefinitions: {},
      clients: { codex: f.personal },
    });
    f.resume.resolve();
    await Promise.all([firstArchive, queuedArchive]);

    expect(f.personal.archivedHandles).toContainEqual(currentHandle);
    expect(f.work.archivedHandles).not.toContainEqual(previousHandle);
  });

  test("live agent archive serializes with restore without blocking unrelated providers or another manager", async () => {
    const unrelatedProvider = new NativeArchiveRecordingClient("opencode");
    const f = await setup("archive", false, {
      liveFirst: true,
      extraClients: { opencode: unrelatedProvider },
    });
    expect(f.manager.getAgent(f.first)).not.toBeNull();

    // Separate AgentManager instance in the same process sharing the same store+thread key.
    const otherStorage = new AgentStorage(join(f.cwd, "other-agents"), logger);
    const otherClient = new SharedStoreProfileClient("codex");
    const otherManager = new AgentManager({
      clients: { codex: otherClient },
      registry: otherStorage,
      logger,
    });

    const unrelated = randomUUID();
    await f.storage.upsert({
      ...f.base,
      id: unrelated,
      provider: unrelatedProvider.provider,
      persistence: { provider: unrelatedProvider.provider, sessionId: "opencode-session" },
    });
    const otherManagerAgent = randomUUID();
    await otherStorage.upsert({
      ...f.base,
      id: otherManagerAgent,
      provider: otherClient.provider,
      persistence: {
        provider: otherClient.provider,
        sessionId: "other-manager-session",
        nativeHandle: "shared",
      },
    });

    const archive = f.manager.archiveAgent(f.first);
    await f.paused.promise;
    const restore = f.manager.unarchiveSnapshot(f.second);

    // Unrelated provider (no nativeSessionStoreKey) and a separate AgentManager instance proceed immediately.
    await f.manager.archiveAgent(unrelated);
    await otherManager.archiveAgent(otherManagerAgent);

    const duringArchive = await f.storage.get(f.second);
    const earlyRestores = [...f.work.unarchivedHandles];
    f.resume.resolve();
    await Promise.all([archive, restore]);

    expect(unrelatedProvider.archivedHandles).toEqual([
      { provider: "opencode", sessionId: "opencode-session" },
    ]);
    expect(otherClient.archivedHandles).toEqual([
      { provider: "codex", sessionId: "other-manager-session", nativeHandle: "shared" },
    ]);
    expect(duringArchive?.archivedAt).toEqual(expect.any(String));
    expect(earlyRestores).toEqual([]);
    expect(f.personal.archivedHandles).toEqual([
      expect.objectContaining({
        provider: "codex",
        sessionId: "live-session",
        nativeHandle: "shared",
      }),
    ]);
    expect(f.work.unarchivedHandles).toEqual([f.shared]);
    expect((await f.storage.get(f.first))?.archivedAt).toEqual(expect.any(String));
    expect((await f.storage.get(f.second))?.archivedAt).toBeNull();
  });

  test("opposite-order shared threads acquire locks concurrently without deadlocking", async () => {
    const pausedA = deferred<void>();
    const resumeA = deferred<void>();
    const pausedB = deferred<void>();
    const resumeB = deferred<void>();
    onTestFinished(() => {
      resumeA.resolve();
      resumeB.resolve();
    });

    const f = await setup(undefined, false, {
      pauseOnArchive: async (handle) => {
        if (handle.sessionId === "block-a") {
          pausedA.resolve();
          await resumeA.promise;
        }
        if (handle.sessionId === "block-b") {
          pausedB.resolve();
          await resumeB.promise;
        }
      },
    });

    const blockerA = randomUUID();
    const blockerB = randomUUID();
    const ab = randomUUID();
    const ba = randomUUID();
    const other2 = randomUUID();
    await f.storage.upsert({
      ...f.base,
      id: blockerA,
      provider: f.personal.provider,
      persistence: {
        provider: f.personal.provider,
        sessionId: "block-a",
        nativeHandle: "thread-a",
      },
    });
    await f.storage.upsert({
      ...f.base,
      id: blockerB,
      provider: f.work.provider,
      persistence: { provider: f.work.provider, sessionId: "block-b", nativeHandle: "thread-b" },
    });
    await f.storage.upsert({
      ...f.base,
      id: ba,
      archivedAt: f.stamp,
      provider: f.work.provider,
      persistence: { provider: f.work.provider, sessionId: "ba-b", nativeHandle: "thread-b" },
      previousSessions: [
        { provider: f.personal.provider, sessionId: "ba-a", nativeHandle: "thread-a" },
      ],
    });
    await f.storage.upsert({
      ...f.base,
      id: other2,
      provider: f.work.provider,
      persistence: { provider: f.work.provider, sessionId: "other-2" },
    });

    // Hold both individual thread locks before queueing two operations that list the threads in opposite orders.
    const holdA = f.manager.archiveAgent(blockerA);
    const holdB = f.manager.archiveAgent(blockerB);
    await Promise.all([pausedA.promise, pausedB.promise]);

    await f.storage.upsert({
      ...f.base,
      id: ab,
      provider: f.personal.provider,
      persistence: { provider: f.personal.provider, sessionId: "ab-a", nativeHandle: "thread-a" },
      previousSessions: [
        { provider: f.work.provider, sessionId: "ab-b", nativeHandle: "thread-b" },
      ],
    });

    const abArchived = deferred<void>();
    const unsubscribe = f.storage.onRecordChange((change) => {
      if (change.next?.id === ab && change.next.archivedAt) abArchived.resolve();
    });
    onTestFinished(unsubscribe);

    const archiveAB = f.manager.archiveAgent(ab);
    await abArchived.promise;
    unsubscribe();
    // Let the queued archive finish entering its lock queue before starting the opposite-order restore.
    await f.manager.archiveAgent(f.other);

    // Wait for `restoreBA` to complete its final handle ownership check (`thread-a`) before
    // flushing its continuation into `withNativeArchiveLocks`, ensuring both operations overlap on the locks.
    const restoreCheckedLastHandle = deferred<void>();
    const origListByProviderSession = f.storage.listByProviderSession.bind(f.storage);
    const listSpy = vi
      .spyOn(f.storage, "listByProviderSession")
      .mockImplementation(async (provider, handle, opts) => {
        const result = await origListByProviderSession(provider, handle, opts);
        if (handle === "thread-a") restoreCheckedLastHandle.resolve();
        return result;
      });
    onTestFinished(() => listSpy.mockRestore());

    const restoreBA = f.manager.unarchiveSnapshot(ba);
    await restoreCheckedLastHandle.promise;
    listSpy.mockRestore();
    // One unrelated storage-backed archive guarantees `restoreBA` has synchronously queued on the lock.
    await f.manager.archiveAgent(other2);

    resumeA.resolve();
    resumeB.resolve();
    await Promise.all([holdA, holdB, archiveAB, restoreBA]);

    expect((await f.storage.get(ab))?.archivedAt).toEqual(expect.any(String));
    expect((await f.storage.get(ba))?.archivedAt).toBeNull();
    expect(f.personal.unarchivedHandles).toEqual([
      { provider: "codex", sessionId: "ba-a", nativeHandle: "thread-a" },
    ]);
    expect(f.work.unarchivedHandles).toEqual([
      { provider: "codex-work", sessionId: "ba-b", nativeHandle: "thread-b" },
    ]);
  });
});

test("unarchiveSnapshot skips native provider unarchive for active records", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-active-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Active unarchive target",
    },
    undefined,
    { workspaceId: undefined },
  );

  const unarchived = await manager.unarchiveSnapshot(agent.id);

  expect(unarchived).toBe(false);
  expect(client.unarchivedHandles).toEqual([]);
});

test("unarchiveSnapshot unarchives native provider storage before clearing archivedAt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive target",
    },
    undefined,
    {
      workspaceId: undefined,
      labels: { [PARENT_AGENT_ID_LABEL]: "archived-parent", retained: "yes" },
    },
  );
  await manager.archiveAgent(agent.id);
  client.readArchivedAtDuringUnarchive = async () => (await storage.get(agent.id))?.archivedAt;

  const unarchived = await manager.unarchiveSnapshot(agent.id, {
    workspaceId: "ws-restored",
    labels: { [PARENT_AGENT_ID_LABEL]: null, source: "reimport" },
  });
  const stored = await storage.get(agent.id);

  expect(unarchived).toBe(true);
  expect(client.archivedHandles).toHaveLength(1);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(client.archivedAtDuringUnarchive).toEqual(expect.any(String));
  expect(stored?.archivedAt).toBeNull();
  expect(stored?.workspaceId).toBe("ws-restored");
  expect(stored?.labels).toEqual({ retained: "yes", source: "reimport" });
});

test("unarchiveSnapshotByHandle unarchives native provider storage for the matched snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-handle-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive by handle target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  const archived = await storage.get(agent.id);
  if (!archived?.persistence) {
    throw new Error("expected archived snapshot to have persistence");
  }

  await manager.unarchiveSnapshotByHandle(archived.persistence);

  const stored = await storage.get(agent.id);
  expect(client.unarchivedHandles).toEqual(client.archivedHandles);
  expect(stored?.archivedAt).toBeNull();
});

test("unarchiveSnapshot keeps the stored record archived when native unarchive fails", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-native-unarchive-failure-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Native unarchive failure target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  client.unarchiveFailure = new Error("provider still archived");

  await expect(manager.unarchiveSnapshot(agent.id)).rejects.toThrow("provider still archived");

  const stored = await storage.get(agent.id);
  expect(stored?.archivedAt).toEqual(expect.any(String));
  expect(client.unarchivedHandles).toHaveLength(1);
});

test("clearAgentAttention is a no-op for live archived agents loaded for history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-attention-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archived attention target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  const archivedRecord = await storage.get(agent.id);
  if (!archivedRecord) throw new Error("expected archived agent record");
  await storage.upsert({
    ...archivedRecord,
    requiresAttention: true,
    attentionReason: "finished",
    attentionTimestamp: archivedRecord.updatedAt,
  });
  await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });

  const emitted: Array<{ id: string; lifecycle: string }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        emitted.push({
          id: event.agent.id,
          lifecycle: event.agent.lifecycle,
        });
      }
    },
    { replayState: false },
  );
  try {
    await manager.clearAgentAttention(agent.id);
  } finally {
    unsubscribe();
  }

  expect(emitted).toEqual([]);
  expect((await storage.get(agent.id))?.requiresAttention).toBe(true);
});

test("unarchiveSnapshot suppresses intermediate archived close state unless native unarchive fails", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-close-emit-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const client = new NativeArchiveRecordingClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Archived history runtime target",
    },
    undefined,
    { workspaceId: undefined },
  );
  await manager.archiveAgent(agent.id);
  await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });

  const emittedOnSuccess: Array<{ kind: string; archivedAt?: string | null }> = [];
  let emittedDuringNativeUnarchive = -1;
  client.readArchivedAtDuringUnarchive = async () => {
    emittedDuringNativeUnarchive = emittedOnSuccess.length;
    return (await storage.get(agent.id))?.archivedAt;
  };
  const unsubSuccess = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agent.id) {
        emittedOnSuccess.push({ kind: "agent_state" });
      }
      if (event.type === "stored_agent_updated" && event.record.id === agent.id) {
        emittedOnSuccess.push({
          kind: "stored_agent_updated",
          archivedAt: event.record.archivedAt,
        });
      }
    },
    { replayState: false },
  );
  try {
    await manager.unarchiveSnapshot(agent.id);
  } finally {
    unsubSuccess();
  }

  expect(emittedDuringNativeUnarchive).toBe(0);
  expect(emittedOnSuccess).toEqual([{ kind: "stored_agent_updated", archivedAt: null }]);
  expect((await storage.get(agent.id))?.archivedAt).toBeNull();

  // Re-archive and load history again, then verify failure re-emits the closed archived state.
  await manager.archiveSnapshot(agent.id, new Date().toISOString());
  const archivedAgain = await storage.get(agent.id);
  await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
  client.unarchiveFailure = new Error("native unarchive failed");

  const emittedOnFailure: Array<{ lifecycle: string }> = [];
  const unsubFailure = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agent.id) {
        emittedOnFailure.push({ lifecycle: event.agent.lifecycle });
      }
    },
    { replayState: false },
  );
  try {
    await expect(manager.unarchiveSnapshot(agent.id)).rejects.toThrow("native unarchive failed");
  } finally {
    unsubFailure();
  }

  expect(emittedOnFailure).toEqual([{ lifecycle: "closed" }]);
  expect((await storage.get(agent.id))?.archivedAt).toBe(archivedAgain?.archivedAt);
});

test("archiveAgent cascade archives in-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-contract-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });

  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const unrelated = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Unrelated",
    },
    undefined,
    { workspaceId: undefined },
  );

  await manager.archiveAgent(parent.id);

  const storedParent = await storage.get(parent.id);
  const storedChild = await storage.get(child.id);
  const storedUnrelated = await storage.get(unrelated.id);

  expectArchivedAgentRecord(storedParent, "closed");
  expectArchivedAgentRecord(storedChild, "closed");
  expect(storedUnrelated?.archivedAt).toBeUndefined();
});

test("archiveAgent detaches an open same-workspace child instead of cascading", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false",
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "true",
      },
    },
  );

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
  expect(storedChild?.labels[DESKTOP_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(storedChild?.labels[MOBILE_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
  expect(manager.getAgent(child.id)?.id).toBe(child.id);
});

test("archiveAgent detaches a cross-workspace child even when its tab is closed", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-cross-workspace-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Cross-workspace child" },
    undefined,
    {
      workspaceId: "workspace-b",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [DESKTOP_OPEN_AGENT_TAB_LABEL]: "false",
      },
    },
  );

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.workspaceId).toBe("workspace-b");
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test.each([
  { workspaceId: "workspace-b", open: "false" },
  { workspaceId: "workspace-a", open: "true" },
])(
  "archiveAgent publishes stored survivor detach updates ($workspaceId, open=$open)",
  async ({ workspaceId, open }) => {
    const artifacts = join(process.cwd(), ".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const workdir = mkdtempSync(join(artifacts, "stored-child-detach-"));
    onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      logger,
    });
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Parent" },
      undefined,
      { workspaceId: "workspace-a" },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Closed cross-workspace child" },
      undefined,
      {
        workspaceId,
        labels: {
          [PARENT_AGENT_ID_LABEL]: parent.id,
          [DESKTOP_OPEN_AGENT_TAB_LABEL]: open,
          team: "ios",
        },
      },
    );
    await manager.closeAgent(child.id);
    // Unfiltered, as a session subscribes: a closed survivor's update must reach every client.
    const emittedLabels: Array<Record<string, string>> = [];
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type === "stored_agent_updated" && event.record.id === child.id) {
          emittedLabels.push(event.record.labels ?? {});
        }
      },
      { replayState: false },
    );

    await manager.archiveAgent(parent.id);
    await manager.flush();
    unsubscribe();

    const expectedLabels = { team: "ios" };
    const storedChild = await storage.get(child.id);
    expect(storedChild?.archivedAt).toBeUndefined();
    expect(storedChild?.labels).toEqual(expectedLabels);
    expect(emittedLabels).toEqual([expectedLabels]);

    // The child is already detached; repeating detach has nothing to sever.
    const detached = await manager.detachAgent(child.id);
    expect(detached.previousParentAgentId).toBeNull();
    expect(detached.record.labels).toEqual(expectedLabels);
  },
);

test("archiveAgent re-reads a child before deciding whether to cascade", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-fresh-child-"));

  class ChildOpensAfterCascadeListStorage extends AgentStorage {
    parentId: string | null = null;
    childId: string | null = null;

    override async listActive(): Promise<StoredAgentRecord[]> {
      const records = await super.listActive();
      const parent = this.parentId ? await super.get(this.parentId) : null;
      const staleChild = records.find((record) => record.id === this.childId);
      if (parent?.archivedAt && staleChild) {
        await super.upsert({
          ...staleChild,
          labels: { ...staleChild.labels, [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
        });
      }
      return records;
    }
  }

  const storage = new ChildOpensAfterCascadeListStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Late-open child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: {
        [PARENT_AGENT_ID_LABEL]: parent.id,
        [MOBILE_OPEN_AGENT_TAB_LABEL]: "false",
      },
    },
  );
  storage.parentId = parent.id;
  storage.childId = child.id;

  await manager.archiveAgent(parent.id);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cannot overtake a received child open-tab update", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-open-race-"));
  const markerWriteStarted = deferred<void>();
  const releaseMarkerWrite = deferred<void>();

  class BlockingOpenMarkerStorage extends AgentStorage {
    childId: string | null = null;

    override async applySnapshot(
      agent: ManagedAgent,
      options?: Parameters<AgentStorage["applySnapshot"]>[1],
    ): Promise<void> {
      const fields = options?.pendingFields;
      if (
        agent.id === this.childId &&
        fields &&
        "labels" in fields &&
        fields.labels[MOBILE_OPEN_AGENT_TAB_LABEL] === "true"
      ) {
        markerWriteStarted.resolve();
        await releaseMarkerWrite.promise;
      }
      await super.applySnapshot(agent, options);
    }
  }

  const storage = new BlockingOpenMarkerStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Parent" },
    undefined,
    { workspaceId: "workspace-a" },
  );
  const child = await manager.createAgent(
    { provider: "codex", cwd: workdir, title: "Opening child" },
    undefined,
    {
      workspaceId: "workspace-a",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
    },
  );
  storage.childId = child.id;

  const markOpen = manager.updateAgentMetadata(child.id, {
    labels: { [MOBILE_OPEN_AGENT_TAB_LABEL]: "true" },
  });
  let archiveParent: ReturnType<AgentManager["archiveAgent"]>;
  try {
    await Promise.race([
      markerWriteStarted.promise,
      markOpen.then(() => {
        throw new Error("Open-tab update completed without reaching the blocked write");
      }),
    ]);
    expect(manager.getAgent(child.id)!.labels[MOBILE_OPEN_AGENT_TAB_LABEL]).toBeUndefined();
    archiveParent = manager.archiveAgent(parent.id);
  } finally {
    releaseMarkerWrite.resolve();
  }
  await Promise.all([markOpen, archiveParent]);

  const storedChild = await storage.get(child.id);
  expect(storedChild?.archivedAt).toBeUndefined();
  expect(storedChild?.labels[PARENT_AGENT_ID_LABEL]).toBeUndefined();
});

test("archiveAgent cascade closes a running child runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-running-child-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const finishRun = deferred<void>();

  class RunningChildSession extends TestAgentSession {
    closeCalled = false;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "running-child-turn";
      void (async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        await finishRun.promise;
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      })();
      return { turnId };
    }

    override async close(): Promise<void> {
      this.closeCalled = true;
    }
  }

  class RunningChildClient extends TestAgentClient {
    readonly sessions: RunningChildSession[] = [];

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new RunningChildSession(config);
      this.sessions.push(session);
      return session;
    }
  }

  const client = new RunningChildClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Running Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const childSession = client.sessions[1];
  const childLifecycleEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === child.id) {
        childLifecycleEvents.push(event.agent.lifecycle);
      }
    },
    { agentId: child.id, replayState: false },
  );
  const childRun = manager.streamAgent(child.id, "keep running");
  const drainChildRun = (async () => {
    for await (const _event of childRun) {
      // Drain the foreground turn while archive closes it.
    }
  })();

  await manager.waitForAgentRunStart(child.id);

  await manager.archiveAgent(parent.id);
  finishRun.resolve();
  await drainChildRun;
  unsubscribe();

  expect(childSession?.closeCalled).toBe(true);
  expect(manager.getAgent(child.id)).toBeNull();
  expect(childLifecycleEvents).toContain("closed");
});

test("archiveAgent cascade archives off-memory children with the full archive contract", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-off-memory-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(child.id);

  await manager.archiveAgent(parent.id);

  expectArchivedAgentRecord(await storage.get(child.id), "idle");
});

test("archiveAgent cascade notifies subscribers for in-memory and off-memory children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-notifications-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const inMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "In-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const offMemoryChild = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Off-memory Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  const managerInternals = manager as unknown as {
    agents: Map<string, unknown>;
  };
  managerInternals.agents.delete(offMemoryChild.id);
  const cascadedChildEvents: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        if (event.agent.id === inMemoryChild.id || event.agent.id === offMemoryChild.id) {
          cascadedChildEvents.push(event.agent.id);
        }
        return;
      }
      if (event.type === "stored_agent_updated") {
        if (event.record.id === inMemoryChild.id || event.record.id === offMemoryChild.id) {
          cascadedChildEvents.push(event.record.id);
        }
      }
    },
    { replayState: false },
  );

  await manager.archiveAgent(parent.id);
  unsubscribe();

  expect({
    inMemoryChildNotified: cascadedChildEvents.includes(inMemoryChild.id),
    offMemoryChildNotified: cascadedChildEvents.includes(offMemoryChild.id),
  }).toEqual({
    inMemoryChildNotified: true,
    offMemoryChildNotified: true,
  });
});

test("archiveAgent cascade surfaces partial child archive failures", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-cascade-partial-failure-"));
  const storagePath = join(workdir, "agents");
  let failingChildId: string | null = null;

  class FailingChildArchiveStorage extends AgentStorage {
    override async upsert(record: StoredAgentRecord): Promise<void> {
      if (record.id === failingChildId && record.archivedAt) {
        throw new Error(`Injected cascade archive failure for ${record.id}`);
      }
      await super.upsert(record);
    }
  }

  const storage = new FailingChildArchiveStorage(storagePath, logger);
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
  });
  const parent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Parent",
    },
    undefined,
    { workspaceId: undefined },
  );
  const child = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Failing Child",
    },
    undefined,
    { labels: { [PARENT_AGENT_ID_LABEL]: parent.id }, workspaceId: undefined },
  );
  failingChildId = child.id;

  await expect(manager.archiveAgent(parent.id)).rejects.toThrow(
    `Injected cascade archive failure for ${child.id}`,
  );
});

test("turn_failed emits a system error assistant timeline message and keeps error lifecycle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class TurnFailedSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-failed-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "invalid model id",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class TurnFailedClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TurnFailedSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new TurnFailedSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TurnFailedClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Turn failed test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("invalid model id");

  const snapshot = manager.getAgent(agent.id);
  expect(snapshot?.lifecycle).toBe("error");
  expect(snapshot?.lastError).toBe("invalid model id");

  const systemErrors = (await readAllAgentTimelineItems(manager, agent.id)).filter(
    (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
      item.type === "assistant_message" && item.text.includes("[System Error]"),
  );
  expect(systemErrors).toHaveLength(1);
  expect(systemErrors[0]?.text).toContain("invalid model id");
});

test("turn_failed surfaces provider code and diagnostic in system error message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-failed-detail-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class DetailedFailureSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-detailed-fail-1";
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          error: "Provider execution failed",
          code: "126",
          diagnostic: "No preset version installed for command claude",
          turnId,
        });
      }, 0);
      return { turnId };
    }
  }

  class DetailedFailureClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DetailedFailureSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new DetailedFailureSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new DetailedFailureClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000132",
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Detailed failure test",
    },
    undefined,
    { workspaceId: undefined },
  );

  await expect(manager.runAgent(agent.id, "hello")).rejects.toThrow("Provider execution failed");

  expect(manager.getAgent(agent.id)?.lastError).toBe("Provider execution failed");

  const systemError = (await readAllAgentTimelineItems(manager, agent.id)).find(
    (item): item is Extract<AgentTimelineItem, { type: "assistant_message" }> =>
      item.type === "assistant_message" && item.text.includes("[System Error]"),
  );
  expect(systemError?.text).toContain("Provider execution failed");
  expect(systemError?.text).toContain("code: 126");
  expect(systemError?.text).toContain("No preset version installed for command claude");
});

test("permission request notifies once without forcing unread attention state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-attention-permission-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const releasePermissionResolution = deferred<void>();

  class PermissionSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-perm-1";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "permission_requested",
          provider: this.provider,
          request: {
            id: "perm-1",
            provider: this.provider,
            kind: "tool",
            name: "Read file",
          },
          turnId,
        });
        await releasePermissionResolution.promise;
        this.pushEvent({
          type: "permission_resolved",
          provider: this.provider,
          requestId: "perm-1",
          resolution: { behavior: "allow" },
          turnId,
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }

  class PermissionClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new PermissionSession(config);
    }

    async resumeSession(config?: Partial<AgentSessionConfig>): Promise<AgentSession> {
      return new PermissionSession({
        provider: "codex",
        cwd: config?.cwd ?? process.cwd(),
      });
    }
  }

  const attentionReasons: Array<"finished" | "error" | "permission"> = [];
  const manager = new AgentManager({
    clients: {
      codex: new PermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000131",
    onAgentAttention: ({ reason }) => {
      attentionReasons.push(reason);
    },
  });

  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      title: "Permission transition test",
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(agent.id, "permission flow");
  await stream.next(); // turn_started
  await stream.next(); // permission_requested

  const withPermissionPending = manager.getAgent(agent.id);
  expect(withPermissionPending?.pendingPermissions.size).toBe(1);
  expect(withPermissionPending?.attention).toEqual({ requiresAttention: false });

  // Release permission resolution and drain the rest of the stream
  releasePermissionResolution.resolve();
  while (!(await stream.next()).done) {
    // no-op
  }

  expect(attentionReasons).toContain("permission");
});

test("respondToPermission updates currentModeId after plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Create a session that simulates plan approval mode change
  let sessionMode = "plan";
  class PlanModeTestSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private subs = new Set<(event: AgentStreamEvent) => void>();
    private turnCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `plan-turn-${++this.turnCounter}`;
      setTimeout(() => {
        for (const cb of this.subs) {
          cb({ type: "turn_started", provider: this.provider, turnId });
          cb({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subs.add(callback);
      return () => {
        this.subs.delete(callback);
      };
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return { provider: this.provider, sessionId: this.id, model: null, modeId: sessionMode };
    }

    async getAvailableModes() {
      return [
        { id: "plan", label: "Plan" },
        { id: "acceptEdits", label: "Accept Edits" },
      ];
    }

    async getCurrentMode() {
      return sessionMode;
    }

    async setMode(modeId: string): Promise<void> {
      sessionMode = modeId;
    }

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(_requestId: string, response: { behavior: string }): Promise<void> {
      // Simulate what claude-agent.ts does: when plan permission is approved,
      // it calls setMode("acceptEdits") internally
      if (response.behavior === "allow") {
        sessionMode = "acceptEdits";
      }
    }

    describePersistence() {
      return { provider: this.provider, sessionId: this.id };
    }

    async interrupt(): Promise<void> {}
    async close(): Promise<void> {}
  }

  class PlanModeTestClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    resumedModeId: string | null | undefined;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new PlanModeTestSession();
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumedModeId = overrides?.modeId;
      return new PlanModeTestSession();
    }
  }

  const client = new PlanModeTestClient();
  const manager = new AgentManager({
    clients: {
      codex: client,
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  // Create agent in plan mode
  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      modeId: "plan",
    },
    undefined,
    { workspaceId: undefined },
  );

  expect(snapshot.currentModeId).toBe("plan");

  // Simulate a pending plan permission request
  const agent = manager.getAgent(snapshot.id)!;
  const permissionRequest = {
    id: "perm-123",
    provider: "codex" as const,
    name: "ExitPlanMode",
    kind: "plan" as const,
    input: { plan: "Test plan" },
  };
  agent.pendingPermissions.set(permissionRequest.id, permissionRequest);

  // Approve the plan permission
  await manager.respondToPermission(snapshot.id, "perm-123", {
    behavior: "allow",
  });

  // The session's mode has changed to "acceptEdits" internally
  // The manager should have updated currentModeId to reflect this
  const updatedAgent = manager.getAgent(snapshot.id);
  expect(updatedAgent?.currentModeId).toBe("acceptEdits");

  await manager.flush();
  const persisted = await storage.get(snapshot.id);
  expect(persisted?.lastModeId).toBe("acceptEdits");

  // The provider-managed switch must also reach config.modeId — otherwise a
  // reload resumes the session with the stale creation-time mode ("plan").
  expect(persisted?.config?.modeId).toBe("acceptEdits");
  const reloaded = await manager.reloadAgentSession(snapshot.id);
  expect(reloaded.config.modeId).toBe("acceptEdits");
  expect(client.resumedModeId).toBe("acceptEdits");
});

test("respondToPermission applies provider option changes and refreshes runtime info after provider-managed plan approval", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class RefreshingPermissionSession extends TestAgentSession {
    private planMode = true;
    private modeId = "auto";
    private pending = [
      {
        id: "perm-plan-1",
        provider: "codex" as const,
        name: "CodexPlanApproval",
        kind: "plan" as const,
        input: { plan: "- Implement the feature" },
      },
    ];

    get controls(): AgentOptionControl[] {
      return [
        createControl({ key: "web_search", label: "Fast" }),
        createControl({ key: "plan_mode", label: "Plan" }),
      ];
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
        extra: { collaborationMode: this.planMode ? "Plan" : "Code" },
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.modeId = "auto";
      this.pending = [];
      this.planMode = false;
      this.pushEvent({
        type: "options_changed",
        provider: this.provider,
        patch: { plan_mode: false },
      });
    }
  }

  class RefreshingPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new RefreshingPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new RefreshingPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000133",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { web_search: true, plan_mode: true },
    },
    undefined,
    { workspaceId: undefined },
  );

  const agent = manager.getAgent(snapshot.id);
  if (!agent) {
    throw new Error("Expected managed agent");
  }
  agent.pendingPermissions.set("perm-plan-1", {
    id: "perm-plan-1",
    provider: "codex",
    name: "CodexPlanApproval",
    kind: "plan",
    input: { plan: "- Implement the feature" },
  });

  await manager.respondToPermission(snapshot.id, "perm-plan-1", {
    behavior: "allow",
    selectedActionId: "implement",
  });

  const updated = manager.getAgent(snapshot.id);
  expect(updated?.pendingPermissions.size).toBe(0);
  expect(updated?.effectiveOptions).toEqual({ web_search: true, plan_mode: false });
  expect(updated?.runtimeInfo).toMatchObject({
    model: "gpt-5.4",
    extra: { collaborationMode: "Code" },
  });

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.config?.providerOptions).toEqual({ web_search: true, plan_mode: false });
});

test("respondToPermission emits refreshed state before permission_resolved", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-permission-order-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class OrderedPermissionSession extends TestAgentSession {
    private modeId = "plan";
    private pending = [
      {
        id: "perm-order-1",
        provider: "codex" as const,
        name: "ExitPlanMode",
        kind: "plan" as const,
        input: { plan: "- Do the work" },
      },
    ];

    get controls(): AgentOptionControl[] {
      return [createControl({ key: "web_search", label: "Fast" })];
    }

    override async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.id,
        model: "gpt-5.4",
        modeId: this.modeId,
      };
    }

    override async getCurrentMode() {
      return this.modeId;
    }

    override getPendingPermissions() {
      return this.pending;
    }

    override async respondToPermission(): Promise<void> {
      this.pushEvent({
        type: "options_changed",
        provider: this.provider,
        patch: { web_search: false },
      });
      this.pushEvent({
        type: "permission_resolved",
        provider: this.provider,
        requestId: "perm-order-1",
        resolution: { behavior: "allow" },
      });
      this.modeId = "acceptEdits";
      this.pending = [];
    }
  }

  class OrderedPermissionClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new OrderedPermissionSession(config);
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new OrderedPermissionClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000134",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
      providerOptions: { web_search: true },
    },
    undefined,
    { workspaceId: undefined },
  );

  const seen: string[] = [];
  manager.subscribe((event) => {
    if ("agentId" in event && event.agentId !== snapshot.id) {
      return;
    }
    if (event.type === "agent_state" && event.agent.id === snapshot.id) {
      seen.push(
        `state:${event.agent.currentModeId}:${String(event.agent.effectiveOptions?.web_search)}`,
      );
      return;
    }
    if (event.type === "agent_stream" && event.event.type === "permission_resolved") {
      seen.push(`resolved:${event.event.requestId}`);
    }
  });

  await manager.respondToPermission(snapshot.id, "perm-order-1", {
    behavior: "allow",
  });

  const refreshedStateIndex = seen.findIndex((entry) => entry === "state:acceptEdits:false");
  const resolvedIndex = seen.findIndex((entry) => entry === "resolved:perm-order-1");
  expect(refreshedStateIndex).toBeGreaterThanOrEqual(0);
  expect(resolvedIndex).toBeGreaterThan(refreshedStateIndex);
});

function createTestPermissionCaller(id: string) {
  return {
    account: {
      id,
      service: false,
      label: id,
      permissions: [] as const,
      metadata: {},
    },
    origin: {},
  };
}

async function setupPendingPermissionForRejectionTest(request: AgentPermissionRequest) {
  const callerA = createTestPermissionCaller("caller-a");
  const callerB = createTestPermissionCaller("caller-b");
  const resolvedCallers: Array<{ requestId: string; accountId: string | undefined }> = [];
  const pluginLifecycle: PluginLifecycle = {
    wait: async () => undefined,
    before: async (_name, payload) => payload,
    emit: (name, payload, context) => {
      if (name === "agent.permission.after") {
        resolvedCallers.push({
          requestId: (payload as { requestId: string }).requestId,
          accountId: context?.account?.id,
        });
      }
    },
  };
  const harness = await createPersistenceHarness({ pluginLifecycle });
  const { manager, storage, agentId, session } = harness;
  const turnId = `turn-${request.id}`;
  session.startTurn = async () => {
    session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    session.pendingRequests.push(request);
    session.pushEvent({ type: "permission_requested", provider: "codex", request, turnId });
    return { turnId };
  };
  const stream = manager.streamAgent(agentId, "start turn with permission", { caller: callerA });
  const streamDone = (async () => {
    while (!(await stream.next()).done) {
      // Drain turn stream
    }
  })();
  await expect.poll(() => manager.getAgent(agentId)?.pendingPermissions.has(request.id)).toBe(true);
  await manager.flush();
  await storage.flush();

  return {
    ...harness,
    callerA,
    callerB,
    resolvedCallers,
    finishTurn: async () => {
      session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
      await streamDone;
    },
  };
}

test("a failed question response keeps the request and restores caller when the provider still has it", async () => {
  const question: AgentPermissionRequest = {
    id: "question-1",
    provider: "codex",
    name: "request_user_input",
    kind: "question",
    input: {},
  };
  const { manager, storage, agentId, session, writesDuring, callerB, resolvedCallers, finishTurn } =
    await setupPendingPermissionForRejectionTest(question);
  const storedUpdatedAtBefore = (await storage.get(agentId))?.updatedAt;

  session.respondToPermission = async () => {
    throw new Error("Answer rejected");
  };

  const advertised: boolean[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agentId) {
        advertised.push(event.agent.pendingPermissions.has(question.id));
      }
    },
    { replayState: false },
  );

  const writes = await writesDuring(async () => {
    await expect(
      manager.respondToPermission(agentId, question.id, { behavior: "allow" }, { caller: callerB }),
    ).rejects.toThrow("Answer rejected");
  });

  expect(manager.getAgent(agentId)?.pendingPermissions.has(question.id)).toBe(true);
  expect(advertised).toEqual([]);
  expect(writes).toBe(0);
  expect((await storage.get(agentId))?.updatedAt).toBe(storedUpdatedAtBefore);

  // Finish the turn so turn-caller fallback cannot mask permissionCallers: an independent
  // resolution after a transient rejection must still carry callerA.
  await finishTurn();
  session.pendingRequests.splice(0);
  session.pushEvent({
    type: "permission_resolved",
    provider: "codex",
    requestId: question.id,
    resolution: { behavior: "deny" },
  });
  await expect.poll(() => resolvedCallers.length).toBe(1);
  expect(resolvedCallers).toEqual([{ requestId: question.id, accountId: "caller-a" }]);
});

test("a failed question response clears the stale request, persists once, and drops caller when the provider no longer has it", async () => {
  const question: AgentPermissionRequest = {
    id: "question-1",
    provider: "codex",
    name: "request_user_input",
    kind: "question",
    input: {},
  };
  const { manager, storage, agentId, session, writesDuring, callerB, resolvedCallers, finishTurn } =
    await setupPendingPermissionForRejectionTest(question);

  session.respondToPermission = async () => {
    session.pendingRequests.splice(0);
    throw new Error("Answer rejected");
  };

  const advertised: boolean[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agentId) {
        advertised.push(event.agent.pendingPermissions.has(question.id));
      }
    },
    { replayState: false },
  );

  const writes = await writesDuring(async () => {
    await expect(
      manager.respondToPermission(agentId, question.id, { behavior: "allow" }, { caller: callerB }),
    ).rejects.toThrow("Answer rejected");
  });

  const agent = manager.getAgent(agentId)!;
  expect(agent.pendingPermissions.has(question.id)).toBe(false);
  expect(advertised).toEqual([false]);
  expect(writes).toBe(1);
  expect((await storage.get(agentId))?.updatedAt).toBe(agent.updatedAt.toISOString());

  // Finish the turn so turn-caller fallback cannot mask permissionCallers: after a stale clear,
  // callerA must be removed so a late resolution falls back to system.
  await finishTurn();
  session.pushEvent({
    type: "permission_resolved",
    provider: "codex",
    requestId: question.id,
    resolution: { behavior: "deny" },
  });
  await expect.poll(() => resolvedCallers.length).toBe(1);
  expect(resolvedCallers).toEqual([{ requestId: question.id, accountId: "system" }]);
});

test("a failed permission response keeps the request and restores caller when getPendingPermissions throws", async () => {
  const request: AgentPermissionRequest = {
    id: "perm-unconfirmed-1",
    provider: "codex",
    name: "Bash",
    kind: "tool",
  };
  const { manager, agentId, session, callerB, resolvedCallers, finishTurn } =
    await setupPendingPermissionForRejectionTest(request);

  session.getPendingPermissions = () => {
    throw new Error("provider unavailable");
  };
  session.respondToPermission = async () => {
    throw new Error("Transient failure");
  };

  const stateUpdates: boolean[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agentId) {
        stateUpdates.push(event.agent.pendingPermissions.has(request.id));
      }
    },
    { replayState: false },
  );

  await expect(
    manager.respondToPermission(agentId, request.id, { behavior: "allow" }, { caller: callerB }),
  ).rejects.toThrow("Transient failure");

  expect(manager.getAgent(agentId)?.pendingPermissions.has(request.id)).toBe(true);
  expect(stateUpdates).toEqual([]);

  await finishTurn();
  session.getPendingPermissions = () => [];
  session.pendingRequests.splice(0);
  session.pushEvent({
    type: "permission_resolved",
    provider: "codex",
    requestId: request.id,
    resolution: { behavior: "deny" },
  });
  await expect.poll(() => resolvedCallers.length).toBe(1);
  expect(resolvedCallers).toEqual([{ requestId: request.id, accountId: "caller-a" }]);
});

test("a failed permission response that already emitted permission_resolved flushes state before the resolution with the response caller", async () => {
  const request: AgentPermissionRequest = {
    id: "perm-buffered-reject-1",
    provider: "codex",
    name: "Bash",
    kind: "tool",
  };
  const { manager, agentId, session, callerB, resolvedCallers, finishTurn } =
    await setupPendingPermissionForRejectionTest(request);
  const rejectResponse = deferred<void>();

  session.respondToPermission = async () => {
    session.pendingRequests.splice(0);
    session.pushEvent({
      type: "permission_resolved",
      provider: "codex",
      requestId: request.id,
      resolution: { behavior: "deny", interrupt: true },
    });
    await rejectResponse.promise;
  };

  const seen: string[] = [];
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.id === agentId) {
        seen.push(`state:${String(event.agent.pendingPermissions.has(request.id))}`);
        return;
      }
      if (
        event.type === "agent_stream" &&
        event.agentId === agentId &&
        event.event.type === "permission_resolved"
      ) {
        seen.push(`resolved:${event.event.requestId}`);
      }
    },
    { replayState: false },
  );

  const responsePromise = manager.respondToPermission(
    agentId,
    request.id,
    { behavior: "deny", interrupt: true },
    { caller: callerB },
  );
  // Wait until the session's permission_resolved event is processed and buffered while in flight.
  await expect
    .poll(() => manager.getAgent(agentId)?.pendingPermissions.has(request.id))
    .toBe(false);
  rejectResponse.reject(new Error("cancel notification failed"));

  await expect(responsePromise).rejects.toThrow("cancel notification failed");

  expect(manager.getAgent(agentId)?.pendingPermissions.has(request.id)).toBe(false);
  expect(seen).toEqual(["state:false", `resolved:${request.id}`]);
  expect(resolvedCallers).toEqual([{ requestId: request.id, accountId: "caller-b" }]);
  await finishTurn();
});

test("close during in-flight stream does not clear persistence sessionId", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-test-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class CloseRaceSession implements AgentSession {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    readonly id = randomUUID();
    private threadId: string | null = this.id;
    private closed = false;
    private subscribers = new Set<(event: AgentStreamEvent) => void>();
    private turnIdCounter = 0;

    async run(): Promise<AgentRunResult> {
      return { sessionId: this.id, finalText: "", timeline: [] };
    }

    async startTurn(): Promise<{ turnId: string }> {
      const turnId = `turn-${++this.turnIdCounter}`;
      // Push turn_started, then block until closed
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        // The turn will be canceled when close() is called
      }, 0);
      return { turnId };
    }

    subscribe(callback: (event: AgentStreamEvent) => void): () => void {
      this.subscribers.add(callback);
      return () => {
        this.subscribers.delete(callback);
      };
    }

    private pushEvent(event: AgentStreamEvent): void {
      for (const cb of this.subscribers) {
        try {
          cb(event);
        } catch {
          /* isolation */
        }
      }
    }

    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

    async getRuntimeInfo() {
      return {
        provider: this.provider,
        sessionId: this.threadId,
        model: null,
        modeId: null,
      };
    }

    async getAvailableModes() {
      return [];
    }

    async getCurrentMode() {
      return null;
    }

    async setMode(): Promise<void> {}

    getPendingPermissions() {
      return [];
    }

    async respondToPermission(): Promise<void> {}

    describePersistence() {
      if (!this.threadId) {
        return null;
      }
      return { provider: this.provider, sessionId: this.threadId };
    }

    async interrupt(): Promise<void> {
      this.closed = true;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "interrupted",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }

    async close(): Promise<void> {
      this.closed = true;
      this.threadId = null;
      // Push turn_canceled for any active turn
      if (this.turnIdCounter > 0) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          reason: "closed",
          turnId: `turn-${this.turnIdCounter}`,
        });
      }
    }
  }

  class CloseRaceClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }

    async resumeSession(): Promise<AgentSession> {
      return new CloseRaceSession();
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new CloseRaceClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000113",
  });

  const snapshot = await manager.createAgent(
    {
      provider: "codex",
      cwd: workdir,
    },
    undefined,
    { workspaceId: undefined },
  );

  const stream = manager.streamAgent(snapshot.id, "hello");
  await stream.next();

  await manager.closeAgent(snapshot.id);

  // Drain stream finalizer path after close().
  while (true) {
    const next = await stream.next();
    if (next.done) {
      break;
    }
  }

  await manager.flush();
  await storage.flush();

  const persisted = await storage.get(snapshot.id);
  expect(persisted?.persistence?.sessionId).toBe(snapshot.persistence?.sessionId);
});

test("closeAgent persists one final closed snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-no-persist-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const applySnapshotSpy = vi.spyOn(storage, "applySnapshot");
  const manager = new AgentManager({
    clients: {
      codex: new TestAgentClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000112",
  });

  try {
    const snapshot = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
      },
      undefined,
      { workspaceId: undefined },
    );

    await manager.flush();
    const persistCountBeforeClose = applySnapshotSpy.mock.calls.length;

    await manager.closeAgent(snapshot.id);
    await manager.flush();

    expect(applySnapshotSpy).toHaveBeenCalledTimes(persistCountBeforeClose + 1);
  } finally {
    applySnapshotSpy.mockRestore();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle runtime cleanup honors a provider veto and resumes the saved conversation", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-cleanup-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let safe = false;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = await super.createSession(config);
      session.canStopRuntime = async () => safe;
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const collect = runtimeCleanup(manager);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const now = new Date(Date.now() + 61 * 60_000);
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    safe = true;
    expect(await collect({ now })).toEqual({ collected: [], failures: [] });
    const later = new Date(now.getTime() + 61 * 60_000);
    expect((await collect({ now: later })).collected).toEqual([
      { agentId: agent.id, provider: "codex", sessionId: agent.persistence?.sessionId },
    ]);
    expect(manager.getAgent(agent.id)).toBeNull();
    const resumed = await ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(resumed.id).toBe(agent.id);
    expect(resumed.persistence).toEqual(agent.persistence);
    await manager.runAgent(agent.id, "Continue the saved conversation");
  } finally {
    await manager.closeAgent(manager.listAgents()[0]?.id ?? "missing").catch(() => undefined);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle agents remain resident until an explicit lifecycle action closes them", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-residency-"));
  let closeCount = 0;
  let resumeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeCount += 1;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(closeCount).toBe(0);

    await manager.runAgent(agent.id, "Continue on the resident runtime");

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(resumeCount).toBe(0);
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiving a closed parent still cascades to its managed children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-parent-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const parent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Closed parent" },
      undefined,
      { workspaceId: undefined },
    );
    const child = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Managed child" },
      undefined,
      {
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
        workspaceId: undefined,
      },
    );

    await manager.closeAgent(parent.id);
    await manager.archiveSnapshot(parent.id, new Date().toISOString());

    expect((await storage.get(parent.id))?.archivedAt).toEqual(expect.any(String));
    expect((await storage.get(child.id))?.archivedAt).toEqual(expect.any(String));
    expect(manager.getAgent(child.id)).toBeNull();
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("applyAgentConfig rejects an archived agent without resuming it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-load-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.archiveSnapshot(agent.id, new Date().toISOString());

    await expect(manager.applyAgentConfig(agent.id, { modeId: "plan" })).rejects.toThrow(
      `Agent is archived: ${agent.id}`,
    );
    expect(manager.getAgent(agent.id)).toBeNull();
  } finally {
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive waits for an in-flight resume and then closes it", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-resume-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const load = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    resumeAllowed.resolve();
    await archive;

    await expect(load).resolves.toMatchObject({ id: agent.id });
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a stored-only archive closes a shared resume before applyAgentConfig rejects", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archived-shared-resume-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const resumeStarted = deferred<void>();
  const resumeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> {
      resumeStarted.resolve();
      await resumeAllowed.promise;
      return super.resumeSession(handle, config, launchContext);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);

    const sharedLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await resumeStarted.promise;
    const archive = manager.archiveSnapshot(agent.id, new Date().toISOString());
    const edit = manager.applyAgentConfig(agent.id, { modeId: "plan" });
    const editAssertion = expect(edit).rejects.toThrow(`Agent is archived: ${agent.id}`);
    resumeAllowed.resolve();
    await archive;
    await sharedLoad;

    await editAssertion;
    expect(manager.getAgent(agent.id)).toBeNull();
    const stored = await storage.get(agent.id);
    expect(stored?.archivedAt).toEqual(expect.any(String));
    expect(stored?.lastModeId).toBeNull();
    expect(stored?.config?.modeId).toBeUndefined();
  } finally {
    resumeAllowed.resolve();
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent agent loads share one provider history import", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-shared-load-import-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const historyStarted = deferred<void>();
  const historyAllowed = deferred<void>();
  let historyReads = 0;
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
          historyReads += 1;
          historyStarted.resolve();
          await historyAllowed.promise;
          yield {
            type: "timeline",
            provider: "codex",
            item: { type: "assistant_message", text: "Recovered history" },
          };
        }
      })({ provider: "codex", cwd: config?.cwd ?? workdir });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.closeAgent(agent.id);
    await manager.deleteAgentState(agent.id);
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    const firstLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await historyStarted.promise;
    const secondLoad = ensureAgentLoaded(agent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    historyAllowed.resolve();
    await Promise.all([firstLoad, secondLoad]);

    expect(historyReads).toBe(1);
    expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
      { type: "assistant_message", text: "Recovered history" },
    ]);
    // The import is the agent's starting history, which clients fetch; it is not live output.
    expect(events.filter((event) => event.type === "agent_stream")).toEqual([]);
  } finally {
    historyAllowed.resolve();
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("explicit close cancels running provider subagents before resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-closed-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-running",
        title: "Provider child",
        status: "running",
      },
    });
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        title: "Finishing provider child",
        status: "running",
      },
    });
    await manager.flush();

    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: {
        type: "upsert",
        id: "provider-child-finishing",
        status: "completed",
      },
    });
    await manager.closeAgent(parent.id);
    await ensureAgentLoaded(parent.id, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });

    expect((await manager.getProviderSubagent(parent.id, "provider-child-running"))?.status).toBe(
      "canceled",
    );
    expect((await manager.getProviderSubagent(parent.id, "provider-child-finishing"))?.status).toBe(
      "completed",
    );
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id))).catch(
      () => undefined,
    );
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider subagent activity preserves parent registration order", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-provider-activity-order-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  class ActivityBackend extends DeferredTimelineBackend {
    readonly scans: string[] = [];
    override children(id: string) {
      this.scans.push(id);
      return super.children(id);
    }
  }
  const backend = new ActivityBackend();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    timeline: new AgentTimeline(backend),
  });

  try {
    const first = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const second = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    let childNumber = 0;
    for (const index of [1, 0, 0]) {
      client.sessions[index]!.pushEvent({
        type: "provider_subagent",
        provider: "codex",
        event: {
          type: "upsert",
          id: `child-${index}-${childNumber++}`,
          title: "Child",
          status: "running",
        },
      });
      await manager.flush();
    }

    backend.scans.length = 0;
    expect(
      (await manager.listProviderSubagentActivity()).map((child) => child.parentAgentId),
    ).toEqual([first.id, first.id, second.id]);
    expect(backend.scans).toEqual([]);
  } finally {
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a child an earlier runtime reported running is live activity only once the provider reports it again", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-restarted-provider-child-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const backend = new DeferredTimelineBackend();
  class ResumeRecordingClient extends SessionRecordingAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const session = new TestAgentSession({ provider: "codex", cwd: config?.cwd ?? workdir });
      session.describePersistence = () => handle;
      this.sessions.push(session);
      return session;
    }
  }
  const firstClient = new ResumeRecordingClient();
  const first = new AgentManager({
    clients: { codex: firstClient },
    registry: storage,
    logger,
    timeline: new AgentTimeline(backend),
  });
  const nextClient = new ResumeRecordingClient();
  const next = new AgentManager({
    clients: { codex: nextClient },
    registry: storage,
    logger,
    timeline: new AgentTimeline(backend),
  });
  const childReport = (status: "running" | "completed"): AgentStreamEvent => ({
    type: "provider_subagent",
    provider: "codex",
    event: { type: "upsert", id: "provider-child", title: "Provider child", status },
  });

  try {
    const parent = await first.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    firstClient.sessions[0]!.pushEvent(childReport("running"));
    await first.flush();
    expect(await first.listProviderSubagentActivity()).toEqual([
      expect.objectContaining({ id: "provider-child", status: "running" }),
    ]);
    await storage.flush();

    // The first daemon stops without closing its agent, as a crash does; the next one resumes it.
    await ensureAgentLoaded(parent.id, { agentManager: next, agentStorage: storage, logger });
    expect((await next.getProviderSubagent(parent.id, "provider-child"))?.status).toBe("running");
    expect(await next.listProviderSubagentActivity()).toEqual([]);
    expect(runtimeIsCollectable(next, parent.id)).toBe(true);

    nextClient.sessions[0]!.pushEvent(childReport("running"));
    await next.flush();
    expect(await next.listProviderSubagentActivity()).toEqual([
      expect.objectContaining({ id: "provider-child", parentAgentId: parent.id }),
    ]);
    expect(runtimeIsCollectable(next, parent.id)).toBe(false);

    nextClient.sessions[0]!.pushEvent(childReport("completed"));
    await next.flush();
    expect(await next.listProviderSubagentActivity()).toEqual([]);
    expect(runtimeIsCollectable(next, parent.id)).toBe(true);
  } finally {
    await Promise.all(next.listAgents().map((agent) => next.closeAgent(agent.id))).catch(
      () => undefined,
    );
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("load waits for an in-flight explicit close and creates one resumed runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-explicit-close-race-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  const client = new (class extends TestAgentClient {
    resumeCount = 0;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }

    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      this.resumeCount += 1;
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000216",
      { workspaceId: undefined },
    );
    const close = manager.closeAgent(created.id);
    await closeStarted.promise;
    const loads = Promise.all([
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ]);

    expect(client.resumeCount).toBe(0);
    closeAllowed.resolve();
    const [first, second] = await loads;
    await close;

    expect(first.id).toBe(created.id);
    expect(second.id).toBe(created.id);
    expect(client.resumeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    await manager.closeAgent("00000000-0000-4000-8000-000000000216").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent explicit closes tear down the runtime once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-concurrent-close-"));
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  let closeCount = 0;
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const recordClose = () => {
        closeCount += 1;
      };
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          recordClose();
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const firstClose = manager.closeAgent(agent.id);
    await closeStarted.promise;
    const secondClose = manager.closeAgent(agent.id);

    closeAllowed.resolve();
    await Promise.all([firstClose, secondClose]);

    expect(closeCount).toBe(1);
  } finally {
    closeAllowed.resolve();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("close drains provider tool cleanup before retiring the runtime", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-cleanup-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class CleanupSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "cleanup-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      for (const callId of ["first-tool", "second-tool"]) {
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "tool_call",
            callId,
            name: "Bash",
            detail: { type: "shell", command: "sleep 10" },
            status: "running",
            error: null,
          },
        });
      }
      return { turnId };
    }
    override async close(): Promise<void> {
      for (const callId of ["first-tool", "second-tool"]) {
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId: "cleanup-turn",
          item: {
            type: "tool_call",
            callId,
            name: "Bash",
            detail: { type: "shell", command: "sleep 10" },
            status: "canceled",
            error: null,
          },
        });
      }
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new CleanupSession(config);
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const run = drainAsyncGenerator(manager.streamAgent(agent.id, "run both tools"));
  try {
    await manager.waitForAgentRunStart(agent.id);
    await manager.flush();
    await manager.closeAgent(agent.id);
    await run;
    await manager.flush();
    // Closing keeps the agent's history, so the cancellations close emitted are read back from it.
    expect(
      (await readAllAgentTimelineItems(manager, agent.id))
        .filter((item) => item.type === "tool_call")
        .map((item) => ({ callId: item.callId, status: item.status })),
    ).toEqual([
      { callId: "first-tool", status: "canceled" },
      { callId: "second-tool", status: "canceled" },
    ]);
    expect((await storage.get(agent.id))?.lastStatus).toBe("closed");
  } finally {
    await manager.closeAgent(agent.id).catch(() => undefined);
    await run;
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider close failure retains the runtime for cleanup instead of allowing another writer", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-close-failure-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          throw new Error("provider cleanup failed");
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

  try {
    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir },
      "00000000-0000-4000-8000-000000000217",
      { workspaceId: undefined },
    );
    await expect(manager.closeAgent(created.id)).rejects.toThrow("provider cleanup failed");
    expect(manager.getAgent(created.id)?.session).toBe(created.session);
    const stored = await storage.get(created.id);
    expect(stored).toMatchObject({ lastStatus: "idle" });
    expect(stored?.archivedAt).toBeFalsy();

    await expect(
      ensureAgentLoaded(created.id, { agentManager: manager, agentStorage: storage, logger }),
    ).resolves.toMatchObject({ id: created.id, lifecycle: "idle" });
  } finally {
    await manager.closeAgent("00000000-0000-4000-8000-000000000217").catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("history import keeps provider user_message items when no canonical user history exists", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-keep-user-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class HistoryWithUserMessagesSession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "hello from user", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "hi there" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "second question", messageId: "msg_history_2" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "second answer" },
      };
    }
  }

  class HistoryUserMessageClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HistoryWithUserMessagesSession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new HistoryWithUserMessagesSession({
        provider: "codex",
        cwd: config?.cwd ?? tmpdir(),
      });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new HistoryUserMessageClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000203",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);

  const timeline = await readAllAgentTimelineItems(manager, snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");
  const assistantMessages = timeline.filter((item) => item.type === "assistant_message");
  expect(userMessages).toHaveLength(2);
  expect(assistantMessages).toHaveLength(2);
});

test("history import preserves provider replay timestamps and marks missing ones untrusted", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-timestamps-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  class TimestampedHistorySession extends TestAgentSession {
    async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: this.provider,
        timestamp: "2026-05-01T10:00:00.000Z",
        item: { type: "user_message", text: "hello", messageId: "msg_history_1" },
      };
      yield {
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "no original timestamp" },
      };
    }
  }

  class TimestampedHistoryClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;

    async isAvailable(): Promise<boolean> {
      return true;
    }

    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new TimestampedHistorySession(config);
    }

    async resumeSession(
      _handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      return new TimestampedHistorySession({ provider: "codex", cwd: config?.cwd ?? tmpdir() });
    }
  }

  const manager = new AgentManager({
    clients: {
      codex: new TimestampedHistoryClient(),
    },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000204",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);
  const timeline = (await manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 0 })).rows;

  expect(timeline).toHaveLength(2);
  expect(timeline[0]).toMatchObject({
    timestamp: "2026-05-01T10:00:00.000Z",
    item: { type: "user_message", text: "hello", messageId: "msg_history_1" },
  });
  expect(timeline[1]?.timestamp).toEqual(expect.any(String));
});

test("provider user_message is recorded from the live stream", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-no-prior-record-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  // Session whose live turn yields a user_message without prior canonical recording
  class UnexpectedUserMessageSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-unexpected-1";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      // Provider yields a staged user_message without client identity (e.g., system continuation).
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text: "continuation prompt" },
        turnId,
      });
      this.pushEvent({
        type: "timeline",
        provider: this.provider,
        item: { type: "assistant_message", text: "continuation reply" },
        turnId,
      });
      this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      return { turnId };
    }
  }

  class UnexpectedUserMsgClient implements AgentClient {
    readonly provider = "codex" as const;
    readonly capabilities = TEST_CAPABILITIES;
    async isAvailable(): Promise<boolean> {
      return true;
    }
    async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new UnexpectedUserMessageSession(config);
    }
    async resumeSession(): Promise<AgentSession> {
      throw new Error("unused");
    }
  }

  const manager = new AgentManager({
    clients: { codex: new UnexpectedUserMsgClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000401",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "do something" });

  const timeline = await readAllAgentTimelineItems(manager, snapshot.id);
  const userMessages = timeline.filter((item) => item.type === "user_message");

  // Provider's user_message should be recorded (no canonical to dedup against)
  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("continuation prompt");
});

test("canonical submitted prompt keeps wire identity while rewind resolves provider identity", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-submitted-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowProviderEcho = deferred<void>();

  class SubmittedUserMessageSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
    };
    readonly rewindMessageIds: string[] = [];
    interruptCount = 0;

    override async startTurn(
      prompt: AgentPromptInput,
      options?: AgentRunOptions,
    ): Promise<{ turnId: string }> {
      const turnId = "turn-submitted-user-message";
      const text = typeof prompt === "string" ? prompt : "";
      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: { type: "assistant_message", text: "output before provider echo" },
        });
        await allowProviderEcho.promise;
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text,
            messageId: "provider-message-1",
            clientMessageId: options?.clientMessageId,
          },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interruptCount += 1;
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "turn-submitted-user-message",
      });
    }

    override async revertFiles({ messageId }: { messageId: string }): Promise<void> {
      this.rewindMessageIds.push(messageId);
    }
  }

  class SubmittedUserMessageClient extends TestAgentClient {
    session: SubmittedUserMessageSession | null = null;

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new SubmittedUserMessageSession(config);
      return this.session;
    }
  }

  const client = new SubmittedUserMessageClient();
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000402",
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  const streamEvents = () =>
    events.flatMap((event) => {
      if (event.type !== "agent_stream") return [];
      if (event.event.type !== "timeline") return [{ type: event.event.type }];
      const item = event.event.item;
      return [
        {
          type: item.type,
          seq: event.seq,
          ...(item.type === "user_message"
            ? {
                text: item.text,
                clientMessageId: item.clientMessageId,
                messageId: item.messageId,
              }
            : {}),
        },
      ];
    });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const run = manager.runAgent(snapshot.id, "hello from composer", {
      clientMessageId: "msg-client-1",
    });
    await manager.waitForAgentRunStart(snapshot.id);

    await expect(manager.rewind(snapshot.id, "msg-client-1", "files")).rejects.toThrow(
      "Cannot rewind before the provider acknowledges the submitted prompt",
    );
    expect(client.session?.interruptCount).toBe(0);

    allowProviderEcho.resolve();
    expect(await run).toMatchObject({ canceled: false });

    expect(streamEvents()).toEqual([
      {
        type: "user_message",
        seq: 1,
        text: "hello from composer",
        clientMessageId: "msg-client-1",
        messageId: "msg-client-1",
      },
      { type: "turn_started" },
      { type: "assistant_message", seq: 2 },
      { type: "turn_completed" },
    ]);

    const timeline = (await manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }))
      .rows;
    expect(timeline).toMatchObject([
      {
        seq: 1,
        timestamp: expect.any(String),
        providerMessageId: "provider-message-1",
        turnId: "turn-submitted-user-message",
        item: {
          type: "user_message",
          text: "hello from composer",
          messageId: "msg-client-1",
          clientMessageId: "msg-client-1",
        },
      },
      {
        seq: 2,
        timestamp: expect.any(String),
        turnId: "turn-submitted-user-message",
        item: { type: "assistant_message", text: "output before provider echo" },
      },
    ]);

    await manager.rewind(snapshot.id, "msg-client-1", "files");
    await manager.rewind(snapshot.id, "provider-native-message", "files");
    expect(client.session?.rewindMessageIds).toEqual([
      "provider-message-1",
      "provider-native-message",
    ]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("authoritative timeline records a daemon-handled submitted prompt before its output", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-daemon-handled-prompt-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const commandCompleted = deferred<void>();

  class DaemonHandledPromptSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };

    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      if (prompt !== "/handled") return null;
      return {
        run: async ({ emit }: { emit: (event: AgentStreamEvent) => void }) => {
          emit({
            type: "timeline",
            provider: this.provider,
            item: { type: "assistant_message", text: "Handled by the daemon" },
          });
          commandCompleted.resolve();
        },
      };
    }
  }

  class DaemonHandledPromptClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new DaemonHandledPromptSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new DaemonHandledPromptClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000403",
  });

  try {
    const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), {
      agentId: snapshot.id,
      replayState: false,
    });

    await startAgentRun(manager, snapshot.id, "/handled", logger, {
      runOptions: { clientMessageId: "msg-client-daemon-handled" },
    });
    await commandCompleted.promise;
    // The command's output publishes once the timeline commits it.
    await manager.flush();

    expect(
      events.flatMap((event) =>
        event.type === "agent_stream" && event.event.type === "timeline" ? [event.event.item] : [],
      ),
    ).toEqual([
      {
        type: "user_message",
        text: "/handled",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);

    const timeline = (await manager.fetchTimeline(snapshot.id, { direction: "tail", limit: 20 }))
      .rows;
    expect(timeline.map((row) => row.item)).toEqual([
      {
        type: "user_message",
        text: "/handled",
        clientMessageId: "msg-client-daemon-handled",
      },
      { type: "assistant_message", text: "Handled by the daemon" },
    ]);
  } finally {
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("tryRunOutOfBand gives providers the command another agent sent, not its envelope", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-agent-out-of-band-"));
  const seenPrompts: AgentPromptInput[] = [];
  const acceptanceOrder: string[] = [];

  class SlashCommandSession extends TestAgentSession {
    override tryHandleOutOfBand(prompt: AgentPromptInput) {
      seenPrompts.push(prompt);
      return prompt === "/handled" || prompt === "/start"
        ? {
            settlesOnReturn: prompt === "/handled",
            run: async () => {
              acceptanceOrder.push("run");
            },
          }
        : null;
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new SlashCommandSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  const completions: number[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (
        event.type === "out_of_band_completed" ||
        (event.type === "agent_stream" && event.event.type === "turn_completed")
      )
        completions.push(acceptanceOrder.length);
    },
    { agentId: agent.id, replayState: false },
  );
  try {
    const fromAgent = prepareAgentMessage("/handled", { kind: "agent-message", agentId: "sender" });
    expect(
      await manager.tryRunOutOfBand(agent.id, fromAgent.prompt, undefined, () => {
        acceptanceOrder.push("accepted");
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(acceptanceOrder).toEqual(["accepted", "run"]));
    expect(seenPrompts).toEqual(["/handled"]);

    // A human who pastes an envelope gets it quoted, and it stays a plain prompt.
    const pasted = prepareAgentMessage(String(fromAgent.prompt));
    expect(
      await manager.tryRunOutOfBand(agent.id, pasted.prompt, undefined, () => {
        acceptanceOrder.push("unexpected");
      }),
    ).toBe(false);
    expect(acceptanceOrder).toEqual(["accepted", "run"]);
    expect(seenPrompts.at(-1)).toBe(pasted.prompt);
    await vi.waitFor(() => expect(completions).toHaveLength(1));
    // The final agent command is a barrier for the human command and the start-only handler.
    const start = prepareAgentMessage("/start", { kind: "agent-message", agentId: "sender" });
    for (const prompt of ["/handled", start.prompt, fromAgent.prompt]) {
      expect(await manager.tryRunOutOfBand(agent.id, prompt)).toBe(true);
    }
    await vi.waitFor(() => expect(completions).toEqual([2, 5]));
  } finally {
    unsubscribe();

    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replaceAgentRun succeeds when foreground turn terminal event is never delivered", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-stale-fg-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const allowSecondRunToEnd = deferred<void>();

  // Session where the first foreground turn never emits a terminal event
  // (simulates the claude-agent pendingInterruptAbort suppression bug),
  // and interrupt() does not produce events either.
  class StaleForegroundSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      this.interrupted = false;
      const turnId = `turn-${++this.turnIdCounter}`;
      const turnNum = this.turnIdCounter;

      setTimeout(async () => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (turnNum === 1) {
          // First turn: emit turn_started but NEVER emit a terminal event.
          // This simulates the provider suppressing the result.
        } else {
          // Subsequent turns: complete normally
          await allowSecondRunToEnd.promise;
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }
      }, 0);
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      this.interrupted = true;
      // No events produced — the terminal event was suppressed
    }
  }

  class StaleForegroundClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new StaleForegroundSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new StaleForegroundClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000500",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  // Start first foreground run — it will hang (no terminal event)
  const firstRun = manager.streamAgent(snapshot.id, "hanging prompt");
  const firstRunDrain = (async () => {
    for await (const _event of firstRun) {
      // Draining — will hang until force-cleaned
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);

  const beforeReplace = manager.getAgent(snapshot.id);
  expect(beforeReplace?.lifecycle).toBe("running");
  expect(beforeReplace?.activeForegroundTurnId).toBe("turn-1");

  // Replace the hung run. cancelAgentRun will time out after 2s because
  // no terminal event arrives. After the fix, it should force-clear the
  // stale foreground state so streamAgent can proceed.
  const secondRun = await manager.replaceAgentRun(snapshot.id, "replacement prompt");
  const collectedEvents: AgentStreamEvent[] = [];
  const secondRunDrain = (async () => {
    for await (const event of secondRun) {
      collectedEvents.push(event);
    }
  })();

  await manager.waitForAgentRunStart(snapshot.id);
  allowSecondRunToEnd.resolve();

  await secondRunDrain;
  await firstRunDrain;

  expect(collectedEvents.some((e) => e.type === "turn_completed")).toBe(true);
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
  expect(manager.getAgent(snapshot.id)?.activeForegroundTurnId).toBeNull();
}, 10_000);

class RecordingPersistedAgentsClient implements AgentClient {
  readonly capabilities = TEST_CAPABILITIES;
  calls = 0;

  constructor(public readonly provider: AgentProvider) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    throw new Error(`unexpected createSession for ${this.provider}`);
  }

  async resumeSession(): Promise<AgentSession> {
    throw new Error(`unexpected resumeSession for ${this.provider}`);
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async listImportableSessions() {
    this.calls += 1;
    return [
      {
        providerHandleId: `${this.provider}-session`,
        cwd: "/tmp/recent",
        title: null,
        lastActivityAt: new Date("2026-01-01T00:00:00Z"),
        firstPromptPreview: null,
        lastPromptPreview: null,
      },
    ];
  }
}

test.each([
  [
    "disabled",
    "claude",
    "codex",
    {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: false, derivedFromProviderId: null },
    },
  ],
])(
  "listImportableSessions skips %s providers in fan-out",
  async (_reason, includedProvider, skippedProvider, providerDefinitions) => {
    const includedClient = new RecordingPersistedAgentsClient(includedProvider);
    const skippedClient = new RecordingPersistedAgentsClient(skippedProvider);
    const manager = new AgentManager({
      clients: { [includedProvider]: includedClient, [skippedProvider]: skippedClient },
      providerDefinitions,
      logger,
    });

    const result = await manager.listImportableSessions();

    expect(includedClient.calls).toBe(1);
    expect(skippedClient.calls).toBe(0);
    expect(result.sessions.map((d) => d.provider)).toEqual([includedProvider]);
  },
);

test("listImportableSessions includes derived providers that list persisted agents", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const ompClient = new RecordingPersistedAgentsClient("omp");
  const manager = new AgentManager({
    clients: { claude: claudeClient, omp: ompClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      omp: { enabled: true, derivedFromProviderId: "pi" },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(claudeClient.calls).toBe(1);
  expect(ompClient.calls).toBe(1);
  expect(result.sessions.map((d) => d.provider).sort()).toEqual(["claude", "omp"]);
});

test("listImportableSessions narrows to the providerFilter when supplied", async () => {
  const claudeClient = new RecordingPersistedAgentsClient("claude");
  const codexClient = new RecordingPersistedAgentsClient("codex");
  const manager = new AgentManager({
    clients: { claude: claudeClient, codex: codexClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      codex: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    providerFilter: new Set(["claude"]),
  });

  expect(claudeClient.calls).toBe(1);
  expect(codexClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions skips providers that lack supportsSessionListing even when row listing is defined", async () => {
  const listableClient = new RecordingPersistedAgentsClient("claude");
  const nonListableClient = new RecordingPersistedAgentsClient("acp");
  // Override capabilities to remove session listing support
  Object.defineProperty(nonListableClient, "capabilities", {
    value: {
      ...TEST_CAPABILITIES,
      supportsSessionListing: false,
    },
  });

  const manager = new AgentManager({
    clients: { claude: listableClient, acp: nonListableClient },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
      acp: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions();

  expect(listableClient.calls).toBe(1);
  expect(nonListableClient.calls).toBe(0);
  expect(result.sessions.map((d) => d.provider)).toEqual(["claude"]);
});

test("listImportableSessions skips missing default CLIs without skipping disk-backed history", async () => {
  const emptyPath = join(process.cwd(), `missing-provider-path-${randomUUID()}`);
  vi.stubEnv("PATH", emptyPath);
  vi.stubEnv("LOCALAPPDATA", emptyPath);
  vi.stubEnv("XDG_STATE_HOME", emptyPath);
  vi.stubEnv("PASEO_OPENCODE_SERVER_URL", undefined);
  const historyClient = new RecordingPersistedAgentsClient("claude");
  historyClient.isAvailable = async () => false;
  const opencode = new OpenCodeRuntimeClient(logger);
  try {
    const manager = new AgentManager({
      clients: {
        claude: historyClient,
        codex: new CodexAppServerAgentClient(logger),
        copilot: new CopilotACPAgentClient({ logger }),
        opencode,
      },
      logger,
    });

    const result = await manager.listImportableSessions();
    expect(
      result.sessions.map(({ provider, providerHandleId }) => [provider, providerHandleId]),
    ).toEqual([["claude", "claude-session"]]);
    expect(result.providerErrors).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    await opencode.shutdown();
  }
});

test.skipIf(process.platform === "win32").each([
  { failure: "missing interpreters", mode: 0o755 },
  { failure: "missing execute permission", mode: 0o644 },
])("listImportableSessions reports installed default CLIs with $failure", async ({ mode }) => {
  const directory = mkdtempSync(join(tmpdir(), "broken-provider-launchers-"));
  const interpreter = join(directory, "missing-interpreter");
  vi.stubEnv("PATH", directory);
  vi.stubEnv("XDG_STATE_HOME", directory);
  vi.stubEnv("PASEO_OPENCODE_SERVER_URL", undefined);
  const opencode = new OpenCodeRuntimeClient(logger);
  try {
    for (const command of ["codex", "copilot", "opencode"]) {
      writeFileSync(join(directory, command), `#!${interpreter}\n`, { mode });
    }
    const manager = new AgentManager({
      clients: {
        codex: new CodexAppServerAgentClient(logger),
        copilot: new CopilotACPAgentClient({ logger }),
        opencode,
      },
      logger,
    });

    const result = await manager.listImportableSessions();
    expect(result.sessions).toEqual([]);
    expect(result.providerErrors.map(({ provider }) => provider).sort()).toEqual([
      "codex",
      "copilot",
      "opencode",
    ]);
  } finally {
    vi.unstubAllEnvs();
    await opencode.shutdown();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("listImportableSessions reports missing explicitly configured launchers", async () => {
  const missingDirectory = join(tmpdir(), `missing-provider-launchers-${randomUUID()}`);
  const codexCommand = join(missingDirectory, "codex-launcher");
  const copilotCommand = join(missingDirectory, "copilot-launcher");
  const manager = new AgentManager({
    clients: {
      codex: new CodexAppServerAgentClient(logger, {
        command: { mode: "replace", argv: [codexCommand] },
      }),
      copilot: new CopilotACPAgentClient({
        logger,
        runtimeSettings: { command: { mode: "replace", argv: [copilotCommand] } },
      }),
    },
    logger,
  });

  expect(await manager.listImportableSessions()).toEqual({
    sessions: [],
    providerErrors: [
      { provider: "codex", message: `Codex command '${codexCommand}' not found` },
      { provider: "copilot", message: `copilot command '${copilotCommand}' not found` },
    ],
  });
});

test("listImportableSessions returns healthy rows alongside thrown and timed-out provider errors", async () => {
  vi.useFakeTimers();
  try {
    const healthyClient = new RecordingPersistedAgentsClient("claude");
    const failingClient = new RecordingPersistedAgentsClient("codex");
    failingClient.listImportableSessions = async () => {
      throw new Error("codex listing failed");
    };
    const hangingClient = new RecordingPersistedAgentsClient("pi");
    hangingClient.listImportableSessions = async () => await new Promise(() => undefined);
    const manager = new AgentManager({
      clients: { claude: healthyClient, codex: failingClient, pi: hangingClient },
      providerDefinitions: {
        claude: { enabled: true, derivedFromProviderId: null },
        codex: { enabled: true, derivedFromProviderId: null },
        pi: { enabled: true, derivedFromProviderId: null },
      },
      logger,
    });

    const resultPromise = manager.listImportableSessions();
    await vi.advanceTimersByTimeAsync(90_000);

    await expect(resultPromise).resolves.toEqual({
      sessions: [
        {
          provider: "claude",
          providerHandleId: "claude-session",
          cwd: "/tmp/recent",
          title: null,
          lastActivityAt: new Date("2026-01-01T00:00:00Z"),
          firstPromptPreview: null,
          lastPromptPreview: null,
        },
      ],
      providerErrors: [
        { provider: "codex", message: "codex listing failed" },
        {
          provider: "pi",
          message: "Timed out listing importable sessions for provider 'pi' after 90000ms",
        },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});

test("listImportableSessions searches every provider result before global ranking", async () => {
  const client = new RecordingPersistedAgentsClient("claude");
  client.listImportableSessions = async () => [
    ...Array.from({ length: 25 }, (_, index) => ({
      providerHandleId: `non-match-${index}`,
      cwd: "/tmp/other",
      title: "Other work",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date(`2026-04-${String(index + 2).padStart(2, "0")}T00:00:00.000Z`),
    })),
    {
      providerHandleId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T04:00:00.000Z"),
    },
    {
      providerHandleId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: "Investigate invoice totals",
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T03:00:00.000Z"),
    },
    {
      providerHandleId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: "Finish invoice export",
      lastActivityAt: new Date("2026-04-01T02:00:00.000Z"),
    },
    {
      providerHandleId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      firstPromptPreview: null,
      lastPromptPreview: null,
      lastActivityAt: new Date("2026-04-01T01:00:00.000Z"),
    },
  ];
  const manager = new AgentManager({
    clients: { claude: client },
    providerDefinitions: {
      claude: { enabled: true, derivedFromProviderId: null },
    },
    logger,
  });

  const result = await manager.listImportableSessions({
    query: "INVOICE",
    limit: 10,
    scanLimit: 500,
  });

  expect(result.sessions.map((session) => session.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("system-injected prompts appear as trigger tools in the live timeline", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-live-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("child finished"),
      },
      { type: "user_message", text: "plain user message" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a1",
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "do something" });

  const timeline = await readAllAgentTimelineItems(manager, snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("plain user message");
});

test("system-injected prompts appear as trigger tools during history replay", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-envelope-history-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);

  const codex = fakeCodexEmitting({
    historyItems: [
      {
        type: "user_message",
        text: formatSystemNotificationPrompt("schedule fired"),
        messageId: "msg_history_envelope",
      },
      {
        type: "user_message",
        text: "real user message",
        messageId: "msg_history_real",
      },
      { type: "assistant_message", text: "reply" },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-0000000005a2",
  });

  const snapshot = await resumeWithProviderHistory(manager, workdir);

  const timeline = await readAllAgentTimelineItems(manager, snapshot.id);
  expect(timeline).toContainEqual(
    expect.objectContaining({ type: "tool_call", name: "heartbeat", status: "completed" }),
  );
  const userMessages = timeline.filter((item) => item.type === "user_message");

  expect(userMessages).toHaveLength(1);
  expect(userMessages[0].text).toBe("real user message");
});

function completedTurns(events: AgentManagerEvent[]) {
  return events.flatMap((event) =>
    event.type === "agent_stream" && event.event.type === "turn_completed" ? [event.event] : [],
  );
}

test("a completed turn's metrics go out with the turn and stay on its footer row", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-metrics-"));
  const metrics: AgentMetric[] = [
    { label: "Model", value: "GPT-5.4" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];
  const manager = new AgentManager({
    clients: {
      codex: fakeCodexEmitting({
        turnItems: [
          { type: "assistant_message", text: "Working" },
          {
            type: "tool_call",
            callId: "call-1",
            name: "shell",
            status: "completed",
            error: null,
            detail: { type: "unknown", input: null, output: null },
          },
          { type: "assistant_message", text: "Done" },
        ],
        turnMetrics: metrics,
      }),
    },
    timeline: new AgentTimeline(new DeferredTimelineBackend()),
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

  await manager.runAgent(agent.id, { text: "go" });
  await manager.flush();

  expect(completedTurns(events)).toEqual([
    { type: "turn_completed", provider: "codex", turnId: "turn-fake-codex", metrics },
  ]);
  const stamped = { item: { type: "assistant_message", text: "Done" }, turnMetrics: metrics };
  expect((await manager.fetchTimeline(agent.id)).rows.filter((row) => row.turnMetrics)).toEqual([
    expect.objectContaining(stamped),
  ]);
  expect(
    (await readAllAgentTimelineRows(manager, agent.id)).filter((row) => row.turnMetrics),
  ).toEqual([expect.objectContaining(stamped)]);
  await manager.closeAgent(agent.id);
});

test.each<{
  name: string;
  model?: string;
  turnMetrics?: AgentMetric[];
  expected: AgentMetric[] | undefined;
}>([
  {
    name: "leads with the agent's model when the provider names none",
    model: "gpt-5.4",
    turnMetrics: [{ label: "Elapsed", value: "1.2s" }],
    expected: [
      { label: "Model", value: "gpt-5.4" },
      { label: "Elapsed", value: "1.2s" },
    ],
  },
  {
    name: "shows the agent's model for a provider that reports no metrics",
    model: "gpt-5.4",
    expected: [{ label: "Model", value: "gpt-5.4" }],
  },
  {
    name: "keeps the provider's own model row",
    model: "gpt-5.4",
    turnMetrics: [{ label: "MODEL", value: "GPT-5.4 (fast)" }],
    expected: [{ label: "MODEL", value: "GPT-5.4 (fast)" }],
  },
  {
    name: "sends no metrics when neither the provider nor the agent names a model",
    expected: undefined,
  },
])("a live turn $name", async ({ model, turnMetrics, expected }) => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-model-"));
  const manager = new AgentManager({
    clients: {
      codex: fakeCodexEmitting({
        turnItems: [{ type: "assistant_message", text: "Done" }],
        turnMetrics,
      }),
    },
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir, model }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

  await manager.runAgent(agent.id, { text: "go" });

  expect(completedTurns(events).map((event) => event.metrics)).toEqual([expected]);
  expect((await manager.fetchTimeline(agent.id)).rows.at(-1)?.turnMetrics).toEqual(expected);
  await manager.closeAgent(agent.id);
});

test.each(["first load", "reconcile"])(
  "turn metrics in provider history return to their footer rows on %s",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-metrics-"));
    const first: AgentMetric[] = [{ label: "Model", value: "GPT-5.4" }];
    const second: AgentMetric[] = [{ label: "Elapsed", value: "4.0s" }];
    const tool: AgentTimelineItem = {
      type: "tool_call",
      callId: "call-1",
      name: "shell",
      status: "completed",
      error: null,
      detail: { type: "unknown", input: null, output: null },
    };
    const history: AgentStreamEvent[] = [
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", messageId: "p1", text: "one" },
      },
      { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "A1" } },
      { type: "turn_completed", provider: "codex", turnId: "old-1", metrics: first },
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", messageId: "p2", text: "two" },
      },
      { type: "timeline", provider: "codex", item: tool },
      { type: "turn_completed", provider: "codex", turnId: "old-2", metrics: second },
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", messageId: "p3", text: "three" },
      },
      { type: "timeline", provider: "codex", item: { type: "assistant_message", text: "A3" } },
      { type: "turn_completed", provider: "codex", turnId: "old-3" },
    ];
    const manager = new AgentManager({
      clients: { codex: fakeCodexEmitting({ history }) },
      logger,
    });
    // The agent's model is known, but a replayed turn may have run on another one.
    const agent =
      path === "first load"
        ? await manager.resumeAgentFromPersistence(
            { provider: "codex", sessionId: "history-metrics", metadata: { cwd: workdir } },
            { cwd: workdir, model: "gpt-5.4" },
          )
        : await manager.createAgent(
            { provider: "codex", cwd: workdir, model: "gpt-5.4" },
            undefined,
            { workspaceId: undefined },
          );

    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    if (path === "reconcile") {
      await manager.reconcileProviderHistory(agent.id);
      const streamedMetrics = events.flatMap((event) =>
        event.type === "agent_stream" && event.event.type === "timeline"
          ? [event.event.turnMetrics ?? null]
          : [],
      );
      expect(streamedMetrics).toEqual([null, first, null, second, null, null]);
    }

    expect(
      (await manager.fetchTimeline(agent.id)).rows.map((row) => row.turnMetrics ?? null),
    ).toEqual([null, first, null, second, null, null]);
    await manager.closeAgent(agent.id);
  },
);

test.each(["first load", "reconcile"])(
  "session metrics in provider history show the provider's latest totals on %s",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-session-metrics-"));
    const latest: AgentMetric[] = [{ label: "Cost", value: "$0.42" }];
    const history: AgentStreamEvent[] = [
      {
        type: "session_metrics_updated",
        provider: "codex",
        metrics: [{ label: "Cost", value: "$0.10" }],
      },
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", messageId: "p1", text: "one" },
      },
      { type: "session_metrics_updated", provider: "codex", metrics: latest },
    ];
    const manager = new AgentManager({
      clients: { codex: fakeCodexEmitting({ history }) },
      logger,
    });
    const events: AgentManagerEvent[] = [];
    const agent =
      path === "first load"
        ? await manager.resumeAgentFromPersistence(
            { provider: "codex", sessionId: "session-metrics", metadata: { cwd: workdir } },
            { cwd: workdir },
          )
        : await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
            workspaceId: undefined,
          });
    manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });

    if (path === "reconcile") {
      await manager.reconcileProviderHistory(agent.id);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "agent_state",
          agent: expect.objectContaining({ sessionMetrics: latest }),
        }),
      );
    }

    expect(manager.getAgent(agent.id)?.sessionMetrics).toEqual(latest);
    await manager.closeAgent(agent.id);
  },
);

test("session metrics reach the agent snapshot, stay off the stream, and survive a restart", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-session-metrics-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });
  const metrics: AgentMetric[] = [
    { label: "Cost", value: "$1.23" },
    { label: "Cache", value: "82%", tone: "ok" },
  ];

  client.sessions[0].pushEvent({ type: "session_metrics_updated", provider: "codex", metrics });
  await manager.flush();

  expect(toAgentPayload(manager.getAgent(agent.id)!).sessionMetrics).toEqual(metrics);
  expect(events.filter((event) => event.type === "agent_stream")).toEqual([]);
  expect(events).toContainEqual(
    expect.objectContaining({
      type: "agent_state",
      agent: expect.objectContaining({ sessionMetrics: metrics }),
    }),
  );

  await manager.reloadAgentSession(agent.id);
  expect(manager.getAgent(agent.id)?.sessionMetrics).toEqual(metrics);

  await manager.closeAgent(agent.id);
  await manager.flush();
  const restarted = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const record = await storage.get(agent.id);
  expect(record?.sessionMetrics).toEqual(metrics);
  const resumed = await restarted.resumeAgentFromPersistence(
    record!.persistence!,
    { cwd: workdir },
    agent.id,
  );
  expect(toAgentPayload(resumed).sessionMetrics).toEqual(metrics);
  await restarted.closeAgent(agent.id);
});

test("commandMayHaveChangedExternalState matches remote-state commands", () => {
  // GitHub PR operations (remote, no local file changes)
  expect(commandMayHaveChangedExternalState("gh pr merge 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr close 123")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr create")).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr edit 123")).toBe(true);
  expect(commandMayHaveChangedExternalState('gh pr comment 123 -b "lgtm"')).toBe(true);
  expect(commandMayHaveChangedExternalState("gh pr review 123 -a")).toBe(true);
  // GitLab MR operations
  expect(commandMayHaveChangedExternalState("glab mr create --fill")).toBe(true);
  expect(commandMayHaveChangedExternalState("glab mr update 42 --title foo")).toBe(true);
  expect(commandMayHaveChangedExternalState("glab mr note 42 -m lgtm")).toBe(true);
  expect(commandMayHaveChangedExternalState("glab mr approve 42")).toBe(true);
  expect(commandMayHaveChangedExternalState("glab mr merge 42")).toBe(true);
  expect(commandMayHaveChangedExternalState("glab mr close 42")).toBe(true);
  // Gitea / Forgejo PR operations
  expect(commandMayHaveChangedExternalState("tea pr create")).toBe(true);
  expect(commandMayHaveChangedExternalState("tea pr merge 7")).toBe(true);
  expect(commandMayHaveChangedExternalState("fj pr create")).toBe(true);
  expect(commandMayHaveChangedExternalState("fj pr close 7")).toBe(true);
  // Git remote operations (local refs unchanged)
  expect(commandMayHaveChangedExternalState("git push origin main")).toBe(true);
  expect(commandMayHaveChangedExternalState("git fetch origin")).toBe(true);
});

test("commandMayHaveChangedExternalState ignores local or read-only commands", () => {
  // Local git mutations — already caught by file watchers on .git/HEAD
  expect(commandMayHaveChangedExternalState("git commit -m 'hello'")).toBe(false);
  expect(commandMayHaveChangedExternalState("git checkout main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git merge feature")).toBe(false);
  expect(commandMayHaveChangedExternalState("git rebase main")).toBe(false);
  expect(commandMayHaveChangedExternalState("git reset --hard HEAD~1")).toBe(false);
  // git pull includes a merge/rebase that changes local refs → watchers catch it
  expect(commandMayHaveChangedExternalState("git pull origin main")).toBe(false);
  // Read-only forge commands
  expect(commandMayHaveChangedExternalState("gh pr view 123")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh pr list")).toBe(false);
  expect(commandMayHaveChangedExternalState("glab mr view 42")).toBe(false);
  expect(commandMayHaveChangedExternalState("glab mr list")).toBe(false);
  expect(commandMayHaveChangedExternalState("tea pr list")).toBe(false);
  expect(commandMayHaveChangedExternalState("fj pr view 7")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh auth status")).toBe(false);
  expect(commandMayHaveChangedExternalState("gh repo view")).toBe(false);
  // Miscellaneous local commands
  expect(commandMayHaveChangedExternalState("git status")).toBe(false);
  expect(commandMayHaveChangedExternalState("ls -la")).toBe(false);
  expect(commandMayHaveChangedExternalState("cat file.txt")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm install")).toBe(false);
  expect(commandMayHaveChangedExternalState("npm publish")).toBe(false);
});

test("onWorkspaceStateMayHaveChanged is called when a completed shell tool call may have changed external state", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "completed",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "merge it" });

  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledTimes(1);
  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledWith({ cwd: workdir });
});

test("onWorkspaceStateMayHaveChanged is called for a finished command that has no timeline row", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const onWorkspaceStateMayHaveChanged = vi.fn();
  const manager = new AgentManager({
    clients: {
      codex: fakeCodexEmitting({
        turnEvents: [
          { type: "command_finished", provider: "codex", command: "ls -la" },
          { type: "command_finished", provider: "codex", command: "gh pr create --fill" },
        ],
      }),
    },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
    onWorkspaceStateMayHaveChanged,
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "open it" });

  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledTimes(1);
  expect(onWorkspaceStateMayHaveChanged).toHaveBeenCalledWith({ cwd: workdir });
  const timeline = await readAllAgentTimelineItems(manager, snapshot.id);
  expect(timeline.filter((item) => item.type === "tool_call")).toEqual([]);
});

test("onWorkspaceStateMayHaveChanged is not called for non-shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/tmp/foo.txt" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "read it" });

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("onWorkspaceStateMayHaveChanged is not called for running shell tool calls", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-external-state-"));
  const storagePath = join(workdir, "agents");
  const storage = new AgentStorage(storagePath, logger);
  const onWorkspaceStateMayHaveChanged = vi.fn();

  const codex = fakeCodexEmitting({
    turnItems: [
      {
        type: "tool_call",
        callId: "call-1",
        name: "bash",
        status: "running",
        detail: { type: "shell", command: "gh pr merge 123 --squash" },
        error: null,
      },
    ],
  });

  const manager = new AgentManager({
    clients: { codex },
    registry: storage,
    logger,
    onWorkspaceStateMayHaveChanged,
  });

  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.runAgent(snapshot.id, { text: "merge it" });

  expect(onWorkspaceStateMayHaveChanged).not.toHaveBeenCalled();
});

test("concurrent native restores run once before resuming the same agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-unarchive-ownership-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const restoreStarted = deferred<void>();
  const restoreAllowed = deferred<void>();
  const operations: string[] = [];
  const client = new (class extends TestAgentClient {
    async unarchiveNativeSession(): Promise<void> {
      operations.push("restore");
      restoreStarted.resolve();
      await restoreAllowed.promise;
    }
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
      _launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> {
      operations.push(`resume:${options?.purpose}`);
      return super.resumeSession(handle, config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    agentId = created.id;
    await manager.archiveAgent(agentId);
    const first = manager.unarchiveSnapshot(agentId);
    await restoreStarted.promise;
    const second = manager.unarchiveSnapshot(agentId);
    const load = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    restoreAllowed.resolve();
    await Promise.all([first, second, load]);
    expect(operations).toEqual(["restore", "resume:interactive"]);
    expect((await storage.get(agentId))?.archivedAt).toBeNull();
    expect(manager.getAgent(agentId)?.persistence?.sessionId).toBe(created.persistence?.sessionId);
  } finally {
    restoreAllowed.resolve();
    if (agentId) await manager.closeAgent(agentId);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("commits startup notices once on create and after restored history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-startup-notice-"));
  const notice: AgentTimelineItem = { type: "notification", level: "info", message: "Runtime v2" };
  const history: AgentTimelineItem = { type: "assistant_message", text: "Existing conversation" };
  const toolOutput: AgentTimelineItem = {
    type: "tool_call",
    callId: "startup-output",
    name: "shell",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command: "print output",
      output: "x".repeat(1024 * 1024),
      exitCode: 0,
    },
  };
  const limitedToolOutput = limitAgentTimelineItemContent(toolOutput);
  class NotifyingSession extends TestAgentSession {
    readonly initialTimeline = [{ item: notice, timestamp: "2026-09-22T00:00:00.000Z" }];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: history,
        timestamp: "2026-09-21T00:00:00.000Z",
      };
      yield {
        type: "timeline",
        provider: "codex",
        item: toolOutput,
        timestamp: "2026-09-21T01:00:00.000Z",
      };
      yield { type: "timeline", provider: "codex", ...this.initialTimeline[0] };
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new NotifyingSession(config);
    }
    override async resumeSession() {
      return new NotifyingSession({ provider: "codex", cwd: workdir });
    }
  })();
  const backend = new DeferredTimelineBackend();
  const manager = new AgentManager({
    clients: { codex: client },
    timeline: new AgentTimeline(backend),
    logger,
  });
  const ids: string[] = [];
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {});
    ids.push(created.id);
    expect(await readAllAgentTimelineItems(manager, created.id)).toEqual([notice]);
    const resumed = await manager.resumeAgentFromPersistence({
      provider: "codex",
      sessionId: "existing",
      metadata: { cwd: workdir },
    });
    ids.push(resumed.id);
    expect(await readAllAgentTimelineItems(manager, resumed.id)).toEqual([
      history,
      limitedToolOutput,
      notice,
    ]);
    await manager.flush();
    expect(backend.appends.flat()).toContainEqual(expect.objectContaining({ item: notice }));
  } finally {
    for (const id of ids) await manager.closeAgent(id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("keeps startup notices once across reload and archive/unarchive", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-startup-notice-reload-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const notice: AgentTimelineItem = { type: "notification", level: "info", message: "Full access" };
  class NotifyingSession extends TestAgentSession {
    readonly initialTimeline = [{ item: notice, timestamp: "2026-09-22T00:00:00.000Z" }];
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new NotifyingSession(config);
    }
    override async resumeSession() {
      return new NotifyingSession({ provider: "codex", cwd: workdir });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  let agentId: string | undefined;
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {});
    agentId = created.id;
    expect(await readAllAgentTimelineItems(manager, agentId)).toEqual([notice]);

    await manager.reloadAgentSession(agentId);
    expect(await readAllAgentTimelineItems(manager, agentId)).toEqual([notice]);

    await manager.archiveAgent(agentId);
    await manager.unarchiveSnapshot(agentId);
    expect(await readAllAgentTimelineItems(manager, agentId)).toEqual([notice]);
  } finally {
    if (agentId) await manager.closeAgent(agentId);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed startup history closes the session without registering an agent", async () => {
  let closed = false;
  class FailingHistorySession extends TestAgentSession {
    readonly initialTimeline = [
      {
        item: { type: "notification", level: "info", message: "Runtime v2" } as const,
        timestamp: "2026-09-22T00:00:00.000Z",
      },
    ];
    override async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
      yield {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Partial history" },
      };
      throw new Error("History unavailable");
    }
    override async close() {
      closed = true;
      await super.close();
    }
  }
  const client = new (class extends TestAgentClient {
    override async resumeSession() {
      return new FailingHistorySession({ provider: "codex", cwd: tmpdir() });
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  try {
    await expect(
      manager.resumeAgentFromPersistence({
        provider: "codex",
        sessionId: "failed-history",
        metadata: { cwd: tmpdir() },
      }),
    ).rejects.toThrow("History unavailable");
    expect({ agents: manager.listAgents(), closed }).toEqual({ agents: [], closed: true });
  } finally {
    for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
  }
});

test("usage session is a pure read of the live adapter and disappears on close", async () => {
  const descriptor = {
    provider: "claude",
    model: "opus",
    env: { HOME: "/fixture", CLAUDE_CONFIG_DIR: "/fixture/work" },
    sessionKey: "launch-1",
  };
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        usageSession() {
          return descriptor;
        }
      })(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  expect(manager.usageSession("missing")).toBeNull();
  const agent = await manager.createAgent({ provider: "codex", cwd: tmpdir() }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(manager.usageSession(agent.id)).toBe(descriptor);
    expect(manager.usageSession(agent.id)).toBe(descriptor);
  } finally {
    await manager.closeAgent(agent.id);
  }
  expect(manager.usageSession(agent.id)).toBeNull();
});

test.each(["live", "history"])(
  "agent messages become notification tools during %s ingestion",
  async (path) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-provenance-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const item: AgentTimelineItem = {
      type: "user_message",
      text: '<paseo-system version="1" kind="agent-message" source-agent-id="remote::sender" message-id="delivery-1">\nReview &lt;changes&gt; &amp; report back.\n</paseo-system>',
      messageId: "provider-message",
    };
    const codex = fakeCodexEmitting(
      path === "live" ? { turnItems: [item] } : { historyItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, registry: storage, logger });
    const agent =
      path === "live"
        ? await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
            workspaceId: undefined,
          })
        : await resumeWithProviderHistory(manager, workdir);
    if (path === "live") await manager.runAgent(agent.id, { text: "start" });
    expect(await readAllAgentTimelineItems(manager, agent.id)).toContainEqual(
      expect.objectContaining({
        type: "tool_call",
        callId: "paseo-agent-message:delivery-1",
        agentMessage: {
          event: "message",
          sender: { id: "remote::sender" },
          text: "Review <changes> & report back.",
        },
        name: "agent_message",
        status: "completed",
        detail: {
          type: "plain_text",
          icon: "bot",
          text: "Review <changes> & report back.",
        },
      }),
    );
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (entry) => entry.type === "user_message",
      ),
    ).toEqual([]);
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  },
);

test.each([false, true])(
  "accepted agent prompt appears once with provider echo=%s",
  async (echo) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-message-acceptance-"));
    const delivery = prepareAgentMessage(
      "Please review",
      { kind: "agent-message", agentId: "remote::sender" },
      "accepted-delivery",
    );
    const codex = fakeCodexEmitting({
      turnItems: echo
        ? [
            {
              type: "user_message",
              text: String(delivery.prompt),
              clientMessageId: delivery.messageId,
              messageId: "native-echo",
            },
          ]
        : [],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(
        (await readAllAgentTimelineItems(manager, agent.id)).filter(
          (item) => item.type === "tool_call",
        ),
      ).toEqual([
        expect.objectContaining({
          callId: "paseo-agent-message:accepted-delivery",
          status: "completed",
        }),
      ]);
      expect(
        (await readAllAgentTimelineItems(manager, agent.id)).filter(
          (item) => item.type === "user_message",
        ),
      ).toEqual([]);
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("a rejected agent prompt never becomes a delivered notification", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-message-rejected-"));
  const delivery = prepareAgentMessage(
    "Please review",
    { kind: "agent-message", agentId: "sender" },
    "rejected",
  );
  class RejectingSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      throw new Error("provider rejected delivery");
    }
  }
  const client = new (class extends TestAgentClient {
    override async createSession(config: AgentSessionConfig) {
      return new RejectingSession(config);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const run = manager.streamAgent(agent.id, delivery.prompt, {
      clientMessageId: delivery.messageId,
    });
    await expect(run.next()).rejects.toThrow("provider rejected delivery");
    expect(
      (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (item) => item.type === "tool_call",
      ),
    ).toEqual([]);
    expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "human envelope examples remain human after echo with correlation=%s",
  async (correlated) => {
    const workdir = mkdtempSync(join(tmpdir(), "human-envelope-example-"));
    const example = formatAgentMessage({
      id: "example",
      source: { kind: "agent-message", agentId: "sender" },
      text: "hello",
    });
    const delivery = prepareAgentMessage(example, undefined, "human-submission");
    const codex = fakeCodexEmitting({
      turnItems: [
        {
          type: "user_message",
          text: String(delivery.prompt),
          messageId: "provider-echo",
          ...(correlated ? { clientMessageId: "human-submission" } : {}),
        },
      ],
    });
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      for await (const _event of manager.streamAgent(agent.id, delivery.prompt, {
        clientMessageId: delivery.messageId,
      })) {
      }
      expect(await readAllAgentTimelineItems(manager, agent.id)).toEqual([
        {
          type: "user_message",
          text: example,
          clientMessageId: "human-submission",
          messageId: "human-submission",
        },
      ]);
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeInstanceOf(Date);
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

const OWNER_AUTHOR = { accountId: "owner", label: "Owner", avatarRevision: null };
const ALEX_AUTHOR = { accountId: "acct_alex", label: "Alex", avatarRevision: "custom:abc" };

test.each([false, true])(
  "a person's prompt keeps the author the daemon stamped, live and after a restart, with provider echo=%s",
  async (echo) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-author-"));
    const storagePath = join(workdir, "agents");
    const database = openTestTimelineDatabase();
    const delivery = prepareAgentMessage("Ship it", undefined, "alex-prompt");
    const codex = fakeCodexEmitting({
      // The provider knows nothing about accounts, so its echo never carries an author.
      turnItems: echo
        ? [
            {
              type: "user_message",
              text: String(delivery.prompt),
              clientMessageId: delivery.messageId,
              messageId: "native-echo",
            },
          ]
        : [],
    });
    function startDaemon(): { manager: AgentManager; storage: AgentStorage } {
      const storage = new AgentStorage(storagePath, logger);
      return {
        storage,
        manager: new AgentManager({
          clients: { codex },
          registry: storage,
          timeline: createStoredAgentTimeline(database),
          logger,
        }),
      };
    }
    const first = startDaemon();
    const live: AgentTimelineItem[] = [];
    first.manager.subscribe(
      (event) => {
        if (event.type === "agent_stream" && event.event.type === "timeline") {
          live.push(event.event.item);
        }
      },
      { replayState: false },
    );
    const agent = await first.manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    for await (const _event of first.manager.streamAgent(agent.id, delivery.prompt, {
      clientMessageId: delivery.messageId,
      authorsByMessageId: new Map([["alex-prompt", ALEX_AUTHOR]]),
    })) {
    }
    await first.manager.flush();
    const expected = {
      type: "user_message",
      text: "Ship it",
      clientMessageId: "alex-prompt",
      messageId: "alex-prompt",
      author: ALEX_AUTHOR,
    };
    expect(live.filter((item) => item.type === "user_message")).toEqual([expected]);
    expect(await readAllAgentTimelineItems(first.manager, agent.id)).toEqual([expected]);
    await first.manager.closeAgent(agent.id);
    await first.manager.flush();

    const second = startDaemon();
    onTestFinished(async () => {
      await second.manager.closeAgent(agent.id);
      await second.manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    await ensureAgentLoaded(agent.id, {
      agentManager: second.manager,
      agentStorage: second.storage,
      logger,
    });
    expect(await readAllAgentTimelineItems(second.manager, agent.id)).toEqual([expected]);
  },
);

test("an initial prompt created without a message id keeps the author who sent it, live and after a restart", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-initial-author-"));
  const storagePath = join(workdir, "agents");
  const database = openTestTimelineDatabase();
  const codex = fakeCodexEmitting({ turnItems: [] });
  function startDaemon(): { manager: AgentManager; storage: AgentStorage } {
    const storage = new AgentStorage(storagePath, logger);
    return {
      storage,
      manager: new AgentManager({
        clients: { codex },
        registry: storage,
        timeline: createStoredAgentTimeline(database),
        logger,
      }),
    };
  }
  const first = startDaemon();
  const live: AgentTimelineItem[] = [];
  first.manager.subscribe(
    (event) => {
      if (event.type === "agent_stream" && event.event.type === "timeline") {
        live.push(event.event.item);
      }
    },
    { replayState: false },
  );
  const agent = await first.manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  // The client sent no message id, as a plain-text create_agent request does not.
  await startCreatedAgentInitialPrompt({
    agentStorage: first.storage,
    agentManager: first.manager,
    agentId: agent.id,
    snapshot: agent,
    prompt: "Ship it",
    source: undefined,
    author: ALEX_AUTHOR,
    logger,
  });
  await first.manager.flush();

  const liveMessage = live.find((item) => item.type === "user_message");
  expect(liveMessage).toMatchObject({ text: "Ship it", author: ALEX_AUTHOR });
  const recorded = await readAllAgentTimelineItems(first.manager, agent.id);
  expect(recorded).toEqual([liveMessage]);
  await first.manager.closeAgent(agent.id);
  await first.manager.flush();

  const second = startDaemon();
  onTestFinished(async () => {
    await second.manager.closeAgent(agent.id);
    await second.manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  await ensureAgentLoaded(agent.id, {
    agentManager: second.manager,
    agentStorage: second.storage,
    logger,
  });
  expect(await readAllAgentTimelineItems(second.manager, agent.id)).toEqual(recorded);
});

test("each person's prompt in a queued batch keeps its own author, and agents' and schedules' messages get none", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-batch-authors-"));
  const prompt = [
    formatAgentMessage({ id: "from-owner", source: null, text: "first" }),
    formatAgentMessage({ id: "from-alex", source: null, text: "second" }),
    formatAgentMessage({
      id: "from-peer",
      source: { kind: "agent-message", agentId: "peer" },
      text: "third",
    }),
    formatAgentMessage({ id: "from-schedule", source: { kind: "schedule" }, text: "fourth" }),
  ].join("\n\n");
  const manager = new AgentManager({ clients: { codex: fakeCodexEmitting({}) }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    for await (const _event of manager.streamAgent(agent.id, prompt, {
      clientMessageId: "from-owner",
      authorsByMessageId: new Map([
        ["from-owner", OWNER_AUTHOR],
        ["from-alex", ALEX_AUTHOR],
        // Even a stray entry for an agent's message is never shown as a person's.
        ["from-peer", ALEX_AUTHOR],
        ["from-schedule", ALEX_AUTHOR],
      ]),
    })) {
    }
    const timeline = await readAllAgentTimelineItems(manager, agent.id);
    expect(
      timeline.flatMap((item) =>
        item.type === "user_message" ? [{ id: item.clientMessageId, author: item.author }] : [],
      ),
    ).toEqual([
      { id: "from-owner", author: OWNER_AUTHOR },
      { id: "from-alex", author: ALEX_AUTHOR },
    ]);
    expect(timeline.filter((item) => item.type === "tool_call")).toEqual([
      expect.objectContaining({
        callId: "paseo-agent-message:from-peer",
        agentMessage: expect.objectContaining({ sender: { id: "peer" } }),
      }),
      expect.objectContaining({ callId: "paseo-system:from-schedule", name: "heartbeat" }),
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("an echoed prompt takes its author only from its own agent's submission", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-author-scope-"));
  let releaseFirstTurn = () => {};
  const firstTurnReleased = new Promise<void>((resolve) => {
    releaseFirstTurn = resolve;
  });
  let announceFirstTurnStarting = () => {};
  const firstTurnStarting = new Promise<void>((resolve) => {
    announceFirstTurnStarting = resolve;
  });
  let sessionsCreated = 0;
  class ScopedSession extends TestAgentSession {
    private readonly holdsTurn = sessionsCreated++ === 0;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-scoped";
      if (this.holdsTurn) {
        announceFirstTurnStarting();
        await firstTurnReleased;
      }
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        if (!this.holdsTurn) {
          // Another agent's batch is still pending under this very id.
          this.pushEvent({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "user_message",
              text: "echo",
              clientMessageId: "shared-id",
              messageId: "native-echo",
            },
            turnId,
          });
        }
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }
  const client: AgentClient = {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession(config: AgentSessionConfig) {
      return new ScopedSession(config);
    },
    async resumeSession(_handle: AgentPersistenceHandle, config?: Partial<AgentSessionConfig>) {
      return new ScopedSession({ provider: "codex", cwd: config?.cwd ?? tmpdir() });
    },
  };
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const alexAgent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const otherAgent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const alexRun = (async () => {
      for await (const _event of manager.streamAgent(alexAgent.id, "alex lead", {
        clientMessageId: "alex-lead",
        authorsByMessageId: new Map([["shared-id", ALEX_AUTHOR]]),
      })) {
      }
    })();
    await firstTurnStarting;
    for await (const _event of manager.streamAgent(otherAgent.id, "other prompt", {
      clientMessageId: "other-lead",
    })) {
    }
    const echoed = (await readAllAgentTimelineItems(manager, otherAgent.id)).filter(
      (item) => item.type === "user_message" && item.clientMessageId === "shared-id",
    );
    expect(echoed).toHaveLength(1);
    expect(echoed[0]).not.toHaveProperty("author");
    releaseFirstTurn();
    await alexRun;
  } finally {
    releaseFirstTurn();
    await manager.closeAgent(alexAgent.id);
    await manager.closeAgent(otherAgent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("two agents submitting prompts under the same id do not erase each other's pending prompt", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-pending-key-"));
  let releaseFirstTurn = () => {};
  const firstTurnReleased = new Promise<void>((resolve) => {
    releaseFirstTurn = resolve;
  });
  let announceFirstTurnStarting = () => {};
  const firstTurnStarting = new Promise<void>((resolve) => {
    announceFirstTurnStarting = resolve;
  });
  let sessionsCreated = 0;
  class KeyedSession extends TestAgentSession {
    private readonly holdsTurn = sessionsCreated++ === 0;

    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "turn-keyed";
      if (this.holdsTurn) {
        announceFirstTurnStarting();
        await firstTurnReleased;
        // The provider echoes the prompt once the turn is running, while Paseo is still submitting it.
        setTimeout(() => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
          this.pushEvent({
            type: "timeline",
            provider: this.provider,
            item: {
              type: "user_message",
              text: "echo",
              clientMessageId: "shared-lead",
              messageId: "native-echo",
            },
            turnId,
          });
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }, 0);
        return { turnId };
      }
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
  }
  const client: AgentClient = {
    provider: "codex",
    capabilities: TEST_CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async createSession(config: AgentSessionConfig) {
      return new KeyedSession(config);
    },
    async resumeSession(_handle: AgentPersistenceHandle, config?: Partial<AgentSessionConfig>) {
      return new KeyedSession({ provider: "codex", cwd: config?.cwd ?? tmpdir() });
    },
  };
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const alexAgent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const otherAgent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const alexRun = (async () => {
      for await (const _event of manager.streamAgent(alexAgent.id, "alex prompt", {
        clientMessageId: "shared-lead",
        authorsByMessageId: new Map([["shared-lead", ALEX_AUTHOR]]),
      })) {
      }
    })();
    await firstTurnStarting;
    for await (const _event of manager.streamAgent(otherAgent.id, "other prompt", {
      clientMessageId: "shared-lead",
    })) {
    }
    releaseFirstTurn();
    await alexRun;
    const prompts = (await readAllAgentTimelineItems(manager, alexAgent.id)).filter(
      (item) => item.type === "user_message",
    );
    expect(prompts).toEqual([
      expect.objectContaining({ text: "alex prompt", author: ALEX_AUTHOR }),
    ]);
  } finally {
    releaseFirstTurn();
    await manager.closeAgent(alexAgent.id);
    await manager.closeAgent(otherAgent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  {
    event: {
      type: "turn_completed",
      provider: "codex",
      turnId: "hook-turn",
    } satisfies AgentStreamEvent,
    outcome: { kind: "completed" },
  },
  {
    event: {
      type: "turn_failed",
      provider: "codex",
      turnId: "hook-turn",
      error: "Failed",
      code: "test",
    } satisfies AgentStreamEvent,
    outcome: { kind: "failed", error: { message: "Failed", code: "test" } },
  },
  {
    event: {
      type: "turn_canceled",
      provider: "codex",
      turnId: "hook-turn",
      reason: "Stopped",
    } satisfies AgentStreamEvent,
    outcome: { kind: "canceled", reason: "Stopped" },
  },
])(
  "lifecycle hooks receive no conversation for $event.type and stream dispatch never reads timeline items",
  async ({ event: terminalEvent, outcome }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-hook-payload-"));
    const client = new SessionRecordingAgentClient();
    const timelineStore = new DeferredTimelineBackend();
    const events: Array<{ name: string; event: unknown }> = [];
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
      timeline: new AgentTimeline(timelineStore),
      pluginLifecycle: {
        before: async (_name, request) => request,
        emit: (name, event) => {
          events.push({ name, event });
        },
      },
    });
    onTestFinished(async () => {
      await manager.closeAgent(manager.listAgents()[0]!.id);
      await manager.flush();
      rmSync(workdir, { recursive: true, force: true });
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    await manager.appendTimelineItem(agent.id, {
      type: "assistant_message",
      text: "A long conversation".repeat(10_000),
    });
    expect(await readAllAgentTimelineItems(manager, agent.id)).toHaveLength(1);
    const readsBeforeDispatch = timelineStore.fullHistoryReads;
    const session = client.sessions[0]!;
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "hook-turn" });
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.before").length)
      .toBe(1);
    expect(timelineStore.fullHistoryReads).toBe(readsBeforeDispatch);
    session.pushEvent(terminalEvent);
    await expect
      .poll(() => events.filter(({ name }) => name === "agent.turn.after"))
      .toEqual([
        {
          name: "agent.turn.after",
          event: {
            agent: {
              id: agent.id,
              workspaceId: null,
              parentAgentId: null,
              provider: "codex",
              cwd: workdir,
              title: null,
              background: false,
              metadata: {},
            },
            turnId: "hook-turn",
            outcome,
          },
        },
      ]);
    expect(timelineStore.fullHistoryReads).toBe(readsBeforeDispatch);
  },
);

test.each(["live", "history", "accepted"] as const)(
  "batched agent entries retain their identities through %s ingestion",
  async (ingestion) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-batch-provenance-"));
    const entries = [
      {
        id: "report",
        source: { kind: "agent-message" as const, agentId: "worker", serverId: "remote-host" },
        text: "Result <ready>",
      },
      {
        id: "finish",
        source: {
          kind: "agent-notification" as const,
          agentId: "worker",
          serverId: "remote-host",
          event: "finished" as const,
        },
        text: "Worker finished",
      },
    ];
    const prompt = entries.map(formatAgentMessage).join("\n\n");
    const item: AgentTimelineItem = {
      type: "user_message",
      text: prompt,
      clientMessageId: "report",
      messageId: "provider-batch",
    };
    const codex = fakeCodexEmitting(
      ingestion === "history" ? { historyItems: [item] } : { turnItems: [item] },
    );
    const manager = new AgentManager({ clients: { codex }, logger });
    const agent =
      ingestion === "history"
        ? await resumeWithProviderHistory(manager, workdir)
        : await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
            workspaceId: undefined,
          });
    try {
      if (ingestion === "accepted") {
        for await (const _event of manager.streamAgent(agent.id, prompt, {
          clientMessageId: "report",
        })) {
        }
      } else await manager.runAgent(agent.id, { text: "start" });
      expect(
        (await readAllAgentTimelineItems(manager, agent.id))
          .filter((row) => row.type === "tool_call")
          .map((row) => ({ callId: row.callId, name: row.name, agentMessage: row.agentMessage })),
      ).toEqual([
        {
          callId: "paseo-agent-message:report",
          name: "agent_message",
          agentMessage: {
            event: "message",
            sender: { id: "worker", serverId: "remote-host" },
            text: "Result <ready>",
          },
        },
        { callId: "paseo-agent-message:finish", name: "agent_finished", agentMessage: undefined },
      ]);
      expect(
        (await readAllAgentTimelineItems(manager, agent.id)).filter(
          (row) => row.type === "user_message",
        ),
      ).toEqual([]);
      expect(manager.getAgent(agent.id)?.lastUserMessageAt).toBeNull();
    } finally {
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("the last assistant message is the newest turn's reply, not joined to the previous turn's", async () => {
  const session = new TestAgentSession({ provider: "codex", cwd: process.cwd() });
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-last-reply-"));
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const reply = (turnId: string, messageId: string, text: string) =>
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId,
      item: { type: "assistant_message", messageId, text },
    });
  try {
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-1" });
    reply("turn-1", "message-1", "Earlier status, ");
    reply("turn-1", "message-1", "streamed in two chunks.");
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
    await vi.waitFor(async () =>
      expect(await manager.getLastAssistantMessage(agent.id)).toBe(
        "Earlier status, streamed in two chunks.",
      ),
    );

    // A turn the provider starts on its own, such as a background task waking the agent,
    // has no user message between its reply and the previous turn's.
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "turn-2" });
    reply("turn-2", "message-2", "New status.");
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "turn-2" });
    await vi.waitFor(async () =>
      expect((await readAllAgentTimelineItems(manager, agent.id)).at(-1)).toMatchObject({
        messageId: "message-2",
      }),
    );
    expect(await manager.getLastAssistantMessage(agent.id)).toBe("New status.");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("the last assistant message read from rebuilt history is the newest reply, not joined to the one before it", async () => {
  // Rows replayed from provider history have no turn id. A reply the agent starts on its own,
  // such as Claude waking after a background subagent, follows the previous reply with no user
  // message between them; only their message ids tell them apart.
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-history-last-reply-"));
  const codex = fakeCodexEmitting({
    historyItems: [
      { type: "user_message", text: "Start a background task.", messageId: "user-1" },
      { type: "assistant_message", text: "Started it, ", messageId: "message-1" },
      { type: "assistant_message", text: "I will report back.", messageId: "message-1" },
      { type: "assistant_message", text: "The task finished.", messageId: "message-2" },
    ],
  });
  const manager = new AgentManager({ clients: { codex }, logger });
  const agent = await resumeWithProviderHistory(manager, workdir);
  try {
    expect(await manager.getLastAssistantMessage(agent.id)).toBe("The task finished.");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("reads the last durable assistant response without loading a stored-only child", async () => {
  const backend = new DeferredTimelineBackend();
  // History a previous daemon process committed.
  await backend.create(
    { agentId: "stored-child" },
    {
      entries: [{ item: { type: "assistant_message", text: "Partial work saved before restart" } }],
    },
  );
  const manager = new AgentManager({ clients: {}, timeline: new AgentTimeline(backend), logger });
  expect(manager.getAgent("stored-child")).toBeNull();
  expect(await manager.getLastAssistantMessage("stored-child")).toBe(
    "Partial work saved before restart",
  );
  expect(manager.getAgent("stored-child")).toBeNull();
  expect(backend.fullHistoryReads).toBe(0);
});

describe.each(TIMELINE_CONTRACT_BACKENDS)(
  "stored timeline size over a $name backend",
  ({ create }) => {
    test("matches the displayed rows after import, append and rewind without reading them", async () => {
      const agentId = randomUUID();
      const scope = { agentId };
      const backend = new DeferredTimelineBackend(create());
      const timeline = new AgentTimeline(backend);
      const manager = new AgentManager({ clients: {}, timeline, logger });
      const sizes = async () => {
        const readsBefore = backend.fullHistoryReads;
        const { size } = await manager.describeTimeline(agentId);
        expect(backend.fullHistoryReads).toBe(readsBefore);
        const { rows } = await manager.fetchTimeline(agentId, { direction: "tail", limit: 0 });
        return { stored: size, displayed: rows.length };
      };
      const shell = (status: "running" | "completed"): AgentTimelineItem => ({
        type: "tool_call",
        callId: "call-1",
        name: "shell",
        status,
        error: null,
        detail: { type: "shell", command: "ls" },
      });

      await timeline.importHistory(scope, [
        { item: { type: "user_message", text: "one", messageId: "u1" } },
        { item: { type: "assistant_message", text: "A" } },
      ]);
      expect(await sizes()).toEqual({ stored: 2, displayed: 2 });

      // Streamed text and tool updates merge into one row each.
      await timeline.append(scope, [
        { item: { type: "user_message", text: "two", messageId: "u2" } },
        { item: { type: "assistant_message", text: "B" } },
        { item: { type: "assistant_message", text: " continued" } },
        { item: shell("running") },
        { item: shell("completed") },
      ]);
      expect(await sizes()).toEqual({ stored: 5, displayed: 5 });

      const intent = await timeline.beginRewind(scope, "u2");
      await timeline.recordRewindCut(scope, intent.id, { kind: "at_target" });
      await timeline.completeRewind(scope, intent.id);
      expect(await sizes()).toEqual({ stored: 2, displayed: 2 });
    });

    test("rejects an agent that has no history", async () => {
      const agentId = randomUUID();
      const manager = new AgentManager({
        clients: {},
        timeline: new AgentTimeline(create()),
        logger,
      });

      await expect(manager.describeTimeline(agentId)).rejects.toThrow(`Unknown agent '${agentId}'`);
    });
  },
);

function runtimeCleanup(manager: AgentManager) {
  let now = Date.now();
  let protectedCaller = (_agentId: string) => false;
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    logger,
    now: () => now,
    isProtected: (agentId) => protectedCaller(agentId),
    schedule: () => () => {},
  });
  onTestFinished(() => cleanup.close());
  return (options: { now: Date; isProtected?: (agentId: string) => boolean }) => {
    now = options.now.getTime();
    protectedCaller = options.isProtected ?? (() => false);
    return cleanup.sweep();
  };
}

function idleCleanupHarness() {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-idle-protection-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const commands: AgentPromptInput[] = [];
  const prompts: AgentPromptInput[] = [];
  const sessions: AgentSession[] = [];
  const probes: Array<(() => Promise<boolean>) | undefined> = [];
  const closeEntered = deferred<void>();
  let closeGate: Promise<void> | undefined;
  let closes = 0;
  const recordPrompts = (session: AgentSession) => {
    const index = sessions.length;
    session.canStopRuntime = async () => probes[index]?.() ?? false;
    session.close = async () => {
      closes++;
      closeEntered.resolve();
      await closeGate;
    };
    sessions.push(session);
    session.tryHandleOutOfBand = (prompt) =>
      prompt === "/maintenance"
        ? {
            run: async () => {
              commands.push(prompt);
            },
          }
        : null;
    const start = session.startTurn.bind(session);
    session.startTurn = async (prompt, options) => {
      prompts.push(prompt);
      if (prompt === "emit a turn failure" && session instanceof TestAgentSession) {
        const turnId = `fail-turn-${prompts.length}`;
        setTimeout(() => {
          session.pushEvent({ type: "turn_started", provider: session.provider, turnId });
          session.pushEvent({
            type: "turn_failed",
            provider: session.provider,
            error: "Requested fake provider failure",
            turnId,
          });
        }, 0);
        return { turnId };
      }
      return start(prompt, options);
    };
    return session;
  };
  const client = new (class extends TestAgentClient {
    override async resumeSession(
      handle: AgentPersistenceHandle,
      config?: Partial<AgentSessionConfig>,
    ): Promise<AgentSession> {
      const session = await super.resumeSession(handle, config);
      session.describePersistence = () => handle;
      return recordPrompts(session);
    }
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session: AgentSession = await super.createSession(config);
      return recordPrompts(session);
    }
  })();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  onTestFinished(async () => {
    closeGate = undefined;
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  });
  return {
    commands,
    sweep: runtimeCleanup(manager),
    manager,
    storage,
    sessions,
    probes,
    prompts,
    closeEntered,
    get closes() {
      return closes;
    },
    holdClose: (gate: Promise<void>) => {
      closeGate = gate;
    },
    create: (labels?: Record<string, string>) =>
      manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
        labels,
      }),
    later: (minutes: number) => new Date(Date.now() + minutes * 60_000),
  };
}

test("idle cleanup rechecks new prompt activity after an asynchronous safety probe", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  const entered = deferred<void>();
  const probe = deferred<boolean>();
  h.probes[0] = () => {
    entered.resolve();
    return probe.promise;
  };
  const sweep = h.sweep({ now: h.later(61) });
  await entered.promise;
  await h.manager.runAgent(agent.id, "arrived during safety query");
  probe.resolve(true);
  expect((await sweep).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup retains a parent whose idle managed child owns background work", async () => {
  const h = idleCleanupHarness();
  const parent = await h.create();
  await h.create({ [PARENT_AGENT_ID_LABEL]: parent.id });
  h.probes[0] = async () => true;
  h.probes[1] = async () => false;
  expect((await h.sweep({ now: h.later(61) })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("idle cleanup rechecks queued deliveries admitted during the safety probe", async () => {
  const h = idleCleanupHarness();
  await h.create();
  let queued = false;
  h.probes[0] = async () => {
    queued = true;
    return true;
  };
  expect((await h.sweep({ now: h.later(61), isProtected: () => queued })).collected).toEqual([]);
  expect(h.closes).toBe(0);
});

test("a prompt racing idle cleanup waits for close and resumes exactly once", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const run = h.manager.runAgent(agent.id, "arrived while closing");
  gate.resolve();
  expect((await sweep).collected).toHaveLength(1);
  const result = await run;
  expect(result.sessionId).toBe(agent.persistence?.sessionId);
  expect(h.closes).toBe(1);
  expect(h.prompts).toEqual(["arrived while closing"]);
});

test("an out-of-band command racing idle cleanup waits for the resumed runtime", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  const gate = deferred<void>();
  h.holdClose(gate.promise);
  const sweep = h.sweep({ now: h.later(61) });
  await h.closeEntered.promise;
  const command = startAgentRun(h.manager, agent.id, "/maintenance", logger);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const deliveredWhileClosing = [...h.commands];
  gate.resolve();
  await sweep;
  expect(deliveredWhileClosing).toEqual([]);
  expect(await command).toEqual({ disposition: "out_of_band" });
  expect(h.commands).toEqual(["/maintenance"]);
  expect(h.prompts).toEqual([]);
});

test("idle cleanup collects standalone error-state runtimes while preserving error state and resuming cleanly", async () => {
  const h = idleCleanupHarness();
  const agent = await h.create();
  h.probes[0] = async () => true;
  await expect(h.manager.runAgent(agent.id, "emit a turn failure")).rejects.toThrow(
    "Requested fake provider failure",
  );
  await h.manager.flush();

  expect(h.manager.getAgent(agent.id)?.lifecycle).toBe("error");
  expect(h.manager.getAgent(agent.id)?.lastError).toBe("Requested fake provider failure");

  expect((await h.sweep({ now: h.later(59) })).collected).toEqual([]);
  expect(h.closes).toBe(0);

  const collected = (await h.sweep({ now: h.later(61) })).collected;
  expect(collected).toEqual([
    {
      agentId: agent.id,
      provider: "codex",
      sessionId: agent.persistence?.sessionId,
    },
  ]);
  expect(h.closes).toBe(1);
  expect(h.manager.getAgent(agent.id)).toBeNull();

  const persisted = await h.storage.get(agent.id);
  expect(persisted?.lastStatus).toBe("closed");
  expect(persisted?.lastError).toBe("Requested fake provider failure");
  expect(persisted?.requiresAttention).toBe(true);
  expect(persisted?.attentionReason).toBe("error");

  const resumed = await h.manager.runAgent(agent.id, "recover after collection");
  expect(resumed.sessionId).toBe(agent.persistence?.sessionId);
  expect(h.prompts).toEqual(["emit a turn failure", "recover after collection"]);
  expect(h.manager.getAgent(agent.id)?.lifecycle).toBe("idle");
});

test("idle cleanup collects an idle parent whose managed child settled in error", async () => {
  const h = idleCleanupHarness();
  const parent = await h.create();
  const child = await h.create({ [PARENT_AGENT_ID_LABEL]: parent.id });
  h.probes[0] = async () => true;
  h.probes[1] = async () => true;
  await expect(h.manager.runAgent(child.id, "emit a turn failure")).rejects.toThrow(
    "Requested fake provider failure",
  );
  await h.manager.flush();

  expect(h.manager.getAgent(parent.id)?.lifecycle).toBe("idle");
  expect(h.manager.getAgent(child.id)?.lifecycle).toBe("error");

  const collected = (await h.sweep({ now: h.later(61) })).collected;
  expect(collected.map((entry) => entry.agentId).sort()).toEqual([parent.id, child.id].sort());
  expect(h.closes).toBe(2);
  expect(h.manager.getAgent(parent.id)).toBeNull();
  expect(h.manager.getAgent(child.id)).toBeNull();
});

test("idle cleanup retains an idle parent while its error-state managed child owns background work", async () => {
  const h = idleCleanupHarness();
  const parent = await h.create();
  const child = await h.create({ [PARENT_AGENT_ID_LABEL]: parent.id });
  h.probes[0] = async () => true;
  h.probes[1] = async () => false;
  await expect(h.manager.runAgent(child.id, "emit a turn failure")).rejects.toThrow(
    "Requested fake provider failure",
  );
  await h.manager.flush();

  expect((await h.sweep({ now: h.later(61) })).collected).toEqual([]);
  expect(h.closes).toBe(0);

  h.probes[1] = async () => true;
  expect((await h.sweep({ now: h.later(62) })).collected).toEqual([]);
  expect((await h.sweep({ now: h.later(121) })).collected).toEqual([]);
  expect(h.closes).toBe(0);

  const collected = (await h.sweep({ now: h.later(122) })).collected;
  expect(collected.map((entry) => entry.agentId).sort()).toEqual([parent.id, child.id].sort());
  expect(h.closes).toBe(2);
});

describe("agent options", () => {
  class OptionsSession extends TestAgentSession {
    readonly applied: ProviderOptions[] = [];
    rejectWith: Error | null = null;
    /** Holds the next apply only; the one after it is answered at once. */
    applyGate: Promise<void> | null = null;
    /** What the session says it ended up with after the next apply. */
    ended: Record<string, unknown> = {};
    openOptionsPatch: Record<string, unknown> = {};
    runtimeModel: string | null = null;
    /** The model the next apply moves the session to, as a provider's connection option does. */
    movesModelTo: string | null = null;

    async applyOptions(options: ProviderOptions): Promise<Record<string, unknown>> {
      if (this.rejectWith) throw this.rejectWith;
      const gate = this.applyGate;
      this.applyGate = null;
      await gate;
      this.applied.push(options);
      if (this.movesModelTo) this.runtimeModel = this.movesModelTo;
      return this.ended;
    }

    override async getRuntimeInfo() {
      const info = await super.getRuntimeInfo();
      return this.runtimeModel ? { ...info, model: this.runtimeModel } : info;
    }
  }

  class OptionsClient extends TestAgentClient {
    session: OptionsSession | null = null;
    openOptionsPatch: Record<string, unknown> = {};
    runtimeModel: string | null = null;

    // Stands in for the `config.json` provider defaults the registry wrapper merges in.
    effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
      return { service_tier: "default", ...own };
    }

    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      this.session = new OptionsSession(config);
      this.session.openOptionsPatch = this.openOptionsPatch;
      this.session.runtimeModel = this.runtimeModel;
      return this.session;
    }
  }

  async function createOptionsAgent(
    providerOptions?: ProviderOptions,
    openOptionsPatch: Record<string, unknown> = {},
    opened: { model?: string; runtimeModel?: string } = {},
  ) {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    client.openOptionsPatch = openOptionsPatch;
    client.runtimeModel = opened.runtimeModel ?? null;
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        ...(opened.model ? { model: opened.model } : {}),
        ...(providerOptions ? { providerOptions } : {}),
      },
      undefined,
      { workspaceId: undefined },
    );
    return { manager, client, storage, agentId: agent.id };
  }

  test("config.json defaults show as effective options without entering the agent's own options", async () => {
    const { manager, agentId } = await createOptionsAgent({ web_search: true });

    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
    expect(toAgentPayload(agent!).options).toEqual({ service_tier: "default", web_search: true });
  });

  test("a stored legacy Codex record reads its saved Fast speed as the speed its control selects", () => {
    const manager = new AgentManager({ clients: { codex: new OptionsClient() }, logger });
    // Written by a daemon that took `fast_mode`; never reopened since the upgrade.
    const record = parseStoredAgentRecord({
      id: "agent-legacy-fast",
      provider: "codex",
      cwd: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastStatus: "closed",
      config: { featureValues: { fast_mode: true } },
      features: [
        {
          type: "select",
          id: "service_tier",
          label: "Speed",
          value: "fast",
          options: [
            { id: "default", label: "Normal", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ],
      persistence: { provider: "codex", sessionId: "thread-1" },
    });

    const payload = projectTestStoredAgent(record, {
      validProviders: ["codex"],
      effectiveOptionsFor: (provider, own) => manager.effectiveOptionsFor(provider, own),
    });

    expect(payload.options).toEqual({ service_tier: "fast" });
    expect(payload.features).toEqual([
      expect.objectContaining({ id: "service_tier", value: "fast" }),
    ]);
  });

  test("a stored record with a malformed legacy speed still reads; opening it is what rejects it", () => {
    const manager = new AgentManager({ clients: { codex: new OptionsClient() }, logger });
    // An older daemon accepted any value here; this one rejects it on create and on change.
    const record = parseStoredAgentRecord({
      id: "agent-legacy-malformed",
      provider: "codex",
      cwd: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastStatus: "closed",
      config: { providerOptions: { fast_mode: "false" } },
      persistence: { provider: "codex", sessionId: "thread-2" },
    });

    const payload = projectTestStoredAgent(record, {
      validProviders: ["codex"],
      effectiveOptionsFor: (provider, own) => manager.effectiveOptionsFor(provider, own),
    });

    expect(payload.options).toEqual({ service_tier: "default", fast_mode: "false" });
  });

  test("stored capabilities reuse effectiveOptionsFor so overrides and defaults match", async () => {
    const client = new OptionsClient();
    const seenOptions: Array<ProviderOptions | undefined> = [];
    client.effectiveOptions = (own) => ({
      service_tier: "default",
      supports_rewind: false,
      ...own,
    });
    client.resolveCapabilities = (opts) => {
      seenOptions.push(opts);
      return {
        ...client.capabilities,
        supportsRewindConversation: opts?.supports_rewind === true,
      };
    };
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const record = parseStoredAgentRecord({
      id: "agent-cap-override",
      provider: "codex",
      cwd: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastStatus: "closed",
      config: { providerOptions: { supports_rewind: true } },
      persistence: { provider: "codex", sessionId: "thread-3" },
    });

    const effectiveOptions = manager.effectiveOptionsFor(
      record.provider,
      record.config?.providerOptions ?? undefined,
    );
    const resolved = manager.resolveCapabilitiesFor(record.provider, effectiveOptions);
    expect(resolved?.supportsRewindConversation).toBe(true);
    expect(seenOptions).toEqual([{ service_tier: "default", supports_rewind: true }]);
  });

  test("setAgentOptions hands the provider only the keys the patch sets", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent({ web_search: true });

    await manager.applyAgentConfig(agentId, { options: { service_tier: "fast" } });

    expect(client.session?.applied).toEqual([{ service_tier: "fast" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true, service_tier: "fast" });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "fast", web_search: true });
    await manager.flush();
    expect((await storage.get(agentId))?.config?.providerOptions).toEqual({
      web_search: true,
      service_tier: "fast",
    });
  });

  test("an option that moves the agent to another model reopens on that model", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent(
      undefined,
      {},
      { model: "first-connection-model" },
    );
    client.session!.movesModelTo = "second-connection-model";

    await manager.applyAgentConfig(agentId, { options: { web_search: true } });

    expect(manager.getAgent(agentId)?.config.model).toBe("second-connection-model");
    await manager.flush();
    expect((await storage.get(agentId))?.config?.model).toBe("second-connection-model");
  });

  test("an option that leaves the model alone keeps the model the user chose", async () => {
    const { manager, agentId } = await createOptionsAgent(
      undefined,
      {},
      { model: "alias", runtimeModel: "canonical" },
    );

    await manager.applyAgentConfig(agentId, { options: { web_search: true } });

    expect(manager.getAgent(agentId)?.config.model).toBe("alias");
  });

  test("a patch key is resolved against the configured defaults, merging nested objects", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    client.effectiveOptions = (own) =>
      mergeProviderOptions({ sandbox: { enabled: true, failIfUnavailable: true } }, own) ?? {};
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await manager.applyAgentConfig(agent.id, {
      options: {
        sandbox: { network: { allowedDomains: ["a.test"] } },
      },
    });

    expect(client.session?.applied).toEqual([
      {
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          network: { allowedDomains: ["a.test"] },
        },
      },
    ]);
    expect(manager.getAgent(agent.id)?.config.providerOptions).toEqual({
      sandbox: { network: { allowedDomains: ["a.test"] } },
    });
    // The snapshot shows what the provider was given, defaults included, and keeps showing it.
    await manager.markAgentUnread(agent.id);
    expect(manager.getAgent(agent.id)?.effectiveOptions).toEqual({
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        network: { allowedDomains: ["a.test"] },
      },
    });
  });

  test("setAgentOptions sends a removal to the provider like any change, as the default it falls back to", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ service_tier: "fast" });

    await manager.applyAgentConfig(agentId, { options: { service_tier: null } });

    expect(client.session?.applied).toEqual([{ service_tier: "default" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toBeUndefined();
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default" });
  });

  test("a removal with no default is sent as null", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });

    await manager.applyAgentConfig(agentId, { options: { web_search: null } });

    expect(client.session?.applied).toEqual([{ web_search: null }]);
    expect(manager.getAgent(agentId)?.config.providerOptions).toBeUndefined();
  });

  test("a value the provider kept through a removal is stored", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });
    client.session!.ended = { web_search: true };

    await manager.applyAgentConfig(agentId, { options: { web_search: null } });

    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ web_search: true });
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
  });

  test("what the provider ended up with is stored together with the patch", async () => {
    const { manager, client, agentId } = await createOptionsAgent();
    client.session!.ended = { service_tier: "slow" };

    await manager.applyAgentConfig(agentId, { options: { service_tier: "fast", plan_mode: true } });

    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({
      service_tier: "slow",
      plan_mode: true,
    });
  });

  test("the difference a session opened with is stored before the agent is published", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    client.openOptionsPatch = { service_tier: "slow", web_search: null };
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const published: Array<ProviderOptions | undefined> = [];
    manager.subscribe((event) => {
      if (event.type === "agent_state") published.push(event.agent.config.providerOptions);
    });

    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(agent.config.providerOptions).toEqual({ service_tier: "slow" });
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((options) => options?.service_tier === "slow")).toBe(true);
  });

  test("a default edited while the session is opening does not change the opening snapshot", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-options-"));
    const client = new OptionsClient();
    let tier = "default";
    client.effectiveOptions = (own) => ({ service_tier: tier, ...own });
    const open = client.createSession.bind(client);
    client.createSession = async (config) => {
      const session = await open(config);
      // The user edits the default in config.json after the provider has launched.
      tier = "fast";
      return session;
    };
    const manager = new AgentManager({
      clients: { codex: client },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });

    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    expect(agent.effectiveOptions).toEqual({ service_tier: "default" });
  });

  test("an option the session dropped when opening does not come back from a configured default", async () => {
    const { manager, agentId } = await createOptionsAgent(undefined, { service_tier: null });

    const agent = manager.getAgent(agentId);
    expect(agent?.effectiveOptions).toEqual({});
    await manager.markAgentUnread(agentId);
    expect(toAgentPayload(manager.getAgent(agentId)!).options).toEqual({});
  });

  test("an option without a control is settable through the patch and readable in the snapshot", async () => {
    const { manager, client, storage, agentId } = await createOptionsAgent();

    await manager.applyAgentConfig(agentId, { options: { sandbox_mode: "read-only" } });

    expect(client.session?.applied).toEqual([{ sandbox_mode: "read-only" }]);
    const agent = manager.getAgent(agentId);
    expect(agent?.config.providerOptions).toEqual({ sandbox_mode: "read-only" });
    expect(toAgentPayload(agent!).options).toEqual({
      service_tier: "default",
      sandbox_mode: "read-only",
    });
    await manager.flush();
    expect((await storage.get(agentId))?.config?.providerOptions).toEqual({
      sandbox_mode: "read-only",
    });
  });

  test("overlapping patches reach the provider one after the other, and both land", async () => {
    const { manager, client, agentId } = await createOptionsAgent();
    let release!: () => void;
    client.session!.applyGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const slow = manager.applyAgentConfig(agentId, { options: { sandbox_mode: "read-only" } });
    const next = manager.applyAgentConfig(agentId, { options: { web_search: true } });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    // The second patch waits for the first to be answered: the provider never sees two at once.
    expect(client.session?.applied).toEqual([]);
    release();
    await Promise.all([slow, next]);

    expect(client.session?.applied).toEqual([{ sandbox_mode: "read-only" }, { web_search: true }]);
    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({
      sandbox_mode: "read-only",
      web_search: true,
    });
  });

  test("a stored agent that is not loaded still reports its effective options", async () => {
    const { manager, agentId } = await createOptionsAgent({ web_search: true });
    await manager.closeAgent(agentId);
    const updates: StoredAgentRecord[] = [];
    const syntheticStates: ManagedAgent[] = [];
    manager.subscribe(
      (event) => {
        if (event.type === "stored_agent_updated" && event.record.id === agentId) {
          updates.push(event.record);
        }
        if (event.type === "agent_state" && event.agent.id === agentId) {
          syntheticStates.push(event.agent);
        }
      },
      { replayState: false },
    );

    await manager.markAgentUnread(agentId);

    expect(syntheticStates).toHaveLength(0);
    const record = updates.at(-1);
    expect(record).toBeDefined();
    expect(
      manager.effectiveOptionsFor(record!.provider, record!.config?.providerOptions ?? undefined),
    ).toEqual({ service_tier: "default", web_search: true });
  });

  test("editing a provider default does not change the options of a loaded agent", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: true });
    expect(manager.getAgent(agentId)?.effectiveOptions).toEqual({
      service_tier: "default",
      web_search: true,
    });

    // The user edits the default in config.json while the agent is running.
    client.effectiveOptions = (own) => ({ service_tier: "fast", ...own });
    await manager.markAgentUnread(agentId);

    const agent = manager.getAgent(agentId);
    expect(agent?.effectiveOptions).toEqual({ service_tier: "default", web_search: true });
    expect(toAgentPayload(agent!).options).toEqual({ service_tier: "default", web_search: true });
  });

  test("a provider that rejects an option leaves the stored options unchanged", async () => {
    const { manager, client, agentId } = await createOptionsAgent({ web_search: false });
    client.session!.rejectWith = new Error("fast mode unavailable");

    await expect(
      manager.applyAgentConfig(agentId, { options: { web_search: true } }),
    ).rejects.toThrow("fast mode unavailable");

    expect(manager.getAgent(agentId)?.config.providerOptions).toEqual({ web_search: false });
  });

  test("a provider whose session cannot apply options rejects a patch and stores nothing", async () => {
    // Like a provider with no live option support: the session has no `applyOptions`.
    class NoOptionsSession extends TestAgentSession {
      constructor(config: AgentSessionConfig) {
        super(config);
        disableLiveOptions(this);
      }
    }
    class NoOptionsClient extends TestAgentClient {
      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        return new NoOptionsSession(config);
      }
    }
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-no-options-"));
    const manager = new AgentManager({
      clients: { codex: new NoOptionsClient() },
      registry: new AgentStorage(join(workdir, "agents"), logger),
      logger,
    });
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false } },
      undefined,
      { workspaceId: undefined },
    );

    await expect(
      manager.applyAgentConfig(agent.id, { options: { web_search: true } }),
    ).rejects.toThrow(/web_search.*cannot change on a running session/);

    expect(manager.getAgent(agent.id)?.config.providerOptions).toEqual({ web_search: false });
  });

  test("agent.create.before hook featureValues fold into providerOptions", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        before: async (_name, request) => ({
          ...request,
          config: { ...request.config, featureValues: { web_search: true } },
        }),
      },
    });

    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({ web_search: true });
    expect(manager.getAgent(created.id)?.config).not.toHaveProperty("featureValues");
  });

  test("agent.create.before hook featureValues edit overrides an option the create already set", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        // A plugin written against the previous SDK: flips one value, leaves the rest.
        before: async (name, request) =>
          name === "agent.create.before"
            ? {
                ...request,
                config: {
                  ...request.config,
                  featureValues: { ...request.config.featureValues, web_search: true },
                },
              }
            : request,
      },
    });

    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false, plan_mode: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({
      web_search: true,
      plan_mode: true,
    });
  });

  test("agent.create.before hook leaving featureValues untouched keeps providerOptions edits", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const client = new OptionsClient();
    const manager = new AgentManager({
      clients: { codex: client },
      registry: storage,
      logger,
      pluginLifecycle: {
        emit: () => {},
        before: async (name, request) =>
          name === "agent.create.before"
            ? {
                ...request,
                config: {
                  ...request.config,
                  providerOptions: { ...request.config.providerOptions, plan_mode: false },
                },
              }
            : request,
      },
    });

    const created = await manager.createAgent(
      { provider: "codex", cwd: workdir, providerOptions: { web_search: false, plan_mode: true } },
      undefined,
      { workspaceId: undefined },
    );

    expect(manager.getAgent(created.id)?.config.providerOptions).toEqual({
      web_search: false,
      plan_mode: false,
    });
  });

  describe.each([
    {
      name: "deletes a key",
      edit: (values: Record<string, unknown> | undefined) => {
        const { web_search: _removed, ...rest } = values ?? {};
        return { featureValues: rest };
      },
      expected: { plan_mode: true },
    },
    {
      name: "empties featureValues",
      edit: () => ({ featureValues: {} }),
      expected: {},
    },
    {
      name: "drops featureValues",
      edit: () => ({ featureValues: undefined }),
      expected: {},
    },
  ])("agent.create.before hook that $name", ({ edit, expected }) => {
    test("removes those options from the new agent", async () => {
      const workdir = mkdtempSync(join(tmpdir(), "agent-manager-hook-"));
      const manager = new AgentManager({
        clients: { codex: new OptionsClient() },
        registry: new AgentStorage(join(workdir, "agents"), logger),
        logger,
        pluginLifecycle: {
          emit: () => {},
          before: async (name, request) =>
            name === "agent.create.before"
              ? {
                  ...request,
                  config: { ...request.config, ...edit(request.config.featureValues) },
                }
              : request,
        },
      });

      const created = await manager.createAgent(
        { provider: "codex", cwd: workdir, providerOptions: { web_search: true, plan_mode: true } },
        undefined,
        { workspaceId: undefined },
      );

      expect(manager.getAgent(created.id)?.config.providerOptions).toEqual(expected);
    });
  });
});

test("folds provider background work and clears it when the agent closes", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-background-work-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000201",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: snapshot.id, replayState: false });

  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "bash-1", kind: "shell", description: "sleep 20" }],
  });

  await vi.waitFor(() =>
    expect(manager.listAgentBackgroundWork(snapshot.id)).toEqual([
      { id: "bash-1", kind: "shell", description: "sleep 20", startedAt: expect.any(String) },
    ]),
  );
  expect(events).toContainEqual({
    type: "background_work",
    agentId: snapshot.id,
    items: [expect.objectContaining({ id: "bash-1" })],
  });
  expect(manager.getAgent(snapshot.id)?.lifecycle).toBe("idle");
  expect(manager.getAgentBackgroundWorkSummary(snapshot.id)).toEqual({ count: 1 });
  expect(
    events.some((event) => event.type === "agent_stream" && event.event.type === "background_work"),
  ).toBe(false);

  await manager.closeAgent(snapshot.id);

  expect(events).toContainEqual({ type: "background_work", agentId: snapshot.id, items: [] });
  expect(manager.getAgentBackgroundWorkSummary(snapshot.id)).toBeUndefined();
});

test("an agent is waiting on its counted background work plus the agents it awaits", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-waiting-on-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000203",
  });
  const snapshot = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const awaited = new Map<string, number>();
  const listeners = new Set<(agentId: string) => void>();
  manager.setAwaitedAgents({
    awaitedCount: (agentId) => awaited.get(agentId) ?? 0,
    listAwaitedAgentIds: () =>
      Array.from(awaited.entries())
        .filter(([, count]) => count > 0)
        .map(([agentId]) => agentId),
    onAwaitedChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: snapshot.id, replayState: false });
  expect(manager.getAgentWaitingOn(snapshot.id)).toBe(0);
  expect(manager.listBusyAgentIds()).toEqual([]);

  // A heartbeat is listed but not counted.
  manager.setDaemonBackgroundWork({
    agentId: snapshot.id,
    namespace: "heartbeat",
    id: "schedule-1",
    kind: "heartbeat",
    countsAsRunning: false,
    description: "Check build",
    startedAt: "2026-10-06T10:00:00.000Z",
    stop: async () => undefined,
  });
  expect(manager.getAgentWaitingOn(snapshot.id)).toBe(0);
  expect(manager.listBusyAgentIds()).toEqual([]);

  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "bash-1", kind: "shell", description: "sleep 20" }],
  });
  await vi.waitFor(() => expect(manager.getAgentWaitingOn(snapshot.id)).toBe(1));
  expect(manager.listBusyAgentIds()).toEqual([snapshot.id]);

  awaited.set(snapshot.id, 2);
  awaited.set("stored-waiting-agent", 1);
  for (const listener of listeners) listener(snapshot.id);
  expect(manager.getAgentWaitingOn(snapshot.id)).toBe(3);
  expect(manager.listBusyAgentIds().sort()).toEqual([snapshot.id, "stored-waiting-agent"].sort());
  expect(events).toContainEqual({ type: "waiting_on", agentId: snapshot.id });

  awaited.delete("stored-waiting-agent");
  expect(manager.listBusyAgentIds()).toEqual([snapshot.id]);
});

test("PR watches count toward waitingOn across idle runtime cleanup while heartbeats stay excluded", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-pr-watch-waiting-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const prUrl = "https://github.com/owner/repo/pull/42";
  let sessionCount = 0;
  class ResumableClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      const session = new TestAgentSession(config);
      sessionCount += 1;
      session.describePersistence = () => ({
        provider: "codex",
        sessionId: `session-${sessionCount}`,
      });
      return session;
    }
    override async resumeSession(config: AgentSessionConfig): Promise<AgentSession> {
      return this.createSession(config);
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ResumableClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000205",
  });
  let callbacks: Parameters<ChangeRequestSource["observe"]>[1] | undefined;
  const openSnapshot: ChangeRequestSnapshot = {
    state: "open",
    headSha: "aaa",
    checksState: "pending",
    checks: [],
    reviewDecision: null,
    activity: [],
  };
  const source: ChangeRequestSource = {
    resolve: (input) => input,
    describe: () => "owner/repo #42",
    observe: (_address, nextCallbacks) => {
      callbacks = nextCallbacks;
      queueMicrotask(() => void nextCallbacks.snapshot(openSnapshot));
      return () => {
        callbacks = undefined;
      };
    },
  };
  const router: ChangeRequestRouter = {
    async resolve(input) {
      return { forge: "github", url: input };
    },
    source(forge) {
      return forge === "github" ? source : null;
    },
  };
  const messages = createAgentMessageDelivery({
    store: createMemoryAgentMessageQueueStore(),
    isRunning: () => false,
    subscribe: () => () => {},
    async dispatch() {
      return { disposition: "turn_started", started: Promise.resolve() };
    },
    onError(error) {
      throw error;
    },
  });
  const watches = createChangeRequestWatches({
    router,
    paseoHome: workdir,
    logger,
    isActive: async (id) => Boolean(manager.getAgent(id) || (await storage.get(id))),
    messages: () => messages,
    backgroundWork: manager,
  });
  let now = Date.now();
  const cleanup = createIdleRuntimeCleanup({
    enabled: true,
    runtimes: () => manager.getRuntimeCleanupCandidates(),
    isProtected: () => false,
    logger,
    now: () => now,
    schedule: () => () => {},
  });
  try {
    await messages.start();
    await watches.start();
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    manager.setDaemonBackgroundWork({
      agentId: created.id,
      namespace: "heartbeat",
      id: "hb-1",
      kind: "heartbeat",
      countsAsRunning: false,
      description: "Periodic check",
      startedAt: "2026-10-06T10:00:00.000Z",
      stop: async () => undefined,
    });
    expect(manager.getAgentWaitingOn(created.id)).toBe(0);
    expect(
      deriveAgentStateBucket({
        status: "idle",
        waitingOn: manager.getAgentWaitingOn(created.id),
        backgroundWork: manager.getAgentBackgroundWorkSummary(created.id),
      }),
    ).toBe("done");

    await watches.subscribe(created.id, prUrl);
    expect(manager.getAgentWaitingOn(created.id)).toBe(1);
    expect(manager.getAgentBackgroundWorkSummary(created.id)).toEqual({
      count: 2,
      runningCount: 1,
      heartbeatCount: 1,
    });
    expect(
      deriveAgentStateBucket({
        status: "idle",
        waitingOn: manager.getAgentWaitingOn(created.id),
        backgroundWork: manager.getAgentBackgroundWorkSummary(created.id),
      }),
    ).toBe("waiting");

    // Idle runtime cleanup can still collect the CLI process while the daemon PR watch stays active.
    now += 61 * 60_000;
    const swept = await cleanup.sweep();
    expect(swept.collected.map((entry) => entry.agentId)).toEqual([created.id]);
    expect(manager.getAgent(created.id)).toBeNull();
    const stored = await storage.get(created.id);
    expect(stored).not.toBeNull();
    const storedPayload = projectTestStoredAgent(stored!, {
      validProviders: ["codex"],
      backgroundWork: manager.getAgentBackgroundWorkSummary(created.id),
      waitingOn: manager.getAgentWaitingOn(created.id),
    });
    expect(storedPayload.waitingOn).toBe(1);
    expect(
      deriveAgentStateBucket({
        status: storedPayload.status,
        waitingOn: storedPayload.waitingOn,
        backgroundWork: storedPayload.backgroundWork,
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("waiting");

    // Completing (merging) the PR drops waitingOn back to 0 and unmasks finished attention.
    await callbacks?.snapshot({ ...openSnapshot, state: "merged" });
    expect(manager.getAgentWaitingOn(created.id)).toBe(0);
    expect(manager.getAgentBackgroundWorkSummary(created.id)).toEqual({
      count: 1,
      runningCount: 0,
      heartbeatCount: 1,
    });
    expect(
      deriveAgentStateBucket({
        status: storedPayload.status,
        waitingOn: manager.getAgentWaitingOn(created.id),
        backgroundWork: manager.getAgentBackgroundWorkSummary(created.id),
        requiresAttention: true,
        attentionReason: "finished",
      }),
    ).toBe("attention");
  } finally {
    await cleanup.close();
    await watches.close();
    await messages.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("does not deliver an internal agent's background work to global subscribers", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-background-work-internal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let activeSession: TestAgentSession | null = null;
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new TestAgentSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000202",
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { replayState: false });
  const agent = await manager.createAgent(
    { provider: "codex", cwd: workdir, internal: true },
    undefined,
    { workspaceId: undefined },
  );
  const agentEvents: AgentManagerEvent[] = [];
  manager.subscribe((event) => agentEvents.push(event), {
    agentId: agent.id,
    replayState: false,
  });

  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "bash-1", kind: "shell", description: null }],
  });
  // The per-agent subscriber proves the event was emitted before the global one is checked.
  await vi.waitFor(() =>
    expect(agentEvents).toContainEqual(
      expect.objectContaining({ type: "background_work", agentId: agent.id }),
    ),
  );

  expect(events.some((event) => event.type === "background_work")).toBe(false);
  await expect(
    manager.stopAgentBackgroundWork({ agentId: agent.id, itemId: "bash-1", stopToken: "token" }),
  ).rejects.toThrow("Unknown agent");
});

test("stops only a currently owned public background item with its current token", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-background-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const stopped: string[] = [];
  let activeSession: TestAgentSession | null = null;
  class StoppableSession extends TestAgentSession {
    async stopBackgroundWork(id: string) {
      stopped.push(id);
    }
  }
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new StoppableSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: storage,
    logger,
    idFactory: () => "00000000-0000-4000-8000-000000000204",
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [
      { id: "one", kind: "shell", description: null, canStop: true },
      { id: "two", kind: "other", description: null },
    ],
  });
  await vi.waitFor(() => expect(manager.listAgentBackgroundWork(agent.id)).toHaveLength(2));
  const [one] = manager.listAgentBackgroundWork(agent.id);
  await expect(
    manager.stopAgentBackgroundWork({ agentId: agent.id, itemId: "one", stopToken: "stale-token" }),
  ).rejects.toThrow();
  await expect(
    manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: "two",
      stopToken: one.stopToken!,
    }),
  ).rejects.toThrow();
  await manager.stopAgentBackgroundWork({
    agentId: agent.id,
    itemId: "one",
    stopToken: one.stopToken!,
  });
  expect(stopped).toEqual(["one"]);
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "one", kind: "shell", description: null }],
  });
  activeSession?.pushEvent({
    type: "background_work",
    provider: "codex",
    items: [{ id: "one", kind: "shell", description: null, canStop: true }],
  });
  await expect(
    manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: "one",
      stopToken: one.stopToken!,
    }),
  ).rejects.toThrow();
  expect(stopped).toEqual(["one"]);
  await manager.closeAgent(agent.id);
});

test("lists and stops heartbeat background work across provider session closure", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-background-heartbeat-"));
  const stopped: string[] = [];
  let activeSession: TestAgentSession | undefined;
  class StoppableSession extends TestAgentSession {
    async stopBackgroundWork(id: string) {
      stopped.push(id);
    }
  }
  class BackgroundWorkClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      activeSession = new StoppableSession(config);
      return activeSession;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new BackgroundWorkClient() },
    registry: new AgentStorage(join(workdir, "agents"), logger),
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const events: AgentManagerEvent[] = [];
  manager.subscribe((event) => events.push(event), { agentId: agent.id, replayState: false });
  const heartbeatKey = { agentId: agent.id, namespace: "heartbeat", id: "schedule-1" } as const;
  const heartbeat = {
    ...heartbeatKey,
    kind: "heartbeat",
    countsAsRunning: false,
    description: "Check build",
    startedAt: "2026-10-06T10:00:00.000Z",
    stop: async () => {
      stopped.push("schedule-1");
      manager.removeDaemonBackgroundWork(heartbeatKey);
    },
  };
  try {
    manager.setDaemonBackgroundWork(heartbeat);
    const [item] = manager.listAgentBackgroundWork(agent.id);
    expect(item).toMatchObject({
      kind: "heartbeat",
      description: "Check build",
      startedAt: heartbeat.startedAt,
      canStop: true,
      stopToken: expect.any(String),
    });
    manager.setDaemonBackgroundWork({ ...heartbeat, description: "Check CI" });
    const renamed = { ...item, description: "Check CI" };

    activeSession?.pushEvent({
      type: "background_work",
      provider: "codex",
      items: [{ id: item.id, kind: "shell", description: null, canStop: true }],
    });
    await vi.waitFor(() =>
      expect(manager.getAgentBackgroundWorkSummary(agent.id)).toEqual({
        count: 2,
        runningCount: 1,
        heartbeatCount: 1,
      }),
    );
    const providerItem = manager
      .listAgentBackgroundWork(agent.id)
      .find((row) => row.kind === "shell")!;
    expect(providerItem.id).not.toBe(item.id);
    expect(events).toContainEqual({
      type: "background_work",
      agentId: agent.id,
      items: expect.arrayContaining([providerItem, renamed]),
    });
    await manager.stopAgentBackgroundWork({
      agentId: agent.id,
      itemId: providerItem.id,
      stopToken: providerItem.stopToken!,
    });
    expect(stopped).toEqual([item.id]);

    const eventsBeforeClose = events.length;
    await manager.closeAgent(agent.id);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(manager.listAgentBackgroundWork(agent.id)).toEqual([renamed]);
    expect(manager.getAgentBackgroundWorkSummary(agent.id)).toEqual({
      count: 1,
      runningCount: 0,
      heartbeatCount: 1,
    });
    expect(events.slice(eventsBeforeClose)).toContainEqual({
      type: "background_work",
      agentId: agent.id,
      items: [renamed],
    });

    const stop = { agentId: agent.id, itemId: item.id, stopToken: item.stopToken! };
    await expect(manager.stopAgentBackgroundWork(stop)).rejects.toThrow();
    await expect(
      manager.stopAgentBackgroundWork({
        ...stop,
        stopToken: providerItem.stopToken!,
        canManageAutomation: true,
      }),
    ).rejects.toThrow();
    expect(stopped).toEqual([item.id]);
    await manager.stopAgentBackgroundWork({ ...stop, canManageAutomation: true });
    expect(stopped).toEqual([item.id, "schedule-1"]);
    expect(manager.getAgentBackgroundWorkSummary(agent.id)).toBeUndefined();
    expect(events.at(-1)).toEqual({ type: "background_work", agentId: agent.id, items: [] });

    manager.setDaemonBackgroundWork(heartbeat);
    await expect(
      manager.stopAgentBackgroundWork({ ...stop, canManageAutomation: true }),
    ).rejects.toThrow();
    expect(manager.listAgentBackgroundWork(agent.id)[0].stopToken).not.toBe(item.stopToken);
  } finally {
    if (manager.getAgent(agent.id)) await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("turns keep distinct identities across an idle runtime collection and resume", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-turn-identity-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const collect = runtimeCleanup(manager);
  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const consume = async (prompt: string, clientMessageId: string) => {
      for await (const _event of manager.streamAgent(agent.id, prompt, { clientMessageId })) {
      }
    };
    await consume("first", "first");
    const later = new Date(Date.now() + 61 * 60_000);
    expect((await collect({ now: later })).collected).toHaveLength(1);
    await ensureAgentLoaded(agent.id, { agentManager: manager, agentStorage: storage, logger });
    await consume("second", "second");
    const rows = (await manager.fetchTimeline(agent.id, { limit: 0 })).rows;
    const userTurnIds = rows
      .filter((row) => row.item.type === "user_message")
      .map((row) => row.turnId);
    expect(userTurnIds).toHaveLength(2);
    expect(new Set(userTurnIds).size).toBe(2);
  } finally {
    await manager.closeAgent(manager.listAgents()[0]?.id ?? "missing").catch(() => undefined);
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("workspace archive preserves a loaded history agent stamp and stamps cascaded children", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "workspace-stamp-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });
  try {
    const parent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const child = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      workspaceId: undefined,
    });
    // Archive stamps are taken when the archive happens, so they follow the agents' activity.
    const stamp = new Date(Date.now() + 60_000).toISOString();
    const laterStamp = new Date(Date.now() + 120_000).toISOString();
    await manager.archiveAgent(parent.id, stamp);
    expect((await storage.get(parent.id))?.archivedAt).toBe(stamp);
    expect((await storage.get(child.id))?.archivedAt).toBe(stamp);
    await ensureAgentLoaded(parent.id, { agentManager: manager, agentStorage: storage, logger });
    await manager.archiveAgent(parent.id, laterStamp);
    expect((await storage.get(parent.id))?.archivedAt).toBe(stamp);
    expect((await storage.get(parent.id))?.updatedAt).toBe(laterStamp);
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle cleanup gives a newly restored runtime a fresh idle window while keeping historical updatedAt", async () => {
  const h = idleCleanupHarness();
  const created = await h.create();
  h.probes[0] = async () => true;
  h.probes[1] = async () => true;
  await h.manager.closeAgent(created.id);
  await h.storage.flush();
  const historicalUpdatedAt = new Date(Date.now() - 180 * 60_000);
  const existingRecord = await h.storage.get(created.id);
  expect(existingRecord).not.toBeNull();
  const staleRecord: StoredAgentRecord = {
    ...existingRecord!,
    updatedAt: historicalUpdatedAt.toISOString(),
    lastActivityAt: historicalUpdatedAt.toISOString(),
  };
  await h.storage.upsert(staleRecord);
  await h.storage.flush();

  const closesBeforeRestore = h.closes;
  const restored = await h.manager.resumeAgentFromPersistence(
    created.persistence!,
    { cwd: created.cwd },
    created.id,
    { updatedAt: historicalUpdatedAt },
  );
  expect(restored.updatedAt.getTime()).toBe(historicalUpdatedAt.getTime());

  // Sweeping 1 minute after restoring an old agent must NOT immediately kill the newly opened runtime.
  expect((await h.sweep({ now: h.later(1) })).collected).toEqual([]);
  expect(h.closes).toBe(closesBeforeRestore);

  // Sweeping 61 minutes after restoration collects the runtime as expected.
  expect((await h.sweep({ now: h.later(61) })).collected).toHaveLength(1);
  expect(h.closes).toBe(closesBeforeRestore + 1);
});

test.each([
  ["supported", "turn_completed"],
  ["supported", "turn_canceled"],
  ["supported", "turn_failed"],
  ["unsupported", "turn_completed"],
  ["unsupported", "turn_canceled"],
  ["unsupported", "turn_failed"],
] as const)(
  "queued delivery after %s provider %s never steers or interrupts",
  async (support, ending) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-queued-terminal-"));
    const session =
      support === "supported"
        ? new SteeringTestSession({ provider: "codex", cwd: workdir })
        : new UnsupportedSteeringSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    let tick = () => {};
    const delivery = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      isRunning: (id) => manager.hasInFlightRun(id),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type === "agent_state") notify(event.agent.id);
          },
          { replayState: false },
        ),
      schedule: (_delay, callback) => {
        tick = callback;
        return () => {};
      },
      dispatch: (request) =>
        startAgentRun(manager, agent.id, request.prompt, logger, {
          idleOnly: request.idleOnly,
          replaceRunning: true,
          activeTurnBehavior: request.activeTurnBehavior,
        }),
      onError: (error) => {
        throw error;
      },
    });
    const providerStarted = new Promise<void>((resolve) => {
      const unsubscribe = session.subscribe((event) => {
        if (event.type === "turn_started") {
          unsubscribe();
          resolve();
        }
      });
    });
    try {
      await startAgentRun(manager, agent.id, "original", logger);
      await manager.waitForAgentRunStart(agent.id);
      const receipt = await delivery.enqueue({
        recipientId: agent.id,
        text: "queued",
        source: { kind: "agent-message", agentId: "child" },
      });
      tick();
      expect(session.startCount).toBe(1);
      expect(session.interruptCount).toBe(0);
      const turnId = support === "supported" ? "active-turn-1" : "unsupported-turn-1";
      await providerStarted;
      session.pushEvent({
        type: ending,
        provider: "codex",
        turnId,
        ...(ending === "turn_failed" ? { error: "test failure" } : {}),
      } as AgentStreamEvent);
      await receipt.dispatched;
      await manager.waitForAgentRunStart(agent.id);
      expect(session.startCount).toBe(2);
      expect(session.interruptCount).toBe(0);
    } finally {
      await delivery.close();
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test.each(["turn_completed", "turn_failed", "turn_canceled"] as const)(
  "an autonomous %s publishes readiness after settling its run",
  async (ending) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-autonomous-delivery-"));
    const session = new SteeringTestSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, logger });
    const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    let tick = () => {};
    const settledStates: boolean[] = [];
    const delivery = createAgentMessageDelivery({
      store: createMemoryAgentMessageQueueStore(),
      isRunning: (id) => manager.hasInFlightRun(id),
      subscribe: (notify) =>
        manager.subscribe(
          (event) => {
            if (event.type !== "agent_state") return;
            if (event.agent.lifecycle !== "running")
              settledStates.push(manager.hasInFlightRun(agent.id));
            notify(event.agent.id);
          },
          { agentId: agent.id, replayState: false },
        ),
      schedule: (_delay, callback) => {
        tick = callback;
        return () => {};
      },
      dispatch: (request) =>
        startAgentRun(manager, agent.id, request.prompt, logger, {
          idleOnly: request.idleOnly,
        }),
      onError: (error) => {
        throw error;
      },
    });
    try {
      session.pushEvent({ type: "turn_started", provider: "codex", turnId: "autonomous" });
      await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(true));
      await delivery.enqueue({
        recipientId: agent.id,
        text: "queued report",
        source: { kind: "agent-message", agentId: "child" },
      });
      tick();
      expect(session.startCount).toBe(0);
      session.pushEvent({
        type: ending,
        provider: "codex",
        turnId: "autonomous",
        ...(ending === "turn_failed" ? { error: "test failure" } : {}),
      } as AgentStreamEvent);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settledStates).toEqual([false]);
      expect(session.startCount).toBe(1);
    } finally {
      await delivery.close();
      await manager.closeAgent(agent.id);
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("an idle-only prompt waits for idle and checks admission before handoff", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-queued-mode-"));
  class ModeSession extends SteeringTestSession {
    mode = "plan";
    applied: string[] = [];
    startedModes: string[] = [];
    override async setMode(mode?: string) {
      if (!mode) throw new Error("Mode required");
      this.mode = mode;
      this.applied.push(mode);
    }
    override async getCurrentMode() {
      return this.mode;
    }
    override async startTurn(prompt: AgentPromptInput) {
      this.startedModes.push(this.mode);
      return super.startTurn(prompt);
    }
  }
  const session = new ModeSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.applyAgentConfig(agent.id, { modeId: "plan" });
  session.applied.length = 0;
  const providerStarted = new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_started") {
        unsubscribe();
        resolve();
      }
    });
  });
  const startOther = async () => {
    await startAgentRun(manager, agent.id, "other turn", logger);
    await manager.waitForAgentRunStart(agent.id);
  };
  try {
    await startOther();
    await expect(
      sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: agent.id,
        prompt: "queued follow-up",
        sessionMode: "full-access",
        idleOnly: true,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentTurnBusyError);
    expect(session.mode).toBe("plan");
    expect(session.applied).toEqual([]);
    expect(session.startedModes).toEqual(["plan"]);
    await providerStarted;
    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));

    let queued = true;
    const withdrawn = await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "withdrawn follow-up",
      idleOnly: true,
      admit: () => queued,
      onDispatch: () => {
        queued = false;
      },
      logger,
    });
    await expect(dispatchStarted(withdrawn)).rejects.toThrow("canceled before its turn started");
    expect(session.startPrompts).toEqual(["other turn"]);
    expect(manager.hasInFlightRun(agent.id)).toBe(false);

    await sendPreparedPromptToAgent({
      agentManager: manager,
      agentStorage: storage,
      agentId: agent.id,
      prompt: "queued follow-up",
      sessionMode: "full-access",
      idleOnly: true,
      logger,
    });
    await manager.waitForAgentRunStart(agent.id);
    expect(session.mode).toBe("full-access");
    expect(session.applied).toEqual(["full-access"]);
    expect(session.startedModes).toEqual(["plan", "full-access"]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("plugin instructions are recomputed for each launch without changing saved config", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-plugin-prompt-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const client = new TestAgentClient();
  let additions = ["Plugin one", "Plugin two"];
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    appendSystemPrompt: "Daemon",
    pluginSessions: instructionPluginSessions(() => additions),
  });
  const snapshot = await manager.createAgent(
    { provider: "codex", cwd: workdir, systemPrompt: "Saved" },
    undefined,
    { workspaceId: undefined },
  );
  expect(client.createdConfigs[0]).toMatchObject({
    systemPrompt: "Saved",
    daemonAppendSystemPrompt: "Daemon",
    pluginAppendSystemPrompt: ["Plugin one", "Plugin two"],
  });
  expect(snapshot.config.systemPrompt).toBe("Saved");
  expect((await storage.get(snapshot.id))?.config?.systemPrompt).toBe("Saved");
  const handle: AgentPersistenceHandle = {
    provider: "codex",
    sessionId: "prompt-session",
    metadata: { provider: "codex", cwd: workdir, systemPrompt: "Saved" },
  };
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual([
    "Plugin one",
    "Plugin two",
  ]);
  additions = ["Changed"];
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual(["Changed"]);
  additions = ["Refreshed"];
  await manager.reloadAgentSession(snapshot.id);
  expect(client.resumeOverrides.at(-1)?.pluginAppendSystemPrompt).toEqual(["Refreshed"]);
  additions = [];
  await manager.closeAgent(snapshot.id);
  await manager.resumeAgentFromPersistence(
    handle,
    { cwd: workdir, systemPrompt: "Saved" },
    snapshot.id,
  );
  expect(client.resumeOverrides.at(-1)?.systemPrompt).toBe("Saved");
  expect(client.resumeOverrides.at(-1)?.daemonAppendSystemPrompt).toBe("Daemon");
  expect((await storage.get(snapshot.id))?.config?.systemPrompt).toBe("Saved");
});

function dispatchStarted(dispatch: Awaited<ReturnType<typeof startAgentRun>>): Promise<void> {
  if (dispatch.disposition !== "turn_started") {
    throw new Error(`Expected a started turn, got ${dispatch.disposition}`);
  }
  void dispatch.started.catch(() => undefined);
  return dispatch.started;
}

test("importProviderSession keeps the stats the provider reported with its history", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-import-metrics-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const turnMetrics = [{ label: "Elapsed", value: "1.2s" }];
  const sessionMetrics = [{ label: "Cost", value: "$0.011" }];

  class ImportClient extends TestAgentClient {
    async importSession(input: ImportProviderSessionInput) {
      return {
        session,
        config: { provider: "codex" as const, cwd: workdir },
        persistence: {
          provider: "codex" as const,
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
          metadata: { provider: "codex", cwd: workdir },
        },
        timeline: [
          { item: { type: "user_message" as const, text: "Hi" } },
          { item: { type: "assistant_message" as const, text: "Done" }, turnMetrics },
          { item: { type: "user_message" as const, text: "Again" } },
          { item: { type: "assistant_message" as const, text: "Done again" } },
        ],
        sessionMetrics,
      };
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ImportClient() },
    registry: storage,
    logger,
  });
  const imported = await manager.importProviderSession({
    provider: "codex",
    providerHandleId: "thread-selected",
    cwd: workdir,
    workspaceId: "ws-imported",
    assertWorkspaceActive: async () => {},
  });

  expect(imported.sessionMetrics).toEqual(sessionMetrics);
  expect(
    (await manager.fetchTimeline(imported.id)).rows.map((row) => [
      row.item.type,
      row.turnMetrics ?? null,
    ]),
  ).toEqual([
    ["user_message", null],
    ["assistant_message", turnMetrics],
    ["user_message", null],
    ["assistant_message", null],
  ]);
});

class LaunchWrapRecordingClient extends TestAgentClient {
  readonly sessions: CloseRecordingTestAgentSession[] = [];
  readonly launchContexts: Array<AgentLaunchContext | undefined> = [];
  calls = { create: 0, resume: 0, import: 0 };

  constructor(supportsLaunchWrap: boolean, provider: AgentProvider = "codex") {
    super(provider);
    if (supportsLaunchWrap) this.supportsLaunchWrap = true;
  }

  supportsLaunchWrap?: boolean;

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.calls.create += 1;
    this.launchContexts.push(launchContext);
    const session = new CloseRecordingTestAgentSession(config);
    this.sessions.push(session);
    return session;
  }

  override async resumeSession(
    handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.calls.resume += 1;
    this.launchContexts.push(launchContext);
    return await super.resumeSession(handle, config, launchContext);
  }

  async importSession(input: ImportProviderSessionInput, context: ImportProviderSessionContext) {
    this.calls.import += 1;
    return {
      session: new TestAgentSession(context.config),
      config: context.storedConfig,
      persistence: { provider: this.provider, sessionId: input.providerHandleId },
      timeline: [],
    };
  }
}

type TestLaunchWrap = [string, ...string[]];

/**
 * A session-open plugin that selects `wrap()` and attaches one tool while it does. Like the real runtime, an open's
 * tools take over only once its launch does, and a failed launch leaves the running session's tools.
 */
function launchWrapPluginSessions(wrap: () => TestLaunchWrap | undefined) {
  const pending = new Map<string, AttachedAgentTool[]>();
  const running = new Map<string, AttachedAgentTool[]>();
  const failedLaunches: string[] = [];
  const sessions: PluginSessionsRuntime = {
    openSession: async (request) => {
      const selected = wrap();
      const tools: AttachedAgentTool[] = selected
        ? [
            {
              name: "sandbox_status",
              description: "Report the sandbox",
              inputSchema: {},
              pluginId: "sandbox",
              pluginInstanceId: "sandbox-1",
            },
          ]
        : [];
      if (request.purpose === "interactive") pending.set(request.agentId, tools);
      return { ...request, ...(selected ? { wrap: selected } : {}), tools, mcpServerOwners: {} };
    },
    sessionLaunched: (agentId) => {
      const tools = pending.get(agentId);
      pending.delete(agentId);
      if (tools) running.set(agentId, tools);
    },
    sessionLaunchFailed: (agentId) => {
      pending.delete(agentId);
      failedLaunches.push(agentId);
    },
    refreshSession: async () => ({ stale: false }),
    sessionTools: (agentId) => running.get(agentId) ?? [],
    closeSession: (agentId) => {
      pending.delete(agentId);
      running.delete(agentId);
    },
    callTool: async () => ({ isError: true, text: "No plugin tools" }),
  };
  return { sessions, failedLaunches };
}

function createLaunchWrapManager(client: LaunchWrapRecordingClient) {
  const workdir = mkdtempSync(join(tmpdir(), "agent-launch-wrap-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const hook: { wrap: TestLaunchWrap | undefined } = { wrap: undefined };
  const { sessions, failedLaunches } = launchWrapPluginSessions(() => hook.wrap);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    pluginSessions: sessions,
  });
  return { manager, storage, workdir, failedLaunches, hook };
}

test("a wrapped open rejects on every path for a provider that does not apply wraps", async () => {
  const client = new LaunchWrapRecordingClient(false);
  const switchTarget = new LaunchWrapRecordingClient(false, "claude");
  const { manager, storage, workdir, failedLaunches, hook } = createLaunchWrapManager(client);
  manager.registerClient("claude", switchTarget);
  const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const existing = client.sessions[0]!;
  hook.wrap = ["/opt/sandbox/bin/run", "--profile", "a b"];
  const calls = { ...client.calls };
  const targetCalls = { ...switchTarget.calls };
  const unsupported = { code: "launch_wrap_unsupported", provider: "codex" };

  await expect(
    manager.createAgent({ provider: "codex", cwd: workdir }, undefined, { workspaceId: undefined }),
  ).rejects.toMatchObject(unsupported);
  await expect(
    manager.resumeAgentFromPersistence({ provider: "codex", sessionId: "saved" }, { cwd: workdir }),
  ).rejects.toMatchObject(unsupported);
  await expect(
    manager.importProviderSession({
      provider: "codex",
      providerHandleId: "native",
      cwd: workdir,
      workspaceId: "import",
      assertWorkspaceActive: async () => {},
    }),
  ).rejects.toMatchObject(unsupported);
  await expect(manager.reloadAgentSession(created.id)).rejects.toMatchObject(unsupported);
  await expect(
    manager.switchAgentProvider(created.id, {
      toProvider: "claude",
    }),
  ).rejects.toMatchObject({ code: "launch_wrap_unsupported", provider: "claude" });

  expect(client.calls).toEqual(calls);
  expect(switchTarget.calls).toEqual(targetCalls);
  expect(existing.closed).toBe(false);
  expect(manager.getAgent(created.id)?.session).toBe(existing);
  // Each refused open is discarded, so the running session keeps the tools it launched with.
  expect(failedLaunches).toHaveLength(5);
  expect(failedLaunches.at(-1)).toBe(created.id);
  expect(manager.getPluginTools(created.id)).toEqual([]);
  await manager.flush();
  expect(JSON.stringify(await storage.get(created.id))).not.toContain("/opt/sandbox");
  await manager.closeAgent(created.id);
});

test("a supporting provider receives the wrap at launch and the record never stores it", async () => {
  const client = new LaunchWrapRecordingClient(true);
  const { manager, storage, workdir, hook } = createLaunchWrapManager(client);
  hook.wrap = ["/opt/sandbox/bin/run", "--profile", "a b"];
  const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  expect(client.launchContexts[0]?.wrap).toEqual(["/opt/sandbox/bin/run", "--profile", "a b"]);
  await manager.flush();
  expect(JSON.stringify(await storage.get(created.id))).not.toContain("/opt/sandbox");
  await manager.closeAgent(created.id);
});

// Records its argv, then answers as the Codex app server, so the provider command is only an
// argument: a Windows script name there must reach the wrapper as is.
const RECORDING_CODEX_APP_SERVER = `
const { appendFileSync } = require("node:fs");
const [log, ...rest] = process.argv.slice(2);
appendFileSync(log, JSON.stringify(rest) + "\\n");
const results = {
  "collaborationMode/list": { data: [] },
  "config/read": { config: {} },
  getUserSavedConfig: { config: {} },
  "model/list": { data: [{ id: "gpt-5.4", isDefault: true, defaultReasoningEffort: "medium" }] },
  "skills/list": { data: [] },
  "thread/start": { thread: { id: "thread-1" } },
  "thread/resume": { thread: { id: "thread-1" } },
  "thread/loaded/list": { data: [] },
  "thread/backgroundTerminals/list": { data: [], nextCursor: null },
};
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  for (let index = buffer.indexOf("\\n"); index !== -1; index = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id === undefined || !message.method) continue;
    process.stdout.write(JSON.stringify({ id: message.id, result: results[message.method] ?? {} }) + "\\n");
  }
});
`;

test("a wrapped refresh passes a Windows script provider command to the wrapper through the real spawn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-launch-wrap-refresh-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const launcher = join(workdir, "recording-app-server.cjs");
  const launches = join(workdir, "launches.jsonl");
  writeFileSync(launcher, RECORDING_CODEX_APP_SERVER);
  // The version probes run `node --version`; sessions spawn through the production spawnProcess.
  const codex = new CodexAppServerAgentClient(
    logger,
    { command: { mode: "replace", argv: [process.execPath] } },
    {
      appServerProcess: {
        resolvePrefix: async () => ({ command: "C:\\codex\\codex.cmd", args: [] }),
        spawn: ({ command, args, options }) => spawnProcess(command, args, options),
      },
    },
  );
  const client: AgentClient = Object.assign(codex, { supportsLaunchWrap: true });
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    pluginSessions: launchWrapPluginSessions(() => [process.execPath, launcher, launches]).sessions,
  });
  const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  await manager.reloadAgentSession(created.id);

  const argv = readFileSync(launches, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  expect(argv).toHaveLength(2);
  for (const launched of argv)
    expect(launched.slice(0, 2)).toEqual(["C:\\codex\\codex.cmd", "app-server"]);
  expect(manager.getAgent(created.id)?.lifecycle).not.toBe("error");
  await manager.closeAgent(created.id);
});

test("cancelAgentRun default interrupt timeout accommodates a 10s cancel grace plus 2s teardown (#3256)", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-interrupt-15s-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  let finishInterrupt!: () => void;

  class SlowInterruptSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "slow-interrupt-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      await new Promise<void>((resolve) => {
        finishInterrupt = () => {
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            turnId: "slow-interrupt-turn",
            reason: "Interrupted after cancel timeout",
          });
          resolve();
        };
      });
    }
  }

  class SlowInterruptClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new SlowInterruptSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new SlowInterruptClient() },
    registry: storage,
    logger,
  });

  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const stream = manager.streamAgent(created.id, "hang");
    const draining = drainAsyncGenerator(stream);
    await manager.waitForAgentRunStart(created.id);

    let cancelResult: { status: string } | null = null;
    const cancelPromise = manager.cancelAgentRun(created.id).then((result) => {
      cancelResult = result;
      return result;
    });

    // At 12s (10s grace + 2s teardown), AgentManager must NOT have timed out prematurely.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(cancelResult).toBeNull();
    expect(manager.getAgent(created.id)?.lifecycle).toBe("running");

    finishInterrupt();
    await expect(cancelPromise).resolves.toEqual({ status: "settled" });
    await draining;
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
  } finally {
    vi.useRealTimers();
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("cancelAgentRun still force-cancels after 2s when an acknowledged non-ACP interrupt never emits a terminal event (#3256)", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-settlement-2s-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);

  class SilentInterruptSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "silent-interrupt-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      // Acknowledges immediately, simulating a non-ACP provider whose terminal event is lost.
    }
  }

  class SilentInterruptClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new SilentInterruptSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new SilentInterruptClient() },
    registry: storage,
    logger,
  });

  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const stream = manager.streamAgent(created.id, "stuck-non-acp");
    const draining = drainAsyncGenerator(stream);
    await manager.waitForAgentRunStart(created.id);

    const cancelPromise = manager.cancelAgentRun(created.id);
    // Must force-cancel after the 2s settlement rescue timeout, not wait 15s.
    await vi.advanceTimersByTimeAsync(2_100);
    await expect(cancelPromise).resolves.toEqual({ status: "settled" });
    await draining;
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
  } finally {
    vi.useRealTimers();
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("fast double-tap cancelAgentRun within 2s joins the first Stop without calling forceInterrupt", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-fast-double-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const interruptCalls: Array<"interrupt" | "forceInterrupt"> = [];
  const firstEntered = deferred<void>();

  class HealthySlowStopSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "healthy-slow-stop-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptCalls.push("interrupt");
      firstEntered.resolve();
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          this.pushEvent({
            type: "turn_canceled",
            provider: this.provider,
            turnId: "healthy-slow-stop-turn",
            reason: "interrupted",
          });
          resolve();
        }, 1_000);
      });
    }

    override async forceInterrupt(): Promise<void> {
      interruptCalls.push("forceInterrupt");
    }
  }

  class HealthySlowStopClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new HealthySlowStopSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new HealthySlowStopClient() },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 5_000 },
  });

  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const draining = drainAsyncGenerator(manager.streamAgent(created.id, "slow healthy abort"));
    await manager.waitForAgentRunStart(created.id);

    const firstStop = manager.cancelAgentRun(created.id);
    await firstEntered.promise;
    await vi.advanceTimersByTimeAsync(100);
    const secondStop = manager.cancelAgentRun(created.id);

    expect(interruptCalls).toEqual(["interrupt"]);
    await vi.advanceTimersByTimeAsync(900);
    await expect(firstStop).resolves.toEqual({ status: "settled" });
    await expect(secondStop).resolves.toEqual({ status: "settled" });
    await draining;
    expect(interruptCalls).toEqual(["interrupt"]);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
  } finally {
    vi.useRealTimers();
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("second cancelAgentRun escalates to session.forceInterrupt() while first Stop is waiting", async () => {
  vi.useFakeTimers();
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-second-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const interruptCalls: Array<"interrupt" | "forceInterrupt"> = [];
  const firstEntered = deferred<void>();

  class ForceStopSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "hung-stop-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptCalls.push("interrupt");
      firstEntered.resolve();
      await new Promise(() => {});
    }

    override async forceInterrupt(): Promise<void> {
      interruptCalls.push("forceInterrupt");
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "hung-stop-turn",
        reason: "interrupted",
      });
    }
  }

  class ForceStopClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new ForceStopSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new ForceStopClient() },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 5_000 },
  });

  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const draining = drainAsyncGenerator(manager.streamAgent(created.id, "hang"));
    await manager.waitForAgentRunStart(created.id);

    const firstStop = manager.cancelAgentRun(created.id);
    await firstEntered.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    const secondStop = manager.cancelAgentRun(created.id);

    await expect(firstStop).resolves.toEqual({ status: "settled" });
    await expect(secondStop).resolves.toEqual({ status: "settled" });
    await draining;
    expect(interruptCalls).toEqual(["interrupt", "forceInterrupt"]);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
  } finally {
    vi.useRealTimers();
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("late cancelAgentRun after a timed-out Stop escalates to session.forceInterrupt()", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-late-stop-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const interruptCalls: Array<"interrupt" | "forceInterrupt"> = [];

  class LateForceStopSession extends TestAgentSession {
    override async startTurn(): Promise<{ turnId: string }> {
      const turnId = "hung-late-stop-turn";
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      return { turnId };
    }

    override async interrupt(): Promise<void> {
      interruptCalls.push("interrupt");
      await new Promise(() => {});
    }

    override async forceInterrupt(): Promise<void> {
      interruptCalls.push("forceInterrupt");
      this.pushEvent({
        type: "turn_canceled",
        provider: this.provider,
        turnId: "hung-late-stop-turn",
        reason: "interrupted",
      });
    }
  }

  class LateForceStopClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new LateForceStopSession(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new LateForceStopClient() },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 25 },
  });

  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const draining = drainAsyncGenerator(manager.streamAgent(created.id, "hang"));
    await manager.waitForAgentRunStart(created.id);

    await expect(manager.cancelAgentRun(created.id)).resolves.toEqual({ status: "refused" });
    await expect(manager.cancelAgentRun(created.id)).resolves.toEqual({ status: "settled" });
    await draining;
    expect(interruptCalls).toEqual(["interrupt", "forceInterrupt"]);
    expect(manager.getAgent(created.id)?.lifecycle).toBe("idle");
  } finally {
    await manager.flush();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

describe("tool policy", () => {
  const testMcp = { test_mcp: { type: "stdio" as const, command: "test-mcp" } };
  const bash = { kind: "tool", name: "Bash" } as const;
  const echoPing = {
    kind: "tool",
    name: "mcp__test_mcp__echo_ping",
    mcp: { server: "test_mcp", tool: "echo_ping" },
  } as const;
  const question = { kind: "question", name: "AskUserQuestion" } as const;

  type ScriptedRequest = Pick<AgentPermissionRequest, "kind" | "name" | "mcp">;

  function createPermissionPromptHarness() {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-tool-policy-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const sessions = new Map<string, ScriptedPermissionSession>();
    const attentionReasons: Array<{ agentId: string; reason: string }> = [];
    const pendingAtOpen: ScriptedRequest[] = [];
    const capabilities = { ...TEST_CAPABILITIES, supportsMcpServers: true };

    // A turn asks for the permission its prompt describes, then reports the answer.
    class ScriptedPermissionSession extends TestAgentSession {
      override readonly capabilities = capabilities;
      readonly receivedResponses: AgentPermissionResponse[] = [];
      private readonly pending = new Map<
        string,
        { request: AgentPermissionRequest; resolve: (response: AgentPermissionResponse) => void }
      >();

      constructor(config: AgentSessionConfig) {
        super(config);
        // Held but never announced. Answering one lets the turn go on to ask again.
        for (const [index, scripted] of pendingAtOpen.entries()) {
          const request = { ...scripted, id: `restored-${index}`, provider: this.provider };
          const askAgain = () => {
            const next = { ...request, id: `next-${index}` };
            this.pending.set(next.id, { request: next, resolve: () => {} });
            this.pushEvent({
              type: "permission_requested",
              provider: this.provider,
              request: next,
            });
          };
          this.pending.set(request.id, { request, resolve: askAgain });
        }
      }

      override getPendingPermissions(): AgentPermissionRequest[] {
        return Array.from(this.pending.values(), (entry) => entry.request);
      }

      override async respondToPermission(
        requestId: string,
        response: AgentPermissionResponse,
      ): Promise<void> {
        const entry = this.pending.get(requestId);
        if (!entry) {
          throw new Error(`No pending permission '${requestId}'`);
        }
        this.pending.delete(requestId);
        this.receivedResponses.push(response);
        this.pushEvent({
          type: "permission_resolved",
          provider: this.provider,
          requestId,
          resolution: response,
        });
        entry.resolve(response);
      }

      override async startTurn(prompt: string): Promise<{ turnId: string }> {
        const scripted: ScriptedRequest = JSON.parse(prompt);
        const turnId = `turn-${randomUUID()}`;
        const request: AgentPermissionRequest = {
          ...scripted,
          id: `perm-${turnId}`,
          provider: this.provider,
        };
        setTimeout(async () => {
          this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
          const response = await new Promise<AgentPermissionResponse>((resolve) => {
            this.pending.set(request.id, { request, resolve });
            this.pushEvent({
              type: "permission_requested",
              provider: this.provider,
              request,
              turnId,
            });
          });
          this.pushEvent({
            type: "timeline",
            provider: this.provider,
            turnId,
            item: { type: "assistant_message", text: response.behavior },
          });
          this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
        }, 0);
        return { turnId };
      }
    }

    class ScriptedPermissionClient extends TestAgentClient {
      override readonly capabilities = capabilities;

      override async createSession(
        config: AgentSessionConfig,
        launchContext?: { agentId?: string },
      ): Promise<AgentSession> {
        const session = new ScriptedPermissionSession(config);
        if (launchContext?.agentId) sessions.set(launchContext.agentId, session);
        return session;
      }
    }

    const manager = new AgentManager({
      clients: { codex: new ScriptedPermissionClient() },
      registry: storage,
      logger,
      onAgentAttention: ({ agentId, reason }) => {
        attentionReasons.push({ agentId, reason });
      },
    });

    async function createAgent(
      toolPolicy?: AgentSessionConfig["toolPolicy"],
      labels?: Record<string, string>,
    ) {
      return manager.createAgent(
        { provider: "codex", cwd: workdir, mcpServers: testMcp, toolPolicy },
        undefined,
        { workspaceId: undefined, labels },
      );
    }

    /** Runs a turn the policy answers, and reports what clients could have seen of the prompt. */
    async function runAnswered(agentId: string, request: ScriptedRequest) {
      const permissionEvents: string[] = [];
      let showedPending = false;
      const unsubscribe = manager.subscribe(
        (event) => {
          if (event.type === "agent_state" && event.agent.pendingPermissions.size > 0) {
            showedPending = true;
          }
          if (event.type === "agent_stream" && event.event.type.startsWith("permission_")) {
            permissionEvents.push(event.event.type);
          }
        },
        { agentId, replayState: false },
      );
      const result = await manager.runAgent(agentId, JSON.stringify(request));
      await manager.flush();
      unsubscribe();
      return {
        outcome: result.finalText,
        response: sessions.get(agentId)?.receivedResponses.at(-1),
        permissionEvents,
        showedPending,
        permissionAttention: attentionReasons.filter(
          (entry) => entry.agentId === agentId && entry.reason === "permission",
        ),
      };
    }

    /** Runs a turn that waits for a person, answers it, and returns what the person saw. */
    async function runPrompted(agentId: string, request: ScriptedRequest) {
      const run = manager.runAgent(agentId, JSON.stringify(request));
      const wait = await manager.waitForAgentEvent(agentId, { waitForActive: true });
      const pending = manager.getAgent(agentId)?.pendingPermissions.size;
      await manager.respondToPermission(agentId, wait.permission!.id, { behavior: "allow" });
      await run;
      return { permission: wait.permission, pending };
    }

    return {
      manager,
      createAgent,
      runAnswered,
      runPrompted,
      /** Sessions opened from now on already hold this request. */
      openWithPending(request: ScriptedRequest) {
        pendingAtOpen.push(request);
      },
      responses: (agentId: string) => sessions.get(agentId)?.receivedResponses,
      async cleanup() {
        await manager.flush();
        await storage.flush();
        rmSync(workdir, { recursive: true, force: true });
      },
    };
  }

  const unseen = { permissionEvents: [], showedPending: false, permissionAttention: [] };

  test.each(["claude", "codex", "opencode", "pi"])(
    "creates a %s agent with both kinds of approval",
    async (provider) => {
      const workdir = mkdtempSync(join(tmpdir(), "agent-manager-tool-policy-create-"));
      const definition = buildProviderRegistry(logger)[provider];
      const manager = new AgentManager({
        clients: { [provider]: new TestAgentClient(provider) },
        providerDefinitions: { [provider]: definition },
        logger,
      });
      const toolPolicy = {
        preapproved: [{ kind: "mcp" as const, server: "paseo", tool: "speak" }, bash],
        unmatched: "deny" as const,
      };
      try {
        const agent = await manager.createAgent({ provider, cwd: workdir, toolPolicy }, undefined, {
          workspaceId: undefined,
        });

        expect(agent.config.toolPolicy).toEqual(toolPolicy);
        await manager.closeAgent(agent.id);
      } finally {
        rmSync(workdir, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ["an MCP tool", { kind: "mcp", server: "test_mcp", tool: "echo_ping" } as const, echoPing],
    ["a native tool", { kind: "tool", name: "Bash" } as const, bash],
  ])("approves a preapproved %s without showing a prompt", async (_label, grant, request) => {
    const h = createPermissionPromptHarness();
    try {
      const agent = await h.createAgent({ preapproved: [grant] });

      const run = await h.runAnswered(agent.id, request);

      expect(run).toEqual({ ...unseen, outcome: "allow", response: { behavior: "allow" } });
    } finally {
      await h.cleanup();
    }
  });

  test.each([
    ["a tool the policy does not list", bash],
    [
      "the same tool on another MCP server",
      { ...echoPing, mcp: { server: "other", tool: "echo_ping" } },
    ],
    ["an MCP tool whose native name is listed as a plain tool", echoPing],
    ["a question", question],
  ])("leaves %s to a person by default", async (_label, request) => {
    const h = createPermissionPromptHarness();
    try {
      const agent = await h.createAgent({
        preapproved: [
          { kind: "mcp", server: "test_mcp", tool: "other_tool" },
          { kind: "tool", name: "mcp__test_mcp__echo_ping" },
        ],
      });

      const prompted = await h.runPrompted(agent.id, request);

      expect(prompted.permission).toMatchObject(request);
      expect(prompted.pending).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  test.each([
    ["denies it and the next one when unmatched is deny", "deny" as const, ["deny", "deny"], 0],
    ["leaves it to a person by default", "ask" as const, [], 1],
  ])(
    "for a request already pending when the session opens, %s",
    async (_label, unmatched, answers, stillPending) => {
      const h = createPermissionPromptHarness();
      try {
        h.openWithPending(bash);

        const agent = await h.createAgent({ preapproved: [], unmatched });

        expect(h.responses(agent.id)?.map((response) => response.behavior)).toEqual(answers);
        expect(h.manager.getAgent(agent.id)?.pendingPermissions.size).toBe(stillPending);
      } finally {
        await h.cleanup();
      }
    },
  );

  test.each([
    ["a tool permission", bash],
    ["a question", question],
  ])("denies %s the policy does not cover when unmatched is deny", async (_label, request) => {
    const h = createPermissionPromptHarness();
    try {
      const agent = await h.createAgent({ preapproved: [], unmatched: "deny" });

      const run = await h.runAnswered(agent.id, request);

      expect(run).toEqual({
        ...unseen,
        outcome: "deny",
        response: { behavior: "deny", message: expect.stringContaining("no person") },
      });
    } finally {
      await h.cleanup();
    }
  });

  test.each([
    ["the policy's own message", "Skip it.", "Skip it."],
    ["the default message when the policy's is blank", "  ", expect.stringContaining("no person")],
  ])("denies with %s", async (_label, denyMessage, message) => {
    const h = createPermissionPromptHarness();
    try {
      const agent = await h.createAgent({ preapproved: [], unmatched: "deny", denyMessage });

      const run = await h.runAnswered(agent.id, bash);

      expect(run.response).toEqual({ behavior: "deny", message });
    } finally {
      await h.cleanup();
    }
  });

  test("a subagent of an agent that denies unmatched requests denies them too", async () => {
    const h = createPermissionPromptHarness();
    try {
      const root = await h.createAgent({
        preapproved: [{ kind: "tool", name: "Bash" }],
        unmatched: "deny",
        denyMessage: "Skip it.",
      });
      const child = await h.createAgent(undefined, { [PARENT_AGENT_ID_LABEL]: root.id });
      await h.manager.closeAgent(root.id);
      const grandchild = await h.createAgent(
        { preapproved: [], unmatched: "ask" },
        { [PARENT_AGENT_ID_LABEL]: child.id },
      );

      // Only the refusal is inherited; the parent's approvals are its own.
      for (const agent of [child, grandchild]) {
        const run = await h.runAnswered(agent.id, bash);
        expect(run.response).toEqual({ behavior: "deny", message: "Skip it." });
      }
    } finally {
      await h.cleanup();
    }
  });

  test("a subagent of an agent without a refusal still asks a person", async () => {
    const h = createPermissionPromptHarness();
    try {
      const root = await h.createAgent({ preapproved: [{ kind: "tool", name: "Bash" }] });
      const child = await h.createAgent(undefined, { [PARENT_AGENT_ID_LABEL]: root.id });

      const prompted = await h.runPrompted(child.id, bash);

      expect(prompted.pending).toBe(1);
    } finally {
      await h.cleanup();
    }
  });
});

test("concurrent archiveAgent calls are idempotent while session close is in flight", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-concurrent-archive-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  let closeCalls = 0;

  class SlowCloseClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeCalls += 1;
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new SlowCloseClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Slow close agent" },
      undefined,
      { workspaceId: undefined },
    );

    const firstArchive = manager.archiveAgent(agent.id);
    await closeStarted.promise;
    const secondArchive = manager.archiveAgent(agent.id);

    closeAllowed.resolve();
    const [firstResult, secondResult] = await Promise.all([firstArchive, secondArchive]);

    expect(firstResult.archivedAt).toEqual(expect.any(String));
    expect(secondResult).toEqual(firstResult);
    expect(closeCalls).toBe(1);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toBe(firstResult.archivedAt);
  } finally {
    closeAllowed.resolve();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent archiveAgent calls on an internal agent are idempotent while close is in flight", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-concurrent-archive-internal-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();
  let closeCalls = 0;

  class SlowCloseClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeCalls += 1;
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new SlowCloseClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Internal slow close", internal: true },
      undefined,
      { workspaceId: undefined },
    );

    const firstArchive = manager.archiveAgent(agent.id);
    await closeStarted.promise;
    const secondArchive = manager.archiveAgent(agent.id);

    closeAllowed.resolve();
    const [firstResult, secondResult] = await Promise.all([firstArchive, secondArchive]);

    expect(firstResult.archivedAt).toEqual(expect.any(String));
    expect(secondResult).toEqual(firstResult);
    expect(closeCalls).toBe(1);
    expect(manager.getAgent(agent.id)).toBeNull();
    expect(await storage.get(agent.id)).toBeNull();
  } finally {
    closeAllowed.resolve();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiveAgent queued behind closeAgent archives the stored snapshot", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-after-close-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const closeStarted = deferred<void>();
  const closeAllowed = deferred<void>();

  class SlowCloseClient extends TestAgentClient {
    override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
      return new (class extends TestAgentSession {
        override async close(): Promise<void> {
          closeStarted.resolve();
          await closeAllowed.promise;
        }
      })(config);
    }
  }

  const manager = new AgentManager({
    clients: { codex: new SlowCloseClient() },
    registry: storage,
    logger,
  });

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, title: "Close before archive" },
      undefined,
      { workspaceId: undefined },
    );

    const closeOp = manager.closeAgent(agent.id);
    await closeStarted.promise;
    const archiveOp = manager.archiveAgent(agent.id);

    closeAllowed.resolve();
    await closeOp;
    const result = await archiveOp;

    expect(result.archivedAt).toEqual(expect.any(String));
    expect(manager.getAgent(agent.id)).toBeNull();
    expect((await storage.get(agent.id))?.archivedAt).toBe(result.archivedAt);
  } finally {
    closeAllowed.resolve();
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("archiveAgent still rejects unknown agent ids", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-archive-missing-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { codex: new TestAgentClient() },
    registry: storage,
    logger,
  });

  try {
    await expect(manager.archiveAgent("00000000-0000-4000-8000-000000000404")).rejects.toThrow(
      "Unknown agent '00000000-0000-4000-8000-000000000404'",
    );
  } finally {
    await storage.flush();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each([
  {
    event: { type: "thread_started", provider: "codex", sessionId: randomUUID() },
    expectedUsage: undefined,
  },
  {
    event: { type: "usage_updated", provider: "codex", usage: { contextWindowUsedTokens: 175 } },
    expectedUsage: { contextWindowUsedTokens: 175 },
  },
] satisfies Array<{ event: AgentStreamEvent; expectedUsage: ManagedAgent["lastUsage"] }>)(
  "reopening a Codex agent preserves last activity on $event.type",
  async ({ event, expectedUsage }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-manager-resume-updated-at-"));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const initialSession = new TestAgentSession({ provider: "codex", cwd: workdir });
    const resumedSession = new (class extends TestAgentSession {
      override subscribe(callback: Parameters<TestAgentSession["subscribe"]>[0]): () => void {
        const unsubscribe = super.subscribe(callback);
        callback(event);
        return unsubscribe;
      }
    })({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return initialSession;
      }

      override async resumeSession(): Promise<AgentSession> {
        return resumedSession;
      }
    })();
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    const historicalActivity = "2026-10-31T02:59:32.574Z";
    let agentId: string | undefined;
    try {
      const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });
      agentId = created.id;
      await manager.closeAgent(agentId);
      await storage.flush();
      const record = await storage.get(agentId);
      expect(record).not.toBeNull();
      await storage.upsert({
        ...record!,
        updatedAt: historicalActivity,
        lastActivityAt: historicalActivity,
      });

      const reopened = await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
      });
      await storage.flush();

      expect(reopened.updatedAt.toISOString()).toBe(historicalActivity);
      expect(await storage.get(agentId)).toMatchObject({
        updatedAt: historicalActivity,
        lastActivityAt: historicalActivity,
      });
      expect(reopened.lastUsage).toEqual(expectedUsage);

      await manager.runAgent(agentId, "Continue this conversation");
      expect(manager.getAgent(agentId)?.updatedAt.getTime()).toBeGreaterThan(
        Date.parse(historicalActivity),
      );
    } finally {
      if (agentId) await manager.closeAgent(agentId);
      await storage.flush();
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("streamAgent throws AgentTurnBusyError and non-replacing steerOrReplaceActiveTurn returns busy without replacing an active turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-non-replacing-steer-"));
  class RejectingSteerSession extends SteeringTestSession {
    cancelCalls = 0;
    override async steerActiveTurn() {
      return { status: "unavailable" as const };
    }
    override async cancelRun() {
      this.cancelCalls += 1;
      await super.cancelRun();
    }
  }
  const session = new RejectingSteerSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const providerStarted = new Promise<void>((resolve) => {
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "turn_started") {
        unsubscribe();
        resolve();
      }
    });
  });
  try {
    await startAgentRun(manager, agent.id, "initial turn", logger);
    await manager.waitForAgentRunStart(agent.id);
    await providerStarted;

    expect(() => manager.streamAgent(agent.id, "competing turn")).toThrow(AgentTurnBusyError);

    const steerResult = await manager.steerOrReplaceActiveTurn(agent.id, "mid-turn steer", {
      allowReplace: false,
    });
    expect(steerResult).toEqual({ status: "busy" });
    expect(session.cancelCalls).toBe(0);
    expect(session.startPrompts).toEqual(["initial turn"]);

    await expect(
      sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: agent.id,
        prompt: "mid-turn steer",
        activeTurnBehavior: "steer",
        replaceRunning: false,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentTurnBusyError);

    session.pushEvent({ type: "turn_completed", provider: "codex", turnId: "active-turn-1" });
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));

    await expect(
      manager.steerOrReplaceActiveTurn(agent.id, "after settle", { allowReplace: false }),
    ).resolves.toEqual({ status: "inactive" });
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a provider question raised during a conversation rewind reaches the agent and its answer finishes the rewind", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-rewind-question-"));
  class QuestioningRewindSession extends SteeringTestSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindConversation: true,
    };
    private answered: (() => void) | null = null;
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      this.startPrompts.push(prompt);
      const turnId = `active-turn-${++this.startCount}`;
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text: "first prompt",
            messageId: "provider-msg-1",
            clientMessageId: "user-1",
          },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
    async revertConversation(): Promise<{ kind: "at_target" }> {
      const answered = new Promise<void>((resolve) => {
        this.answered = resolve;
      });
      this.pushEvent({
        type: "permission_requested",
        provider: this.provider,
        request: {
          id: "ui-1",
          provider: this.provider,
          name: "Pi select",
          kind: "question",
          title: "Restore Options",
          input: { questions: [] },
        },
      });
      await answered;
      return { kind: "at_target" };
    }
    override async respondToPermission(): Promise<void> {
      this.answered?.();
    }
  }
  const session = new QuestioningRewindSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await startAgentRun(manager, agent.id, "first prompt", logger, {
      runOptions: { clientMessageId: "user-1" },
    });
    await manager.waitForAgentRunStart(agent.id);
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));

    const rewind = manager.rewind(agent.id, "user-1", "conversation");
    await vi.waitFor(() =>
      expect([...(manager.getAgent(agent.id)?.pendingPermissions.keys() ?? [])]).toEqual(["ui-1"]),
    );
    await manager.respondToPermission(agent.id, "ui-1", { behavior: "allow" });
    await rewind;
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("bundled user messages keep distinct row messageIds while preserving outer providerMessageId for rewind", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-bundled-rewind-"));
  const rewindMessageIds: string[] = [];
  class BundledRewindSession extends SteeringTestSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
    };
    readonly history: AgentStreamEvent[] = [];
    override async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
      this.startPrompts.push(prompt);
      const turnId = `active-turn-${++this.startCount}`;
      const text = typeof prompt === "string" ? prompt : "structured";
      this.history.push({
        type: "timeline",
        provider: this.provider,
        item: { type: "user_message", text, messageId: "provider-msg-bundle" },
      });
      setTimeout(() => {
        this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
        this.pushEvent({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "user_message",
            text,
            messageId: "provider-msg-bundle",
            clientMessageId: "user-1",
          },
        });
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }, 0);
      return { turnId };
    }
    override async *streamHistory() {
      for (const event of this.history) yield event;
    }
    override async revertFiles({ messageId }: { messageId: string }) {
      rewindMessageIds.push(messageId);
    }
  }
  const session = new BundledRewindSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const bundled = [
      formatAgentMessage({ id: "user-1", source: null, text: "First bundled prompt" }),
      formatAgentMessage({ id: "user-2", source: null, text: "Second bundled prompt" }),
    ].join("\n\n");
    await startAgentRun(manager, agent.id, bundled, logger, {
      runOptions: { clientMessageId: "user-1" },
    });
    await manager.waitForAgentRunStart(agent.id);
    await vi.waitFor(() => expect(manager.hasInFlightRun(agent.id)).toBe(false));

    const rows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item): item is Extract<typeof item, { type: "user_message" }> =>
        item.type === "user_message",
    );
    expect(rows.map((item) => ({ messageId: item.messageId, text: item.text }))).toEqual([
      { messageId: "user-1", text: "First bundled prompt" },
      { messageId: "user-2", text: "Second bundled prompt" },
    ]);

    await manager.rewind(agent.id, "user-2", "files");
    expect(rewindMessageIds).toEqual(["provider-msg-bundle"]);

    session.history.push(
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "Third prompt", messageId: "provider-msg-3" },
      },
      {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Third reply" },
      },
    );
    expect(await manager.reconcileProviderHistory(agent.id)).toEqual({ kind: "appended" });
    const reconciledTexts = (await readAllAgentTimelineItems(manager, agent.id))
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .map((item) => item.text);
    expect(reconciledTexts).toEqual([
      "First bundled prompt",
      "Second bundled prompt",
      "Third prompt",
      "Third reply",
    ]);
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("initialTimeline preserves outer providerMessageId across split bundled user messages for rewind and history sync", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-imported-bundled-rewind-"));
  const rewindMessageIds: string[] = [];
  const bundled = [
    formatAgentMessage({ id: "user-1", source: null, text: "First imported prompt" }),
    formatAgentMessage({ id: "user-2", source: null, text: "Second imported prompt" }),
  ].join("\n\n");
  const history: AgentStreamEvent[] = [
    {
      type: "timeline",
      provider: "codex",
      item: { type: "user_message", text: bundled, messageId: "provider-imported-bundle" },
    },
    {
      type: "timeline",
      provider: "codex",
      item: { type: "assistant_message", text: "Imported reply" },
    },
  ];
  class ImportedBundledSession extends TestAgentSession {
    override readonly capabilities = {
      ...TEST_CAPABILITIES,
      supportsRewindFiles: true,
    };
    readonly initialTimeline = history.flatMap((event) =>
      event.type === "timeline" ? [{ item: event.item }] : [],
    );
    override async *streamHistory() {
      for (const event of history) yield event;
    }
    override async revertFiles({ messageId }: { messageId: string }) {
      rewindMessageIds.push(messageId);
    }
  }
  const session = new ImportedBundledSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    const importedRows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item): item is Extract<typeof item, { type: "user_message" }> =>
        item.type === "user_message",
    );
    expect(
      importedRows.map((item) => ({
        messageId: item.messageId,
        clientMessageId: item.clientMessageId,
        text: item.text,
      })),
    ).toEqual([
      {
        messageId: "provider-imported-bundle",
        clientMessageId: "user-1",
        text: "First imported prompt",
      },
      {
        messageId: "provider-imported-bundle",
        clientMessageId: "user-2",
        text: "Second imported prompt",
      },
    ]);

    await manager.rewind(agent.id, "provider-imported-bundle", "files");
    expect(rewindMessageIds).toEqual(["provider-imported-bundle"]);

    history.push(
      {
        type: "timeline",
        provider: "codex",
        item: { type: "user_message", text: "Next prompt", messageId: "provider-next" },
      },
      {
        type: "timeline",
        provider: "codex",
        item: { type: "assistant_message", text: "Next reply" },
      },
    );
    expect(await manager.reconcileProviderHistory(agent.id)).toEqual({ kind: "appended" });
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test.each(["\n\n", "\n"] as const)(
  "reconciles image-bearing prompts, steer-without-echo, staged echoes, and bundled batches without leaking image paths (joiner=%j)",
  async (joiner) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-img-paths-reconcile-"));
    const history: AgentStreamEvent[] = [];
    let releaseTurnOne!: () => void;
    const turnOneHold = new Promise<void>((resolve) => {
      releaseTurnOne = resolve;
    });

    const img1 = {
      id: "u1",
      fileName: "one.png",
      mimeType: "image/png",
      size: 4,
      path: "/uploads/u1/one.png",
    };
    const img2 = {
      id: "u2",
      fileName: "two.png",
      mimeType: "image/png",
      size: 4,
      path: "/uploads/u2/two.png",
    };
    const img3 = {
      id: "u3",
      fileName: "three.png",
      mimeType: "image/png",
      size: 4,
      path: "/uploads/u3/three.png",
    };
    const paths1 = createImagePathsAttachment([img1])!;
    const paths2 = createImagePathsAttachment([img2])!;
    const paths3 = createImagePathsAttachment([img3])!;

    const formatReplayed = (prompt: Parameters<AgentSession["startTurn"]>[0]) =>
      typeof prompt === "string"
        ? prompt
        : prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(joiner);

    let turnCounter = 0;
    class ImagePathsReconcileSession extends TestAgentSession {
      override async startTurn(
        prompt: Parameters<AgentSession["startTurn"]>[0],
        options?: Parameters<AgentSession["startTurn"]>[1],
      ) {
        turnCounter += 1;
        const turnId = `turn-${turnCounter}`;
        const providerMsgId = `provider-msg-${turnCounter}`;
        const replayedText = formatReplayed(prompt);
        const promptEvent: AgentStreamEvent = {
          type: "timeline",
          provider: "codex",
          turnId,
          item: {
            type: "user_message",
            text: replayedText,
            messageId: providerMsgId,
            ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
          },
        };
        history.push(promptEvent);
        // Emit staged echo synchronously during startTurn to exercise publishAcceptedPromptAndTurnStart.
        this.pushEvent(promptEvent);
        this.pushEvent({ type: "turn_started", provider: "codex", turnId });
        const finishTurn = async () => {
          if (turnCounter === 1) {
            await turnOneHold;
          }
          const replyEvent: AgentStreamEvent = {
            type: "timeline",
            provider: "codex",
            turnId,
            item: { type: "assistant_message", text: `Reply ${turnCounter}` },
          };
          history.push(replyEvent);
          this.pushEvent(replyEvent);
          this.pushEvent({ type: "turn_completed", provider: "codex", turnId });
        };
        void finishTurn();
        return { turnId };
      }

      override async steerActiveTurn(
        prompt: Parameters<NonNullable<AgentSession["steerActiveTurn"]>>[0],
      ) {
        // Steer without live echo: provider only records the steered prompt in history.
        history.push({
          type: "timeline",
          provider: "codex",
          item: {
            type: "user_message",
            text: formatReplayed(prompt),
            messageId: "provider-steer-1",
          },
        });
        releaseTurnOne();
        return { status: "accepted" as const, providerMessageId: "provider-steer-1" };
      }

      override async *streamHistory() {
        for (const event of history) yield event;
      }
    }

    const session = new ImagePathsReconcileSession({ provider: "codex", cwd: workdir });
    const client = new (class extends TestAgentClient {
      override async createSession(): Promise<AgentSession> {
        return session;
      }
    })();
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });

    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
        workspaceId: undefined,
      });

      const turn1 = manager.runAgent(
        agent.id,
        [
          { type: "text", text: "First prompt" },
          { type: "image", data: "MQ==", mimeType: "image/png" },
          paths1,
        ],
        { clientMessageId: "msg-1", uploadedImages: [img1] },
      );

      await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("running");

      const steer = await manager.steerAgentRun(
        agent.id,
        [
          { type: "text", text: "Steered prompt" },
          { type: "image", data: "Mg==", mimeType: "image/png" },
          paths2,
        ],
        { clientMessageId: "msg-steer", uploadedImages: [img2] },
      );
      expect(steer.status).toBe("accepted");
      await turn1;

      // Turn 2: 2-message queued batch carrying per-message images
      const batchFirst = envelopeMessage(
        [
          { type: "text", text: "Queued one" },
          { type: "image", data: "MQ==", mimeType: "image/png" },
          paths1,
        ],
        null,
        "batch-1",
      );
      const batchSecond = envelopeMessage(
        [
          { type: "text", text: "Queued two" },
          { type: "image", data: "Mw==", mimeType: "image/png" },
          paths3,
        ],
        null,
        "batch-2",
      );
      if (
        !Array.isArray(batchFirst.prompt) ||
        batchFirst.prompt[0]?.type !== "text" ||
        !Array.isArray(batchSecond.prompt) ||
        batchSecond.prompt[0]?.type !== "text"
      ) {
        throw new Error("Expected marked batch prompts");
      }
      await manager.runAgent(
        agent.id,
        [
          { type: "text", text: batchFirst.prompt[0].text },
          { type: "text", text: batchSecond.prompt[0].text },
          { type: "image", data: "MQ==", mimeType: "image/png" },
          { type: "image", data: "Mw==", mimeType: "image/png" },
        ],
        {
          clientMessageId: "batch-1",
          uploadedImages: [img1, img3],
          uploadedImagesByMessageId: new Map([
            ["batch-1", [img1]],
            ["batch-2", [img3]],
          ]),
        },
      );

      expect(await manager.reconcileProviderHistory(agent.id)).toEqual({ kind: "unchanged" });

      const userRows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
        (item) => item.type === "user_message",
      );
      expect(
        userRows.map((item) => ({
          text: item.text,
          images: item.images?.map((image) => image.id),
        })),
      ).toEqual([
        { text: "First prompt", images: ["u1"] },
        { text: "Steered prompt", images: ["u2"] },
        { text: "Queued one", images: ["u1"] },
        { text: "Queued two", images: ["u3"] },
      ]);
      for (const row of userRows) {
        expect(row.text).not.toContain("<paseo-image-paths>");
      }

      // Cold import from the same provider history keeps clean user bubbles
      const importedSession = new (class extends TestAgentSession {
        readonly initialTimeline = history.flatMap((event) =>
          event.type === "timeline" ? [{ item: event.item }] : [],
        );
      })({ provider: "codex", cwd: workdir });
      const importClient = new (class extends TestAgentClient {
        override async createSession(): Promise<AgentSession> {
          return importedSession;
        }
      })();
      const importManager = new AgentManager({
        clients: { codex: importClient },
        registry: new AgentStorage(join(workdir, "agents-import"), logger),
        logger,
      });
      try {
        const importedAgent = await importManager.createAgent(
          { provider: "codex", cwd: workdir },
          undefined,
          { workspaceId: undefined },
        );
        const importedUsers = (await readAllAgentTimelineItems(importManager, importedAgent.id))
          .filter((item) => item.type === "user_message")
          .map((item) => item.text);
        expect(importedUsers).toEqual([
          "First prompt",
          "Steered prompt",
          "Queued one",
          "Queued two",
        ]);
      } finally {
        await Promise.all(
          importManager.listAgents().map((item) => importManager.closeAgent(item.id)),
        );
      }
    } finally {
      await Promise.all(manager.listAgents().map((item) => manager.closeAgent(item.id)));
      rmSync(workdir, { recursive: true, force: true });
    }
  },
);

test("streamAgent broadcasts canonical user_message before turn_started and isolates per-row images", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-agent-order-"));
  const testLogger = createTestLogger();
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), testLogger);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger: testLogger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  const observed: string[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") {
        observed.push(
          event.event.type === "timeline"
            ? `timeline:${event.event.item.type}:${event.event.item.type === "user_message" ? (event.event.item.clientMessageId ?? "") : ""}`
            : event.event.type,
        );
      }
    },
    { agentId: agent.id, replayState: false },
  );

  try {
    const batchedPrompt = [
      formatAgentMessage({ id: "msg-1", source: null, text: "With image" }),
      formatAgentMessage({ id: "msg-2", source: null, text: "Text only" }),
    ].join("\n\n");
    const img = {
      id: "img-1",
      fileName: "shot.png",
      mimeType: "image/png",
      size: 42,
      path: "/tmp/shot.png",
    };

    const stream = manager.streamAgent(agent.id, batchedPrompt, {
      clientMessageId: "msg-1",
      uploadedImages: [img],
      uploadedImagesByMessageId: new Map([
        ["msg-1", [img]],
        ["msg-2", []],
      ]),
    });
    const firstYielded = await stream.next();
    expect(firstYielded.value?.type).toBe("turn_started");

    const firstUserIdx = observed.indexOf("timeline:user_message:msg-1");
    const secondUserIdx = observed.indexOf("timeline:user_message:msg-2");
    const turnStartedIdx = observed.indexOf("turn_started");
    expect(firstUserIdx).toBeGreaterThanOrEqual(0);
    expect(secondUserIdx).toBeGreaterThan(firstUserIdx);
    expect(turnStartedIdx).toBeGreaterThan(secondUserIdx);

    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: firstYielded.value?.type === "turn_started" ? firstYielded.value.turnId : undefined,
    });
    for await (const _ of stream) {
      // drain
    }

    const userRows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item): item is Extract<typeof item, { type: "user_message" }> =>
        item.type === "user_message",
    );
    expect(userRows).toHaveLength(2);
    expect(userRows.find((r) => r.clientMessageId === "msg-1")?.images).toMatchObject([
      { id: "img-1" },
    ]);
    expect(userRows.find((r) => r.clientMessageId === "msg-2")?.images ?? []).toEqual([]);

    // Rejected multi-row batches must also isolate uploaded images per queued message ID (#12499).
    session.startTurn = async () => {
      throw new Error("provider refused batch");
    };
    const rejectedPrompt = [
      formatAgentMessage({ id: "rej-1", source: null, text: "Rejected with image" }),
      formatAgentMessage({ id: "rej-2", source: null, text: "Rejected text only" }),
    ].join("\n\n");
    const rejectedStream = manager.streamAgent(agent.id, rejectedPrompt, {
      clientMessageId: "rej-1",
      uploadedImages: [img],
      uploadedImagesByMessageId: new Map([
        ["rej-1", [img]],
        ["rej-2", []],
      ]),
    });
    await expect(rejectedStream.next()).rejects.toThrow("provider refused batch");
    const allUserRows = (await readAllAgentTimelineItems(manager, agent.id)).filter(
      (item): item is Extract<typeof item, { type: "user_message" }> =>
        item.type === "user_message",
    );
    expect(allUserRows.find((r) => r.clientMessageId === "rej-1")?.images).toMatchObject([
      { id: "img-1" },
    ]);
    expect(allUserRows.find((r) => r.clientMessageId === "rej-2")?.images ?? []).toEqual([]);
  } finally {
    unsubscribe();
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("finalizeForegroundTurn claims the next turn via pendingTurnClaim with truthful raw lifecycle, nextTurnPending stream continuity, and releasePendingTurnClaim cleanup", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-agent-queued-claim-"));
  const testLogger = createTestLogger();
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), testLogger);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger: testLogger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  let readyFollowUp = true;
  let notifiedCount = 0;
  const order: string[] = [];
  manager.setQueuedFollowUpHook({
    hasReadyFollowUp: () => readyFollowUp,
    onForegroundTurnFinalized: () => {
      notifiedCount += 1;
      order.push("follow_up_notified");
    },
  });

  const lifecycles: string[] = [];
  const completedEvents: Array<{ nextTurnPending?: boolean }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        lifecycles.push(event.agent.lifecycle);
      } else if (event.type === "agent_stream" && event.event.type === "turn_completed") {
        order.push("turn_completed_dispatched");
        completedEvents.push({ nextTurnPending: event.event.nextTurnPending });
      }
    },
    { agentId: agent.id, replayState: false },
  );

  try {
    const stream = manager.streamAgent(agent.id, "Turn 1", { clientMessageId: "t1" });
    const started = await stream.next();
    expect(started.value?.type).toBe("turn_started");

    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: started.value?.type === "turn_started" ? started.value.turnId : undefined,
    });
    for await (const _ of stream) {
      // drain
    }

    expect(notifiedCount).toBe(1);
    expect(order).toEqual(["turn_completed_dispatched", "follow_up_notified"]);
    expect(completedEvents).toEqual([{ nextTurnPending: true }]);
    expect(lifecycles).not.toContain("idle");
    // Raw lifecycle is truthful ("idle", not in-flight) while wire snapshot projects continuity.
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.hasInFlightRun(agent.id)).toBe(false);
    expect(manager.hasPendingTurnWork(agent.id)).toBe(false);
    const snapshotPayload = toAgentPayload(manager.getAgent(agent.id)!);
    expect(snapshotPayload.status).toBe("running");
    expect(snapshotPayload.activeTurn).toBeNull();
    expect(snapshotPayload.nextTurnPending).toBe(true);

    readyFollowUp = false;
    manager.releasePendingTurnClaim(agent.id);
    expect(lifecycles.at(-1)).toBe("idle");
    const settledPayload = toAgentPayload(manager.getAgent(agent.id)!);
    expect(settledPayload.status).toBe("idle");
    expect(settledPayload.nextTurnPending).toBeUndefined();
  } finally {
    unsubscribe();
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("cancelAgentRun during a queued follow-up turn claim stops cleanly without inventing an autonomous run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-agent-queued-stop-"));
  const testLogger = createTestLogger();
  let interruptCalls = 0;
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  session.interrupt = async () => {
    interruptCalls += 1;
  };
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), testLogger);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger: testLogger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  let readyFollowUp = true;
  let stoppedAgentId: string | null = null;
  manager.onStop((id) => {
    stoppedAgentId = id;
    readyFollowUp = false;
  });
  manager.setQueuedFollowUpHook({
    hasReadyFollowUp: () => readyFollowUp,
    onForegroundTurnFinalized: () => {},
  });

  try {
    const stream = manager.streamAgent(agent.id, "Turn 1", { clientMessageId: "t1" });
    const started = await stream.next();
    expect(started.value?.type).toBe("turn_started");

    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: started.value?.type === "turn_started" ? started.value.turnId : undefined,
    });
    for await (const _ of stream) {
      // drain
    }

    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBe(true);

    const cancelResult = await manager.cancelAgentRun(agent.id);
    expect(cancelResult).toEqual({ status: "settled" });
    expect(stoppedAgentId).toBe(agent.id);
    expect(interruptCalls).toBe(0);
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBeUndefined();
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("wired AgentManager + AgentMessageDelivery keeps user_message before queue removal under slow startTurn and releases claims on withdrawPending, clearRecipient, and collecting quiet window", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-agent-delivery-wired-"));
  const testLogger = createTestLogger();
  let startGate: (() => void) | null = null;
  let startCount = 0;
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  const baseStartTurn = session.startTurn.bind(session);
  session.startTurn = async (prompt, options) => {
    startCount += 1;
    if (startCount === 2) {
      await new Promise<void>((resolve) => {
        startGate = resolve;
      });
    }
    return baseStartTurn(prompt, options);
  };
  const client = new (class extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const storage = new AgentStorage(join(workdir, "agents"), testLogger);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger: testLogger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  const timelineOrder: string[] = [];
  const baseStore = createMemoryAgentMessageQueueStore();
  let holdMarkDispatching: (() => void) | null = null;
  let markDispatchingEntered: (() => void) | null = null;
  const store = {
    ...baseStore,
    markDispatching: async (recipientId: string, ids: readonly string[], at: string) => {
      if (markDispatchingEntered) {
        const notify = markDispatchingEntered;
        markDispatchingEntered = null;
        notify();
      }
      if (holdMarkDispatching) {
        await new Promise<void>((resolve) => {
          holdMarkDispatching = resolve;
        });
      }
      return baseStore.markDispatching(recipientId, ids, at);
    },
    remove: async (recipientId: string, ids: readonly string[]) => {
      timelineOrder.push(`queue_remove:${ids.join(",")}`);
      return baseStore.remove(recipientId, ids);
    },
  };
  const timers: Array<{ delayMs: number; callback: () => void; canceled: boolean }> = [];
  const delivery = createAgentMessageDelivery({
    store,
    schedule: (delayMs, callback) => {
      const entry = { delayMs, callback, canceled: false };
      timers.push(entry);
      return () => {
        entry.canceled = true;
      };
    },
    isRunning: (agentId) => manager.hasInFlightRun(agentId),
    canSteer: (agentId) => manager.canSteer(agentId),
    hasPendingPermission: (agentId) => manager.hasPendingPermissions(agentId),
    subscribe: (notify) =>
      manager.subscribe(
        (event) => {
          if (event.type === "agent_state") notify(event.agent.id);
        },
        { replayState: false },
      ),
    onStop: (notify) => manager.onStop(notify),
    onFollowUpCleared: (agentId) => manager.releasePendingTurnClaim(agentId),
    dispatch: async (batch) => {
      const dispatched = await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId: batch.recipientId,
        prompt: batch.prompt,
        activeTurnBehavior: batch.activeTurnBehavior,
        idleOnly: batch.idleOnly,
        admit: batch.admit,
        clearPendingPermissions: batch.clearPendingPermissions,
        unarchive: batch.unarchive,
        replaceRunning: batch.replaceRunning,
        sessionMode: batch.sessionMode,
        runOptions: { clientMessageId: batch.messageIds[0] },
        logger: testLogger,
      });
      return dispatched;
    },
    onError: (err) => {
      throw err;
    },
  });
  manager.setQueuedFollowUpHook({
    hasReadyFollowUp: (agentId) => delivery.hasReadyFollowUp(agentId),
    onForegroundTurnFinalized: (agentId) => delivery.notifyTurnEnded(agentId),
  });

  const completedNextPending: Array<boolean | undefined> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_stream") {
        if (event.event.type === "timeline" && event.event.item.type === "user_message") {
          timelineOrder.push(`user_message:${event.event.item.clientMessageId ?? ""}`);
        } else if (event.event.type === "turn_completed") {
          completedNextPending.push(event.event.nextTurnPending);
        }
      }
    },
    { agentId: agent.id, replayState: false },
  );

  try {
    // 1. Slow startTurn: Turn 1 ends -> nextTurnPending holds continuity, and Turn 2's
    // user_message strictly precedes queue_remove.
    const turn1 = manager.streamAgent(agent.id, "Turn 1", { clientMessageId: "t1" });
    const started1 = await turn1.next();
    expect(started1.value?.type).toBe("turn_started");

    const queued2 = await delivery.enqueue({
      recipientId: agent.id,
      messageId: "q2",
      text: "Queued Turn 2",
      activeTurnBehavior: "queue",
    });

    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: started1.value?.type === "turn_started" ? started1.value.turnId : undefined,
    });
    for await (const _ of turn1) {
      // drain Turn 1
    }

    expect(completedNextPending.at(-1)).toBe(true);
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBe(true);

    await vi.waitFor(() => expect(startGate).not.toBeNull());
    // While Turn 2's slow startTurn is blocked, queue_remove has NOT fired yet.
    expect(timelineOrder.filter((entry) => entry.startsWith("queue_remove:"))).toEqual([]);

    startGate!();
    await expect(queued2.dispatched).resolves.toBe("turn_started");
    expect(timelineOrder.indexOf("user_message:q2")).toBeGreaterThanOrEqual(0);
    expect(timelineOrder.indexOf("queue_remove:q2")).toBeGreaterThan(
      timelineOrder.indexOf("user_message:q2"),
    );

    // Finish Turn 2 cleanly with a collecting agent notification queued: it must NOT claim
    // nextTurnPending or wake before the 2s quiet window.
    await delivery.enqueue({
      recipientId: agent.id,
      messageId: "notif-collect",
      source: { kind: "agent-notification", agentId: "worker-1", event: "finished" },
      text: "Worker finished",
      activeTurnBehavior: "queue",
    });
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: manager.getAgent(agent.id)?.activeTurnId ?? undefined,
    });
    await vi.waitFor(() => expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle"));
    expect(completedNextPending.at(-1)).toBeUndefined();
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBeUndefined();
    expect((await delivery.list(agent.id)).items.map((item) => item.id)).toEqual(["notif-collect"]);

    // 2. withdrawPending releases an active queued_follow_up claim deterministically.
    await delivery.clearRecipient(agent.id, "archived");
    const turn3 = manager.streamAgent(agent.id, "Turn 3", { clientMessageId: "t3" });
    const started3 = await turn3.next();
    await delivery.enqueue({
      recipientId: agent.id,
      messageId: "peer-1",
      source: { kind: "agent-message", agentId: "peer-agent" },
      text: "From peer",
      activeTurnBehavior: "queue",
    });
    // Advance the quiet window so peer-1 is in waiting phase when Turn 3 finishes.
    for (const timer of timers.splice(0)) {
      if (!timer.canceled) timer.callback();
    }
    expect(delivery.hasReadyFollowUp(agent.id)).toBe(true);

    // Pause store.markDispatching so Turn 3 finalizes with an active queued_follow_up claim
    // while peer-1 is still queued in memory.
    let markEntered = false;
    markDispatchingEntered = () => {
      markEntered = true;
    };
    holdMarkDispatching = () => undefined;
    session.pushEvent({
      type: "turn_completed",
      provider: "codex",
      turnId: started3.value?.type === "turn_started" ? started3.value.turnId : undefined,
    });
    for await (const _ of turn3) {
      // drain Turn 3
    }
    await vi.waitFor(() => expect(markEntered).toBe(true));
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBe(true);

    // Withdrawing the waiting peer message while queued_follow_up is claimed releases the claim.
    const removedCount = delivery.withdrawPending(
      agent.id,
      (source) => source.kind === "agent-message" && source.agentId === "peer-agent",
    );
    expect(removedCount).toBe(1);
    expect(toAgentPayload(manager.getAgent(agent.id)!).nextTurnPending).toBeUndefined();
    const releaseMark = holdMarkDispatching;
    holdMarkDispatching = null;
    releaseMark?.();
  } finally {
    unsubscribe();
    await delivery.close();
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider availability caches positive and negative probes, deduplicates in flight, and respects forceRefresh and invalidation", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(1_000_000);
    let claudeAvailable = true;
    let codexAvailable = false;
    let resolveClaudeProbe: ((available: boolean) => void) | null = null;
    const isAvailableCalls = { claude: 0, codex: 0 };

    const claudeClient: AgentClient = {
      provider: "claude",
      capabilities: TEST_CAPABILITIES,
      async isAvailable() {
        isAvailableCalls.claude += 1;
        if (resolveClaudeProbe) {
          return new Promise<boolean>((resolve) => {
            resolveClaudeProbe = resolve;
          });
        }
        return claudeAvailable;
      },
      async createSession() {
        throw new Error("not implemented");
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listCommands() {
        return [{ name: "compact", description: "Compact" }];
      },
      async listControls() {
        return { controls: [] };
      },
    };

    const codexClient: AgentClient = {
      provider: "codex",
      capabilities: TEST_CAPABILITIES,
      async isAvailable() {
        isAvailableCalls.codex += 1;
        return codexAvailable;
      },
      async createSession() {
        throw new Error("not implemented");
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
    };

    const manager = new AgentManager({
      clients: {
        claude: claudeClient,
        codex: codexClient,
      },
      logger,
    });

    // Sequential listProviderAvailability, listDraftCommands, and listDraftControls reuse cached probes.
    await expect(manager.listProviderAvailability()).resolves.toEqual([
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: false, error: null },
    ]);
    await expect(manager.listProviderAvailability()).resolves.toEqual([
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: false, error: null },
    ]);
    await expect(
      manager.listDraftCommands({ provider: "claude", cwd: tmpdir(), model: "sonnet" }),
    ).resolves.toEqual([{ name: "compact", description: "Compact" }]);
    await expect(
      manager.listDraftControls({ provider: "claude", cwd: tmpdir(), model: "sonnet" }),
    ).resolves.toEqual({ controls: [] });
    expect(isAvailableCalls).toEqual({ claude: 1, codex: 1 });

    // Negative cache stays active across repeated probes until TTL expires or forceRefresh bypasses it.
    codexAvailable = true;
    await expect(manager.getProviderAvailability("codex")).resolves.toEqual({
      provider: "codex",
      available: false,
      error: null,
    });
    expect(isAvailableCalls.codex).toBe(1);

    await expect(manager.listProviderAvailability({ forceRefresh: true })).resolves.toEqual([
      { provider: "claude", available: true, error: null },
      { provider: "codex", available: true, error: null },
    ]);
    expect(isAvailableCalls).toEqual({ claude: 2, codex: 2 });

    // registerClient / replaceClients immediately invalidates the cached provider.
    claudeAvailable = false;
    manager.registerClient("claude", claudeClient);
    await expect(manager.getProviderAvailability("claude")).resolves.toEqual({
      provider: "claude",
      available: false,
      error: null,
    });
    expect(isAvailableCalls.claude).toBe(3);

    // Concurrent calls coalesce onto one single-flight probe.
    claudeAvailable = true;
    resolveClaudeProbe = () => {};
    let finishConcurrent!: (available: boolean) => void;
    const overriddenClient: AgentClient = {
      ...claudeClient,
      async isAvailable() {
        isAvailableCalls.claude += 1;
        return new Promise<boolean>((resolve) => {
          finishConcurrent = resolve;
        });
      },
    };
    manager.registerClient("claude", overriddenClient);
    const p1 = manager.getProviderAvailability("claude");
    const p2 = manager.getProviderAvailability("claude");
    expect(isAvailableCalls.claude).toBe(4);
    finishConcurrent(true);
    await expect(Promise.all([p1, p2])).resolves.toEqual([
      { provider: "claude", available: true, error: null },
      { provider: "claude", available: true, error: null },
    ]);

    // After TTL expiration, availability refreshes on next call.
    vi.advanceTimersByTime(61_000);
    manager.registerClient("claude", claudeClient);
    resolveClaudeProbe = null;
    await expect(manager.getProviderAvailability("claude")).resolves.toEqual({
      provider: "claude",
      available: true,
      error: null,
    });
    vi.advanceTimersByTime(61_000);
    claudeAvailable = false;
    await expect(manager.getProviderAvailability("claude")).resolves.toEqual({
      provider: "claude",
      available: false,
      error: null,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("direct streamAgent publishes canonical user_message before turn_started and before any turn output", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "paseo-direct-send-order-"));
  const testLogger = createTestLogger();
  const observed: Array<{ label: string; turnId?: string }> = [];
  const session = new TestAgentSession({ provider: "codex", cwd: workdir });
  let turnSeq = 0;
  session.startTurn = async () => {
    turnSeq += 1;
    const turnId = `direct-turn-${turnSeq}`;
    session.pushEvent({ type: "turn_started", provider: "codex", turnId });
    session.pushEvent({
      type: "timeline",
      provider: "codex",
      turnId,
      item: { type: "assistant_message", text: `Immediate output ${turnSeq}` },
    });
    return { turnId };
  };
  const client = new (class extends TestAgentClient {
    override readonly provider = "codex" as const;
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  })();
  const manager = new AgentManager({
    clients: { codex: client },
    logger: testLogger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream" || event.agentId !== agent.id) return;
      if (event.event.type === "turn_started") {
        observed.push({ label: "turn_started", turnId: event.event.turnId });
      } else if (event.event.type === "timeline" && event.event.item.type === "user_message") {
        observed.push({
          label: `user_message:${event.event.item.clientMessageId}`,
          turnId: event.event.turnId,
        });
      } else if (event.event.type === "timeline" && event.event.item.type === "assistant_message") {
        observed.push({
          label: `assistant_message:${event.event.item.text}`,
          turnId: event.event.turnId,
        });
      }
    },
    { agentId: agent.id, replayState: false },
  );

  try {
    const stream = manager.streamAgent(agent.id, "Direct follow-up", {
      clientMessageId: "direct-msg-1",
    });
    const firstYielded = await stream.next();
    expect(firstYielded.value?.type).toBe("turn_started");
    const turnId =
      firstYielded.value?.type === "turn_started" ? firstYielded.value.turnId : undefined;
    expect(turnId).toBe("direct-turn-1");

    await expect
      .poll(() => observed.some((entry) => entry.label === "assistant_message:Immediate output 1"))
      .toBe(true);
    await expect
      .poll(() => observed.some((entry) => entry.label === "user_message:direct-msg-1"))
      .toBe(true);

    const userIdx = observed.findIndex((entry) => entry.label === "user_message:direct-msg-1");
    const startIdx = observed.findIndex((entry) => entry.label === "turn_started");
    const outputIdx = observed.findIndex(
      (entry) => entry.label === "assistant_message:Immediate output 1",
    );
    expect(userIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(userIdx);
    expect(outputIdx).toBeGreaterThan(startIdx);
    expect(observed[userIdx]?.turnId).toBe(turnId);
    expect(observed[startIdx]?.turnId).toBe(turnId);

    session.pushEvent({ type: "turn_completed", provider: "codex", turnId });
    for await (const _ of stream) {
      // drain
    }
  } finally {
    unsubscribe();
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("activity reads wait for a running child being persisted", async () => {
  const writing = deferred<void>();
  class WritingBackend extends DeferredTimelineBackend {
    override setChild(...args: Parameters<DeferredTimelineBackend["setChild"]>) {
      writing.resolve();
      return super.setChild(...args);
    }
  }
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    timeline: new AgentTimeline(new WritingBackend()),
  });
  const parent = await manager.createAgent({ provider: "codex", cwd: process.cwd() }, undefined, {
    workspaceId: undefined,
  });
  try {
    client.sessions[0]!.pushEvent({
      type: "provider_subagent",
      provider: "codex",
      event: { type: "upsert", id: "child", title: "Child", status: "running" },
    });
    await writing.promise;
    expect(await manager.listProviderSubagentActivity()).toMatchObject([
      { id: "child", parentAgentId: parent.id },
    ]);
  } finally {
    await manager.closeAgent(parent.id);
  }
});

test("activity reads drop a closed parent while a later batch is pending", async () => {
  const reading = deferred<void>();
  const resume = deferred<void>();
  class ReadingBackend extends DeferredTimelineBackend {
    override async child(scope: Parameters<DeferredTimelineBackend["child"]>[0]) {
      if (scope.subagentId === "child-128" && paused) {
        reading.resolve();
        await resume.promise;
      }
      return super.child(scope);
    }
  }
  let paused = false;
  const client = new SessionRecordingAgentClient();
  const manager = new AgentManager({
    clients: { codex: client },
    logger,
    timeline: new AgentTimeline(new ReadingBackend()),
  });
  try {
    const parents: string[] = [];
    for (let i = 0; i < 129; i++) {
      const parent = await manager.createAgent(
        { provider: "codex", cwd: process.cwd() },
        undefined,
        { workspaceId: undefined },
      );
      parents.push(parent.id);
      client.sessions[i]!.pushEvent({
        type: "provider_subagent",
        provider: "codex",
        event: { type: "upsert", id: "child-" + i, title: "Child", status: "running" },
      });
    }
    await manager.flush();
    paused = true;
    const activity = manager.listProviderSubagentActivity();
    await reading.promise;
    await manager.closeAgent(parents[0]!);
    resume.resolve();
    expect((await activity).map((child) => child.parentAgentId)).toEqual(parents.slice(1));
  } finally {
    resume.resolve();
    await Promise.all(manager.listAgents().map((agent) => manager.closeAgent(agent.id)));
  }
});

describe("persisted session truth (capabilities, modes, commands)", () => {
  interface EmittableSession {
    id: string;
    emit: (event: AgentStreamEvent) => void;
  }

  function createTruthClient(
    provider: AgentProvider,
    options: {
      capabilities?: AgentCapabilityFlags;
      modes?: AgentMode[] | ((context: { resumePurpose?: string }) => Promise<AgentMode[]>);
      commands?:
        | AgentSlashCommand[]
        | "unsupported"
        | ((context: { resumePurpose?: string }) => Promise<AgentSlashCommand[]>);
      listCommandsCalls?: { count: number };
      sessionId?: string;
      onClose?: () => Promise<void>;
    } = {},
  ): { client: AgentClient; sessions: EmittableSession[] } {
    const sessions: EmittableSession[] = [];
    const { listCommandsCalls } = options;
    const client = createTestAgentClient(provider, {
      capabilities: options.capabilities ?? makeCaps(),
      availableModes: options.modes,
      commands: options.commands,
      onListCommands: listCommandsCalls
        ? () => {
            listCommandsCalls.count += 1;
          }
        : undefined,
      sessionId: options.sessionId,
      closeSession: options.onClose,
      onSession: (session) => {
        sessions.push(session);
      },
    });
    return { client, sessions };
  }

  function createSessionTruthFixture(
    prefix: string,
    clients: Partial<Record<AgentProvider, AgentClient>>,
    options: { timeline?: AgentTimeline; workdir?: string; storage?: AgentStorage } = {},
  ) {
    const workdir = options.workdir ?? mkdtempSync(join(tmpdir(), prefix));
    if (!options.workdir) {
      onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    }
    const storage = options.storage ?? new AgentStorage(join(workdir, "agents"), logger);
    const manager = new AgentManager({
      clients,
      registry: storage,
      timeline: options.timeline,
      logger,
    });
    return { workdir, storage, manager };
  }

  test("persists lastCapabilities, lastAvailableModes, and post-turn lastCommands once per interactive session (and null when unsupported)", async () => {
    const listCommandsCalls = { count: 0 };
    const dynamicModes: AgentMode[] = [{ id: "architect", label: "Architect" }];
    const commands: AgentSlashCommand[] = [
      { name: "compact", description: "Compact", argumentHint: "", kind: "command" },
    ];
    const caps = makeCaps({ supportsRewindConversation: true, supportsRewindBoth: true });
    const claude = createTruthClient("claude", {
      capabilities: caps,
      modes: dynamicModes,
      commands,
      listCommandsCalls,
    });
    const codex = createTruthClient("codex", {
      modes: [],
      commands: "unsupported",
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-persist-", {
      claude: claude.client,
      codex: codex.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const afterCreate = await storage.get(created.id);
    expect(afterCreate?.lastCapabilities).toEqual(caps);
    expect(afterCreate?.lastAvailableModes).toEqual(dynamicModes);
    expect(afterCreate?.lastCommands).toBeUndefined();

    const activeSession = claude.sessions[0]!;
    // Turn 1 populates commands once asynchronously.
    activeSession.emit({ type: "turn_started", provider: "claude", turnId: "t1" });
    activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "t1" });
    await vi.waitFor(async () => {
      expect((await storage.get(created.id))?.lastCommands).toEqual(commands);
    });
    expect(listCommandsCalls.count).toBe(1);

    // Turn 2 does NOT call listCommands again.
    activeSession.emit({ type: "turn_started", provider: "claude", turnId: "t2" });
    activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "t2" });
    await manager.flush();
    expect(listCommandsCalls.count).toBe(1);

    // Unsupported provider records null after turn_completed.
    const unsupported = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const codexSession = codex.sessions[0]!;
    codexSession.emit({ type: "turn_started", provider: "codex", turnId: "codex-t1" });
    codexSession.emit({ type: "turn_completed", provider: "codex", turnId: "codex-t1" });
    await vi.waitFor(async () => {
      const record = await storage.get(unsupported.id);
      expect(record?.lastAvailableModes).toEqual([]);
      expect(record?.lastCommands).toBeNull();
    });

    await manager.closeAgent(created.id);
    await manager.closeAgent(unsupported.id);
  });

  test("never clobbers stored session truth during initial register persist, transient getAvailableModes error, or history-only resume", async () => {
    const savedCaps = makeCaps({ supportsRewindConversation: true, supportsRewindBoth: true });
    const savedModes: AgentMode[] = [{ id: "saved-mode", label: "Saved Mode" }];
    const savedCommands: AgentSlashCommand[] = [
      { name: "saved", description: "Saved command", argumentHint: "" },
    ];
    let historyListCalls = 0;
    const historyClaude = createTruthClient("claude", {
      capabilities: makeCaps({ supportsRewindConversation: false }),
      modes: [{ id: "wrong-history-mode", label: "Wrong" }],
      commands: async () => {
        historyListCalls += 1;
        return [{ name: "wrong", description: "Wrong", argumentHint: "" }];
      },
    });
    const {
      workdir,
      storage,
      manager: historyManager,
    } = createSessionTruthFixture("agent-truth-no-clobber-", { claude: historyClaude.client });
    const historyCwd = join(workdir, "deleted-history-dir");
    const agentId = randomUUID();
    await storage.upsert({
      id: agentId,
      provider: "claude",
      cwd: historyCwd,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      labels: {},
      metadata: {},
      lastStatus: "closed",
      persistence: { provider: "claude", sessionId: "session-saved" },
      lastCapabilities: savedCaps,
      lastAvailableModes: savedModes,
      lastCommands: savedCommands,
    });

    // History-only resume + close must not overwrite any stored last* field or query commands.
    await historyManager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "session-saved" },
      { cwd: historyCwd },
      agentId,
      undefined,
      { purpose: "history" },
    );
    await expect(historyManager.queryLiveAgentCommands(agentId)).resolves.toEqual({
      kind: "unavailable",
    });
    await historyManager.closeAgent(agentId);
    expect(historyListCalls).toBe(0);
    const afterHistory = await storage.get(agentId);
    expect(afterHistory?.lastCapabilities).toEqual(savedCaps);
    expect(afterHistory?.lastAvailableModes).toEqual(savedModes);
    expect(afterHistory?.lastCommands).toEqual(savedCommands);

    // Interactive resume where getAvailableModes() fails transiently must preserve stored lastAvailableModes.
    let modesDuringInitialPersist: AgentMode[] | undefined;
    const interactiveClaude = createTruthClient("claude", {
      capabilities: savedCaps,
      modes: async () => {
        // registerSession persists the initial snapshot before calling getAvailableModes().
        modesDuringInitialPersist = (await storage.get(agentId))?.lastAvailableModes;
        throw new Error("transient modes error");
      },
      commands: savedCommands,
    });
    const { manager: interactiveManager } = createSessionTruthFixture(
      "agent-truth-no-clobber-",
      {
        claude: interactiveClaude.client,
      },
      { workdir, storage },
    );
    await interactiveManager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "session-saved" },
      { cwd: workdir },
      agentId,
    );
    await interactiveManager.closeAgent(agentId);
    expect(modesDuringInitialPersist).toEqual(savedModes);
    const afterTransient = await storage.get(agentId);
    expect(afterTransient?.lastCapabilities).toEqual(savedCaps);
    expect(afterTransient?.lastAvailableModes).toEqual(savedModes);
    expect(afterTransient?.lastCommands).toEqual(savedCommands);
  });

  test("guards async post-turn listCommands against concurrent closeAgent", async () => {
    const listCommandsCalls = { count: 0 };
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      listCommandsCalls,
      commands: [{ name: "late", description: "Late", argumentHint: "" }],
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-close-guard-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const activeSession = claude.sessions[0]!;
    // Start closeAgent BEFORE emitting turn_completed: close drains events while inFlightAgentCloses is set.
    const closePromise = manager.closeAgent(created.id);
    activeSession.emit({ type: "turn_started", provider: "claude", turnId: "t-close" });
    activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "t-close" });
    await closePromise;

    expect(listCommandsCalls.count).toBe(0);
    expect((await storage.get(created.id))?.lastCommands).toBeUndefined();
  });

  test("discards in-flight post-turn listCommands result arriving after close or reload replacement", async () => {
    const entered = deferred<void>();
    const gate = deferred<AgentSlashCommand[]>();
    let firstCall = true;
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      commands: () => {
        if (firstCall) {
          firstCall = false;
          entered.resolve();
          return gate.promise;
        }
        return Promise.resolve([{ name: "fresh", description: "Fresh", argumentHint: "" }]);
      },
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-late-result-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      const firstSession = claude.sessions[0]!;
      firstSession.emit({ type: "turn_started", provider: "claude", turnId: "t-late" });
      firstSession.emit({ type: "turn_completed", provider: "claude", turnId: "t-late" });
      await entered.promise;

      // Join the exact in-flight lookup before closing so we deterministically wait for it after release.
      const joinedLookup = manager.queryLiveAgentCommands(created.id);
      await manager.closeAgent(created.id);
      gate.resolve([{ name: "stale", description: "Stale", argumentHint: "" }]);
      expect(await joinedLookup).toEqual({ kind: "unavailable" });
      await manager.flush();
      expect((await storage.get(created.id))?.lastCommands).toBeUndefined();

      // Also cover session replacement via reload while listCommands() is in flight.
      const reloadEntered = deferred<void>();
      const reloadGate = deferred<AgentSlashCommand[]>();
      const reloadClaude = createTruthClient("claude", {
        modes: [{ id: "default", label: "Default" }],
        commands: () => {
          reloadEntered.resolve();
          return reloadGate.promise;
        },
      });
      const reloadFixture = createSessionTruthFixture("agent-truth-late-reload-", {
        claude: reloadClaude.client,
      });
      const reloadedAgent = await reloadFixture.manager.createAgent(
        { provider: "claude", cwd: reloadFixture.workdir },
        undefined,
        { workspaceId: undefined },
      );
      try {
        const joinedReloadLookup = reloadFixture.manager.queryLiveAgentCommands(reloadedAgent.id);
        await reloadEntered.promise;
        await reloadFixture.manager.reloadAgentSession(reloadedAgent.id);
        reloadGate.resolve([{ name: "replaced-stale", description: "Stale", argumentHint: "" }]);
        expect(await joinedReloadLookup).toEqual({ kind: "unavailable" });
        await reloadFixture.manager.flush();
        expect((await reloadFixture.storage.get(reloadedAgent.id))?.lastCommands).toBeUndefined();
      } finally {
        await reloadFixture.manager.closeAgent(reloadedAgent.id).catch(() => undefined);
      }
    } finally {
      await manager.closeAgent(created.id).catch(() => undefined);
    }
  });

  test("clears lastCapabilities, lastAvailableModes, and lastCommands on active provider switch and crash recovery", async () => {
    const timeline = new AgentTimeline();
    const claudeCaps = makeCaps({ supportsRewindConversation: true, supportsRewindBoth: true });
    const claudeModes: AgentMode[] = [{ id: "claude-mode", label: "Claude Mode" }];
    const claudeCommands: AgentSlashCommand[] = [
      { name: "claude-cmd", description: "Claude", argumentHint: "" },
    ];
    const claude = createTruthClient("claude", {
      capabilities: claudeCaps,
      modes: claudeModes,
      commands: claudeCommands,
      sessionId: "claude-sess",
    });
    const codex = createTruthClient("codex", {
      capabilities: makeCaps({ supportsRewindConversation: false }),
      modes: async () => {
        throw new Error("modes unavailable right after switch");
      },
      commands: [{ name: "codex-cmd", description: "Codex", argumentHint: "" }],
      sessionId: "codex-sess",
    });
    const { workdir, storage, manager } = createSessionTruthFixture(
      "agent-truth-switch-",
      { claude: claude.client, codex: codex.client },
      { timeline },
    );

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      const claudeSession = claude.sessions[0]!;
      claudeSession.emit({ type: "turn_started", provider: "claude", turnId: "t1" });
      claudeSession.emit({ type: "turn_completed", provider: "claude", turnId: "t1" });
      await manager.flush();
      expect((await storage.get(created.id))?.lastCommands).toEqual(claudeCommands);

      // Active provider switch: must clear Claude's lastAvailableModes and lastCommands even when Codex's modes fail.
      await manager.switchAgentProvider(created.id, {
        toProvider: "codex",
      });
      const afterSwitch = await storage.get(created.id);
      expect(afterSwitch?.provider).toBe("codex");
      expect(afterSwitch?.lastCapabilities?.supportsRewindConversation).toBe(false);
      expect(afterSwitch?.lastAvailableModes).toBeUndefined();
      expect(afterSwitch?.lastCommands).toBeUndefined();
    } finally {
      await manager.closeAgent(created.id).catch(() => undefined);
    }

    // Crash recovery (reconcilePendingProviderSwitch): must clear all three last* fields.
    const crashAgentId = randomUUID();
    await storage.upsert({
      id: crashAgentId,
      provider: "claude",
      cwd: workdir,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      labels: {},
      metadata: {},
      lastStatus: "closed",
      persistence: { provider: "claude", sessionId: "claude-old" },
      lastCapabilities: claudeCaps,
      lastAvailableModes: claudeModes,
      lastCommands: claudeCommands,
    });
    await seedCommittedProviderSwitch({
      timeline,
      agentId: crashAgentId,
      messageId: "msg-crash-switch",
      fromProvider: "claude",
      fromSessionId: "claude-old",
      toProvider: "codex",
      toSessionId: "codex-new",
      toModeId: "auto",
    });

    await manager.reconcilePendingProviderSwitch(crashAgentId);
    const repaired = await storage.get(crashAgentId);
    expect(repaired?.provider).toBe("codex");
    expect(repaired?.lastCapabilities).toBeUndefined();
    expect(repaired?.lastAvailableModes).toBeUndefined();
    expect(repaired?.lastCommands).toBeUndefined();
  });

  test("does not auto-populate commands on turn_failed and deduplicates live query results", async () => {
    const duplicateCommands: AgentSlashCommand[] = [
      { name: "diag", description: "Diagnose", argumentHint: "" },
      { name: "diag", description: "Duplicate", argumentHint: "" },
      { name: "live", description: "Live refreshed", argumentHint: "" },
    ];
    const expectedDeduped: AgentSlashCommand[] = [duplicateCommands[0]!, duplicateCommands[2]!];
    const listCommandsCalls = { count: 0 };
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      listCommandsCalls,
      commands: duplicateCommands,
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-failed-dedupe-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      const activeSession = claude.sessions[0]!;
      activeSession.emit({ type: "turn_started", provider: "claude", turnId: "tf1" });
      activeSession.emit({
        type: "turn_failed",
        provider: "claude",
        turnId: "tf1",
        error: "boom",
      });
      await manager.flush();
      expect(listCommandsCalls.count).toBe(0);
      expect((await storage.get(created.id))?.lastCommands).toBeUndefined();

      const refreshed = await manager.queryLiveAgentCommands(created.id);
      expect(refreshed).toEqual({ kind: "commands", commands: expectedDeduped });
      expect((await storage.get(created.id))?.lastCommands).toEqual(expectedDeduped);
    } finally {
      await manager.closeAgent(created.id).catch(() => undefined);
    }
  });

  test("refreshes commands after a completed turn even when a pre-turn query returned [] or an earlier turn fetch failed", async () => {
    const readyCommands: AgentSlashCommand[] = [
      { name: "ready", description: "Ready after init", argumentHint: "" },
    ];
    let step = 0;
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      commands: async () => {
        step += 1;
        if (step === 1) return [];
        if (step === 2) throw new Error("transient listCommands error");
        return readyCommands;
      },
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-retry-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      // Pre-turn call returns [] (e.g. ACP before available_commands_update).
      expect(await manager.queryLiveAgentCommands(created.id)).toEqual({
        kind: "commands",
        commands: [],
      });
      expect((await storage.get(created.id))?.lastCommands).toEqual([]);

      // Turn 1 fails transiently -> must not lock out future post-turn refreshes.
      const activeSession = claude.sessions[0]!;
      activeSession.emit({ type: "turn_started", provider: "claude", turnId: "tr1" });
      activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "tr1" });
      await manager.flush();
      expect((await storage.get(created.id))?.lastCommands).toEqual([]);

      // Turn 2 retries and persists the full command list.
      activeSession.emit({ type: "turn_started", provider: "claude", turnId: "tr2" });
      activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "tr2" });
      await manager.flush();
      expect((await storage.get(created.id))?.lastCommands).toEqual(readyCommands);
      expect(step).toBe(3);
    } finally {
      await manager.closeAgent(created.id).catch(() => undefined);
    }
  });

  test("guards async post-turn listCommands during idle runtime cleanup", async () => {
    const listCommandsCalls = { count: 0 };
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      listCommandsCalls,
      commands: [{ name: "late", description: "Late", argumentHint: "" }],
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-idle-guard-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const activeSession = claude.sessions[0]!;
    const candidates = manager.getRuntimeCleanupCandidates();
    const candidate = candidates.find((c) => c.agentId === created.id);
    expect(candidate).toBeDefined();

    // Emit turn_completed while idle cleanup holds collectingRuntimes barrier.
    let revalidated = false;
    const closed = await candidate!.closeIfEligible(() => {
      revalidated = true;
      activeSession.emit({ type: "turn_started", provider: "claude", turnId: "t-idle" });
      activeSession.emit({ type: "turn_completed", provider: "claude", turnId: "t-idle" });
      return true;
    });
    expect(revalidated).toBe(true);
    expect(closed).toBe(true);

    expect(listCommandsCalls.count).toBe(0);
    expect((await storage.get(created.id))?.lastCommands).toBeUndefined();
  });

  test("keeps retained session eligible for queryLiveAgentCommands after a rejected reload close", async () => {
    const commands: AgentSlashCommand[] = [
      { name: "still-here", description: "Retained", argumentHint: "" },
    ];
    let failCloseOnce = true;
    const claude = createTruthClient("claude", {
      modes: [{ id: "default", label: "Default" }],
      commands,
      onClose: async () => {
        if (failCloseOnce) {
          failCloseOnce = false;
          throw new Error("reload close failed");
        }
      },
    });
    const { workdir, storage, manager } = createSessionTruthFixture("agent-truth-reload-reject-", {
      claude: claude.client,
    });

    const created = await manager.createAgent({ provider: "claude", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    try {
      await expect(manager.reloadAgentSession(created.id)).rejects.toThrow("reload close failed");

      // Because the rejected close was removed from reloadedSessionCloses, the retained session stays queryable.
      await expect(manager.queryLiveAgentCommands(created.id)).resolves.toEqual({
        kind: "commands",
        commands,
      });
      expect((await storage.get(created.id))?.lastCommands).toEqual(commands);

      // Retry reload succeeds.
      await manager.reloadAgentSession(created.id);
    } finally {
      await manager.closeAgent(created.id).catch(() => undefined);
    }
  });
});

describe("AgentManager.applyAgentConfig", () => {
  function createConfigFixture(options?: {
    provider?: AgentProvider;
    controls?: AgentOptionControl[];
    omitApplyOptions?: boolean;
    extraProviders?: AgentProvider[];
  }) {
    const provider = options?.provider ?? "claude";
    const workdir = mkdtempSync(join(tmpdir(), "agent-apply-config-"));
    onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const resumeCalls: Array<{
      handle: AgentPersistenceHandle;
      config: AgentSessionConfig;
      resumeOptions?: AgentResumeSessionOptions;
    }> = [];
    const createdSessions: ConfigTestSession[] = [];
    const caps = makeCaps({ supportsRewindConversation: true });
    const modes: AgentMode[] = [
      { id: "default", label: "Default" },
      { id: "plan", label: "Plan" },
    ];
    const commands: AgentSlashCommand[] = [
      { name: "compact", description: "Compact", argumentHint: "", kind: "command" },
    ];

    class ConfigTestSession implements AgentSession {
      readonly provider: AgentProvider;
      readonly capabilities: AgentCapabilityFlags = caps;
      readonly id: string;
      readonly controls: AgentOptionControl[] | undefined = options?.controls;
      callLog: string[] = [];
      modeNotice: AgentProviderNotice | undefined = undefined;
      thinkingNotice: AgentProviderNotice | undefined = undefined;
      failOnMode: Error | null = null;
      closeCalls = 0;
      private currentModel: string | null;
      private currentThinkingOptionId: string | null;
      private currentMode: string | null;

      constructor(
        clientProvider: AgentProvider,
        config: AgentSessionConfig,
        private readonly sessionId: string,
      ) {
        this.provider = clientProvider;
        this.id = sessionId;
        this.currentModel = config.model ?? null;
        this.currentThinkingOptionId = config.thinkingOptionId ?? null;
        this.currentMode = config.modeId ?? null;
        if (options?.omitApplyOptions) {
          disableLiveOptions(this);
        }
      }

      async run(): Promise<AgentRunResult> {
        return { sessionId: this.sessionId, finalText: "", timeline: [] };
      }

      async startTurn(): Promise<{ turnId: string }> {
        return { turnId: `turn-${this.sessionId}` };
      }

      subscribe(): () => void {
        return () => {};
      }

      async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

      describePersistence(): AgentPersistenceHandle {
        return { provider: this.provider, sessionId: this.sessionId };
      }

      async getAvailableModes(): Promise<AgentMode[]> {
        return modes;
      }

      async getCurrentMode(): Promise<string | null> {
        return this.currentMode;
      }

      async listCommands(): Promise<AgentSlashCommand[]> {
        return commands;
      }

      async setModel(modelId: string | null): Promise<{ model: string | null } | void> {
        this.callLog.push("model");
        this.currentModel = modelId;
        return { model: modelId };
      }

      async setMode(modeId: string): Promise<AgentProviderNotice | void> {
        this.callLog.push("mode");
        if (this.failOnMode) throw this.failOnMode;
        if (!modes.some((mode) => mode.id === modeId)) {
          throw new Error(`Unsupported mode: ${modeId}`);
        }
        this.currentMode = modeId;
        return this.modeNotice;
      }

      async setThinkingOption(
        thinkingOptionId: string | null,
      ): Promise<AgentProviderNotice | void> {
        this.callLog.push("thinking");
        this.currentThinkingOptionId = thinkingOptionId;
        return this.thinkingNotice;
      }

      async applyOptions(_patch: Record<string, unknown>) {
        this.callLog.push("options");
        return undefined;
      }

      async getRuntimeInfo(): Promise<AgentRuntimeInfo> {
        return {
          provider: this.provider,
          sessionId: this.sessionId,
          model: this.currentModel,
          thinkingOptionId: this.currentThinkingOptionId,
          modeId: this.currentMode,
          extra: {
            runtimeModel: this.currentModel ? `${this.currentModel}-resolved` : undefined,
            keepMe: "yes",
          },
        };
      }

      getPendingPermissions() {
        return [];
      }

      async respondToPermission(): Promise<void> {}

      async interrupt(): Promise<void> {}

      async close(): Promise<void> {
        this.closeCalls += 1;
      }
    }

    class ConfigTestClient extends TestAgentClient {
      override readonly provider: AgentProvider;
      override readonly capabilities: AgentCapabilityFlags = caps;

      constructor(clientProvider: AgentProvider) {
        super(clientProvider);
        this.provider = clientProvider;
      }

      override async createSession(config: AgentSessionConfig): Promise<AgentSession> {
        const session = new ConfigTestSession(this.provider, config, `${this.provider}-session-1`);
        createdSessions.push(session);
        return session;
      }

      override async resumeSession(
        handle: AgentPersistenceHandle,
        config: AgentSessionConfig,
        _context?: AgentLaunchContext,
        resumeOptions?: AgentResumeSessionOptions,
      ): Promise<AgentSession> {
        resumeCalls.push({ handle, config, resumeOptions });
        const session = new ConfigTestSession(this.provider, config, handle.sessionId);
        createdSessions.push(session);
        return session;
      }
    }
    const client: AgentClient = new ConfigTestClient(provider);
    const clients: Partial<Record<AgentProvider, AgentClient>> = { [provider]: client };
    for (const extraProvider of options?.extraProviders ?? []) {
      clients[extraProvider] = new ConfigTestClient(extraProvider);
    }

    const database = openTestTimelineDatabase();
    onTestFinished(() => database.close());
    const timeline = createStoredAgentTimeline(database);
    const emittedLifecycleHooks: string[] = [];
    const pluginLifecycle: PluginLifecycle = {
      wait: async () => undefined,
      before: async (_name, payload) => payload,
      emit: (name) => {
        emittedLifecycleHooks.push(name);
      },
    };
    const manager = new AgentManager({
      clients,
      registry: storage,
      timeline,
      pluginLifecycle,
      logger,
    });
    // Registered after rmSync above so Vitest LIFO teardown closes and flushes before deleting workdir.
    onTestFinished(async () => {
      const errors: unknown[] = [];
      for (const agent of manager.listAgents()) {
        try {
          await manager.closeAgent(agent.id);
        } catch (error) {
          errors.push(error);
        }
      }
      for (const flush of [() => manager.flush(), () => storage.flush()]) {
        try {
          await flush();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, "Config fixture cleanup failed");
    });
    const events: AgentManagerEvent[] = [];
    manager.subscribe((event) => events.push(event), { replayState: false });

    return {
      provider,
      workdir,
      storage,
      timeline,
      manager,
      client,
      resumeCalls,
      createdSessions,
      events,
      emittedLifecycleHooks,
    };
  }

  test("asleep set and explicit null clear update config, lastModeId, runtimeInfo, preserve extra, clear controls, emit stored_agent_updated, preserve last* truth, and wake zero sessions", async () => {
    const controls: AgentOptionControl[] = [
      {
        type: "toggle",
        key: "fast_mode",
        label: "Fast mode",
        defaultValue: false,
      },
    ];
    const fixture = createConfigFixture({ controls });
    const created = await fixture.manager.createAgent(
      {
        provider: "claude",
        cwd: fixture.workdir,
        model: "claude-opus-4-5",
        modeId: "default",
        thinkingOptionId: "high",
        providerOptions: { alpha: 1, beta: 2 },
      },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.queryLiveAgentCommands(created.id);
    await fixture.manager.closeAgent(created.id);
    expect(fixture.manager.getAgent(created.id)).toBeNull();
    fixture.events.length = 0;

    // 1. Update model, mode, thinking, and options while asleep (preserving sibling beta).
    const notice = await fixture.manager.applyAgentConfig(created.id, {
      modelId: "claude-sonnet-4-5",
      modeId: "plan",
      thinkingOptionId: "low",
      options: { alpha: null, gamma: "on", untouched: undefined },
    });
    expect(notice).toBeNull();
    expect(fixture.resumeCalls).toHaveLength(0);
    expect(fixture.manager.getAgent(created.id)).toBeNull();

    const afterSet = await fixture.storage.get(created.id);
    expect(afterSet).toMatchObject({
      config: {
        model: "claude-sonnet-4-5",
        modeId: "plan",
        thinkingOptionId: "low",
        providerOptions: { beta: 2, gamma: "on" },
      },
      lastModeId: "plan",
      runtimeInfo: {
        model: "claude-sonnet-4-5",
        modeId: "plan",
        thinkingOptionId: "low",
        extra: { runtimeModel: "claude-opus-4-5-resolved", keepMe: "yes" },
      },
    });
    expect(afterSet?.runtimeInfo?.extra).toStrictEqual({
      runtimeModel: "claude-opus-4-5-resolved",
      keepMe: "yes",
    });
    expect(afterSet?.controls).toBeUndefined();
    expect(afterSet?.lastCapabilities?.supportsRewindConversation).toBe(true);
    expect(afterSet?.lastAvailableModes?.map((m) => m.id)).toEqual(["default", "plan"]);
    expect(afterSet?.lastCommands?.map((c) => c.name)).toEqual(["compact"]);

    const storedEvents = fixture.events.filter(
      (e): e is Extract<AgentManagerEvent, { type: "stored_agent_updated" }> =>
        e.type === "stored_agent_updated" && e.record.id === created.id,
    );
    expect(storedEvents.length).toBeGreaterThanOrEqual(1);
    const projectedAfterSet = projectTestStoredAgent(storedEvents.at(-1)!.record);
    expect(projectedAfterSet).toMatchObject({
      model: "claude-sonnet-4-5",
      currentModeId: "plan",
      thinkingOptionId: "low",
      runtimeInfo: {
        model: "claude-sonnet-4-5",
        modeId: "plan",
        thinkingOptionId: "low",
      },
      capabilities: { supportsRewindConversation: true },
    });
    expect(projectedAfterSet.availableModes.map((m) => m.id)).toEqual(["default", "plan"]);

    // 2. Explicitly clear model, mode, thinking, and remaining options while asleep.
    await fixture.manager.applyAgentConfig(created.id, {
      modelId: null,
      modeId: null,
      thinkingOptionId: null,
      options: { beta: null, gamma: null },
    });
    expect(fixture.resumeCalls).toHaveLength(0);
    const afterClear = await fixture.storage.get(created.id);
    expect(afterClear).toMatchObject({
      config: null,
      lastModeId: null,
      runtimeInfo: { model: null, modeId: null, thinkingOptionId: null },
    });

    // 3. Full round-trip wake verifies authoritative cleared fields reach resumeSession.
    await fixture.manager.loadAgentFromRecord(created.id);
    expect(fixture.resumeCalls).toHaveLength(1);
    const wakeCall = fixture.resumeCalls[0]!;
    expect(wakeCall.resumeOptions?.authoritativeConfig).toBe(true);
    expect(wakeCall.config).toMatchObject({
      model: undefined,
      modeId: undefined,
      thinkingOptionId: undefined,
      providerOptions: undefined,
    });
  });

  async function openHistoryOnlySession(
    fixture: ReturnType<typeof createConfigFixture>,
    label: string,
    createOverrides: Partial<AgentSessionConfig> = { modeId: "default" },
  ) {
    const agentCwd = join(fixture.workdir, label);
    mkdirSync(agentCwd, { recursive: true });
    const created = await fixture.manager.createAgent(
      { provider: fixture.provider, cwd: agentCwd, ...createOverrides },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.closeAgent(created.id);
    // Remove cwd so loadAgentFromRecord(..., "history") opens a true history-only session.
    rmSync(agentCwd, { recursive: true, force: true });
    await fixture.manager.loadAgentFromRecord(created.id, "history");
    expect(fixture.resumeCalls.at(-1)?.resumeOptions?.purpose).toBe("history");
    const historySession = fixture.createdSessions.at(-1)!;
    return { created, agentCwd, historySession };
  }

  test("asleep edit evicts resident history-only session without stale overwrite", async () => {
    const fixture = createConfigFixture({
      controls: [{ type: "toggle", key: "keep_ctrl", label: "Keep", defaultValue: true }],
    });
    const { created, historySession } = await openHistoryOnlySession(fixture, "missing-later", {
      model: "claude-opus-4-5",
      modeId: "default",
      thinkingOptionId: "high",
    });
    // Confirm the ordinary close above is wired to the lifecycle recorder before asserting absence.
    expect(fixture.emittedLifecycleHooks).toContain("agent.close.after");
    // Update the stored record after loading history so the resident managed agent
    // (keep_ctrl) and disk (newer_stored_ctrl) genuinely diverge. A persisted close
    // would overwrite newer_stored_ctrl back to keep_ctrl and fail this test.
    const existingStored = (await fixture.storage.get(created.id))!;
    await fixture.storage.upsert({
      ...existingStored,
      controls: [{ type: "toggle", key: "newer_stored_ctrl", label: "Newer", defaultValue: false }],
    });
    expect(fixture.manager.getAgent(created.id)?.controls?.map((c) => c.key)).toEqual([
      "keep_ctrl",
    ]);
    expect((await fixture.storage.get(created.id))?.controls?.map((c) => c.key)).toEqual([
      "newer_stored_ctrl",
    ]);
    const resumesBefore = fixture.resumeCalls.length;
    fixture.emittedLifecycleHooks.length = 0;

    await fixture.manager.applyAgentConfig(created.id, { thinkingOptionId: "low" });

    expect(historySession.closeCalls).toBe(1);
    expect(fixture.emittedLifecycleHooks).not.toContain("agent.close.after");
    expect(fixture.resumeCalls).toHaveLength(resumesBefore);
    expect(fixture.manager.getAgent(created.id)).toBeNull();

    const stored = await fixture.storage.get(created.id);
    expect(stored?.config?.thinkingOptionId).toBe("low");
    expect(stored?.runtimeInfo?.thinkingOptionId).toBe("low");
    expect(stored?.controls?.map((c) => c.key)).toEqual(["newer_stored_ctrl"]);
  });

  test("malformed legacy option rejects before evicting a resident history-only session", async () => {
    const fixture = createConfigFixture({ provider: "codex" });
    const { created, historySession } = await openHistoryOnlySession(
      fixture,
      "missing-later-legacy",
    );
    await expect(
      fixture.manager.applyAgentConfig(created.id, { options: { fast_mode: "bogus" } }),
    ).rejects.toThrow(/fast_mode/);
    expect(historySession.closeCalls).toBe(0);
    expect(fixture.manager.getAgent(created.id)).not.toBeNull();
  });

  test("empty or whitespace modeId rejects identically on awake and asleep sessions", async () => {
    const fixture = createConfigFixture();
    const created = await fixture.manager.createAgent(
      { provider: "claude", cwd: fixture.workdir, modeId: "default" },
      undefined,
      { workspaceId: undefined },
    );
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "" })).rejects.toThrow(
      /Mode ID cannot be empty/,
    );
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "   " })).rejects.toThrow(
      /Mode ID cannot be empty/,
    );
    expect(fixture.manager.getAgent(created.id)?.currentModeId).toBe("default");

    await fixture.manager.closeAgent(created.id);
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "" })).rejects.toThrow(
      /Mode ID cannot be empty/,
    );
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "   " })).rejects.toThrow(
      /Mode ID cannot be empty/,
    );
    expect((await fixture.storage.get(created.id))?.lastModeId).toBe("default");
  });

  test("sendPreparedPromptToAgent upgrades a resident history-only session before validating sessionMode", async () => {
    const fixture = createConfigFixture();
    const { created, agentCwd, historySession } = await openHistoryOnlySession(
      fixture,
      "missing-later-prompt",
    );
    const historyCloseCountBefore = historySession.closeCalls;
    // Recreate cwd so interactive upgrade succeeds.
    mkdirSync(agentCwd, { recursive: true });

    await expect(
      sendPreparedPromptToAgent({
        agentManager: fixture.manager,
        agentStorage: fixture.storage,
        agentId: created.id,
        logger,
        prompt: "hi",
        sessionMode: "not-a-real-mode",
      }),
    ).rejects.toBeInstanceOf(AgentModeUnavailableError);
    // Confirm the resident history session was upgraded before validation (not treated as asleep).
    expect(historySession.closeCalls).toBe(historyCloseCountBefore + 1);
    expect(fixture.resumeCalls.at(-1)?.resumeOptions?.purpose).not.toBe("history");
    // ensureInteractiveSession returns a snapshot so mutating top-level fields cannot leak into manager state.
    const snapshot = await fixture.manager.ensureInteractiveSession(created.id);
    snapshot.currentModeId = "mutated-outside-manager";
    expect(fixture.manager.getAgent(created.id)?.currentModeId).toBe("default");
    // Stored record must not be poisoned by the rejected mode.
    expect((await fixture.storage.get(created.id))?.lastModeId).toBe("default");
    expect((await fixture.storage.get(created.id))?.config?.modeId).toBe("default");
  });

  test("clearing Codex service_tier while asleep removes legacy fast_mode while keeping sibling options", async () => {
    const fixture = createConfigFixture({ provider: "codex" });
    const created = await fixture.manager.createAgent(
      { provider: "codex", cwd: fixture.workdir },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.closeAgent(created.id);

    const existing = (await fixture.storage.get(created.id))!;
    await fixture.storage.upsert({
      ...existing,
      config: {
        ...existing.config,
        providerOptions: { fast_mode: true, web_search: true },
      },
    });

    await fixture.manager.applyAgentConfig(created.id, {
      options: { service_tier: null },
    });

    const updated = await fixture.storage.get(created.id);
    expect(updated?.config?.providerOptions).toStrictEqual({ web_search: true });
    expect(
      fixture.manager.effectiveOptionsFor("codex", updated?.config?.providerOptions ?? undefined),
    ).toStrictEqual({ web_search: true });
  });

  test("asleep edit advances updatedAt monotonically when clock rolls back", async () => {
    const fixture = createConfigFixture();
    const created = await fixture.manager.createAgent(
      { provider: "claude", cwd: fixture.workdir, modeId: "default" },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.closeAgent(created.id);

    const futureIso = "2099-01-01T00:00:00.000Z";
    const existing = (await fixture.storage.get(created.id))!;
    await fixture.storage.upsert({ ...existing, updatedAt: futureIso });

    await fixture.manager.applyAgentConfig(created.id, { modeId: "plan" });

    const updated = await fixture.storage.get(created.id);
    expect(updated?.updatedAt && updated.updatedAt > futureIso).toBe(true);
  });

  test("boot-only options (no session.applyOptions) save while asleep and apply on wake", async () => {
    const fixture = createConfigFixture({ omitApplyOptions: true });
    const created = await fixture.manager.createAgent(
      { provider: "claude", cwd: fixture.workdir },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.closeAgent(created.id);

    await fixture.manager.applyAgentConfig(created.id, {
      options: { boot_only: "enabled" },
    });
    expect(fixture.resumeCalls).toHaveLength(0);
    expect((await fixture.storage.get(created.id))?.config?.providerOptions).toEqual({
      boot_only: "enabled",
    });

    await fixture.manager.loadAgentFromRecord(created.id);
    expect(fixture.resumeCalls).toHaveLength(1);
    expect(fixture.resumeCalls[0]!.config.providerOptions).toEqual({ boot_only: "enabled" });
  });

  test("awake interactive apply runs model -> mode -> thinking -> options, keeps first notice, stops on failure, and persists settled state", async () => {
    const fixture = createConfigFixture();
    const created = await fixture.manager.createAgent(
      { provider: "claude", cwd: fixture.workdir, model: "m1", modeId: "default" },
      undefined,
      { workspaceId: undefined },
    );
    const liveSession = fixture.createdSessions[0]!;
    liveSession.modeNotice = { type: "info", message: "mode notice" };
    liveSession.thinkingNotice = { type: "warning", message: "thinking notice" };

    const notice = await fixture.manager.applyAgentConfig(created.id, {
      modelId: "m2",
      modeId: "plan",
      thinkingOptionId: "medium",
      options: { web_search: true },
    });
    expect(liveSession.callLog).toEqual(["model", "mode", "thinking", "options"]);
    expect(notice).toEqual({ type: "info", message: "mode notice" });
    expect(await fixture.storage.get(created.id)).toMatchObject({
      lastModeId: "plan",
      config: {
        model: "m2",
        modeId: "plan",
        thinkingOptionId: "medium",
        providerOptions: { web_search: true },
      },
    });

    // Mid-bundle rejection keeps earlier steps applied and persisted.
    liveSession.callLog = [];
    liveSession.failOnMode = new Error("mode denied");
    await expect(
      fixture.manager.applyAgentConfig(created.id, {
        modelId: "m3",
        modeId: "default",
        thinkingOptionId: "low",
      }),
    ).rejects.toThrow("mode denied");
    expect(liveSession.callLog).toEqual(["model", "mode"]);
    expect(fixture.manager.getAgent(created.id)?.config.model).toBe("m3");
    expect((await fixture.storage.get(created.id))?.config?.model).toBe("m3");
    expect((await fixture.storage.get(created.id))?.config?.modeId).toBe("plan");
  });

  test("guards reject missing agents, archived agents (unloaded and history-only), expectedProvider mismatch, and reconcile committed provider switch", async () => {
    const fixture = createConfigFixture({
      provider: "codex",
      extraProviders: ["claude"],
    });
    const missingId = randomUUID();
    await expect(fixture.manager.applyAgentConfig(missingId, { modeId: "plan" })).rejects.toThrow(
      AgentNotFoundError,
    );

    const created = await fixture.manager.createAgent(
      { provider: "claude", cwd: fixture.workdir, modeId: "default" },
      undefined,
      { workspaceId: undefined },
    );
    await fixture.manager.closeAgent(created.id);

    // expectedProvider mismatch on asleep agent.
    await expect(
      fixture.manager.applyAgentConfig(
        created.id,
        { modeId: "plan" },
        { expectedProvider: "codex" },
      ),
    ).rejects.toThrow(/now using 'claude'/);

    // Pending committed cross-provider switch (claude -> codex) is reconciled BEFORE checking expectedProvider.
    const existingRecord = (await fixture.storage.get(created.id))!;
    expect(existingRecord.persistence?.provider).toBe("claude");
    await seedCommittedProviderSwitch({
      timeline: fixture.timeline,
      agentId: created.id,
      messageId: "switch-msg-1",
      fromProvider: "claude",
      fromSessionId: existingRecord.persistence!.sessionId,
      toProvider: "codex",
      toSessionId: "switched-session-1",
      toModeId: "default",
    });
    await expect(
      fixture.manager.applyAgentConfig(
        created.id,
        { modelId: "stale-claude-model" },
        { expectedProvider: "claude" },
      ),
    ).rejects.toThrow(/now using 'codex'/);
    const repaired = await fixture.storage.get(created.id);
    expect(repaired?.provider).toBe("codex");
    expect(repaired?.persistence?.sessionId).toBe("switched-session-1");
    expect(repaired?.config?.model).toBeUndefined();
    expect(fixture.resumeCalls).toHaveLength(0);

    // An edit targeting the new provider succeeds without resuming it.
    await fixture.manager.applyAgentConfig(
      created.id,
      { modelId: "gpt-5.4-mini" },
      { expectedProvider: "codex" },
    );
    const reconciled = await fixture.storage.get(created.id);
    expect(reconciled?.provider).toBe("codex");
    expect(reconciled?.persistence?.sessionId).toBe("switched-session-1");
    expect(reconciled?.config?.model).toBe("gpt-5.4-mini");
    expect(fixture.resumeCalls).toHaveLength(0);

    // Archived agent (unloaded) rejects without mutating.
    await fixture.manager.archiveAgent(created.id);
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "plan" })).rejects.toThrow(
      /archived/i,
    );

    // Archived agent with resident history-only session rejects without evicting or mutating.
    await fixture.manager.loadAgentFromRecord(created.id, "history");
    const archivedHistorySession = fixture.createdSessions.at(-1)!;
    await expect(fixture.manager.applyAgentConfig(created.id, { modeId: "plan" })).rejects.toThrow(
      /archived/i,
    );
    expect(archivedHistorySession.closeCalls).toBe(0);
  });
});

async function createPersistenceHarness(options?: {
  timeline?: AgentTimeline;
  pluginLifecycle?: PluginLifecycle;
}) {
  const workdir = mkdtempSync(join(tmpdir(), "agent-manager-persistence-"));
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  class ControlsSession extends TestAgentSession {
    controlKeys = ["web_search"];
    pendingRequests: AgentPermissionRequest[] = [];

    get controls(): AgentOptionControl[] {
      return this.controlKeys.map((key) => createControl({ key, label: key }));
    }

    async setModel(modelId: string | null): Promise<void> {
      this.controlKeys = [`fast_${modelId}`];
    }

    override getPendingPermissions() {
      return this.pendingRequests;
    }

    // Like a real provider, reports the resolution while the answer is still being handled.
    override async respondToPermission(): Promise<void> {
      for (const request of this.pendingRequests.splice(0)) {
        this.pushEvent({
          type: "permission_resolved",
          provider: this.provider,
          requestId: request.id,
          resolution: { behavior: "allow" },
        });
      }
    }
  }
  const session = new ControlsSession({ provider: "codex", cwd: workdir });
  class ControlsClient extends TestAgentClient {
    override async createSession(): Promise<AgentSession> {
      return session;
    }
  }
  const manager = new AgentManager({
    clients: { codex: new ControlsClient() },
    registry: storage,
    timeline: options?.timeline,
    pluginLifecycle: options?.pluginLifecycle,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  await manager.flush();
  await storage.flush();
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    rmSync(workdir, { recursive: true, force: true });
  });

  return {
    manager,
    storage,
    agentId: agent.id,
    session,
    writesDuring: countRecordWrites(manager, storage),
  };
}

test("updateAgentMetadata publishes a live rename and merged labels in one write", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  await manager.setLabels(agentId, { surface: "mobile", role: "worker" });
  const before = manager.getAgent(agentId)!;
  const changes: unknown[] = [];
  const stop = storage.onRecordChange(({ next }) => {
    const live = manager.getAgent(agentId)!;
    changes.push([
      next?.title,
      next?.labels,
      live.labels,
      next?.updatedAt,
      live.updatedAt.toISOString(),
    ]);
  });
  const states: unknown[] = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state") {
        states.push([storage.peekSync(agentId)?.title, event.agent.labels]);
      }
    },
    { agentId, replayState: false },
  );

  await manager.updateAgentMetadata(agentId, { title: "  Renamed  ", labels: { role: "lead" } });
  stop();
  unsubscribe();

  const labels = { surface: "mobile", role: "lead" };
  const updatedAt = manager.getAgent(agentId)!.updatedAt;
  expect(updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  expect(changes).toEqual([
    ["Renamed", labels, labels, updatedAt.toISOString(), updatedAt.toISOString()],
  ]);
  expect(states).toEqual([["Renamed", labels]]);
});

test.each(["internal", "without storage"])(
  "updateAgentMetadata merges live labels during a rename (%s)",
  async (mode) => {
    const cwd = mkdtempSync(join(tmpdir(), "agent-memory-rename-"));
    const internal = mode === "internal";
    const storage = internal ? new AgentStorage(join(cwd, "agents"), logger) : undefined;
    const manager = new AgentManager({
      clients: { codex: new TestAgentClient() },
      registry: storage,
      logger,
    });
    try {
      const { id } = await manager.createAgent({ provider: "codex", cwd, internal }, undefined, {
        workspaceId: undefined,
        labels: { surface: "mobile" },
      });
      const before = manager.getAgent(id)!;
      await manager.updateAgentMetadata(id, { title: "Renamed", labels: { role: "lead" } });
      const after = manager.getAgent(id)!;
      expect(after.labels).toEqual({ surface: "mobile", role: "lead" });
      expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
      if (storage) {
        expect(await storage.get(id)).toBeNull();
      }
    } finally {
      await manager.flushForShutdown();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("a rejected label write leaves no rename for the next queued update", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  await manager.setTitle(agentId, "Original");
  const before = manager.getAgent(agentId)!;
  const stored = await storage.get(agentId);
  storage.testDatabase.write((sql) =>
    sql.exec(`CREATE TRIGGER reject_label BEFORE UPDATE ON agents
      WHEN json_extract(NEW.record_json, '$.labels.role') = 'rejected'
      BEGIN SELECT RAISE(ABORT, 'label rejected'); END`),
  );
  const changes: unknown[] = [];
  const stop = storage.onRecordChange(({ next }) => changes.push([next?.title, next?.labels]));
  const rename = () =>
    manager.updateAgentMetadata(agentId, {
      title: "Rejected",
      labels: { role: "rejected" },
    });
  await expect(rename()).rejects.toThrow("label rejected");
  expect(manager.getAgent(agentId)?.updatedAt).toEqual(before.updatedAt);
  expect(manager.getAgent(agentId)?.labels).toEqual(before.labels);
  expect(await storage.get(agentId)).toEqual(stored);
  expect(changes).toEqual([]);

  const rejected = rename();
  const queued = manager.updateAgentMetadata(agentId, { labels: { surface: "mobile" } });
  await Promise.all([expect(rejected).rejects.toThrow("label rejected"), queued]);
  stop();

  expect(changes).toEqual([["Original", { surface: "mobile" }]]);
  expect(manager.getAgent(agentId)?.labels).toEqual({ surface: "mobile" });
  expect((await storage.get(agentId))?.title).toBe("Original");
});

test("a canceled deletion allows a combined rename and labels to be retried", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  const before = manager.getAgent(agentId)!;
  storage.beginDelete(agentId);
  await expect(
    manager.updateAgentMetadata(agentId, { title: "Rejected", labels: { stale: "yes" } }),
  ).rejects.toThrow("being deleted");
  expect(manager.getAgent(agentId)?.updatedAt).toEqual(before.updatedAt);
  expect(manager.getAgent(agentId)?.labels).toEqual(before.labels);
  storage.abandonDelete(agentId);
  await manager.updateAgentMetadata(agentId, { title: "Accepted", labels: { fresh: "yes" } });
  expect(manager.getAgent(agentId)?.labels).toEqual({ fresh: "yes" });
  expect((await storage.get(agentId))?.title).toBe("Accepted");
});

test("overlapping label update and combined rename preserve both labels", async () => {
  const { manager, storage, agentId } = await createPersistenceHarness();
  const labelUpdate = manager.setLabels(agentId, { surface: "mobile" });
  const combinedUpdate = manager.updateAgentMetadata(agentId, {
    title: "Renamed",
    labels: { role: "lead" },
  });
  await Promise.all([labelUpdate, combinedUpdate]);

  const expectedLabels = { surface: "mobile", role: "lead" };
  expect(manager.getAgent(agentId)?.labels).toEqual(expectedLabels);
  expect(await storage.get(agentId)).toMatchObject({
    title: "Renamed",
    labels: expectedLabels,
  });
});

test("answering a permission stores the agent once", async () => {
  const { manager, storage, agentId, session, writesDuring } = await createPersistenceHarness();
  const request: AgentPermissionRequest = {
    id: "permission-1",
    provider: "codex",
    name: "Bash",
    kind: "tool",
  };
  session.pendingRequests.push(request);
  session.pushEvent({ type: "permission_requested", provider: "codex", request });
  await expect.poll(() => manager.getAgent(agentId)?.pendingPermissions.size).toBe(1);
  await manager.flush();
  await storage.flush();

  const writes = await writesDuring(() =>
    manager.respondToPermission(agentId, request.id, { behavior: "allow" }),
  );

  const agent = manager.getAgent(agentId)!;
  expect(writes).toBe(1);
  expect(agent.pendingPermissions.size).toBe(0);
  expect((await storage.get(agentId))?.updatedAt).toBe(agent.updatedAt.toISOString());
});

test("controls that follow a model change are stored with the config bundle's one write", async () => {
  const { manager, storage, agentId, writesDuring } = await createPersistenceHarness();

  const writes = await writesDuring(() =>
    manager.applyAgentConfig(agentId, { modelId: "gpt-5.4-mini", thinkingOptionId: "high" }),
  );

  expect(writes).toBe(1);
  await expect(storage.get(agentId)).resolves.toMatchObject({
    controls: [{ key: "fast_gpt-5.4-mini" }],
  });
});

test("controls the session changes while a rename is being written are still stored", async () => {
  const { manager, storage, session, agentId, writesDuring } = await createPersistenceHarness();
  // Runs after the rename's record is written and before the rename resumes.
  const stop = storage.onRecordChange(() => {
    stop();
    session.controlKeys = ["plan_mode"];
  });

  await writesDuring(() => manager.setTitle(agentId, "Renamed"));

  await expect(storage.get(agentId)).resolves.toMatchObject({
    title: "Renamed",
    controls: [{ key: "plan_mode" }],
  });
});

test("error attention first raised by a rename's state update is stored", async () => {
  const appendReleased = deferred<void>();
  class HeldTimelineBackend extends DeferredTimelineBackend {
    override async append(
      ...args: Parameters<DeferredTimelineBackend["append"]>
    ): ReturnType<DeferredTimelineBackend["append"]> {
      await appendReleased.promise;
      return super.append(...args);
    }
  }
  const { manager, storage, session, agentId } = await createPersistenceHarness({
    timeline: new AgentTimeline(new HeldTimelineBackend()),
  });
  onTestFinished(() => appendReleased.resolve());
  // A turn the agent started itself fails. The agent is in "error", but the manager publishes that
  // only after the error message is in history.
  const running = waitForAgentLifecycle(manager, agentId, "running");
  session.pushEvent({ type: "turn_started", provider: "codex", turnId: "own-turn" });
  await running;
  session.pushEvent({ type: "turn_failed", provider: "codex", turnId: "own-turn", error: "boom" });
  await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("error"));

  await manager.setTitle(agentId, "Renamed");
  await storage.flush();

  await expect(storage.get(agentId)).resolves.toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
});

test.each(["turn_failed", "turn_canceled"] as const)(
  "preserves non-turn pending permissions when the parent turn ends with %s",
  async (terminalType) => {
    const { manager, agentId, session } = await createPersistenceHarness();
    const running = waitForAgentLifecycle(manager, agentId, "running");
    session.pushEvent({ type: "turn_started", provider: "codex", turnId: "parent-turn" });
    await running;

    const parentRequest: AgentPermissionRequest = {
      id: "parent-perm",
      provider: "codex",
      name: "Bash",
      kind: "tool",
    };
    const childRequest: AgentPermissionRequest = {
      id: "child-perm",
      provider: "codex",
      name: "Edit",
      kind: "tool",
    };
    session.pendingRequests.push(parentRequest, childRequest);
    session.pushEvent({
      type: "permission_requested",
      provider: "codex",
      request: parentRequest,
      turnId: "parent-turn",
    });
    session.pushEvent({
      type: "permission_requested",
      provider: "codex",
      request: childRequest,
    });
    await expect.poll(() => manager.getPendingPermissions(agentId).length).toBe(2);

    const terminal: AgentStreamEvent =
      terminalType === "turn_failed"
        ? { type: "turn_failed", provider: "codex", turnId: "parent-turn", error: "boom" }
        : { type: "turn_canceled", provider: "codex", turnId: "parent-turn", reason: "stopped" };
    session.pushEvent(terminal);

    await expect
      .poll(() => manager.getPendingPermissions(agentId).map((request) => request.id))
      .toEqual(["child-perm"]);

    await manager.respondToPermission(agentId, "child-perm", { behavior: "allow" });
    expect(manager.getPendingPermissions(agentId)).toEqual([]);
  },
);

test("preserves non-turn pending permissions on interrupt settlement and clears all on close", async () => {
  const { manager, agentId, session } = await createPersistenceHarness();
  const running = waitForAgentLifecycle(manager, agentId, "running");
  session.pushEvent({ type: "turn_started", provider: "codex", turnId: "parent-turn" });
  await running;

  const parentRequest: AgentPermissionRequest = {
    id: "parent-perm",
    provider: "codex",
    name: "Bash",
    kind: "tool",
  };
  const childRequest: AgentPermissionRequest = {
    id: "child-perm",
    provider: "codex",
    name: "Edit",
    kind: "tool",
  };
  session.pendingRequests.push(parentRequest, childRequest);
  session.pushEvent({
    type: "permission_requested",
    provider: "codex",
    request: parentRequest,
    turnId: "parent-turn",
  });
  session.pushEvent({
    type: "permission_requested",
    provider: "codex",
    request: childRequest,
  });
  await expect.poll(() => manager.getPendingPermissions(agentId).length).toBe(2);

  session.interrupt = async () => {
    session.pushEvent({
      type: "turn_canceled",
      provider: "codex",
      turnId: "parent-turn",
      reason: "Interrupted",
    });
  };
  await expect(manager.cancelAgentRun(agentId)).resolves.toEqual({ status: "settled" });
  expect(manager.getPendingPermissions(agentId).map((request) => request.id)).toEqual([
    "child-perm",
  ]);

  let closedPendingCount: number | null = null;
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type === "agent_state" && event.agent.lifecycle === "closed") {
        closedPendingCount = event.agent.pendingPermissions.size;
      }
    },
    { agentId, replayState: false },
  );
  try {
    await manager.closeAgent(agentId);
  } finally {
    unsubscribe();
  }
  expect(manager.getAgent(agentId)).toBeNull();
  expect(closedPendingCount).toBe(0);
});

test("clears an untagged pending permission on turn_failed when the provider already dropped it silently", async () => {
  const { manager, agentId, session } = await createPersistenceHarness();
  const running = waitForAgentLifecycle(manager, agentId, "running");
  session.pushEvent({ type: "turn_started", provider: "codex", turnId: "codex-turn" });
  await running;

  const request: AgentPermissionRequest = {
    id: "codex-perm",
    provider: "codex",
    name: "Bash",
    kind: "tool",
  };
  session.pendingRequests.push(request);
  session.pushEvent({
    type: "permission_requested",
    provider: "codex",
    request,
  });
  await expect.poll(() => manager.getPendingPermissions(agentId).length).toBe(1);

  // Codex clears pending permissions silently before emitting turn_failed without permission_resolved.
  session.pendingRequests.length = 0;
  session.pushEvent({
    type: "turn_failed",
    provider: "codex",
    turnId: "codex-turn",
    error: "disconnected",
  });

  await expect.poll(() => manager.getPendingPermissions(agentId)).toEqual([]);
});

test("does not emit a denial while an in-flight child approval races with parent turn_failed", async () => {
  const { manager, agentId, session } = await createPersistenceHarness();
  const running = waitForAgentLifecycle(manager, agentId, "running");
  session.pushEvent({ type: "turn_started", provider: "codex", turnId: "parent-turn" });
  await running;

  const childRequest: AgentPermissionRequest = {
    id: "child-race",
    provider: "codex",
    name: "Edit",
    kind: "tool",
  };
  session.pendingRequests.push(childRequest);
  session.pushEvent({
    type: "permission_requested",
    provider: "codex",
    request: childRequest,
  });
  await expect.poll(() => manager.getPendingPermissions(agentId).length).toBe(1);

  const responseEntered = deferred<void>();
  const releaseResponse = deferred<void>();
  const resolutions: Array<Extract<AgentStreamEvent, { type: "permission_resolved" }>> = [];
  let parentFailed = false;
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "agent_stream") return;
      if (event.event.type === "turn_failed") parentFailed = true;
      if (event.event.type === "permission_resolved" && event.event.requestId === "child-race") {
        resolutions.push(event.event);
      }
    },
    { agentId, replayState: false },
  );

  session.respondToPermission = async (requestId, response) => {
    const index = session.pendingRequests.findIndex((request) => request.id === requestId);
    if (index >= 0) session.pendingRequests.splice(index, 1);
    responseEntered.resolve();
    await releaseResponse.promise;
    session.pushEvent({
      type: "permission_resolved",
      provider: "codex",
      requestId,
      resolution: response,
    });
  };

  try {
    const responding = manager.respondToPermission(agentId, "child-race", { behavior: "allow" });
    await responseEntered.promise;

    session.pushEvent({
      type: "turn_failed",
      provider: "codex",
      turnId: "parent-turn",
      error: "boom",
    });
    await expect.poll(() => parentFailed, { timeout: 10_000 }).toBe(true);
    expect(resolutions).toEqual([]);

    releaseResponse.resolve();
    await responding;
    await expect.poll(() => resolutions.length, { timeout: 10_000 }).toBe(1);
    expect(resolutions).toEqual([
      expect.objectContaining({
        requestId: "child-race",
        resolution: { behavior: "allow" },
      }),
    ]);
  } finally {
    releaseResponse.resolve();
    unsubscribe();
  }
});
