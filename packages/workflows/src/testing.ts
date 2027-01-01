import {
  DEFAULT_CONFLICT_POLICY,
  type AcceptWorkflowRunInput,
  type AcceptWorkflowRunResult,
  type ActiveAuthLease,
  type AgentRunner,
  type AgentStepRequest,
  type AgentStepStartResult,
  type BeginStepAttemptInput,
  type CallWorkflowInput,
  type CallWorkflowResult,
  type Clock,
  type CompleteStepAttemptInput,
  type FinishRunInput,
  type FinishRunResult,
  type GateResolution,
  type GateSink,
  type IntegrationConnectionRecord,
  type IntegrationConnections,
  type IntegrationStorage,
  type IntegrationStorageEntry,
  type JsonObject,
  type JsonValue,
  type ListOpenGatesFilter,
  type ListRunsFilter,
  type OpenGateInput,
  type ResumeStepAttemptOptions,
  type SettleWorkflowCallInput,
  type SettleWorkflowCallResult,
  type StepAttemptRecord,
  type StepLimitsIR,
  type StepLimitWaitReason,
  type StepWaitSpec,
  type SuspendedWaitRecord,
  type TerminalWorkflowRunStatus,
  type TransitionRunInput,
  type WorkflowGateRecord,
  type WorkflowRunSnapshot,
  type WorkflowStore,
} from "./index.js";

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
  finishReason?: string;
  finishOutputs?: JsonObject;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
  /** Monotonic tie-breaker for `completedAt` when multiple runs finish in the same millisecond. */
  finishedSeq?: number;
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

function isTerminalStatus(status: WorkflowRunSnapshot["status"]): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "skipped" || status === "cancelled"
  );
}

function isActiveKeyHolder(status: WorkflowRunSnapshot["status"]): boolean {
  return status === "running" || status === "waiting" || status === "paused";
}

