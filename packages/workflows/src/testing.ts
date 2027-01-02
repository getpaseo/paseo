import type {
  AcceptWorkflowRunInput,
  AcceptWorkflowRunResult,
  ActiveAuthLease,
  AgentRunner,
  AgentStepRequest,
  AgentStepStartResult,
  BeginStepAttemptInput,
  CallWorkflowInput,
  CancelRunInput,
  CancelRunResult,
  Clock,
  FinishRunResult,
  GateResolution,
  GateSink,
  IntegrationConnectionRecord,
  IntegrationConnections,
  IntegrationStorage,
  IntegrationStorageEntry,
  JsonValue,
  ListOpenGatesFilter,
  ListRunsFilter,
  OpenGateInput,
  PauseRunResult,
  ResumeRunResult,
  ResumeStepAttemptOptions,
  SetAttemptExecutionIdResult,
  SettleStepAttemptInput,
  SettleStepAttemptResult,
  StepAttemptRecord,
  StepWaitSpec,
  SuspendedWaitRecord,
  TransitionStateInput,
  TransitionStateResult,
  WorkflowGateRecord,
  WorkflowRunEnd,
  WorkflowRunSnapshot,
  WorkflowStore,
  StepLimitsIR,
  StepLimitWaitReason,
} from "./index.js";
import { isRunOver } from "./internal/step-ending.js";

export interface FakeClock extends Clock {
  advance(ms: number): Date;
  set(date: Date | string | number): Date;
}

/** Deterministic clock for tests and local simulation. */
export function createFakeClock(
  initial: Date | string | number = "2026-01-01T00:00:00.000Z",
): FakeClock {
  let currentMs = new Date(initial).getTime();
  return {
    now(): Date {
      return new Date(currentMs);
    },
    advance(ms: number): Date {
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error("FakeClock.advance requires a non-negative finite ms value");
      }
      currentMs += ms;
      return new Date(currentMs);
    },
    set(date: Date | string | number): Date {
      currentMs = new Date(date).getTime();
      return new Date(currentMs);
    },
  };
}

/** In-memory scoped `IntegrationStorage` with real TTL expiry and serialized locking. */
export function createMemoryIntegrationStorage(clock?: Clock): IntegrationStorage {
  const nowMs = (): number => (clock === undefined ? Date.now() : clock.now().getTime());
  const records = new Map<string, { value: JsonValue; expiresAt?: number }>();
  const lockChains = new Map<string, Promise<void>>();

  const isExpired = (entry: { expiresAt?: number }): boolean =>
    entry.expiresAt !== undefined && nowMs() >= entry.expiresAt;

  return {
    async get<T extends JsonValue = JsonValue>(key: string): Promise<T | undefined> {
      const entry = records.get(key);
      if (entry === undefined || isExpired(entry)) {
        records.delete(key);
        return undefined;
      }
      return structuredClone(entry.value) as T;
    },
    async set(key: string, value: JsonValue, options?: { readonly ttlMs?: number }): Promise<void> {
      const expiresAt = options?.ttlMs !== undefined ? nowMs() + options.ttlMs : undefined;
      records.set(key, { value: structuredClone(value), expiresAt });
    },
    async delete(key: string): Promise<void> {
      records.delete(key);
    },
    async list(prefix = ""): Promise<readonly IntegrationStorageEntry[]> {
      const out: IntegrationStorageEntry[] = [];
      for (const [key, entry] of records.entries()) {
        if (isExpired(entry)) {
          records.delete(key);
          continue;
        }
        if (key.startsWith(prefix)) {
          out.push({ key, value: structuredClone(entry.value) });
        }
      }
      return out;
    },
    async withLock<T>(key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
      const prior = lockChains.get(key) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prior.then(() => current);
      lockChains.set(key, tail);
      await prior;
      try {
        return await fn();
      } finally {
        release();
        if (lockChains.get(key) === tail) {
          lockChains.delete(key);
        }
      }
    },
  };
}

/** In-memory `IntegrationConnections` registry for tests and local daemon runs. */
export function createMemoryIntegrationConnections(
  initial: readonly IntegrationConnectionRecord[] = [],
): IntegrationConnections {
  const list = initial.map((item) => structuredClone(item));
  return {
    async get(connectionNameOrId: string): Promise<IntegrationConnectionRecord | undefined> {
      const found = list.find(
        (item) => item.id === connectionNameOrId || item.name === connectionNameOrId,
      );
      return found === undefined ? undefined : structuredClone(found);
    },
    async list(): Promise<readonly IntegrationConnectionRecord[]> {
      return list.map((item) => structuredClone(item));
    },
  };
}

