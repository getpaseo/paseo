import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import {
  startAgentRun,
  AgentModeUnavailableError,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "./agent-prompt.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import type {
  AgentClient,
  AgentMode,
  AgentRunResult,
  AgentSession,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

// Independent of the production constant so shortening the budget breaks this test.
const EXPECTED_RUN_START_BUDGET_MS = 120_000;
// The slowest provider startup budget the run-start wait has to sit outside of today
// (Codex's TURN_START_TIMEOUT_MS).
const SLOWEST_PROVIDER_STARTUP_BUDGET_MS = 90_000;

const RUN_START_TEST_CAPABILITIES = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

/**
 * Provider session whose turn start is held open for a configurable span, so the real
 * AgentManager run-state transition (pendingRun.started -> lifecycle "running" ->
 * agent_state) is what the run-start wait observes. `startDelayMs: null` never starts.
 */
class SlowStartAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly id = randomUUID();
  cancelTurn = false;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private releaseStartTurn!: () => void;
  private readonly released = new Promise<void>((resolve) => {
    this.releaseStartTurn = resolve;
  });

  constructor(private readonly startDelayMs: number | null) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  /** Teardown hook so a never-starting turn cannot wedge the suite. */
  release(): void {
    this.releaseStartTurn();
  }

  async startTurn(): Promise<{ turnId: string }> {
    await new Promise<void>((resolve) => {
      if (this.startDelayMs !== null) {
        setTimeout(resolve, this.startDelayMs);
      }
      void this.released.then(resolve);
    });
    const turnId = "turn-1";
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      if (this.cancelTurn) {
        this.pushEvent({
          type: "turn_canceled",
          provider: this.provider,
          turnId,
          reason: "interrupted",
        });
      } else {
        this.pushEvent({ type: "turn_completed", provider: this.provider, turnId });
      }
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
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(_modeId: string): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class SlowStartAgentClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly sessions: SlowStartAgentSession[] = [];

  constructor(private readonly startDelayMs: number | null) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new SlowStartAgentSession(this.startDelayMs);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    return await this.createSession();
  }
}

/**
 * Real AgentManager driving a real agent, so the run-start wait exercises the production
 * run-state and agent_state subscription path rather than a replaced method.
 */
async function createRunStartScenario(startDelayMs: number | null): Promise<{
  agentManager: AgentManager;
  agentId: string;
  startRun: () => Promise<{ started: Promise<void> }>;
  cleanup: () => Promise<void>;
}> {
  const workdir = mkdtempSync(join(tmpdir(), "agent-run-start-budget-"));
  const client = new SlowStartAgentClient(startDelayMs);
  const agentManager = new AgentManager({
    clients: { codex: client },
    logger: createTestLogger(),
  });
  const snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });

  let drained: Promise<void> = Promise.resolve();
  return {
    agentManager,
    agentId: snapshot.id,
    // Returns the sender's start, bound to the run streamAgent registers.
    startRun: async () => {
      const start = new ForegroundPromptStart(snapshot.id);
      const run = agentManager.streamAgent(snapshot.id, "start the run", undefined, start);
      drained = (async () => {
        for await (const _event of run) {
          // Drain whatever the turn produces.
        }
      })().catch(() => undefined);
      return { started: start.started };
    },
    cleanup: async () => {
      // Release any turn still held open, then close. The drain is deliberately not
      // awaited: depending on how far the turn got, the stream ends either from the
      // release or from the close, and teardown must not depend on which.
      for (const session of client.sessions) {
        session.release();
      }
      await agentManager.closeAgent(snapshot.id).catch(() => undefined);
      void drained;
      rmSync(workdir, { recursive: true, force: true });
    },
  };
}

