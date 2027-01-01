import type {
  AcceptWorkflowRunInput,
  AcceptWorkflowRunResult,
  ActiveAuthLease,
  AgentRunner,
  AgentStepRequest,
  AgentStepStartResult,
  BeginStepAttemptInput,
  CallWorkflowInput,
  Clock,
  CompleteStepAttemptInput,
  FinishRunInput,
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
  ResumeStepAttemptOptions,
  SettleWorkflowCallInput,
  StepAttemptRecord,
  StepWaitSpec,
  SuspendedWaitRecord,
  TransitionRunInput,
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
  pausedFromStatus?: "running" | "waiting";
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
  retryable?: boolean;
  wait?: StepWaitSpec;
  activeLeases: ActiveAuthLease[];
  startedAt: Date;
  finishedAt?: Date;
  /** When it last entered `running`. Unset while parked on a `pending` wait: that is no start. */
  admittedAt?: Date;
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

function cloneRun({ attempts, finishSeq: _finishSeq, ...run }: MutableRun): WorkflowRunSnapshot {
  return { ...structuredClone(run), attempts: attempts.map(cloneAttempt) };
}

function cloneAttempt(attempt: MutableAttempt): StepAttemptRecord {
  const { admittedAt: _admittedAt, ...record } = attempt;
  return structuredClone(record);
}

function cloneGate(gate: MutableGate): WorkflowGateRecord {
  return structuredClone(gate);
}

/** Whether the run is live and the step's failure is still the last thing that happened to it. */
function canRetry(run: MutableRun, stepId: string): boolean {
  const latest = run.attempts.at(-1);
  const live = run.status === "running" || run.status === "waiting";
  return live && latest?.stepId === stepId && latest.status === "failed";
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

  /**
   * The one way an attempt starts, new or resumed. One whose run is not running or waiting is
   * refused; with `limits`, one that is over a limit is parked.
   */
  const admit = (
    run: MutableRun,
    attempt: MutableAttempt,
    options: { readonly limits?: StepLimitsIR; readonly park?: StepWaitSpec },
    now: Date,
  ): void => {
    const { limits, park } = options;
    if (run.status !== "running" && run.status !== "waiting") {
      attempt.status = "cancelled";
      attempt.error = run.terminalReason ?? run.status;
      attempt.finishedAt = new Date(now.getTime());
      return;
    }
    let wait: StepWaitSpec | undefined;
    if (park !== undefined) {
      wait = structuredClone(park);
    } else if (limits !== undefined) {
      wait = limitWait(run.workflowId, attempt, limits, now);
    }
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
    run.pausedFromStatus = undefined;
    run.updatedAt = new Date(now.getTime());
    run.completedAt = new Date(now.getTime());
    run.finishSeq = ++finishSeq;
  };

  /** Cancels a run for the one replacing it, and moves the callers waiting on it over. */
  const supersede = (old: MutableRun, next: MutableRun, now: Date): void => {
    old.status = "cancelled";
    old.terminalReason = "superseded_by_new_run";
    markEnded(old, now);
    for (const attempt of old.attempts) {
      if (attempt.status === "running" || attempt.status === "waiting") {
        attempt.status = "cancelled";
        attempt.wait = undefined;
        attempt.finishedAt = new Date(now.getTime());
      }
    }
    for (const attempt of attemptsById.values()) {
      if (attempt.wait?.kind === "workflow" && attempt.wait.targetRunId === old.id) {
        attempt.wait = { ...attempt.wait, targetRunId: next.id };
      }
    }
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
      const cancelledRun = cloneRun(active);
      const run = createRun(input, "running");
      supersede(active, run, input.now);
      return { action: "replaced", run: cloneRun(run), cancelledRun };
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

  return {
    enforcesStepLimits: true,
    supportsStepRetry: true,

    async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
      return accept(input);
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

    async settleWorkflowCall(input: SettleWorkflowCallInput): Promise<FinishRunResult | undefined> {
      const run = runs.get(input.runId);
      const attempt = attemptsById.get(input.attemptId);
      if (
        attempt?.runId !== input.runId ||
        attempt.status !== "waiting" ||
        attempt.wait?.kind !== "workflow" ||
        attempt.wait.targetRunId !== input.expectedTargetRunId ||
        (run?.status !== "waiting" && run?.status !== "running")
      ) {
        return undefined;
      }
      const { attempt: ended, next, now } = input;
      attempt.status = ended.status;
      attempt.wait = undefined;
      attempt.finishedAt = new Date(now.getTime());
      if (ended.status === "completed") {
        attempt.outcome = ended.outcome;
        attempt.output = ended.output === undefined ? undefined : structuredClone(ended.output);
      }
      if (ended.status === "failed") {
        attempt.error = ended.error;
      }
      if (next.kind === "end") {
        return endRun(run, next.end, now);
      }
      run.status = "running";
      run.currentState = next.stateId;
      run.updatedAt = new Date(now.getTime());
      return { run: cloneRun(run), waitingCallers: [] };
    },

    async finishRun(input: FinishRunInput): Promise<FinishRunResult | undefined> {
      const run = runs.get(input.runId);
      if (
        run === undefined ||
        isRunOver(run.status) ||
        !input.expectedStatus.includes(run.status)
      ) {
        return undefined;
      }
      return endRun(run, input, input.now);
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

    async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord | undefined> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      if (input.park !== undefined && !canRetry(run, input.stepId)) {
        return undefined;
      }
      const nextCount = (run.loopCounts[input.stepId] ?? 0) + (input.incrementLoop ? 1 : 0);
      if (input.incrementLoop) {
        run.loopCounts[input.stepId] = nextCount;
      }
      const attemptId = `att_${++attemptSeq}`;
      const attempt: MutableAttempt = {
        id: attemptId,
        runId: input.runId,
        stepId: input.stepId,
        attempt: nextCount,
        executionId: `exec_${attemptSeq}`,
        status: "waiting",
        activeLeases: [],
        startedAt: new Date(input.now.getTime()),
      };
      run.attempts.push(attempt);
      run.updatedAt = new Date(input.now.getTime());
      attemptsById.set(attemptId, attempt);
      admit(run, attempt, { limits: input.limits, park: input.park }, input.now);
      return cloneAttempt(attempt);
    },

    async setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void> {
      const attempt = attemptsById.get(attemptId);
      if (attempt === undefined) {
        return;
      }
      attempt.activeLeases = leases.map((lease) => ({ ...lease }));
    },

    async setAttemptExecutionId(attemptId: string, executionId: string): Promise<void> {
      const attempt = attemptsById.get(attemptId);
      if (attempt === undefined) {
        return;
      }
      attempt.executionId = executionId;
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
      admit(run, attempt, { limits: options.limits }, now);
      if (options.now !== undefined) {
        run.updatedAt = new Date(options.now.getTime());
      }
      return cloneAttempt(attempt);
    },

    async completeStepAttempt(input: CompleteStepAttemptInput): Promise<WorkflowRunSnapshot> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      const attempt = attemptsById.get(input.attemptId);
      if (attempt === undefined) {
        throw new Error(`attempt "${input.attemptId}" not found`);
      }
      // What has ended stays ended, as in a durable store.
      if (isRunOver(run.status) || (attempt.status !== "running" && attempt.status !== "waiting")) {
        return cloneRun(run);
      }
      attempt.status = input.status;
      attempt.outcome = input.outcome;
      attempt.output = input.output === undefined ? undefined : structuredClone(input.output);
      attempt.error = input.error;
      attempt.retryable = input.retryable;
      attempt.wait = undefined;
      attempt.finishedAt = new Date(input.now.getTime());
      run.updatedAt = new Date(input.now.getTime());
      return cloneRun(run);
    },

    async transitionRun(input: TransitionRunInput): Promise<WorkflowRunSnapshot> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      if (isRunOver(run.status) || !input.expectedStatus.includes(run.status)) {
        return cloneRun(run);
      }
      if (input.status !== undefined) {
        run.status = input.status;
        run.pausedFromStatus = input.status === "paused" ? input.pausedFromStatus : undefined;
      }
      if (input.currentState !== undefined) {
        run.currentState = input.currentState;
      }
      if (input.lastGate !== undefined) {
        run.lastGate = { ...input.lastGate };
      }
      run.updatedAt = new Date(input.now.getTime());
      return cloneRun(run);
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

    async openGate(input: OpenGateInput): Promise<WorkflowGateRecord> {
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

    async resolveGate(
      gateId: string,
      resolution: GateResolution,
    ): Promise<WorkflowGateRecord | undefined> {
      const gate = gates.get(gateId);
      if (gate === undefined || gate.status !== "open") {
        return undefined;
      }
      gate.status = "resolved";
      gate.resolution = {
        choice: resolution.choice,
        note: resolution.note,
        actor: resolution.actor,
        resolvedAt: new Date(resolution.resolvedAt.getTime()),
      };
      return cloneGate(gate);
    },

    async expireGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
      const gate = gates.get(gateId);
      if (gate === undefined || gate.status !== "open") {
        return undefined;
      }
      gate.status = "expired";
      return cloneGate(gate);
    },

    async cancelGate(gateId: string): Promise<WorkflowGateRecord | undefined> {
      const gate = gates.get(gateId);
      if (gate === undefined || gate.status !== "open") {
        return undefined;
      }
      gate.status = "cancelled";
      return cloneGate(gate);
    },

    async cancelRunGates(runId: string): Promise<readonly WorkflowGateRecord[]> {
      const cancelled: WorkflowGateRecord[] = [];
      for (const gate of gates.values()) {
        if (gate.runId === runId && gate.status === "open") {
          gate.status = "cancelled";
          cancelled.push(cloneGate(gate));
        }
      }
      return cancelled;
    },
  };
}
