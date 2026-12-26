import { randomUUID } from "node:crypto";

import {
  getAgentStreamEventTurnId,
  type AgentStreamEvent,
  type TimelineDelivery,
} from "./agent-sdk-types.js";

export interface ForegroundTurnWaiter {
  turnId: string;
  callback: (event: AgentStreamEvent) => void;
  settled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

type ForegroundRunStart =
  | { status: "pending" }
  | { status: "started"; turnId: string }
  | { status: "failed"; error: string; stale?: true };

export interface SessionEvent {
  event: AgentStreamEvent;
  delivery?: TimelineDelivery;
}

export interface PendingForegroundRun {
  token: string;
  kind: "foreground";
  notificationOnly: boolean;
  /** Source agent IDs when every prompt admitted to this run is an `agent-notification`; null otherwise. */
  notificationOnlySources: Set<string> | null;
  /** A rewind holds the run as a lock and never starts a turn, so it stages events it never replays. */
  holdsRewind: boolean;
  stagedEvents: SessionEvent[];
  start: ForegroundRunStart;
  turnStartedPromise: Promise<void>;
  resolveTurnStarted: () => void;
  settled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

export interface AutonomousAgentRun {
  token: string;
  kind: "autonomous";
  turnId: string | null;
  started: true;
  settled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
}

export type TrackedAgentRun = PendingForegroundRun | AutonomousAgentRun;

export interface ForegroundRunAgentState {
  foregroundTurnWaiters: Set<ForegroundTurnWaiter>;
  finalizedForegroundTurnIds: Set<string>;
}

const MAX_RETAINED_NOTIFICATION_TURN_IDS = 50;
const MAX_RETAINED_NOTIFICATION_AGENTS = 200;

export class AgentRunState {
  private readonly runs = new Map<string, TrackedAgentRun>();
  private readonly notificationOnlyTurnSources = new Map<string, Map<string, Set<string>>>();

  createPendingRun(
    agentId: string,
    options?: {
      notificationOnly?: boolean;
      notificationOnlySources?: Iterable<string> | null;
      holdsRewind?: boolean;
    },
  ): PendingForegroundRun {
    let sources: Set<string> | null = null;
    if (options?.notificationOnlySources != null) {
      sources = new Set(options.notificationOnlySources);
    } else if (options?.notificationOnly) {
      sources = new Set<string>();
    }
    const pendingRun = createPendingForegroundRun({
      notificationOnly: sources !== null,
      notificationOnlySources: sources,
      holdsRewind: options?.holdsRewind ?? false,
    });
    this.runs.set(agentId, pendingRun);
    return pendingRun;
  }

  markHasRealWork(agentId: string): void {
    const run = this.runs.get(agentId);
    if (run?.kind === "foreground") {
      run.notificationOnly = false;
      run.notificationOnlySources = null;
    }
  }

  noteSteeredNotificationSources(agentId: string, sources: Iterable<string> | null): void {
    if (sources === null) {
      this.markHasRealWork(agentId);
      return;
    }
    const run = this.runs.get(agentId);
    if (run?.kind === "foreground" && run.notificationOnlySources !== null) {
      for (const sourceId of sources) run.notificationOnlySources.add(sourceId);
    }
  }

  isNotificationOnlyRun(agentId: string): boolean {
    const run = this.runs.get(agentId);
    return run?.kind === "foreground" && run.notificationOnly;
  }

  /** True when the active run was triggered solely by notifications from agents in `excludedSourceIds`. */
  isRunTriggeredOnlyByNotificationFrom(
    agentId: string,
    excludedSourceIds: ReadonlySet<string>,
  ): boolean {
    const run = this.runs.get(agentId);
    if (
      run?.kind !== "foreground" ||
      !run.notificationOnlySources ||
      run.notificationOnlySources.size === 0
    ) {
      return false;
    }
    for (const sourceId of run.notificationOnlySources) {
      if (!excludedSourceIds.has(sourceId)) return false;
    }
    return true;
  }

  wasTurnNotificationOnly(agentId: string, turnId: string): boolean {
    return this.notificationOnlyTurnSources.get(agentId)?.has(turnId) ?? false;
  }

  /** True when `turnId` was triggered solely by agent-notifications from `subscriberAgentId`. */
  wasTurnTriggeredOnlyByNotificationFrom(
    agentId: string,
    turnId: string,
    subscriberAgentId: string,
  ): boolean {
    const sources = this.notificationOnlyTurnSources.get(agentId)?.get(turnId);
    return sources !== undefined && sources.size === 1 && sources.has(subscriberAgentId);
  }