test("a dispatched prompt reports its canceled turn even after the agent goes idle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-canceled-"));
  const client = new SlowStartAgentClient(0);
  const logger = createTestLogger();
  const manager = new AgentManager({ clients: { codex: client }, logger });
  const agent = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    client.sessions[0]!.cancelTurn = true;
    const result = await startAgentRun(manager, agent.id, "run and cancel", logger);
    if (result.disposition !== "turn_started") throw new Error("Expected a started turn");
    await result.started;
    await expect(result.finished).resolves.toBe("cancelled");
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    await manager.closeAgent(agent.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt with out-of-band dispatch disabled starts a normal turn", async () => {
  const scenario = await createRunStartScenario(0);
  const outOfBand = vi.spyOn(scenario.agentManager, "tryRunOutOfBand").mockResolvedValue(true);
  try {
    const result = await startAgentRun(
      scenario.agentManager,
      scenario.agentId,
      "Run the host instruction",
      createTestLogger(),
      { idleOnly: true, allowOutOfBand: false },
    );
    if (result.disposition !== "turn_started") throw new Error("Expected a normal turn");
    await expect(result.finished).resolves.toBe("completed");
    expect(outOfBand).not.toHaveBeenCalled();
  } finally {
    outOfBand.mockRestore();
    await scenario.cleanup();
  }
});