export interface FakeGateSink extends GateSink {
  readonly opened: WorkflowGateRecord[];
  readonly resolved: WorkflowGateRecord[];
  readonly expired: WorkflowGateRecord[];
}

/** Records all gate lifecycle notifications without mocks. */
export function createFakeGateSink(): FakeGateSink {
  const opened: WorkflowGateRecord[] = [];
  const resolved: WorkflowGateRecord[] = [];
  const expired: WorkflowGateRecord[] = [];
  return {
    opened,
    resolved,
    expired,
    async onGateOpened(gate: WorkflowGateRecord): Promise<void> {
      opened.push(structuredClone(gate));
    },
    async onGateResolved(gate: WorkflowGateRecord): Promise<void> {
      resolved.push(structuredClone(gate));
    },
    async onGateExpired(gate: WorkflowGateRecord): Promise<void> {
      expired.push(structuredClone(gate));
    },
  };
}

export type FakeAgentHandler = (
  request: AgentStepRequest,
) => Promise<AgentStepStartResult> | AgentStepStartResult;

export interface CancelledAgentRecord {
  readonly executionId: string;
  readonly reason: string;
}

export interface FakeAgentRunner extends AgentRunner {
  readonly requests: AgentStepRequest[];
  readonly cancelled: CancelledAgentRecord[];
  setHandler(handler: FakeAgentHandler): void;
}

/** Programmable fake `AgentRunner` with full call recording and zero mocks. */
export function createFakeAgentRunner(initialHandler?: FakeAgentHandler): FakeAgentRunner {
  const requests: AgentStepRequest[] = [];
  const cancelled: CancelledAgentRecord[] = [];
  let handler: FakeAgentHandler =
    initialHandler ??
    (() => ({
      status: "completed",
      outcome: "ok",
    }));

  return {
    requests,
    cancelled,
    setHandler(next: FakeAgentHandler): void {
      handler = next;
    },
    async start(request: AgentStepRequest): Promise<AgentStepStartResult> {
      requests.push(structuredClone(request));
      return handler(request);
    },
    async cancel(executionId: string, reason: string): Promise<void> {
      cancelled.push({ executionId, reason });
    },
  };
}

interface MutableRun {
  id: string;
  workflowId: string;
  status: WorkflowRunSnapshot["status"];
  key?: string;
  inputs: Record<string, JsonValue>;
  event?: WorkflowRunSnapshot["event"];
  currentState: string;
  loopCounts: Record<string, number>;
  attempts: MutableAttempt[];
  lastGate?: WorkflowRunSnapshot["lastGate"];
  finishOutcome?: string;
  terminalReason?: string;
  terminalOutputs?: WorkflowRunSnapshot["terminalOutputs"];
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
  /** The order runs ended in, which is what "finished last" means for a key. */
  finishSeq?: number;
  /** Final-step end deferred while the run is paused; committed by `resumeRun`. */
  pendingEnd?: WorkflowRunEnd;
}

interface MutableAttempt {
  id: string;
  runId: string;
  stepId: string;
  attempt: number;
  executionId: string;
  status: StepAttemptRecord["status"];
  outcome?: string;
  output?: StepAttemptRecord["output"];
  error?: string;
  wait?: StepWaitSpec;
  activeLeases: ActiveAuthLease[];
  startedAt: Date;
  finishedAt?: Date;
  /** When it last entered `running`. Unset while parked on a `pending` wait: that is no start. */
  admittedAt?: Date;
}

interface SettleableTarget {
  readonly run: MutableRun;
  readonly attempt: MutableAttempt;
  readonly gate?: MutableGate;
}

/** Retry for an attempt held by `concurrency`, should its wakeup be lost. */
const CONCURRENCY_RETRY_MS = 60_000;

interface MutableGate {
  id: string;
  runId: string;
  workflowId: string;
  stepId: string;
  attemptId: string;
  title: string;
  summary?: string;
  recommended?: string;
  choices: WorkflowGateRecord["choices"];
  status: WorkflowGateRecord["status"];
  openedAt: Date;
  expiresAt?: Date;
  resolution?: GateResolution;
}