  discardAgentHistory(agentId: string): void {
    this.notificationOnlyTurnSources.delete(agentId);
  }

  private rememberNotificationOnlyTurn(
    agentId: string,
    turnId: string,
    sources: Set<string>,
  ): void {
    let turns = this.notificationOnlyTurnSources.get(agentId);
    if (turns) {
      // Refresh LRU position while updating this agent's entry.
      this.notificationOnlyTurnSources.delete(agentId);
    } else {
      turns = new Map();
    }
    this.notificationOnlyTurnSources.set(agentId, turns);
    turns.set(turnId, new Set(sources));
    if (turns.size > MAX_RETAINED_NOTIFICATION_TURN_IDS) {
      const oldestTurn = turns.keys().next().value;
      if (oldestTurn) {
        turns.delete(oldestTurn);
      }
    }
    if (this.notificationOnlyTurnSources.size > MAX_RETAINED_NOTIFICATION_AGENTS) {
      const oldestAgent = this.notificationOnlyTurnSources.keys().next().value;
      if (oldestAgent) {
        this.notificationOnlyTurnSources.delete(oldestAgent);
      }
    }
  }

  getPendingRun(agentId: string): PendingForegroundRun | null {
    const run = this.runs.get(agentId);
    return run?.kind === "foreground" ? run : null;
  }

  settleForegroundStart(
    run: PendingForegroundRun,
    start: Exclude<ForegroundRunStart, { status: "pending" }>,
  ): void {
    run.start = start;
    if (start.status === "started") {
      run.resolveTurnStarted();
    }
  }

  /**
   * Resolves once the agent's foreground run has a turn id or has ended. A failed start
   * resolves only once its run is cleared, so callers never see a failed run still tracked.
   */
  async waitForForegroundStart(agentId: string): Promise<void> {
    const run = this.getPendingRun(agentId);
    if (!run || run.start.status === "started") {
      return;
    }
    await Promise.race([run.turnStartedPromise, run.settledPromise]);
  }

  hasPendingRun(agentId: string): boolean {
    return this.getPendingRun(agentId) !== null;
  }

  getRun(agentId: string): TrackedAgentRun | null {
    return this.runs.get(agentId) ?? null;
  }

  hasRun(agentId: string): boolean {
    return this.runs.has(agentId);
  }

  getTurnId(agentId: string): string | null {
    const run = this.runs.get(agentId);
    if (!run) return null;
    if (run.kind === "autonomous") return run.turnId;
    return run.start.status === "started" ? run.start.turnId : null;
  }

  trackAutonomousRun(agentId: string, turnId: string | null): TrackedAgentRun {
    const current = this.runs.get(agentId);
    if (current) {
      return current;
    }

    const run: AutonomousAgentRun = {
      ...createTrackedRunState(),
      kind: "autonomous",
      turnId,
      started: true,
    };
    this.runs.set(agentId, run);
    return run;
  }

  settleTerminalRun(
    agentId: string,
    turnId: string | undefined,
    recordedTurnId: string | undefined = turnId,
  ): void {
    const run = this.runs.get(agentId);
    if (!run) {
      return;
    }
    if (
      run.kind === "foreground" &&
      (run.start.status !== "started" || run.start.turnId !== turnId)
    ) {
      return;
    }
    if (
      run.kind === "autonomous" &&
      run.turnId !== null &&
      turnId !== undefined &&
      run.turnId !== turnId
    ) {
      return;
    }

    const rememberedTurnId = turnId ?? recordedTurnId;
    if (run.kind === "foreground" && run.notificationOnly && rememberedTurnId) {
      this.rememberNotificationOnlyTurn(
        agentId,
        rememberedTurnId,
        run.notificationOnlySources ?? new Set(),
      );
    }

    this.clearRun(agentId, run);
  }

  settleForegroundRun(agentId: string, token: string): void {
    const run = this.runs.get(agentId);
    if (run?.kind !== "foreground" || run.token !== token) {
      return;
    }

    const turnId = run.start.status === "started" ? run.start.turnId : undefined;
    if (run.notificationOnly && turnId) {
      this.rememberNotificationOnlyTurn(agentId, turnId, run.notificationOnlySources ?? new Set());
    }

    this.clearRun(agentId, run);
  }