function cloneRun({
  attempts,
  finishedSeq: _finishedSeq,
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

  const findActiveRunForKey = (workflowId: string, key: string): MutableRun | undefined => {
    for (const run of runs.values()) {
      if (run.workflowId === workflowId && run.key === key && isActiveKeyHolder(run.status)) {
        return run;
      }
    }
    return undefined;
  };

  const findLatestFinishedRunForKey = (workflowId: string, key: string): MutableRun | undefined => {
    let latest: MutableRun | undefined;
    for (const run of runs.values()) {
      if (run.workflowId !== workflowId || run.key !== key || !isTerminalStatus(run.status)) {
        continue;
      }
      if (latest === undefined) {
        latest = run;
        continue;
      }
      const runTime = run.completedAt?.getTime() ?? 0;
      const latestTime = latest.completedAt?.getTime() ?? 0;
      if (
        runTime > latestTime ||
        (runTime === latestTime && (run.finishedSeq ?? 0) > (latest.finishedSeq ?? 0))
      ) {
        latest = run;
      }
    }
    return latest;
  };

  const createRunRecord = (
    input: AcceptWorkflowRunInput,
    status: "running" | "queued",
  ): MutableRun => {
    const id = `run_${++runSeq}`;
    const run: MutableRun = {
      id,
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
    runs.set(id, run);
    return run;
  };

  const moveWorkflowWaiters = (fromRunId: string, toRunId: string): void => {
    for (const attempt of attemptsById.values()) {
      if (
        attempt.status === "waiting" &&
        attempt.wait?.kind === "workflow" &&
        attempt.wait.targetRunId === fromRunId
      ) {
        attempt.wait = { ...attempt.wait, targetRunId: toRunId };
      }
    }
  };

  const acceptRunInternal = (
    input: AcceptWorkflowRunInput,
  ):
    | { readonly action: "started"; readonly run: MutableRun }
    | { readonly action: "queued"; readonly run: MutableRun }
    | { readonly action: "kept"; readonly existingRun: MutableRun }
    | { readonly action: "reused"; readonly existingRun: MutableRun }
    | {
        readonly action: "replaced";
        readonly run: MutableRun;
        readonly cancelledRun: WorkflowRunSnapshot;
      } => {
    if (input.key !== undefined) {
      const policy = input.onConflict ?? DEFAULT_CONFLICT_POLICY;
      const existing = findActiveRunForKey(input.workflowId, input.key);
      if (existing !== undefined) {
        if (policy.active === "keep") {
          return { action: "kept", existingRun: existing };
        }
        if (policy.active === "queue") {
          return { action: "queued", run: createRunRecord(input, "queued") };
        }
        // `active: "replace"`: cancel old active run without waking its waiters or promoting
        // queued runs, create the new run, and move waiting callers to the new run atomically.
        const cancelledSnapshot = cloneRun(existing);
        existing.status = "cancelled";
        existing.pausedFromStatus = undefined;
        existing.finishReason = "superseded_by_new_run";
        existing.updatedAt = new Date(input.now.getTime());
        existing.completedAt = new Date(input.now.getTime());
        existing.finishedSeq = ++finishSeq;
        for (const attempt of existing.attempts) {
          if (attempt.status === "running" || attempt.status === "waiting") {
            attempt.status = "cancelled";
            attempt.wait = undefined;
            attempt.finishedAt = new Date(input.now.getTime());
          }
        }
        const nextRun = createRunRecord(input, "running");
        moveWorkflowWaiters(existing.id, nextRun.id);
        return { action: "replaced", run: nextRun, cancelledRun: cancelledSnapshot };
      }

      if (policy.success === "keep") {
        const latestFinished = findLatestFinishedRunForKey(input.workflowId, input.key);
        if (latestFinished !== undefined && latestFinished.status === "succeeded") {
          return { action: "reused", existingRun: latestFinished };
        }
      }
    }

    return { action: "started", run: createRunRecord(input, "running") };
  };

  const finishRunInternal = (
    run: MutableRun,
    status: TerminalWorkflowRunStatus,
    details: {
      readonly finishOutcome?: string;
      readonly finishReason?: string;
      readonly finishOutputs?: JsonObject;
    },
    now: Date,
  ): FinishRunResult => {
    if (isTerminalStatus(run.status)) {
      return { run: cloneRun(run), waitingCallers: [] };
    }
    run.status = status;
    run.pausedFromStatus = undefined;
    if (details.finishOutcome !== undefined) {
      run.finishOutcome = details.finishOutcome;
    }
    if (details.finishReason !== undefined) {
      run.finishReason = details.finishReason;
    }
    if (details.finishOutputs !== undefined) {
      run.finishOutputs = structuredClone(details.finishOutputs);
    }
    run.updatedAt = new Date(now.getTime());
    run.completedAt = new Date(now.getTime());
    run.finishedSeq = ++finishSeq;

    const waitingCallers: SuspendedWaitRecord[] = [];
    for (const attempt of attemptsById.values()) {
      if (
        attempt.status !== "waiting" ||
        attempt.wait?.kind !== "workflow" ||
        attempt.wait.targetRunId !== run.id
      ) {
        continue;
      }
      const callerRun = runs.get(attempt.runId);
      if (callerRun === undefined || callerRun.status !== "waiting") {
        continue;
      }
      waitingCallers.push({
        runId: attempt.runId,
        attemptId: attempt.id,
        stepId: attempt.stepId,
        wait: structuredClone(attempt.wait),
      });
    }

    let promotedRun: WorkflowRunSnapshot | undefined;
    if (run.key !== undefined && findActiveRunForKey(run.workflowId, run.key) === undefined) {
      for (const candidate of runs.values()) {
        if (
          candidate.workflowId === run.workflowId &&
          candidate.key === run.key &&
          candidate.status === "queued"
        ) {
          candidate.status = "running";
          candidate.updatedAt = new Date(now.getTime());
          promotedRun = cloneRun(candidate);
          break;
        }
      }
    }

    return {
      run: cloneRun(run),
      waitingCallers,
      promotedRun,
    };
  };

  const attemptsOfStep = (workflowId: string, stepId: string): MutableAttempt[] =>
    [...attemptsById.values()].filter(
      (attempt) => attempt.stepId === stepId && runs.get(attempt.runId)?.workflowId === workflowId,
    );

  /** The wait that holds this attempt back, if a limit does. */
  const limitWait = (
    workflowId: string,
    attempt: MutableAttempt,
    limits: StepLimitsIR,
    now: Date,
  ): StepWaitSpec | undefined => {
    const others = attemptsOfStep(workflowId, attempt.stepId).filter((other) => other !== attempt);
    const { concurrency, pace } = limits;
    if (
      concurrency !== undefined &&
      others.filter((other) => other.status === "running").length >= concurrency
    ) {
      const wakeAt = new Date(now.getTime() + CONCURRENCY_RETRY_MS);
      return { kind: "pending", reason: "step_concurrency_limit", wakeAt };
    }
    if (pace === undefined) {
      return undefined;
    }
    const windowStart = now.getTime() - pace.windowMs;
    const starts = others
      .flatMap((other) => (other.admittedAt === undefined ? [] : [other.admittedAt.getTime()]))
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
      attempt.error = run.finishReason ?? run.status;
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

  return {
    enforcesStepLimits: true,
    supportsStepRetry: true,

    async acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult> {
      const result = acceptRunInternal(input);
      if (result.action === "kept" || result.action === "reused") {
        return { action: result.action, existingRun: cloneRun(result.existingRun) };
      }
      if (result.action === "replaced") {
        return {
          action: "replaced",
          run: cloneRun(result.run),
          cancelledRun: result.cancelledRun,
        };
      }
      return { action: result.action, run: cloneRun(result.run) };
    },

    async callWorkflow(input: CallWorkflowInput): Promise<CallWorkflowResult> {
      const callerRun = runs.get(input.callerRunId);
      const callerAttempt = attemptsById.get(input.callerAttemptId);
      if (
        callerAttempt?.status !== "running" ||
        (callerRun?.status !== "running" && callerRun?.status !== "waiting")
      ) {
        return { action: "caller_taken" };
      }

      const accepted = acceptRunInternal(input.target);
      if (accepted.action === "reused") {
        return { action: "reused", targetRun: cloneRun(accepted.existingRun) };
      }

      const targetRun = accepted.action === "kept" ? accepted.existingRun : accepted.run;
      const now = input.target.now;
      callerRun.status = "waiting";
      callerRun.currentState = callerAttempt.stepId;
      callerRun.updatedAt = new Date(now.getTime());
      callerAttempt.status = "waiting";
      callerAttempt.wait = {
        kind: "workflow",
        workflowId: targetRun.workflowId,
        targetRunId: targetRun.id,
        wakeAt: input.wakeAt === undefined ? undefined : new Date(input.wakeAt.getTime()),
      };

      if (accepted.action === "kept") {
        return {
          action: "joined",
          targetRun: cloneRun(targetRun),
          callerAttempt: cloneAttempt(callerAttempt),
        };
      }
      if (accepted.action === "replaced") {
        return {
          action: "replaced",
          targetRun: cloneRun(targetRun),
          cancelledRun: accepted.cancelledRun,
          callerAttempt: cloneAttempt(callerAttempt),
        };
      }
      return {
        action: accepted.action,
        targetRun: cloneRun(targetRun),
        callerAttempt: cloneAttempt(callerAttempt),
      };
    },

    async settleWorkflowCall(input: SettleWorkflowCallInput): Promise<SettleWorkflowCallResult> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      const attempt = attemptsById.get(input.attemptId);
      if (
        attempt === undefined ||
        (attempt.status !== "waiting" && attempt.status !== "running") ||
        (run.status !== "waiting" && run.status !== "running")
      ) {
        return { settled: false, run: cloneRun(run), waitingCallers: [] };
      }

      attempt.status = input.attempt.status;
      attempt.outcome = input.attempt.status === "completed" ? input.attempt.outcome : undefined;
      attempt.output =
        input.attempt.status === "completed" && input.attempt.output !== undefined
          ? structuredClone(input.attempt.output)
          : undefined;
      attempt.error = input.attempt.status === "failed" ? input.attempt.error : undefined;
      attempt.wait = undefined;
      attempt.finishedAt = new Date(input.now.getTime());

      if (input.transition.kind === "next") {
        run.status = "running";
        run.pausedFromStatus = undefined;
        run.currentState = input.transition.currentState;
        run.updatedAt = new Date(input.now.getTime());
        return { settled: true, run: cloneRun(run), waitingCallers: [] };
      }

      const finished = finishRunInternal(run, input.transition.status, input.transition, input.now);
      return { settled: true, ...finished };
    },

    async finishRun(input: FinishRunInput): Promise<FinishRunResult> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      return finishRunInternal(run, input.status, input, input.now);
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

    async beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord> {
      const run = runs.get(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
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
      run.status = "waiting";
      run.currentState = attempt.stepId;
      run.updatedAt = new Date(now.getTime());
      attempt.status = "waiting";
      attempt.wait = structuredClone(wait);
      if (wait.kind === "pending") {
        attempt.admittedAt = undefined;
      }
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
      attempt.status = input.status;
      attempt.outcome = input.outcome;
      attempt.output = input.output === undefined ? undefined : structuredClone(input.output);
      attempt.error = input.error;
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
      run.status = input.status;
      if (input.status === "paused") {
        run.pausedFromStatus = input.pausedFromStatus;
      } else {
        run.pausedFromStatus = undefined;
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