function cloneRun({
  attempts,
  finishSeq: _finishSeq,
  pendingEnd: _pendingEnd,
  ...run
}: MutableRun): WorkflowRunSnapshot {
  return { ...structuredClone(run), attempts: attempts.map(cloneAttempt) };
}

function cloneAttempt(attempt: MutableAttempt): StepAttemptRecord {
  const { admittedAt: _admittedAt, ...record } = attempt;
  return structuredClone(record);
}

function cloneGate(gate: MutableGate): WorkflowGateRecord {
  return structuredClone(gate);
}

/**
 * Full in-memory implementation of `WorkflowStore`.
 * Suitable both for zero-mock unit/contract tests and as the foundation for local daemon execution.
 */
export function createMemoryWorkflowStore(): WorkflowStore {
  let runSeq = 0;
  let attemptSeq = 0;
  let gateSeq = 0;
  let finishSeq = 0;

  const runs = new Map<string, MutableRun>();
  const attemptsById = new Map<string, MutableAttempt>();
  const gates = new Map<string, MutableGate>();

  const runsOfKey = (workflowId: string, key: string): MutableRun[] =>
    [...runs.values()].filter((run) => run.workflowId === workflowId && run.key === key);

  const findActiveRun = (workflowId: string, key: string): MutableRun | undefined =>
    runsOfKey(workflowId, key).find((run) => !isRunOver(run.status) && run.status !== "queued");

  const findLastFinishedRun = (workflowId: string, key: string): MutableRun | undefined =>
    runsOfKey(workflowId, key)
      .filter((run) => isRunOver(run.status))
      .sort((left, right) => (right.finishSeq ?? 0) - (left.finishSeq ?? 0))[0];

  const attemptsOfStep = (workflowId: string, stepId: string): MutableAttempt[] =>
    [...attemptsById.values()].filter(
      (attempt) => attempt.stepId === stepId && runs.get(attempt.runId)?.workflowId === workflowId,
    );

  /** An ended run holds no place, even if the store could no longer close its attempt. */
  const holdsPlace = (attempt: MutableAttempt): boolean => {
    const run = runs.get(attempt.runId);
    return attempt.status === "running" && run !== undefined && !isRunOver(run.status);
  };

  /** The wait that holds this attempt back, if a limit does. */
  const limitWait = (
    workflowId: string,
    attempt: MutableAttempt,
    limits: StepLimitsIR,
    now: Date,
  ): StepWaitSpec | undefined => {
    const others = attemptsOfStep(workflowId, attempt.stepId).filter((other) => other !== attempt);
    const { concurrency, pace } = limits;
    if (concurrency !== undefined && others.filter(holdsPlace).length >= concurrency) {
      const wakeAt = new Date(now.getTime() + CONCURRENCY_RETRY_MS);
      return { kind: "pending", reason: "step_concurrency_limit", wakeAt };
    }
    if (pace === undefined) {
      return undefined;
    }
    const windowStart = now.getTime() - pace.windowMs;
    const starts = others
      .flatMap((other) => {
        if (other.admittedAt === undefined) {
          return [];
        }
        return [other.admittedAt.getTime()];
      })
      .filter((startedAt) => startedAt > windowStart && startedAt <= now.getTime())
      .sort((left, right) => left - right);
    if (starts.length < pace.max) {
      return undefined;
    }
    const wakeAt = new Date(starts[0]! + pace.windowMs);
    return { kind: "pending", reason: "step_pace_limit", wakeAt };
  };

  /** Adds an attempt that has not been admitted yet. */
  const addAttempt = (
    run: MutableRun,
    stepId: string,
    count: number,
    now: Date,
  ): MutableAttempt => {
    const id = `att_${++attemptSeq}`;
    const attempt: MutableAttempt = {
      id,
      runId: run.id,
      stepId,
      attempt: count,
      executionId: `exec_${attemptSeq}`,
      status: "waiting",
      activeLeases: [],
      startedAt: new Date(now.getTime()),
    };
    run.attempts.push(attempt);
    run.updatedAt = new Date(now.getTime());
    attemptsById.set(id, attempt);
    return attempt;
  };

  /** The one way an attempt starts, new or resumed. With `limits`, one over a limit is parked. */
  const admit = (
    run: MutableRun,
    attempt: MutableAttempt,
    limits: StepLimitsIR | undefined,
    now: Date,
  ): void => {
    const wait = limits === undefined ? undefined : limitWait(run.workflowId, attempt, limits, now);
    if (wait === undefined) {
      attempt.status = "running";
      attempt.wait = undefined;
      attempt.startedAt = new Date(now.getTime());
      attempt.admittedAt = new Date(now.getTime());
    } else {
      attempt.status = "waiting";
      attempt.wait = wait;
      attempt.admittedAt = undefined;
    }
    run.status = wait === undefined ? "running" : "waiting";
    run.currentState = attempt.stepId;
  };

  const createRun = (input: AcceptWorkflowRunInput, status: "queued" | "running"): MutableRun => {
    const run: MutableRun = {
      id: `run_${++runSeq}`,
      workflowId: input.workflowId,
      status,
      key: input.key,
      inputs: structuredClone(input.inputs) as Record<string, JsonValue>,
      event: input.event === undefined ? undefined : structuredClone(input.event),
      currentState: input.initialState,
      loopCounts: {},
      attempts: [],
      createdAt: new Date(input.now.getTime()),
      updatedAt: new Date(input.now.getTime()),
    };
    runs.set(run.id, run);
    return run;
  };

  const markEnded = (run: MutableRun, now: Date): void => {
    run.updatedAt = new Date(now.getTime());
    run.completedAt = new Date(now.getTime());
    run.finishSeq = ++finishSeq;
  };

  const cancelOpenGates = (runId: string): void => {
    for (const gate of gates.values()) {
      if (gate.runId === runId && gate.status === "open") {
        gate.status = "cancelled";
      }
    }
  };

  const cancelLiveAttempts = (run: MutableRun, reason: string, now: Date): string[] => {
    const cancelledExecutions: string[] = [];
    for (const attempt of run.attempts) {
      if (attempt.status === "running") {
        cancelledExecutions.push(attempt.executionId);
      }
      if (attempt.status === "running" || attempt.status === "waiting") {
        attempt.status = "cancelled";
        attempt.error = reason;
        attempt.wait = undefined;
        attempt.finishedAt = new Date(now.getTime());
      }
    }
    return cancelledExecutions;
  };

  /**
   * Cancels a run for the one replacing it, and moves the callers waiting on it over. Returns the
   * executions this cut short.
   */
  const supersede = (old: MutableRun, next: MutableRun, now: Date): string[] => {
    const cancelledExecutions = cancelLiveAttempts(old, "superseded_by_new_run", now);
    cancelOpenGates(old.id);
    old.status = "cancelled";
    old.terminalReason = "superseded_by_new_run";
    old.pendingEnd = undefined;
    markEnded(old, now);
    for (const attempt of attemptsById.values()) {
      if (attempt.wait?.kind === "workflow" && attempt.wait.targetRunId === old.id) {
        attempt.wait = { ...attempt.wait, targetRunId: next.id };
      }
    }
    return cancelledExecutions;
  };

  const accept = (input: AcceptWorkflowRunInput): AcceptWorkflowRunResult => {
    const { workflowId, key, onConflict } = input;
    const active = key === undefined ? undefined : findActiveRun(workflowId, key);
    if (active !== undefined) {
      if (onConflict.active === "keep") {
        return { action: "kept", run: cloneRun(active) };
      }
      if (onConflict.active === "queue") {
        return { action: "queued", run: cloneRun(createRun(input, "queued")) };
      }
      const run = createRun(input, "running");
      const cancelledExecutions = supersede(active, run, input.now);
      return {
        action: "replaced",
        run: cloneRun(run),
        cancelledRun: cloneRun(active),
        cancelledExecutions,
      };
    }
    if (key !== undefined && onConflict.success === "keep") {
      const last = findLastFinishedRun(workflowId, key);
      if (last?.status === "succeeded") {
        return { action: "kept", run: cloneRun(last) };
      }
    }
    return { action: "started", run: cloneRun(createRun(input, "running")) };
  };

  const suspend = (
    run: MutableRun,
    attempt: MutableAttempt,
    wait: StepWaitSpec,
    now: Date,
  ): void => {
    run.status = "waiting";
    run.currentState = attempt.stepId;
    run.updatedAt = new Date(now.getTime());
    attempt.status = "waiting";
    attempt.wait = structuredClone(wait);
    if (wait.kind === "pending") {
      attempt.admittedAt = undefined;
    }
  };

  const waitsOn = (targetRunId: string): SuspendedWaitRecord[] => {
    const result: SuspendedWaitRecord[] = [];
    for (const attempt of attemptsById.values()) {
      const { wait } = attempt;
      if (
        attempt.status === "waiting" &&
        wait?.kind === "workflow" &&
        wait.targetRunId === targetRunId &&
        runs.get(attempt.runId)?.status === "waiting"
      ) {
        result.push({
          runId: attempt.runId,
          attemptId: attempt.id,
          stepId: attempt.stepId,
          wait: structuredClone(wait),
        });
      }
    }
    return result;
  };

  /** Gives the key to its oldest queued run, unless an active run still holds it. */
  const promote = (ended: MutableRun, now: Date): WorkflowRunSnapshot | undefined => {
    const { workflowId, key } = ended;
    if (key === undefined || findActiveRun(workflowId, key) !== undefined) {
      return undefined;
    }
    const next = runsOfKey(workflowId, key).find((run) => run.status === "queued");
    if (next === undefined) {
      return undefined;
    }
    next.status = "running";
    next.updatedAt = new Date(now.getTime());
    return cloneRun(next);
  };

  const endRun = (run: MutableRun, end: WorkflowRunEnd, now: Date): FinishRunResult => {
    cancelOpenGates(run.id);
    run.pendingEnd = undefined;
    run.status = end.status;
    run.finishOutcome = end.finishOutcome;
    run.terminalReason = end.terminalReason;
    run.terminalOutputs =
      end.terminalOutputs === undefined ? undefined : structuredClone(end.terminalOutputs);
    markEnded(run, now);
    const waitingCallers = waitsOn(run.id);
    const promotedRun = promote(run, now);
    return { run: cloneRun(run), waitingCallers, promotedRun };
  };

  const findOpenGateForAttempt = (
    runId: string,
    attemptId: string,
    gateId: string,
  ): MutableGate | undefined => {
    const gate = gates.get(gateId);
    if (gate === undefined || gate.status !== "open") {
      return undefined;
    }
    return gate.runId === runId && gate.attemptId === attemptId ? gate : undefined;
  };

  const findSettleableTarget = (input: SettleStepAttemptInput): SettleableTarget | undefined => {
    const run = runs.get(input.runId);
    const allowPaused = input.allowPaused ?? true;
    const statusOk =
      run !== undefined &&
      (run.status === "running" ||
        run.status === "waiting" ||
        (run.status === "paused" && allowPaused));
    if (!statusOk) {
      return undefined;
    }
    const attempt = attemptsById.get(input.attemptId);
    if (
      attempt?.runId !== input.runId ||
      (attempt.status !== "running" && attempt.status !== "waiting")
    ) {
      return undefined;
    }
    if (
      input.expectedTargetRunId !== undefined &&
      (attempt.status !== "waiting" ||
        attempt.wait?.kind !== "workflow" ||
        attempt.wait.targetRunId !== input.expectedTargetRunId)
    ) {
      return undefined;
    }
    if (input.gate === undefined) {
      return { run, attempt };
    }
    const gate = findOpenGateForAttempt(input.runId, input.attemptId, input.gate.gateId);
    return gate === undefined ? undefined : { run, attempt, gate };
  };

  const applyGateSettlement = (
    run: MutableRun,
    gate: MutableGate,
    settlement: NonNullable<SettleStepAttemptInput["gate"]>,
  ): WorkflowGateRecord => {
    if (settlement.status === "resolved") {
      const { resolution } = settlement;
      gate.status = "resolved";
      gate.resolution = {
        choice: resolution.choice,
        note: resolution.note,
        actor: resolution.actor,
        resolvedAt: new Date(resolution.resolvedAt.getTime()),
      };
      run.lastGate = {
        choice: resolution.choice,
        note: resolution.note ?? null,
        actor: resolution.actor ?? null,
      };
    } else {
      gate.status = "expired";
    }
    return cloneGate(gate);
  };

  const applyAttemptOutcome = (
    attempt: MutableAttempt,
    endedAttempt: SettleStepAttemptInput["attempt"],
    now: Date,
  ): void => {
    attempt.status = endedAttempt.status;
    attempt.wait = undefined;
    attempt.finishedAt = new Date(now.getTime());
    if (endedAttempt.status === "completed") {
      attempt.outcome = endedAttempt.outcome;
      attempt.output =
        endedAttempt.output === undefined ? undefined : structuredClone(endedAttempt.output);
    } else if (endedAttempt.status === "failed" || endedAttempt.status === "cancelled") {
      attempt.error = endedAttempt.error;
    }
  };

  const applySettlementNext = (
    run: MutableRun,
    attempt: MutableAttempt,
    next: SettleStepAttemptInput["next"],
    now: Date,
    gate: WorkflowGateRecord | undefined,
  ): SettleStepAttemptResult => {
    switch (next.kind) {
      case "none":
        return { run: cloneRun(run), gate };
      case "retry": {
        const retryAttempt = addAttempt(run, attempt.stepId, attempt.attempt, now);
        retryAttempt.wait = structuredClone(next.wait);
        run.currentState = attempt.stepId;
        if (run.status !== "paused") {
          run.status = "waiting";
        }
        return { run: cloneRun(run), gate };
      }
      case "continue":
        run.currentState = next.stateId;
        if (run.status !== "paused") {
          run.status = "running";
        }
        return { run: cloneRun(run), gate };
      case "end":
        if (run.status === "paused") {
          run.pendingEnd = structuredClone(next.end);
          return { run: cloneRun(run), gate };
        }
        {
          const ended = endRun(run, next.end, now);
          return { run: ended.run, ended, gate };
        }
    }
  };

  return {
    enforcesStepLimits: true,
    supportsStepRetry: true,

    async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
      return accept(input);
    },

    async loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
      const run = runs.get(runId);
      return run === undefined ? undefined : cloneRun(run);
    },

    async listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]> {
      let statuses: Set<WorkflowRunSnapshot["status"]> | undefined;
      if (filter?.status !== undefined) {
        statuses = Array.isArray(filter.status) ? new Set(filter.status) : new Set([filter.status]);
      }
      const result: WorkflowRunSnapshot[] = [];
      for (const run of runs.values()) {
        if (filter?.workflowId !== undefined && run.workflowId !== filter.workflowId) {
          continue;
        }
        if (filter?.key !== undefined && run.key !== filter.key) {
          continue;
        }
        if (statuses !== undefined && !statuses.has(run.status)) {
          continue;
        }
        result.push(cloneRun(run));
      }
      return result;
    },

    async pauseRun(runId: string, now: Date): Promise<PauseRunResult | undefined> {
      const run = runs.get(runId);
      if (run === undefined || (run.status !== "running" && run.status !== "waiting")) {
        return undefined;
      }
      const cancelledExecutions: string[] = [];
      for (const attempt of run.attempts) {
        if (attempt.status === "running") {
          cancelledExecutions.push(attempt.executionId);
          attempt.status = "cancelled";
          attempt.error = "paused";
          attempt.wait = undefined;
          attempt.finishedAt = new Date(now.getTime());
        }
      }
      run.status = "paused";
      run.updatedAt = new Date(now.getTime());
      return { run: cloneRun(run), cancelledExecutions };
    },

    async resumeRun(runId: string, now: Date): Promise<ResumeRunResult | undefined> {
      const run = runs.get(runId);
      if (run === undefined || run.status !== "paused") {
        return undefined;
      }
      if (run.pendingEnd !== undefined) {
        const finished = endRun(run, run.pendingEnd, now);
        return { action: "ended", finished };
      }
      const hasWaitingCurrent = run.attempts.some(
        (attempt) => attempt.stepId === run.currentState && attempt.status === "waiting",
      );
      run.status = hasWaitingCurrent ? "waiting" : "running";
      run.updatedAt = new Date(now.getTime());
      return { action: "resumed", run: cloneRun(run) };
    },

    async cancelRun(input: CancelRunInput): Promise<CancelRunResult | undefined> {
      const run = runs.get(input.runId);
      if (run === undefined || isRunOver(run.status)) {
        return undefined;
      }
      const cancelledExecutions = cancelLiveAttempts(run, input.reason, input.now);
      const finished = endRun(
        run,
        { status: "cancelled", terminalReason: input.reason },
        input.now,
      );
      return { ...finished, cancelledExecutions };
    },

    async transitionState(input: TransitionStateInput): Promise<TransitionStateResult | undefined> {
      const run = runs.get(input.runId);
      if (
        run === undefined ||
        isRunOver(run.status) ||
        !input.expectedStatus.includes(run.status)
      ) {
        return undefined;
      }
      if (input.expectedState !== undefined && run.currentState !== input.expectedState) {
        return undefined;
      }
      if (input.next.kind === "continue") {
        if (run.status !== "paused") {
          run.status = "running";
        }
        run.currentState = input.next.stateId;
        run.updatedAt = new Date(input.now.getTime());
        return { run: cloneRun(run), cancelledExecutions: [] };
      }
      const reason = input.next.end.terminalReason ?? input.next.end.status;
      const cancelledExecutions = cancelLiveAttempts(run, reason, input.now);
      const ended = endRun(run, input.next.end, input.now);
      return { run: ended.run, ended, cancelledExecutions };
    },

    async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      if (run.status !== "running" && run.status !== "waiting") {
        const seq = ++attemptSeq;
        return {
          id: `att_${seq}`,
          runId: run.id,
          stepId: input.stepId,
          attempt: run.loopCounts[input.stepId] ?? 0,
          executionId: `exec_${seq}`,
          status: "cancelled",
          error: run.terminalReason ?? run.status,
          activeLeases: [],
          startedAt: new Date(input.now.getTime()),
          finishedAt: new Date(input.now.getTime()),
        };
      }
      const nextCount = (run.loopCounts[input.stepId] ?? 0) + 1;
      run.loopCounts[input.stepId] = nextCount;
      const attempt = addAttempt(run, input.stepId, nextCount, input.now);
      admit(run, attempt, input.limits, input.now);
      return cloneAttempt(attempt);
    },

    async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
      const attempt = attemptsById.get(attemptId);
      if (attempt === undefined) {
        return;
      }
      attempt.activeLeases = leases.map((lease) => ({ ...lease }));
    },

    async setAttemptExecutionId(
      attemptId: string,
      executionId: string,
    ): Promise<SetAttemptExecutionIdResult> {
      const attempt = attemptsById.get(attemptId);
      if (attempt === undefined) {
        return { active: false, reason: "cancelled" };
      }
      if (
        attempt.status === "completed" ||
        attempt.status === "failed" ||
        attempt.status === "timed_out"
      ) {
        return { active: true };
      }
      if (attempt.executionId !== executionId) {
        attempt.executionId = executionId;
      }
      const run = runs.get(attempt.runId);
      if (attempt.status === "running" && run?.status === "running") {
        return { active: true };
      }
      return {
        active: false,
        reason: attempt.error ?? run?.terminalReason ?? run?.status ?? "cancelled",
      };
    },

    async suspendStepAttempt(
      attemptId: string,
      wait: StepWaitSpec,
      now: Date,
    ): Promise<StepAttemptRecord | undefined> {
      const attempt = attemptsById.get(attemptId);
      const run = attempt === undefined ? undefined : runs.get(attempt.runId);
      if (
        attempt?.status !== "running" ||
        (run?.status !== "waiting" && run?.status !== "running")
      ) {
        return undefined;
      }
      suspend(run, attempt, wait, now);
      return cloneAttempt(attempt);
    },

    async resumeStepAttempt(
      attemptId: string,
      options: ResumeStepAttemptOptions = {},
    ): Promise<StepAttemptRecord | undefined> {
      const attempt = attemptsById.get(attemptId);
      const run = attempt === undefined ? undefined : runs.get(attempt.runId);
      if (
        attempt?.status !== "waiting" ||
        (run?.status !== "waiting" && run?.status !== "running")
      ) {
        return undefined;
      }
      // Without limits or a time, the attempt keeps the start it had.
      const unstated = options.limits === undefined ? attempt.startedAt : new Date();
      const now = options.now ?? unstated;
      admit(run, attempt, options.limits, now);
      if (options.now !== undefined) {
        run.updatedAt = new Date(options.now.getTime());
      }
      return cloneAttempt(attempt);
    },

    async callWorkflow(input: CallWorkflowInput): Promise<AcceptWorkflowRunResult | undefined> {
      const run = runs.get(input.runId);
      const attempt = attemptsById.get(input.attemptId);
      if (
        attempt?.runId !== input.runId ||
        attempt.status !== "running" ||
        (run?.status !== "waiting" && run?.status !== "running")
      ) {
        return undefined;
      }
      const { target } = input;
      const accepted = accept(target);
      const wait: StepWaitSpec = {
        kind: "workflow",
        workflowId: target.workflowId,
        targetRunId: accepted.run.id,
        wakeAt: input.wakeAt,
      };
      suspend(run, attempt, wait, target.now);
      return accepted;
    },

    async settleStepAttempt(
      input: SettleStepAttemptInput,
    ): Promise<SettleStepAttemptResult | undefined> {
      const target = findSettleableTarget(input);
      if (target === undefined) {
        return undefined;
      }
      const settledGate =
        input.gate !== undefined && target.gate !== undefined
          ? applyGateSettlement(target.run, target.gate, input.gate)
          : undefined;
      applyAttemptOutcome(target.attempt, input.attempt, input.now);
      target.run.updatedAt = new Date(input.now.getTime());
      return applySettlementNext(target.run, target.attempt, input.next, input.now, settledGate);
    },

    async listSuspendedWaits(
      kind?: StepWaitSpec["kind"],
      options?: { readonly includePaused?: boolean },
    ): Promise<readonly SuspendedWaitRecord[]> {
      const includePaused = options?.includePaused === true;
      const result: SuspendedWaitRecord[] = [];
      for (const attempt of attemptsById.values()) {
        if (attempt.status !== "waiting" || attempt.wait === undefined) {
          continue;
        }
        if (kind !== undefined && attempt.wait.kind !== kind) {
          continue;
        }
        const run = runs.get(attempt.runId);
        if (run === undefined) {
          continue;
        }
        if (run.status !== "waiting" && !(includePaused && run.status === "paused")) {
          continue;
        }
        result.push({
          runId: attempt.runId,
          attemptId: attempt.id,
          stepId: attempt.stepId,
          wait: structuredClone(attempt.wait),
        });
      }
      return result;
    },

    async findExpiredWaits(now: Date): Promise<readonly SuspendedWaitRecord[]> {
      const nowMs = now.getTime();
      const result: SuspendedWaitRecord[] = [];
      for (const attempt of attemptsById.values()) {
        if (attempt.status !== "waiting" || attempt.wait === undefined) {
          continue;
        }
        const run = runs.get(attempt.runId);
        if (run === undefined || run.status !== "waiting") {
          continue;
        }
        const wakeAt = attempt.wait.wakeAt;
        if (wakeAt !== undefined && wakeAt.getTime() <= nowMs) {
          result.push({
            runId: attempt.runId,
            attemptId: attempt.id,
            stepId: attempt.stepId,
            wait: structuredClone(attempt.wait),
          });
        }
      }
      return result;
    },

    async findNextStepLimitWait(
      workflowId: string,
      stepId: string,
      reasons: readonly StepLimitWaitReason[],
    ): Promise<SuspendedWaitRecord | undefined> {
      // Attempts are kept in creation order, so the first match has waited longest.
      for (const attempt of attemptsOfStep(workflowId, stepId)) {
        const { wait } = attempt;
        if (
          attempt.status === "waiting" &&
          wait?.kind === "pending" &&
          reasons.some((reason) => reason === wait.reason) &&
          runs.get(attempt.runId)?.status === "waiting"
        ) {
          return {
            runId: attempt.runId,
            attemptId: attempt.id,
            stepId,
            wait: structuredClone(wait),
          };
        }
      }
      return undefined;
    },

    async openGate(input: OpenGateInput): Promise<WorkflowGateRecord | undefined> {
      const run = runs.get(input.runId);
      const attempt = attemptsById.get(input.attemptId);
      if (
        attempt?.runId !== input.runId ||
        attempt.status !== "running" ||
        (run?.status !== "running" && run?.status !== "waiting")
      ) {
        return undefined;
      }
      const id = `gate_${++gateSeq}`;
      const gate: MutableGate = {
        id,
        runId: input.runId,
        workflowId: input.workflowId,
        stepId: input.stepId,
        attemptId: input.attemptId,
        title: input.title,
        summary: input.summary,
        recommended: input.recommended,
        choices: structuredClone(input.choices),
        status: "open",
        openedAt: new Date(input.openedAt.getTime()),
        expiresAt: input.expiresAt === undefined ? undefined : new Date(input.expiresAt.getTime()),
      };
      gates.set(id, gate);
      suspend(run, attempt, { kind: "gate", gateId: id, wakeAt: gate.expiresAt }, input.openedAt);
      return cloneGate(gate);
    },

    async getGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
      const gate = gates.get(gateId);
      return gate === undefined ? undefined : cloneGate(gate);
    },

    async listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]> {
      const result: WorkflowGateRecord[] = [];
      for (const gate of gates.values()) {
        if (gate.status !== "open") {
          continue;
        }
        if (filter?.workflowId !== undefined && gate.workflowId !== filter.workflowId) {
          continue;
        }
        if (filter?.runId !== undefined && gate.runId !== filter.runId) {
          continue;
        }
        result.push(cloneGate(gate));
      }
      return result;
    },
  };
}