  clearAgentRun(agentId: string): void {
    const run = this.runs.get(agentId);
    if (run) {
      this.clearRun(agentId, run);
    }
  }

  createTurnStream(turnId: string): ForegroundTurnStream {
    return new ForegroundTurnStream(turnId);
  }

  addWaiter(agent: ForegroundRunAgentState, waiter: ForegroundTurnWaiter): void {
    agent.foregroundTurnWaiters.add(waiter);
  }

  deleteWaiter(agent: ForegroundRunAgentState, waiter: ForegroundTurnWaiter): void {
    agent.foregroundTurnWaiters.delete(waiter);
    this.settleWaiter(waiter);
  }

  settleWaiter(waiter: ForegroundTurnWaiter): void {
    if (waiter.settled) {
      return;
    }
    waiter.settled = true;
    waiter.resolveSettled();
  }

  getMatchingWaiters(
    agent: ForegroundRunAgentState,
    turnId: string | undefined,
  ): ForegroundTurnWaiter[] {
    if (turnId == null) {
      return [];
    }

    return Array.from(agent.foregroundTurnWaiters).filter(
      (waiter) => waiter.turnId === turnId && !waiter.settled,
    );
  }

  notifyWaiters(
    waiters: Iterable<ForegroundTurnWaiter>,
    event: AgentStreamEvent,
    options: { terminal: boolean },
  ): void {
    for (const waiter of waiters) {
      waiter.callback(event);
      if (options.terminal) {
        this.settleWaiter(waiter);
      }
    }
  }

  notifyAgentWaiters(
    agent: ForegroundRunAgentState,
    event: AgentStreamEvent,
    options?: { terminal?: boolean },
  ): void {
    const waiters = this.getMatchingWaiters(agent, getAgentStreamEventTurnId(event));
    this.notifyWaiters(waiters, event, { terminal: options?.terminal ?? false });
  }

  cancelWaiters(
    agent: ForegroundRunAgentState,
    createEvent: (turnId: string) => AgentStreamEvent,
  ): void {
    for (const waiter of agent.foregroundTurnWaiters) {
      waiter.callback(createEvent(waiter.turnId));
      this.settleWaiter(waiter);
    }
    agent.foregroundTurnWaiters.clear();
  }

  rememberFinalizedTurn(agent: ForegroundRunAgentState, turnId: string): void {
    agent.finalizedForegroundTurnIds.add(turnId);
    if (agent.finalizedForegroundTurnIds.size <= 50) {
      return;
    }

    const oldest = agent.finalizedForegroundTurnIds.values().next().value;
    if (oldest) {
      agent.finalizedForegroundTurnIds.delete(oldest);
    }
  }

  hasFinalizedTurn(agent: ForegroundRunAgentState, turnId: string): boolean {
    return agent.finalizedForegroundTurnIds.has(turnId);
  }

  private clearRun(agentId: string, run: TrackedAgentRun): void {
    this.runs.delete(agentId);
    settleTrackedRun(run);
  }
}

const TURN_STREAM_QUEUE_COMPACT_THRESHOLD = 64;

export class ForegroundTurnStream {
  private queue: Array<AgentStreamEvent | undefined> = [];
  private queueHead = 0;
  private queueResolve: (() => void) | null = null;

  readonly waiter: ForegroundTurnWaiter;

  constructor(turnId: string) {
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolvePromise) => {
      resolveSettled = resolvePromise;
    });

    this.waiter = {
      turnId,
      settled: false,
      settledPromise,
      resolveSettled,
      callback: (event) => {
        this.queue.push(event);
        this.wake();
      },
    };
  }

  async *events(
    isTerminalEvent: (event: AgentStreamEvent) => boolean,
  ): AsyncGenerator<AgentStreamEvent> {
    let done = false;
    while (!done) {
      while (this.queueHead < this.queue.length) {
        const event = this.dequeue()!;
        yield event;
        if (isTerminalEvent(event)) {
          done = true;
          break;
        }
      }

      if (!done && this.queueHead >= this.queue.length) {
        if (this.waiter.settled) {
          break;
        }
        await new Promise<void>((resolvePromise) => {
          this.queueResolve = resolvePromise;
        });
      }
    }
  }

