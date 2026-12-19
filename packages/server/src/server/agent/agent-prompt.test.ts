import { expect, test, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import {
  AgentModeUnavailableError,
  sendPreparedPromptToAgent,
  startAgentRun,
  waitForAgentRunStartWithTimeout,
} from "./agent-prompt.js";
import { AgentStorage } from "./agent-storage.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import type {
  AgentClient,
  AgentMode,
  AgentPromptInput,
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
 * Session that reproduces the production failure where a provider still holds its
 * previous turn: every accepted prompt ends in turn_failed with the provider's
 * "already has an active turn" rejection. `stuck: false` completes normally.
 */
class BusyTurnAgentSession implements AgentSession {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly id = randomUUID();
  readonly prompts: string[] = [];
  readonly events: Array<{ type: string }> = [];
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();

  constructor(private readonly stuck: boolean) {}

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    this.prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
    const turnId = randomUUID();
    setTimeout(() => {
      this.pushEvent({ type: "turn_started", provider: this.provider, turnId });
      if (this.stuck) {
        // The exact rejection captured from MiniMax Code in daemon.log.
        this.pushEvent({
          type: "turn_failed",
          provider: this.provider,
          turnId,
          error:
            "Internal error: MiniMax Code Runtime failed: Session already has an active Turn. " +
            "Use queue send to deliver the message after it.",
          code: "-32603",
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
    this.events.push({ type: event.type });
    for (const callback of this.subscribers) {
      callback(event);
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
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
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {}

  async close(): Promise<void> {}
}

class BusyTurnAgentClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = RUN_START_TEST_CAPABILITIES;
  readonly sessions: BusyTurnAgentSession[] = [];
  resumeCount = 0;

  /**
   * Per-session-number stuck plan: session 0 is the wedge; later entries say
   * whether the regenerated sessions (reload, redelivery) accept prompts.
   */
  constructor(private readonly stuckPlan: boolean[]) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(): Promise<AgentSession> {
    const session = new BusyTurnAgentSession(this.stuckPlan[this.sessions.length] ?? false);
    this.sessions.push(session);
    return session;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async resumeSession(): Promise<AgentSession> {
    this.resumeCount += 1;
    return await this.createSession();
  }
}

/** Resolves with the first terminal turn event the iterator emits. */
async function firstTerminalTurnEvent(
  iterator: AsyncGenerator<AgentStreamEvent>,
): Promise<AgentStreamEvent> {
  for await (const event of iterator) {
    if (
      event.type === "turn_completed" ||
      event.type === "turn_failed" ||
      event.type === "turn_canceled"
    ) {
      return event;
    }
  }
  throw new Error("run ended without a terminal turn event");
}

test("a busy turn retry stops after one reload when the regenerated session rejects again", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-busy-turn-recovery-"));
  // Every session this provider hands out is wedged; recovery must not loop.
  const stuckClient = new BusyTurnAgentClient([true, true]);
  const logger = createTestLogger();
  const agentManager = new AgentManager({ clients: { codex: stuckClient }, logger });
  let snapshot!: Awaited<ReturnType<typeof agentManager.createAgent>>;

  try {
    snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    await startAgentRun(agentManager, snapshot.id, "first", logger);

    // The reload-and-redeliver runs to completion: two sessions, one reload.
    await vi.waitFor(() => {
      expect(stuckClient.resumeCount).toBe(1);
      expect(stuckClient.sessions).toHaveLength(2);
    });

    // The regenerated session rejects with the busy-turn error again; the
    // redelivery scores that failure and recovery does not schedule a second reload.
    await vi.waitFor(() => {
      expect(stuckClient.sessions[1]?.prompts).toEqual(["first"]);
      expect(
        stuckClient.sessions[1]?.events.filter((event) => event.type === "turn_failed"),
      ).toHaveLength(1);
    });
    expect(stuckClient.resumeCount).toBe(1);
  } finally {
    await agentManager.closeAgent(snapshot.id).catch(() => undefined);
    void agentManager.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt rejected for a stuck provider turn reloads the session and redelivers the prompt once", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "agent-busy-turn-recovery-"));
  // Session 0 is wedged; the reloaded session accepts prompts normally.
  const stuckClient = new BusyTurnAgentClient([true, false]);
  const logger = createTestLogger();
  const agentManager = new AgentManager({
    clients: { codex: stuckClient },
    logger,
  });
  let snapshot!: Awaited<ReturnType<typeof agentManager.createAgent>>;

  try {
    snapshot = await agentManager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });

    const dispatched = await startAgentRun(agentManager, snapshot.id, "first", logger);
    expect(dispatched).toMatchObject({ disposition: "turn_started" });

    // Recovery runs in the background after the original run scores its busy-turn
    // failure: the session reload from persistence happens on its own.
    await vi.waitFor(() => {
      expect(stuckClient.resumeCount).toBe(1);
      expect(agentManager.getAgent(snapshot.id)?.lifecycle).not.toBe("running");
    });

    const secondRun = agentManager.streamAgent(snapshot.id, "continue");
    await expect(firstTerminalTurnEvent(secondRun)).resolves.toMatchObject({
      type: "turn_completed",
    });

    // The redelivery went to the reloaded session exactly once.
    expect(stuckClient.sessions).toHaveLength(2);
    expect(stuckClient.resumeCount).toBe(1);
    expect(stuckClient.sessions[0]?.prompts).toContain("first");
    expect(stuckClient.sessions[1]?.prompts).toEqual(["first", "continue"]);
  } finally {
    await agentManager.closeAgent(snapshot.id).catch(() => undefined);
    void agentManager.flush().catch(() => undefined);
    rmSync(workdir, { recursive: true, force: true });
  }
});

/**
 * A controller that reports a newer run in flight, so the recovery of the
 * failed run has to step aside.
 *
 * The failed run released its slot before the recovery starts, so a prompt
 * sent in that window is the newest intent. Reloading the session under it
 * would cancel that newer run, and redelivering the failed prompt would
 * replace it.
 */
class SupersededRunController {
  reloadCount = 0;
  redelivered: string[] = [];
  /** How often the recovery asked whether a newer run took over. */
  inFlightChecks = 0;

  getAgent() {
    return null;
  }
  tryRunOutOfBand() {
    return false;
  }
  hasInFlightRun() {
    this.inFlightChecks += 1;
    return true;
  }
  reloadStalePluginSession() {
    return false;
  }
  replaceAgentRun() {
    throw new Error("the recovery must not replace the newer run");
  }
  steerOrReplaceActiveTurn() {
    return { status: "inactive" as const };
  }
  streamAgent() {
    return this.failingIterator();
  }
  async reloadAgentSession() {
    this.reloadCount += 1;
    return null;
  }
  private failingIterator(): AsyncGenerator<AgentStreamEvent> {
    const events: AgentStreamEvent[] = [
      {
        type: "turn_failed",
        provider: "codex",
        turnId: "turn-1",
        error:
          "Internal error: MiniMax Code Runtime failed: Session already has an active Turn. " +
          "Use queue send to deliver the message after it.",
        code: "-32603",
      },
    ];
    return (async function* () {
      for (const event of events) {
        yield event;
      }
    })();
  }
}

test("a busy turn recovery steps aside when a newer run took over the agent", async () => {
  const controller = new SupersededRunController();

  await startAgentRun(
    controller as unknown as Parameters<typeof startAgentRun>[0],
    "agent-1",
    "first",
    createTestLogger(),
  );

  // The recovery belongs to the run that failed. A newer run already owns the
  // agent, so the session is not reloaded under it and the failed prompt is
  // not redelivered over it.
  await vi.waitFor(() => {
    expect(controller.inFlightChecks).toBeGreaterThan(0);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(controller.reloadCount).toBe(0);
});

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