test("waiting for a run start outlasts the slowest provider startup budget", async () => {
  // A provider is still allowed to be starting here, so the outer wait must not abort it.
  const scenario = await createRunStartScenario(SLOWEST_PROVIDER_STARTUP_BUDGET_MS + 5_000);
  vi.useFakeTimers();

  try {
    const { started } = await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId, started);
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(SLOWEST_PROVIDER_STARTUP_BUDGET_MS);
    expect(settled).toBe(false);
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).not.toBe("running");

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(wait).resolves.toBeUndefined();
    expect(scenario.agentManager.getAgent(scenario.agentId)?.lifecycle).toBe("running");
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

test("waiting for a run start still gives up at the run start budget", async () => {
  const scenario = await createRunStartScenario(null);
  vi.useFakeTimers();

  try {
    const { started } = await scenario.startRun();
    const wait = waitForAgentRunStartWithTimeout(scenario.agentManager, scenario.agentId, started);
    const rejection = expect(wait).rejects.toThrow(
      "codex run did not start within 120 seconds (phase: run start)",
    );
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void wait.then(markSettled, markSettled);

    await vi.advanceTimersByTimeAsync(EXPECTED_RUN_START_BUDGET_MS - 1);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(settled).toBe(true);
  } finally {
    vi.useRealTimers();
    await scenario.cleanup();
  }
});

/** A Codex-like session: it lists its modes and refuses others with a plain Error. */
class StrictModeSession extends SlowStartAgentSession {
  constructor() {
    super(0);
  }

  async getAvailableModes() {
    return [{ id: "auto", label: "Auto" }];
  }

  async setMode(modeId: string): Promise<void> {
    if (modeId !== "auto") throw new Error(`Invalid Codex mode "${modeId}". Valid modes are: auto`);
  }
}

class StrictModeClient extends SlowStartAgentClient {
  constructor() {
    super(0);
  }

  async createSession(): Promise<AgentSession> {
    const session = new StrictModeSession();
    this.sessions.push(session);
    return session;
  }
}

function createFailingGetRegistry(storage: AgentStorage, error: Error) {
  let failing = false;
  const registry = new Proxy(storage, {
    get(target, prop) {
      if (prop === "get" && failing) {
        return async () => {
          throw error;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    registry,
    setFailing(next: boolean) {
      failing = next;
    },
  };
}

class ModeRefusalSession extends SlowStartAgentSession {
  constructor(
    private readonly modesResult: () => Promise<AgentMode[]>,
    private readonly setModeError: Error,
  ) {
    super(0);
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return await this.modesResult();
  }

  async setMode(_modeId: string): Promise<void> {
    throw this.setModeError;
  }
}

class ModeRefusalClient extends SlowStartAgentClient {
  constructor(
    private readonly modesResult: () => Promise<AgentMode[]>,
    private readonly setModeError: Error,
  ) {
    super(0);
  }

  async createSession(): Promise<AgentSession> {
    const session = new ModeRefusalSession(this.modesResult, this.setModeError);
    this.sessions.push(session);
    return session;
  }
}

test("a blank session mode rejects with AgentModeUnavailableError", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-blank-mode-"));
  const logger = createTestLogger();
  const agentManager = new AgentManager({
    clients: { pi: new ModeRefusalClient(async () => [], new Error("Should not call setMode")) },
    logger,
  });
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const snapshot = await agentManager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await expect(
      sendPreparedPromptToAgent({
        agentManager,
        agentStorage,
        agentId: snapshot.id,
        prompt: "hello",
        sessionMode: "   ",
        logger,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentModeUnavailableError && error.message === "Mode ID cannot be empty",
    );
  } finally {
    await agentManager.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a pre-setMode failure on a mode-less loaded session preserves the original error", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-modeless-registry-"));
  const logger = createTestLogger();
  const registryError = new Error("Registry read failed");
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const { registry, setFailing } = createFailingGetRegistry(agentStorage, registryError);
  const agentManager = new AgentManager({
    clients: { pi: new ModeRefusalClient(async () => [], new Error("Should not call setMode")) },
    registry,
    logger,
  });
  const snapshot = await agentManager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(agentManager.getAgent(snapshot.id)?.availableModesLoaded).toBe(true);
    expect(agentManager.getAgent(snapshot.id)?.availableModes).toEqual([]);
    setFailing(true);
    await expect(
      sendPreparedPromptToAgent({
        agentManager,
        agentStorage,
        agentId: snapshot.id,
        prompt: "hello",
        sessionMode: "default",
        logger,
      }),
    ).rejects.toBe(registryError);
  } finally {
    setFailing(false);
    await agentManager.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a mode-less loaded session converts a plain setMode Error into AgentModeUnavailableError with its message", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-modeless-"));
  const logger = createTestLogger();
  const providerError = new Error("Pi does not expose selectable modes");
  const agentManager = new AgentManager({
    clients: { pi: new ModeRefusalClient(async () => [], providerError) },
    logger,
  });
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const snapshot = await agentManager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(agentManager.getAgent(snapshot.id)?.availableModesLoaded).toBe(true);
    expect(agentManager.getAgent(snapshot.id)?.availableModes).toEqual([]);
    await expect(
      sendPreparedPromptToAgent({
        agentManager,
        agentStorage,
        agentId: snapshot.id,
        prompt: "hello",
        sessionMode: "default",
        logger,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof AgentModeUnavailableError &&
        error.message === "Pi does not expose selectable modes" &&
        error.cause === providerError,
    );
  } finally {
    await agentManager.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a session whose available modes failed to load preserves a plain setMode Error", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-modes-unloaded-"));
  const logger = createTestLogger();
  const transientError = new Error("Temporary RPC failure");
  const agentManager = new AgentManager({
    clients: {
      pi: new ModeRefusalClient(async () => {
        throw new Error("Mode refresh failed");
      }, transientError),
    },
    logger,
  });
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const snapshot = await agentManager.createAgent({ provider: "pi", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    expect(agentManager.getAgent(snapshot.id)?.availableModesLoaded).toBe(false);
    await expect(
      sendPreparedPromptToAgent({
        agentManager,
        agentStorage,
        agentId: snapshot.id,
        prompt: "hello",
        sessionMode: "default",
        logger,
      }),
    ).rejects.toBe(transientError);
  } finally {
    await agentManager.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a provider's refusal of an unlisted session mode reaches delivery as AgentModeUnavailableError", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-prompt-mode-"));
  const logger = createTestLogger();
  const agentManager = new AgentManager({
    clients: { codex: new StrictModeClient() },
    logger,
  });
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
    workspaceId: undefined,
  });
  try {
    await expect(
      sendPreparedPromptToAgent({
        agentManager,
        agentStorage,
        agentId: snapshot.id,
        prompt: "hello",
        sessionMode: "code",
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentModeUnavailableError);
  } finally {
    await agentManager.closeAgent(snapshot.id);
    rmSync(workdir, { recursive: true, force: true });
  }
});