  private dequeue(): AgentStreamEvent | undefined {
    if (this.queueHead >= this.queue.length) {
      return undefined;
    }

    const event = this.queue[this.queueHead]!;
    this.queue[this.queueHead] = undefined;
    this.queueHead += 1;

    if (this.queueHead === this.queue.length) {
      this.queue.length = 0;
      this.queueHead = 0;
    } else if (
      this.queueHead >= TURN_STREAM_QUEUE_COMPACT_THRESHOLD &&
      this.queueHead * 2 >= this.queue.length
    ) {
      this.queue = this.queue.slice(this.queueHead);
      this.queueHead = 0;
    }

    return event;
  }

  private wake(): void {
    if (!this.queueResolve) {
      return;
    }

    this.queueResolve();
    this.queueResolve = null;
  }
}

function createPendingForegroundRun({
  notificationOnly,
  notificationOnlySources,
  holdsRewind,
}: {
  notificationOnly: boolean;
  notificationOnlySources: Set<string> | null;
  holdsRewind: boolean;
}): PendingForegroundRun {
  let resolveTurnStarted!: () => void;
  const turnStartedPromise = new Promise<void>((resolvePromise) => {
    resolveTurnStarted = resolvePromise;
  });
  return {
    ...createTrackedRunState(),
    kind: "foreground",
    notificationOnly,
    notificationOnlySources,
    holdsRewind,
    start: { status: "pending" },
    turnStartedPromise,
    resolveTurnStarted,
    stagedEvents: [],
  };
}

function createTrackedRunState(): {
  token: string;
  settled: boolean;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
} {
  let resolveSettled!: () => void;
  const settledPromise = new Promise<void>((resolvePromise) => {
    resolveSettled = resolvePromise;
  });
  return {
    token: randomUUID(),
    settled: false,
    settledPromise,
    resolveSettled,
  };
}

function settleTrackedRun(run: TrackedAgentRun): void {
  if (run.settled) {
    return;
  }

  run.settled = true;
  run.resolveSettled();
}

/**
 * Follows one sender's prompt to the foreground run that starts it. Each run created for the
 * prompt, including a stale-session retry, is bound here, so `started` settles for this
 * sender's prompt and never for another run the agent tracks.
 */
export class ForegroundPromptStart {
  readonly started: Promise<void>;
  private resolveStarted!: () => void;
  private rejectStarted!: (error: Error) => void;
  private run: PendingForegroundRun | null = null;
  private promptPublished: Promise<void> | null = null;
  private settling = false;
  private done = false;

  constructor(
    private readonly agentId: string,
    readonly admit?: () => boolean,
    readonly switchReservationToken?: string,
  ) {
    this.started = new Promise<void>((resolve, reject) => {
      this.resolveStarted = resolve;
      this.rejectStarted = reject;
    });
    // Steered and fire-and-forget dispatches never wait on the start.
    this.started.catch(() => undefined);
  }

  /** A run was created for this prompt. */
  bind(run: PendingForegroundRun): void {
    this.run = run;
    this.promptPublished = null;
    this.settling = false;
    void Promise.race([run.turnStartedPromise, run.settledPromise]).then(() =>
      this.settle(run, { ended: false }),
    );
  }

  /** Hold `started` until canonical prompt and turn-start broadcast finish. */
  holdStartUntil(ready: Promise<void>): void {
    this.promptPublished = ready;
  }

  /** The prompt's dispatch is over; no further run will be created for it. */
  end(): void {
    this.settle(this.run, { ended: true });
  }

  private settle(run: PendingForegroundRun | null, { ended }: { ended: boolean }): void {
    if (this.done || this.settling || run !== this.run) return;
    if (run?.start.status === "started") {
      const ready = this.promptPublished;
      if (ready) {
        this.promptPublished = null;
        this.settling = true;
        void ready
          .catch(() => undefined)
          .then(() => {
            if (this.done || run !== this.run) return undefined;
            this.settling = false;
            this.done = true;
            this.resolveStarted();
            return undefined;
          });
        return;
      }
      this.done = true;
      this.resolveStarted();
      return;
    }
    // A stale-session failure is retried with a new run; wait for it unless dispatch ended.
    if (run?.start.status === "failed" && run.start.stale && !ended) return;
    this.done = true;
    this.rejectStarted(new Error(this.describeUnstarted(run)));
  }

  private describeUnstarted(run: PendingForegroundRun | null): string {
    if (run?.start.status === "failed") return run.start.error;
    if (run?.settled) {
      return `Agent ${this.agentId} run was canceled before its turn started; its prompt was not delivered`;
    }
    return `Agent ${this.agentId} run finished before starting`;
  }
}
