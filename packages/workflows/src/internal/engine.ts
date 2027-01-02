import {
  createIntegrationRegistry,
  type AcceptWorkflowRunResult,
  type ActiveAuthLease,
  type AgentStepRequest,
  type AgentStepStartResult,
  type CompleteAgentStepInput,
  type FinishRunResult,
  type GateResolutionInput,
  type GateSettlement,
  type IngestResult,
  type IntegrationConnections,
  type IntegrationContext,
  type IntegrationLogger,
  type IntegrationRegistry,
  type IntegrationStepSpec,
  type IntegrationStorage,
  type ListOpenGatesFilter,
  type ListRunsFilter,
  type NormalizedIntegrationEvent,
  type SettleStepAttemptInput,
  type SettleStepAttemptResult,
  type StartWorkflowInput,
  type StepAttemptRecord,
  type StepLimitWaitReason,
  type StepSettlementNext,
  type StepWaitSpec,
  type SuspendedWaitRecord,
  type TickResult,
  type WorkflowEngine,
  type WorkflowEngineOptions,
  type WorkflowGateRecord,
  type WorkflowRunSnapshot,
} from "../index.js";
import {
  validateWorkflowIR,
  type AgentStepIR,
  type AuthGrantIR,
  type BranchStepIR,
  type ExprNode,
  type GateStepIR,
  type IntegrationStepIR,
  type JsonObject,
  type JsonValue,
  type SleepStepIR,
  type StepIR,
  type TriggerIR,
  type WorkflowIR,
  type WorkflowStepIR,
} from "../ir.js";
import {
  evaluateExpression,
  evaluateExprMap,
  evaluateStringExpression,
  type ExpressionContext,
} from "./expression.js";
import { buildExpressionContext } from "./expression-context.js";
import { validateAgainstSchema } from "./json-schema.js";
import type { StepEnding } from "./machine.js";
import { checkAgentOutcome, checkOutcome, integrationOutcomes } from "./outcomes.js";
import { hasTriggerConditions, hasTriggerFilters } from "./routes.js";
import { decideAfterFailure, decideAfterStep, isRunOver } from "./step-ending.js";
import { refuseUnenforcedLimits, stepLimitsOf } from "./step-limits.js";
import {
  computeBackoffMs,
  isErrorRetryable,
  refuseUnsupportedStepRetry,
  STEP_RETRY_BACKOFF_REASON,
  stepRetryOf,
  trailingStepFailures,
} from "./step-retry.js";
import { findWorkflowCall, readCallResult } from "./workflow-call.js";
import { resolveWorkflowStart, WorkflowStartError, type WorkflowStart } from "./workflow-start.js";

/** Error thrown for engine-detected schema or contract violations that must never be retried. */
class NonRetryableStepError extends Error {
  readonly retryable = false as const;
}

/** Retry delay when the engine itself parks an agent step. Hosts can `advance()` sooner. */
const PARKED_RETRY_MS = 60_000;

/** A step that stopped to wait, or ended, gave up its `concurrency` place. */
const PLACE_FREED: readonly StepLimitWaitReason[] = ["step_concurrency_limit"];

/** A start that never happened also gives back its `pace` start. */
const START_WITHDRAWN: readonly StepLimitWaitReason[] = [
  "step_concurrency_limit",
  "step_pace_limit",
];

interface AgentLaunch {
  /** `taken`: the attempt or its run was cancelled or paused first, so no agent was launched. */
  readonly result: AgentStepStartResult | { readonly status: "taken"; readonly reason: string };
  /** Minted for this launch. */
  readonly leases: readonly ActiveAuthLease[];
}

type RetryWait = Extract<StepWaitSpec, { readonly kind: "pending" }> & { readonly wakeAt: Date };

type ReplacedRun = Extract<AcceptWorkflowRunResult, { readonly action: "replaced" }>;

type OwnedStepAuth =
  | { readonly taken: true; readonly reason: string; readonly leases: readonly ActiveAuthLease[] }
  | {
      readonly taken: false;
      readonly secrets: Record<string, string>;
      readonly leases: readonly ActiveAuthLease[];
    };

interface StepCompletion {
  readonly outcome: string;
  readonly output?: JsonObject;
  readonly ending?: StepEnding;
  readonly now?: Date;
}

const isAtomicLocalStep = (kind: StepIR["kind"]): boolean =>
  kind === "workflow" || kind === "gate" || kind === "sleep" || kind === "branch";

const isExpiredTimedWait = (wait: StepWaitSpec, now: Date): boolean =>
  wait.kind !== "pending" &&
  wait.kind !== "workflow" &&
  wait.wakeAt !== undefined &&
  wait.wakeAt <= now;

const NOOP_LOGGER: IntegrationLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const EMPTY_CONNECTIONS: IntegrationConnections = {
  async get() {
    return undefined;
  },
  async list() {
    return [];
  },
};

function createFallbackStorage(clock: () => Date): IntegrationStorage {
  const map = new Map<string, { value: JsonValue; expiresAt?: number }>();
  const locks = new Map<string, Promise<void>>();

  const isExpired = (entry: { expiresAt?: number }): boolean =>
    entry.expiresAt !== undefined && clock().getTime() >= entry.expiresAt;

  return {
    async get<T extends JsonValue = JsonValue>(key: string): Promise<T | undefined> {
      const entry = map.get(key);
      if (entry === undefined || isExpired(entry)) {
        map.delete(key);
        return undefined;
      }
      return structuredClone(entry.value) as T;
    },
    async set(key: string, value: JsonValue, options?: { readonly ttlMs?: number }): Promise<void> {
      const expiresAt =
        options?.ttlMs !== undefined ? clock().getTime() + options.ttlMs : undefined;
      map.set(key, { value: structuredClone(value), expiresAt });
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
    async list(prefix = "") {
      const out: { key: string; value: JsonValue }[] = [];
      for (const [key, entry] of map.entries()) {
        if (isExpired(entry)) {
          map.delete(key);
          continue;
        }
        if (key.startsWith(prefix)) {
          out.push({ key, value: structuredClone(entry.value) });
        }
      }
      return out;
    },
    async withLock<T>(key: string, _ttlMs: number, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      locks.set(
        key,
        prev.then(() => next),
      );
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    },
  };
}

function createScopedStorage(
  base: IntegrationStorage,
  namespacePrefix: string,
): IntegrationStorage {
  const qualify = (key: string): string => `${namespacePrefix}${key}`;
  return {
    get<T extends JsonValue = JsonValue>(key: string): Promise<T | undefined> {
      return base.get<T>(qualify(key));
    },
    set(key: string, value: JsonValue, options?: { readonly ttlMs?: number }): Promise<void> {
      return base.set(qualify(key), value, options);
    },
    delete(key: string): Promise<void> {
      return base.delete(qualify(key));
    },
    async list(prefix = "") {
      const fullPrefix = qualify(prefix);
      const entries = await base.list(fullPrefix);
      return entries.map((entry) => ({
        key: entry.key.slice(namespacePrefix.length),
        value: entry.value,
      }));
    },
    withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
      return base.withLock(qualify(key), ttlMs, fn);
    },
  };
}

export function createWorkflowEngineImpl(options: WorkflowEngineOptions): WorkflowEngine {
  const { store, runner, gates, clock } = options;
  const registry: IntegrationRegistry = Array.isArray(options.integrations)
    ? createIntegrationRegistry(options.integrations)
    : (options.integrations as IntegrationRegistry);
  const scopeId = options.scopeId ?? "default";
  const baseStorage = options.storage ?? createFallbackStorage(() => clock.now());
  const connections = options.connections ?? EMPTY_CONNECTIONS;
  const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  const log = options.log ?? NOOP_LOGGER;

  const workflows = new Map<string, WorkflowIR>();
  // Runs inside driveExclusively, which never drives one twice at once.
  const advancingRuns = new Set<string>();
  // Runs with something new to do, in the order they were woken.
  const wokenRuns = new Set<string>();

  const registerWorkflow = (workflow: WorkflowIR): void => {
    const validated = validateWorkflowIR(JSON.parse(JSON.stringify(workflow)), {
      integrations: registry,
    });
    // A limit the store would ignore is refused here rather than run without it.
    if (store.enforcesStepLimits !== true) {
      refuseUnenforcedLimits(validated);
    }
    if (store.supportsStepRetry !== true) {
      refuseUnsupportedStepRetry(validated);
    }
    workflows.set(validated.id, validated);
  };

  for (const wf of options.workflows ?? []) {
    registerWorkflow(wf);
  }

  const getWorkflowOrThrow = (workflowId: string): WorkflowIR => {
    const wf = workflows.get(workflowId);
    if (wf === undefined) {
      throw new Error(`workflow "${workflowId}" is not registered`);
    }
    return wf;
  };

  const loadRunOrThrow = async (runId: string): Promise<WorkflowRunSnapshot> => {
    const run = await store.loadRun(runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    return run;
  };

  const makeIntegrationContext = (integrationId: string): IntegrationContext => ({
    scopeId,
    storage: createScopedStorage(baseStorage, `${scopeId}:${integrationId}:`),
    connections,
    ingest: async (event: NormalizedIntegrationEvent) => {
      await engine.ingest(event);
    },
    fetch: fetchFn,
    log,
    now: () => clock.now(),
  });

  /** Returns the leases that failed to revoke. They stay recorded on the attempt. */
  const revokeLeases = async (
    attemptId: string,
    leases: readonly ActiveAuthLease[],
  ): Promise<readonly ActiveAuthLease[]> => {
    // With nothing to revoke, leave the record alone: it may hold leases that failed earlier.
    if (leases.length === 0) {
      return [];
    }
    const unrevoked: ActiveAuthLease[] = [];
    for (const lease of leases) {
      const auth = registry.get(lease.integrationId)?.auth;
      // The integration may be back after a restart. Until then the lease may be live.
      if (auth === undefined) {
        unrevoked.push(lease);
        continue;
      }
      try {
        await auth.revoke(lease.leaseId, makeIntegrationContext(lease.integrationId));
      } catch {
        unrevoked.push(lease);
      }
    }
    await store.setAttemptLeases(attemptId, unrevoked);
    if (unrevoked.length > 0) {
      log.warn("auth lease revocation encountered errors", { count: unrevoked.length });
    }
    return unrevoked;
  };

  const mintStepAuth = async (
    attemptId: string,
    authSpec: Readonly<Record<string, AuthGrantIR>> | undefined,
  ): Promise<{ readonly secrets: Record<string, string>; readonly leases: ActiveAuthLease[] }> => {
    if (authSpec === undefined) {
      return { secrets: {}, leases: [] };
    }
    // Check every grant before minting any, so a bad one costs no credentials.
    const requests = Object.entries(authSpec).map(([integrationId, grant]) => {
      const slot = registry.get(integrationId)?.auth;
      if (slot === undefined) {
        throw new NonRetryableStepError(
          `integration "${integrationId}" does not provide an auth slot`,
        );
      }
      if (slot.grantSchema !== undefined) {
        const check = validateAgainstSchema(slot.grantSchema, grant, `auth.${integrationId}`);
        if (!check.ok) {
          throw new NonRetryableStepError(
            `auth grant validation failed: ${check.errors.join("; ")}`,
          );
        }
      }
      return { integrationId, grant, slot };
    });

    const secrets: Record<string, string> = {};
    const minted: ActiveAuthLease[] = [];
    try {
      for (const { integrationId, grant, slot } of requests) {
        const lease = await slot.mint(grant, makeIntegrationContext(integrationId));
        minted.push({ integrationId, leaseId: lease.leaseId });
        Object.assign(secrets, lease.env);
      }
      if (minted.length > 0) {
        await store.setAttemptLeases(attemptId, minted);
      }
      return { secrets, leases: minted };
    } catch (error) {
      await revokeLeases(attemptId, minted);
      throw error;
    }
  };

  const evaluateStringMap = (
    record: Readonly<Record<string, ExprNode>> | undefined,
    ctx: ExpressionContext,
  ): Record<string, string> => {
    const out: Record<string, string> = {};
    if (record === undefined) {
      return out;
    }
    for (const [key, node] of Object.entries(record)) {
      out[key] = evaluateStringExpression(node, ctx);
    }
    return out;
  };

  /** Gets a run that has something new to do advanced: by the host, or after this operation. */
  const wake = async (runId: string): Promise<void> => {
    if (options.scheduleRunWakeup !== undefined) {
      await options.scheduleRunWakeup(runId, clock.now());
    } else {
      wokenRuns.add(runId);
    }
  };

  /**
   * Nudges the run next in line behind a step limit. Call it once the change that made room is
   * stored. The store decides who gets in, so an extra nudge is harmless, and `tick()` retries a
   * lost one at the wait's `wakeAt`.
   */
  const wakeNextInLine = async (
    workflowId: string,
    stepId: string,
    reasons: readonly StepLimitWaitReason[] = PLACE_FREED,
  ): Promise<void> => {
    const step = workflows.get(workflowId)?.states[stepId];
    if (step === undefined || stepLimitsOf(step) === undefined) {
      return;
    }
    try {
      const next = await store.findNextStepLimitWait?.(workflowId, stepId, reasons);
      if (next !== undefined) {
        await wake(next.runId);
      }
    } catch (error) {
      // The caller's own step is settled: another run's trouble must not fail it.
      log.warn("step limit wakeup failed", {
        workflowId,
        stepId,
        error: errorMessage(error),
      });
    }
  };

  /**
   * What an ended run owes others: its step's place, its key's queued run and the callers waiting
   * on it. One that cannot be woken does not keep the rest asleep.
   */
  const afterRunEnded = async ({
    run,
    waitingCallers,
    promotedRun,
  }: FinishRunResult): Promise<void> => {
    // Before the queued run for this key starts, so that one cannot jump the line.
    await wakeNextInLine(run.workflowId, run.currentState);

    const runIds = waitingCallers.map((caller) => caller.runId);
    if (promotedRun !== undefined) {
      runIds.unshift(promotedRun.id);
    }
    const failures: unknown[] = [];
    for (const runId of runIds) {
      try {
        await wake(runId);
      } catch (error) {
        log.warn("run wakeup failed", { runId, error: errorMessage(error) });
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw failures[0];
    }
  };

  /** A rejected stop is logged and passed over: the agent may still be working. */
  const cancelExecution = async (executionId: string, reason: string): Promise<void> => {
    try {
      await runner.cancel(executionId, reason);
    } catch (error) {
      log.warn("agent runner cancel failed", { executionId, error: errorMessage(error) });
    }
  };

  /** Why a launching attempt may not run, if cancel(), pause() or a replacing run took it. */
  const findTakenAttempt = async (
    runId: string,
    attemptId: string,
  ): Promise<{ readonly reason: string } | undefined> => {
    const run = await store.loadRun(runId);
    const attempt = run?.attempts.find((item) => item.id === attemptId);
    const isHeld = run === undefined || run.status === "paused" || isRunOver(run.status);
    // One that completed while `start` was in flight keeps its result.
    const isTaken = attempt?.status === "cancelled" || (isHeld && attempt?.status !== "completed");
    if (!isTaken) {
      return undefined;
    }
    return { reason: attempt?.error ?? run?.terminalReason ?? run?.status ?? "cancelled" };
  };

  /** Ends an attempt that has no agent, on a run that may not start one. A resume starts anew. */
  const withdrawAttempt = async (
    workflow: WorkflowIR,
    attempt: StepAttemptRecord,
    reason: string,
  ): Promise<void> => {
    const withdrawn = await store.settleStepAttempt({
      runId: attempt.runId,
      attemptId: attempt.id,
      attempt: { status: "cancelled", error: reason },
      next: { kind: "none" },
      now: clock.now(),
    });
    if (withdrawn !== undefined) {
      await wakeNextInLine(workflow.id, attempt.stepId);
    }
  };

  /** The wait for the retry that failing this attempt earns, if the step has one left. */
  const retryWait = (
    run: WorkflowRunSnapshot,
    step: StepIR,
    attempt: StepAttemptRecord,
    now: Date,
  ): RetryWait | undefined => {
    const retry = stepRetryOf(step);
    if (retry === undefined) {
      return undefined;
    }
    const earlier = run.attempts.filter((item) => item.id !== attempt.id);
    const failed = { ...attempt, status: "failed" as const };
    const failures = trailingStepFailures([...earlier, failed], step.id);
    if (failures > retry.max) {
      return undefined;
    }
    const wakeAt = new Date(now.getTime() + computeBackoffMs(retry, failures));
    return { kind: "pending", reason: STEP_RETRY_BACKOFF_REASON, wakeAt };
  };

  /** `done` when the attempt ended in this call and the run has another step to run now. */
  const handleStepFailure = async (
    workflow: WorkflowIR,
    runId: string,
    step: AgentStepIR | IntegrationStepIR | WorkflowStepIR,
    attempt: StepAttemptRecord,
    error: string,
    retryable: boolean,
    leases: readonly ActiveAuthLease[],
  ): Promise<{ readonly done: boolean }> => {
    await revokeLeases(attempt.id, leases);
    const now = clock.now();
    const freshRun = await loadRunOrThrow(runId);
    const retry = retryable ? retryWait(freshRun, step, attempt, now) : undefined;
    const attemptPatch: SettleStepAttemptInput["attempt"] = { status: "failed", error };
    const next: StepSettlementNext =
      retry !== undefined
        ? { kind: "retry", wait: retry }
        : decideAfterFailure(
            workflow,
            projectAttempt(freshRun, attempt.id, attemptPatch),
            step.id,
            error,
          );
    const settled = await store.settleStepAttempt({
      runId,
      attemptId: attempt.id,
      attempt: attemptPatch,
      next,
      now,
    });
    if (settled === undefined) {
      return { done: false };
    }
    if (settled.ended !== undefined) {
      await afterRunEnded(settled.ended);
      return { done: false };
    }

    // Free the step's concurrency slot immediately so waiting runs proceed while this run backs off.
    await wakeNextInLine(workflow.id, step.id, PLACE_FREED);

    if (retry === undefined) {
      return { done: settled.run.status !== "paused" };
    }
    if (retry.wakeAt.getTime() <= now.getTime()) {
      return { done: settled.run.status !== "paused" };
    }
    // A paused run has its retry scheduled when it resumes.
    if (settled.run.status === "waiting") {
      await options.scheduleRunWakeup?.(settled.run.id, retry.wakeAt);
    }
    return { done: false };
  };

  /**
   * Commits a validated step completion in one atomic store write, wakes waiting callers or frees
   * step-limit capacity, and reports whether the run can continue advancing immediately.
   */
  const settleCompletedAttempt = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    attempt: StepAttemptRecord,
    completion: StepCompletion,
  ): Promise<{ readonly done: boolean }> => {
    const attemptPatch: SettleStepAttemptInput["attempt"] = {
      status: "completed",
      outcome: completion.outcome,
      output: completion.output,
    };
    const ending: StepEnding = completion.ending ?? { outcome: completion.outcome };
    const next = decideAfterStep(
      workflow,
      projectAttempt(run, attempt.id, attemptPatch),
      attempt.stepId,
      ending,
    );
    const settled = await store.settleStepAttempt({
      runId: run.id,
      attemptId: attempt.id,
      attempt: attemptPatch,
      next,
      now: completion.now ?? clock.now(),
    });
    if (settled === undefined) {
      return { done: false };
    }
    if (settled.ended !== undefined) {
      await afterRunEnded(settled.ended);
      return { done: false };
    }
    await wakeNextInLine(workflow.id, attempt.stepId);
    return { done: settled.run.status !== "paused" };
  };

  /**
   * Mints step auth and rechecks attempt ownership before any external action starts, so both agent
   * and integration launch paths enforce the exact same post-mint guard.
   */
  const mintOwnedStepAuth = async (
    runId: string,
    attemptId: string,
    authSpec: Readonly<Record<string, AuthGrantIR>> | undefined,
  ): Promise<OwnedStepAuth> => {
    const { secrets, leases } = await mintStepAuth(attemptId, authSpec);
    try {
      const taken = await findTakenAttempt(runId, attemptId);
      if (taken !== undefined) {
        return { taken: true, reason: taken.reason, leases };
      }
      return { taken: false, secrets, leases };
    } catch (error) {
      await revokeLeases(attemptId, leases);
      throw error;
    }
  };

  /**
   * Records a result whose outcome the caller has checked, then routes on it in one atomic write.
   * An output that fails the step's schema fails the step without retrying. Callers must already
   * have revoked the attempt's leases.
   */
  const recordAgentResult = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: AgentStepIR,
    attempt: StepAttemptRecord,
    { outcome }: { readonly outcome: string },
    output: JsonObject | undefined,
  ): Promise<{ readonly done: boolean }> => {
    const { runId } = attempt;
    if (step.outputSchema !== undefined) {
      const validation = validateAgainstSchema(step.outputSchema, output ?? {}, "output");
      if (!validation.ok) {
        const message = `agent output validation failed: ${validation.errors.join("; ")}`;
        return handleStepFailure(workflow, runId, step, attempt, message, false, []);
      }
    }
    return settleCompletedAttempt(workflow, run, attempt, { outcome, output });
  };

  /** Probes, mints and starts. Every way out is a launch result, a rejection included. */
  const launchAgent = async (
    authSpec: AgentStepIR["auth"],
    attempt: StepAttemptRecord,
    request: Omit<AgentStepRequest, "secrets">,
  ): Promise<AgentLaunch> => {
    const parked = (reason: string): AgentStepStartResult => ({
      status: "pending",
      reason,
      retryAfterMs: PARKED_RETRY_MS,
    });
    let leases: readonly ActiveAuthLease[] = [];
    try {
      // A retried attempt can still hold leases. Never mint on top of a live credential.
      const unrevoked = await revokeLeases(attempt.id, attempt.activeLeases);
      if (unrevoked.length > 0) {
        return { result: parked("lease_revocation_failed"), leases };
      }
      if (runner.canStart !== undefined && !(await runner.canStart(request.target))) {
        return { result: parked("target_unavailable"), leases };
      }
      const auth = await mintOwnedStepAuth(request.runId, attempt.id, authSpec);
      leases = auth.leases;
      if (auth.taken) {
        return { result: { status: "taken", reason: auth.reason }, leases };
      }
      return { result: await runner.start({ ...request, secrets: auth.secrets }), leases };
    } catch (error) {
      return {
        result: {
          status: "failed",
          error: errorMessage(error),
          retryable: isErrorRetryable(error),
        },
        leases,
      };
    }
  };

  /** Applies a launch result, unless the attempt was taken while the launch was in flight. */
  const settleAgentLaunch = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: AgentStepIR,
    attempt: StepAttemptRecord,
    { result, leases }: AgentLaunch,
  ): Promise<{ readonly done: boolean }> => {
    const { runId } = attempt;
    // Only a running agent keeps its credentials.
    if (result.status !== "running") {
      await revokeLeases(attempt.id, leases);
    }
    if (result.status === "taken") {
      await withdrawAttempt(workflow, attempt, result.reason);
      return { done: false };
    }

    if (result.status === "running") {
      const executionId = result.executionId ?? attempt.executionId;
      const status = await store.setAttemptExecutionId(attempt.id, executionId);
      if (!status.active) {
        await cancelExecution(executionId, status.reason);
        await revokeLeases(attempt.id, leases);
        await withdrawAttempt(workflow, attempt, status.reason);
      }
      return { done: false };
    }
    if (result.status === "pending") {
      if (result.reason === STEP_RETRY_BACKOFF_REASON) {
        const message = `pending reason "${STEP_RETRY_BACKOFF_REASON}" is reserved by the engine`;
        return handleStepFailure(workflow, runId, step, attempt, message, false, []);
      }
      const now = clock.now();
      const wakeAt =
        result.retryAfterMs === undefined
          ? undefined
          : new Date(now.getTime() + result.retryAfterMs);
      const wait: StepWaitSpec = { kind: "pending", reason: result.reason, wakeAt };
      if ((await store.suspendStepAttempt(attempt.id, wait, now)) === undefined) {
        await withdrawAttempt(workflow, attempt, result.reason);
      }
      return { done: false };
    }
    if (result.status === "failed") {
      return handleStepFailure(
        workflow,
        runId,
        step,
        attempt,
        result.error,
        result.retryable !== false,
        [],
      );
    }

    const checked = checkAgentOutcome(step, result.outcome);
    if ("refusal" in checked) {
      const message = `agent outcome validation failed: ${checked.refusal}`;
      return handleStepFailure(workflow, runId, step, attempt, message, false, []);
    }

    return recordAgentResult(workflow, run, step, attempt, checked, result.output);
  };

  const executeAgentStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: AgentStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const ctx = buildExpressionContext(workflow, run, attempt);
    const prompt = evaluateStringExpression(step.prompt, ctx);
    const title = step.title === undefined ? undefined : evaluateStringExpression(step.title, ctx);
    const stepEnv = evaluateStringMap(step.env, ctx);

    const launch = await launchAgent(step.auth, attempt, {
      runId: run.id,
      workflowId: workflow.id,
      stepId: step.id,
      attempt: attempt.attempt,
      executionId: attempt.executionId,
      prompt,
      title,
      target: step.target,
      agent: step.agent,
      continuation: step.continuation,
      env: stepEnv,
      outcomes: step.outcomes,
      outputSchema: step.outputSchema,
      tools: step.tools,
      allowOutputs: step.allowOutputs,
      maxRuntimeMs: step.maxRuntimeMs,
      idleTimeoutMs: step.idleTimeoutMs,
      startupTimeoutMs: step.startupTimeoutMs,
      autoArchive: step.autoArchive,
      background: step.background,
    });

    return settleAgentLaunch(workflow, run, step, attempt, launch);
  };

  /** Why an integration's completed result is unusable, or `undefined`. */
  const checkIntegrationResult = (
    label: string,
    stepId: string,
    stepSpec: IntegrationStepSpec,
    result: { readonly outcome: string; readonly output?: JsonObject },
  ): string | undefined => {
    const checked = checkOutcome(stepId, integrationOutcomes(stepSpec), result.outcome);
    if ("refusal" in checked) {
      return `${label} outcome validation failed: ${checked.refusal}`;
    }
    if (stepSpec.outputSchema === undefined || result.output === undefined) {
      return undefined;
    }
    const outCheck = validateAgainstSchema(stepSpec.outputSchema, result.output, "output");
    return outCheck.ok
      ? undefined
      : `${label} output validation failed: ${outCheck.errors.join("; ")}`;
  };

  const executeIntegrationStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: IntegrationStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const integration = registry.get(step.integration);
    const stepSpec = integration?.steps?.[step.step];
    if (stepSpec === undefined) {
      const message = `integration step "${step.integration}.${step.step}" is not registered`;
      return handleStepFailure(workflow, run.id, step, attempt, message, false, []);
    }

    const ctx = buildExpressionContext(workflow, run, attempt);
    const evaluatedInput = evaluateExprMap(step.input, ctx);

    const inputCheck = validateAgainstSchema(stepSpec.inputSchema, evaluatedInput, "input");
    if (!inputCheck.ok) {
      const message = `integration step "${step.integration}.${step.step}" input validation failed: ${inputCheck.errors.join("; ")}`;
      return handleStepFailure(workflow, run.id, step, attempt, message, false, []);
    }

    let mintedLeases: readonly ActiveAuthLease[] = [];
    let execResult;
    try {
      const auth = await mintOwnedStepAuth(run.id, attempt.id, step.auth);
      mintedLeases = auth.leases;
      if (auth.taken) {
        await revokeLeases(attempt.id, mintedLeases);
        await withdrawAttempt(workflow, attempt, auth.reason);
        return { done: false };
      }

      execResult = await stepSpec.execute(evaluatedInput, makeIntegrationContext(step.integration));
    } catch (error) {
      const message = errorMessage(error);
      return handleStepFailure(
        workflow,
        run.id,
        step,
        attempt,
        message,
        isErrorRetryable(error),
        mintedLeases,
      );
    }

    // Revoke leases immediately on BOTH completion AND suspension (waits hold zero leases).
    // Settlement/store errors below propagate instead of re-executing an action that already ran.
    await revokeLeases(attempt.id, mintedLeases);

    if (execResult.status === "suspended") {
      const timeoutMs = execResult.timeoutMs ?? step.timeoutMs;
      const now = clock.now();
      const wakeAt = timeoutMs !== undefined ? new Date(now.getTime() + timeoutMs) : undefined;
      await store.suspendStepAttempt(
        attempt.id,
        {
          kind: "integration",
          integrationId: step.integration,
          stepName: step.step,
          waitKey: execResult.waitKey,
          input: evaluatedInput,
          wakeAt,
        },
        now,
      );
      return { done: false };
    }

    const label = `integration step "${step.integration}.${step.step}"`;
    const unusable = checkIntegrationResult(label, step.id, stepSpec, execResult);
    if (unusable !== undefined) {
      return await handleStepFailure(workflow, run.id, step, attempt, unusable, false, []);
    }

    return settleCompletedAttempt(workflow, run, attempt, {
      outcome: execResult.outcome,
      output: execResult.output,
    });
  };

  /**
   * Ends the call the run is waiting on, once the called run has ended, the step has timed out, or
   * a workflow update removed/replaced the call state. `true` when the run has a next step to take.
   */
  const settleCall = async (workflow: WorkflowIR, runId: string): Promise<boolean> => {
    const run = await store.loadRun(runId);
    const call = run === undefined ? undefined : findWorkflowCall(run);
    if (run === undefined || call === undefined) {
      return false;
    }

    const { targetRunId, wakeAt } = call.wait;
    const step = workflow.states[call.attempt.stepId];
    let result: SettleStepAttemptInput["attempt"] | undefined;
    let next: StepSettlementNext;
    if (step?.kind !== "workflow") {
      const error =
        step === undefined
          ? `unknown state "${call.attempt.stepId}"`
          : `state "${call.attempt.stepId}" is no longer a workflow step`;
      result = { status: "failed", error };
      next = { kind: "end", end: { status: "failed", terminalReason: error } };
    } else {
      const target = targetRunId === null ? undefined : await store.loadRun(targetRunId);
      result = readCallResult(step, target);
      if (result === undefined && wakeAt !== undefined && wakeAt <= clock.now()) {
        result = { status: "timed_out" };
      }
      if (result === undefined) {
        return false;
      }
      // Routes and outputs read the step as it will be once this attempt has ended.
      const projected = projectAttempt(run, call.attempt.id, result);
      if (result.status === "failed") {
        next = decideAfterFailure(workflow, projected, step.id, result.error);
      } else {
        const ending: StepEnding =
          result.status === "completed"
            ? { outcome: result.outcome }
            : { engineResult: "timed_out" };
        next = decideAfterStep(workflow, projected, step.id, ending);
      }
    }

    const settled = await store.settleStepAttempt({
      runId,
      attemptId: call.attempt.id,
      expectedTargetRunId: targetRunId,
      allowPaused: false,
      attempt: result,
      next,
      now: clock.now(),
    });
    // Taken meanwhile: paused, cancelled, or now waiting on the run that replaced the target.
    if (settled === undefined) {
      return false;
    }
    if (settled.ended !== undefined) {
      await afterRunEnded(settled.ended);
      return false;
    }
    return settled.run.status !== "paused";
  };

  const executeWorkflowStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: WorkflowStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const refuse = (message: string): Promise<{ readonly done: boolean }> =>
      handleStepFailure(workflow, run.id, step, attempt, message, false, []);

    const callee = workflows.get(step.workflow);
    if (callee === undefined) {
      return refuse(`workflow "${step.workflow}" is not registered`);
    }
    if (!callee.enabled) {
      return refuse(`workflow "${step.workflow}" is disabled`);
    }
    const trigger = callee.on.find((item) => item.event === "workflow.call");
    if (trigger === undefined) {
      return refuse(`workflow "${step.workflow}" has no workflow.call trigger`);
    }

    let start: WorkflowStart;
    try {
      const ctx = buildExpressionContext(workflow, run, attempt);
      const inputs = evaluateExprMap(step.inputs, ctx);
      start = resolveWorkflowStart(callee, { trigger, inputs, onConflict: step.onConflict });
    } catch (error) {
      return refuse(errorMessage(error));
    }

    const now = clock.now();
    const wakeAt =
      step.timeoutMs === undefined ? undefined : new Date(now.getTime() + step.timeoutMs);
    const accepted = await store.callWorkflow({
      runId: run.id,
      attemptId: attempt.id,
      wakeAt,
      target: { ...start, now },
    });
    // The run was cancelled or paused meanwhile, so it calls nothing.
    if (accepted === undefined) {
      return { done: false };
    }
    if (accepted.action === "replaced") {
      await releaseReplacedRun(accepted);
    }
    if (accepted.action === "started" || accepted.action === "replaced") {
      await wake(accepted.run.id);
    }
    return { done: await settleCall(workflow, run.id) };
  };

  const executeGateStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: GateStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const ctx = buildExpressionContext(workflow, run, attempt);
    const title = evaluateStringExpression(step.title, ctx);
    const summary =
      step.summary === undefined ? undefined : evaluateStringExpression(step.summary, ctx);
    const openedAt = clock.now();
    const expiresAt =
      step.timeoutMs !== undefined ? new Date(openedAt.getTime() + step.timeoutMs) : undefined;

    const gate = await store.openGate({
      runId: run.id,
      workflowId: workflow.id,
      stepId: step.id,
      attemptId: attempt.id,
      title,
      summary,
      recommended: step.recommended,
      choices: step.choices,
      openedAt,
      expiresAt,
    });
    if (gate === undefined) {
      return { done: false };
    }
    await gates.onGateOpened(gate);
    return { done: false };
  };

  const executeSleepStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: SleepStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const now = clock.now();
    let wakeAt: Date;
    if (step.durationMs !== undefined) {
      wakeAt = new Date(now.getTime() + step.durationMs);
    } else if (step.until !== undefined) {
      const ctx = buildExpressionContext(workflow, run, attempt);
      const iso = evaluateStringExpression(step.until, ctx);
      const parsed = new Date(iso);
      if (Number.isNaN(parsed.getTime())) {
        const message = `invalid sleep.until timestamp: ${JSON.stringify(iso)}`;
        const settled = await store.settleStepAttempt({
          runId: run.id,
          attemptId: attempt.id,
          attempt: { status: "failed", error: message },
          next: { kind: "end", end: { status: "failed", terminalReason: message } },
          now,
        });
        if (settled?.ended !== undefined) {
          await afterRunEnded(settled.ended);
        }
        return { done: false };
      }
      wakeAt = parsed;
    } else {
      wakeAt = now;
    }

    if (wakeAt.getTime() <= now.getTime()) {
      return settleCompletedAttempt(workflow, run, attempt, { outcome: "done", now });
    }

    await store.suspendStepAttempt(attempt.id, { kind: "sleep", wakeAt }, now);
    return { done: false };
  };

  const executeBranchStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: BranchStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const target = selectBranchTarget(workflow, run, step, attempt);
    // A branch reports nothing, so it ends like any step that declares no outcomes.
    return settleCompletedAttempt(workflow, run, attempt, {
      outcome: "ok",
      ending: { target },
    });
  };

  const dispatchStepExecution = (
    workflow: WorkflowIR,
    freshRun: WorkflowRunSnapshot,
    step: StepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    switch (step.kind) {
      case "agent":
        return executeAgentStep(workflow, freshRun, step, attempt);
      case "integration":
        return executeIntegrationStep(workflow, freshRun, step, attempt);
      case "workflow":
        return executeWorkflowStep(workflow, freshRun, step, attempt);
      case "gate":
        return executeGateStep(workflow, freshRun, step, attempt);
      case "sleep":
        return executeSleepStep(workflow, freshRun, step, attempt);
      case "branch":
        return executeBranchStep(workflow, freshRun, step, attempt);
    }
  };

  /** Routes past a step that has spent its loops. `true` when the run moved to a next state. */
  const bypassStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: StepIR,
  ): Promise<boolean> => {
    const next = decideAfterStep(workflow, run, step.id, {
      engineResult: "max_loops_exceeded",
    });
    const moved = await store.transitionState({
      runId: run.id,
      expectedStatus: ["running"],
      expectedState: step.id,
      next,
      now: clock.now(),
    });
    if (moved === undefined) {
      return false;
    }
    if (moved.ended !== undefined) {
      await afterRunEnded(moved.ended);
      return false;
    }
    return true;
  };

  /**
   * Takes the attempt the current step is about to run. `undefined` when there is nothing to
   * dispatch: someone else holds it, or a step limit does.
   */
  const claimAttempt = async (
    run: WorkflowRunSnapshot,
    step: StepIR,
    parked: StepAttemptRecord | undefined,
  ): Promise<StepAttemptRecord | undefined> => {
    const limits = stepLimitsOf(step);
    // A parked attempt is reused, so a retry consumes neither a loop nor an attempt number.
    const attempt =
      parked === undefined
        ? await store.beginStepAttempt({
            runId: run.id,
            stepId: step.id,
            limits,
            now: clock.now(),
          })
        : await store.resumeStepAttempt(parked.id, { limits, now: clock.now() });
    if (attempt === undefined || attempt.status === "running") {
      return attempt;
    }
    // Held by a limit, or refused because the run had ended: nothing is minted or started. A
    // credential left from an earlier launch is still revoked, so a held step keeps none.
    await revokeLeases(attempt.id, attempt.activeLeases);
    return undefined;
  };

  /**
   * The attempt `step` dispatches now: its parked one, a new one, or a call that was never recorded.
   * `"bypassed"` when a limit routed the run elsewhere, `undefined` when there is nothing to do.
   */
  const takeAttempt = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: StepIR,
    parked: StepAttemptRecord | undefined,
  ): Promise<StepAttemptRecord | "bypassed" | undefined> => {
    if (parked !== undefined) {
      return claimAttempt(run, step, parked);
    }
    const active = run.attempts.find(
      (item) => item.stepId === step.id && (item.status === "running" || item.status === "waiting"),
    );
    // Local/atomic steps (`workflow`, `gate`, `sleep`, `branch`) leave `running` in one store
    // write, so a `running` attempt left behind by a crash never committed and is safe to resume.
    if (active?.status === "running" && isAtomicLocalStep(step.kind)) {
      return active;
    }
    if (active !== undefined) {
      return undefined;
    }
    const executedCount = run.loopCounts[step.id] ?? 0;
    if (step.maxLoops !== undefined && executedCount >= step.maxLoops) {
      return (await bypassStep(workflow, run, step)) ? "bypassed" : undefined;
    }
    return claimAttempt(run, step, undefined);
  };

  /** Takes the run as far as it can go now. Returns `true` when yielding to woken runs. */
  const driveRun = async (runId: string): Promise<boolean> => {
    while (true) {
      const run = await loadRunOrThrow(runId);
      if (isWaitingOnCall(run)) {
        if (await settleCall(getWorkflowOrThrow(run.workflowId), run.id)) {
          continue;
        }
        return false;
      }
      const next = findResumableAttempt(run, clock.now());
      if (next.kind === "hold") {
        return false;
      }
      const workflow = getWorkflowOrThrow(run.workflowId);
      const step: StepIR | undefined = workflow.states[run.currentState];
      if (step === undefined) {
        const terminalReason = `unknown state "${run.currentState}"`;
        const moved = await store.transitionState({
          runId: run.id,
          expectedStatus: ["running", "waiting"],
          expectedState: run.currentState,
          next: { kind: "end", end: { status: "failed", terminalReason } },
          now: clock.now(),
        });
        if (moved?.ended !== undefined) {
          await afterRunEnded(moved.ended);
        }
        return false;
      }

      const attempt = await takeAttempt(workflow, run, step, next.parked);
      if (attempt === "bypassed") {
        continue;
      }
      if (attempt === undefined) {
        return false;
      }

      const freshRun = await loadRunOrThrow(run.id);
      const result = await dispatchStepExecution(workflow, freshRun, step, attempt);
      if (result.done) {
        if (wokenRuns.size > 0) {
          return true;
        }
        continue;
      }

      const { attempts } = await loadRunOrThrow(run.id);
      const stopped = attempts.find((item) => item.id === attempt.id);
      if (stopped?.status === "waiting") {
        // Parked as `pending`, it never started.
        const reasons = stopped.wait?.kind === "pending" ? START_WITHDRAWN : PLACE_FREED;
        await wakeNextInLine(workflow.id, step.id, reasons);
      }
      return false;
    }
  };

  const driveExclusively = async (runId: string): Promise<boolean> => {
    wokenRuns.delete(runId);
    advancingRuns.add(runId);
    try {
      return await driveRun(runId);
    } catch (error) {
      // The step may have run without being routed, so a wake that came meanwhile must not repeat it.
      wokenRuns.delete(runId);
      throw error;
    } finally {
      advancingRuns.delete(runId);
    }
  };

  /**
   * Advances the woken runs one after another, as a host's queue would. A failure belongs to the
   * run that had it, not to the operation that woke it. A run being driven elsewhere is left to the
   * operation driving it, which comes here next.
   */
  const advanceWokenRuns = async (): Promise<void> => {
    while (true) {
      const runId = [...wokenRuns].find((id) => !advancingRuns.has(id));
      if (runId === undefined) {
        return;
      }
      try {
        const yielded = await driveExclusively(runId);
        if (yielded) {
          wokenRuns.add(runId);
        }
      } catch (error) {
        log.error("woken run failed to advance", { runId, error: errorMessage(error) });
      }
    }
  };

  /** Runs an operation that can wake runs, then advances those, even if it failed. */
  const thenAdvanceWokenRuns = async <Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> => {
    try {
      return await operation();
    } finally {
      await advanceWokenRuns();
    }
  };

  const advanceRun = async (runId: string): Promise<WorkflowRunSnapshot> => {
    wokenRuns.delete(runId);
    await thenAdvanceWokenRuns(async () => {
      while (true) {
        // One woken earlier may be next in line for the step this run is about to take.
        await advanceWokenRuns();
        if (advancingRuns.has(runId)) {
          // The advance in progress may already be past what this call saw, so the run goes again.
          wokenRuns.add(runId);
          return;
        }
        const yielded = await driveExclusively(runId);
        if (!yielded) {
          return;
        }
      }
    });
    return loadRunOrThrow(runId);
  };

  const deliverEvent = (
    event: NormalizedIntegrationEvent,
  ): Promise<readonly WorkflowRunSnapshot[]> =>
    thenAdvanceWokenRuns(async () => {
      const resumed: WorkflowRunSnapshot[] = [];
      const waits = await store.listSuspendedWaits("integration", { includePaused: true });

      for (const entry of waits) {
        if (entry.wait.kind !== "integration") {
          continue;
        }
        const run = await store.loadRun(entry.runId);
        if (run === undefined || (run.status !== "waiting" && run.status !== "paused")) {
          continue;
        }
        const integration = registry.get(entry.wait.integrationId);
        const stepSpec = integration?.steps?.[entry.wait.stepName];
        if (stepSpec?.onEvent === undefined) {
          continue;
        }

        const eventResult = await stepSpec.onEvent(
          event,
          entry.wait.input,
          makeIntegrationContext(entry.wait.integrationId),
        );
        if (eventResult.status === "still_waiting") {
          continue;
        }

        const workflow = getWorkflowOrThrow(run.workflowId);
        const label = `integration wait "${entry.wait.integrationId}.${entry.wait.stepName}"`;
        const unusable = checkIntegrationResult(label, entry.stepId, stepSpec, eventResult);
        const { outcome, output } = eventResult;
        const attemptPatch: SettleStepAttemptInput["attempt"] =
          unusable === undefined
            ? { status: "completed", outcome, output }
            : { status: "failed", error: unusable };
        const projected = projectAttempt(run, entry.attemptId, attemptPatch);
        const next =
          unusable === undefined
            ? decideAfterStep(workflow, projected, entry.stepId, { outcome })
            : decideAfterFailure(workflow, projected, entry.stepId, unusable);
        const settled = await store.settleStepAttempt({
          runId: run.id,
          attemptId: entry.attemptId,
          allowPaused: true,
          attempt: attemptPatch,
          next,
          now: clock.now(),
        });
        // It ended meanwhile, or the run is paused and holds the result until resume() commits it.
        if (settled === undefined || settled.run.status === "paused") {
          continue;
        }
        if (settled.ended !== undefined) {
          await afterRunEnded(settled.ended);
          resumed.push(settled.ended.run);
          continue;
        }
        await wakeNextInLine(workflow.id, entry.stepId);
        resumed.push(await advanceRun(run.id));
      }

      return resumed;
    });

  /** Releases agents and leases that a cancelled run may still hold. */
  const releaseCancelledRun = async (
    run: WorkflowRunSnapshot,
    executionIds: readonly string[],
    reason: string,
  ): Promise<void> => {
    for (const executionId of executionIds) {
      await cancelExecution(executionId, reason);
    }
    for (const attempt of run.attempts) {
      await revokeLeases(attempt.id, attempt.activeLeases);
    }
  };

  const releaseReplacedRun = async (replaced: ReplacedRun): Promise<void> => {
    const { cancelledRun, cancelledExecutions } = replaced;
    try {
      await releaseCancelledRun(cancelledRun, cancelledExecutions, "superseded_by_new_run");
      await wakeNextInLine(cancelledRun.workflowId, cancelledRun.currentState);
    } catch (error) {
      // The old run is cancelled either way, and its callers already wait on the replacement, which
      // must start. `cancel(runId)` releases what is left.
      log.error("replaced run was not fully released", {
        runId: cancelledRun.id,
        error: errorMessage(error),
      });
    }
  };

  const cancelRun = async (runId: string, reason = "cancelled"): Promise<WorkflowRunSnapshot> => {
    const cancelled = await store.cancelRun({ runId, reason, now: clock.now() });
    if (cancelled !== undefined) {
      await releaseCancelledRun(cancelled.run, cancelled.cancelledExecutions, reason);
      await afterRunEnded(cancelled);
      return loadRunOrThrow(runId);
    }
    const run = await loadRunOrThrow(runId);
    if (run.status === "cancelled") {
      // It can still hold agents or leases: a stop or a revocation may have failed.
      const cutShort = run.attempts.filter(
        ({ status }) => status === "running" || status === "cancelled",
      );
      const executionIds = cutShort.map((attempt) => attempt.executionId);
      await releaseCancelledRun(run, executionIds, reason);
      await wakeNextInLine(run.workflowId, run.currentState);
      return loadRunOrThrow(run.id);
    }
    return run;
  };

  /** Stops agents and revokes leases for attempts cancelled by `pauseRun`. */
  const stopPausedAttempts = async (
    executionIds: readonly string[],
    attempts: readonly StepAttemptRecord[],
  ): Promise<void> => {
    let firstError: unknown;
    for (const executionId of executionIds) {
      try {
        await runner.cancel(executionId, "paused");
      } catch (error) {
        firstError ??= error;
      }
    }
    for (const attempt of attempts) {
      await revokeLeases(attempt.id, attempt.activeLeases);
    }
    if (firstError !== undefined) {
      throw firstError;
    }
  };

  const pauseRun = async (runId: string): Promise<WorkflowRunSnapshot> => {
    const paused = await store.pauseRun(runId, clock.now());
    if (paused === undefined) {
      const run = await loadRunOrThrow(runId);
      if (run.status !== "paused") {
        throw new Error(`cannot pause run "${runId}" in status "${run.status}"`);
      }
      const toStop = run.attempts.filter(
        (attempt) =>
          attempt.stepId === run.currentState &&
          attempt.status === "cancelled" &&
          attempt.error === "paused",
      );
      await stopPausedAttempts(
        toStop.map((attempt) => attempt.executionId),
        toStop,
      );
      return loadRunOrThrow(runId);
    }

    const cancelledIds = new Set(paused.cancelledExecutions);
    const cancelledAttempts = paused.run.attempts.filter((attempt) =>
      cancelledIds.has(attempt.executionId),
    );
    try {
      await stopPausedAttempts(paused.cancelledExecutions, cancelledAttempts);
    } finally {
      await wakeNextInLine(paused.run.workflowId, paused.run.currentState);
    }
    return loadRunOrThrow(runId);
  };

  const doesTriggerMatchEvent = (
    trigger: TriggerIR,
    event: NormalizedIntegrationEvent,
  ): boolean => {
    if (trigger.event !== event.type) {
      return false;
    }
    if (!hasTriggerConditions(trigger)) {
      return true;
    }
    if (trigger.connection !== undefined && trigger.connection !== event.connection) {
      return false;
    }
    if (!hasTriggerFilters(trigger)) {
      return true;
    }

    const dotIdx = event.type.indexOf(".");
    if (dotIdx > 0) {
      const integrationId = event.type.slice(0, dotIdx);
      const integration = registry.get(integrationId);
      const triggerSpec = integration?.triggers?.[event.type];
      if (triggerSpec?.matchFilters !== undefined) {
        return triggerSpec.matchFilters(event, trigger.filters);
      }
    }

    return matchGenericFilters(event, trigger.filters);
  };

  const findMatchingTrigger = (
    workflow: WorkflowIR,
    event: NormalizedIntegrationEvent,
  ): TriggerIR | undefined => {
    return workflow.on.find((trigger) => doesTriggerMatchEvent(trigger, event));
  };

  const resolveTriggerForStart = (
    workflow: WorkflowIR,
    event: NormalizedIntegrationEvent | undefined,
  ): TriggerIR => {
    if (event === undefined) {
      const manual = workflow.on.find((trigger) => trigger.event === "manual.run");
      if (manual === undefined) {
        throw new Error(`workflow "${workflow.id}" has no trigger for manual.run`);
      }
      return manual;
    }
    const matched = findMatchingTrigger(workflow, event);
    if (matched === undefined) {
      throw new Error(`workflow "${workflow.id}" has no trigger for ${event.type}`);
    }
    return matched;
  };

  /**
   * Notifies the gate sink (if any) and always completes post-settlement wakeups or advancement
   * even if the notification callback rejects, then rethrows the callback error.
   */
  const finishSettledWait = async (
    settled: SettleStepAttemptResult,
    notify?: () => Promise<void>,
  ): Promise<WorkflowRunSnapshot> => {
    let notifyError: unknown;
    if (notify !== undefined) {
      try {
        await notify();
      } catch (error) {
        notifyError = error;
      }
    }
    let result: WorkflowRunSnapshot;
    if (settled.run.status === "paused") {
      result = settled.run;
    } else if (settled.ended !== undefined) {
      await thenAdvanceWokenRuns(() => afterRunEnded(settled.ended!));
      result = settled.ended.run;
    } else {
      result = await advanceRun(settled.run.id);
    }
    if (notifyError !== undefined) {
      throw notifyError;
    }
    return result;
  };

  /**
   * Applies the timer of a wait that is due. `undefined` when there was nothing to apply: the wait
   * can have ended or paused since it was read.
   */
  const expireWait = async (
    run: WorkflowRunSnapshot,
    { attemptId, stepId, wait }: Omit<SuspendedWaitRecord, "runId">,
    now: Date,
  ): Promise<WorkflowRunSnapshot | undefined> => {
    if (wait.kind === "pending") {
      return isRetryDue(run, now) ? advanceRun(run.id) : undefined;
    }
    if (wait.kind === "workflow") {
      return advanceRun(run.id);
    }
    const workflow = getWorkflowOrThrow(run.workflowId);
    const attemptPatch: SettleStepAttemptInput["attempt"] =
      wait.kind === "sleep" ? { status: "completed", outcome: "done" } : { status: "timed_out" };
    const ending: StepEnding =
      wait.kind === "sleep" ? { outcome: "done" } : { engineResult: "timed_out" };
    const next = decideAfterStep(
      workflow,
      projectAttempt(run, attemptId, attemptPatch),
      stepId,
      ending,
    );
    const gate: GateSettlement | undefined =
      wait.kind === "gate" ? { gateId: wait.gateId, status: "expired" } : undefined;
    const settled = await store.settleStepAttempt({
      runId: run.id,
      attemptId,
      gate,
      allowPaused: false,
      attempt: attemptPatch,
      next,
      now,
    });
    if (settled === undefined) {
      return undefined;
    }
    const expiredGate = settled.gate;
    return finishSettledWait(
      settled,
      expiredGate === undefined
        ? undefined
        : () => Promise.resolve(gates.onGateExpired?.(expiredGate)),
    );
  };

  const startRun = async (
    workflow: WorkflowIR,
    trigger: TriggerIR,
    { event, inputs }: Pick<StartWorkflowInput, "event" | "inputs">,
  ): Promise<WorkflowRunSnapshot> => {
    const start = resolveWorkflowStart(workflow, { trigger, event, inputs });
    const accepted = await store.acceptRun({ ...start, event, now: clock.now() });
    if (accepted.action === "kept" || accepted.action === "queued") {
      return accepted.run;
    }
    if (accepted.action === "replaced") {
      await releaseReplacedRun(accepted);
    }
    return advanceRun(accepted.run.id);
  };

  /**
   * Advances the run once its step is settled. A step that is not `done` leaves the run alone: it
   * backs off, or the attempt had already ended and whoever ended it moves the run.
   */
  const goOnWhenDone = (
    runId: string,
    settle: () => Promise<{ readonly done: boolean }>,
  ): Promise<WorkflowRunSnapshot> =>
    thenAdvanceWokenRuns(async () => {
      const { done } = await settle();
      return done ? advanceRun(runId) : loadRunOrThrow(runId);
    });

  const engine: WorkflowEngine = {
    registerWorkflow,
    deliverEvent,

    async start(input: StartWorkflowInput): Promise<WorkflowRunSnapshot> {
      const workflow = getWorkflowOrThrow(input.workflowId);
      return startRun(workflow, resolveTriggerForStart(workflow, input.event), input);
    },

    async advance(runId: string): Promise<WorkflowRunSnapshot | undefined> {
      const run = await store.loadRun(runId);
      return run === undefined ? undefined : advanceRun(runId);
    },

    async ingest(event: NormalizedIntegrationEvent): Promise<IngestResult> {
      const resumedRuns = await deliverEvent(event);
      const matchedRuns: WorkflowRunSnapshot[] = [];

      const refusals: WorkflowStartError[] = [];

      for (const workflow of workflows.values()) {
        if (!workflow.enabled) {
          continue;
        }
        const trigger = findMatchingTrigger(workflow, event);
        if (trigger === undefined) {
          continue;
        }
        try {
          matchedRuns.push(await startRun(workflow, trigger, { event }));
        } catch (error) {
          if (!(error instanceof WorkflowStartError)) {
            throw error;
          }
          log.warn("workflow refused to start", { error: error.message });
          refusals.push(error);
        }
      }

      if (refusals.length > 0) {
        throw refusals[0];
      }
      return { matchedRuns, resumedRuns };
    },

    async completeAgentStep(input: CompleteAgentStepInput): Promise<WorkflowRunSnapshot> {
      const run = await loadRunOrThrow(input.runId);
      const attempt = run.attempts.find(
        (item) => item.executionId === input.executionId && item.status === "running",
      );
      if (attempt === undefined) {
        const existing = run.attempts.find((item) => item.executionId === input.executionId);
        if (existing !== undefined && (existing.status === "cancelled" || isRunOver(run.status))) {
          return run;
        }
        throw new Error(
          `no running agent step attempt with executionId "${input.executionId}" on run "${input.runId}"`,
        );
      }

      const workflow = getWorkflowOrThrow(run.workflowId);
      const step = workflow.states[attempt.stepId];
      if (step === undefined || step.kind !== "agent") {
        throw new Error(`state "${attempt.stepId}" is not an agent step`);
      }

      const { error } = input;
      if (error !== undefined) {
        const retryable = input.retryable !== false;
        const leases = attempt.activeLeases;
        return goOnWhenDone(run.id, () =>
          handleStepFailure(workflow, run.id, step, attempt, error, retryable, leases),
        );
      }

      // A refused outcome leaves the attempt running with its credentials, so the agent can retry.
      const checked = checkAgentOutcome(step, input.outcome);
      if ("refusal" in checked) {
        throw new Error(checked.refusal);
      }

      await revokeLeases(attempt.id, attempt.activeLeases);
      return goOnWhenDone(run.id, () =>
        recordAgentResult(workflow, run, step, attempt, checked, input.output),
      );
    },

    async resolveGate(
      gateId: string,
      resolution: GateResolutionInput,
    ): Promise<WorkflowRunSnapshot> {
      const gate = await store.getGate(gateId);
      if (gate === undefined) {
        throw new Error(`gate "${gateId}" not found`);
      }
      if (gate.status !== "open") {
        throw new Error(`gate "${gateId}" is already ${gate.status}`);
      }
      const validChoice = gate.choices.some((choice) => choice.id === resolution.choice);
      if (!validChoice) {
        throw new Error(
          `invalid gate choice "${resolution.choice}" for gate "${gateId}" (allowed: ${gate.choices.map((c) => c.id).join(", ")})`,
        );
      }

      const run = await loadRunOrThrow(gate.runId);
      const workflow = getWorkflowOrThrow(gate.workflowId);
      const now = clock.now();
      const lastGate = {
        choice: resolution.choice,
        note: resolution.note ?? null,
        actor: resolution.actor ?? null,
      };
      const attemptPatch: SettleStepAttemptInput["attempt"] = {
        status: "completed",
        outcome: resolution.choice,
        output: lastGate,
      };
      const projected = projectAttempt(run, gate.attemptId, attemptPatch, lastGate);
      const next = decideAfterStep(workflow, projected, gate.stepId, {
        outcome: resolution.choice,
      });
      const settled = await store.settleStepAttempt({
        runId: gate.runId,
        attemptId: gate.attemptId,
        gate: {
          gateId,
          status: "resolved",
          resolution: {
            choice: resolution.choice,
            note: resolution.note,
            actor: resolution.actor,
            resolvedAt: now,
          },
        },
        allowPaused: true,
        attempt: attemptPatch,
        next,
        now,
      });
      if (settled === undefined || settled.gate === undefined) {
        throw new Error(`gate "${gateId}" could not be resolved`);
      }

      const resolvedGate = settled.gate;
      return finishSettledWait(settled, () =>
        Promise.resolve(gates.onGateResolved?.(resolvedGate)),
      );
    },

    pause(runId: string): Promise<WorkflowRunSnapshot> {
      return thenAdvanceWokenRuns(() => pauseRun(runId));
    },

    async resume(runId: string): Promise<WorkflowRunSnapshot> {
      const resumed = await store.resumeRun(runId, clock.now());
      if (resumed === undefined) {
        const run = await loadRunOrThrow(runId);
        throw new Error(`cannot resume run "${runId}" in status "${run.status}"`);
      }
      if (resumed.action === "ended") {
        await thenAdvanceWokenRuns(() => afterRunEnded(resumed.finished));
        return resumed.finished.run;
      }

      const restored = resumed.run;
      // Inspect only the pre-existing paused wait before `advanceRun` can park a new one.
      const attempt = currentAttempt(restored);
      const wait = attempt?.wait;
      if (restored.status === "waiting" && attempt !== undefined && wait !== undefined) {
        const now = clock.now();
        if (isBackoffNotDue(attempt, now) && wait.wakeAt !== undefined) {
          await options.scheduleRunWakeup?.(runId, wait.wakeAt);
          return restored;
        }
        if (isExpiredTimedWait(wait, now)) {
          return (
            (await expireWait(
              restored,
              { attemptId: attempt.id, stepId: attempt.stepId, wait },
              now,
            )) ?? loadRunOrThrow(runId)
          );
        }
      }

      return advanceRun(runId);
    },

    cancel(runId: string, reason?: string): Promise<WorkflowRunSnapshot> {
      return thenAdvanceWokenRuns(() => cancelRun(runId, reason));
    },

    async tick(): Promise<TickResult> {
      const now = clock.now();
      const advanced: WorkflowRunSnapshot[] = [];
      let firstError: unknown;
      for (const entry of await store.findExpiredWaits(now)) {
        const run = await store.loadRun(entry.runId);
        if (run?.status !== "waiting") {
          continue;
        }
        try {
          const after = await expireWait(run, entry, now);
          if (after !== undefined) {
            advanced.push(after);
          }
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
      return { wokenRuns: advanced };
    },

    getRun(runId: string): Promise<WorkflowRunSnapshot | undefined> {
      return store.loadRun(runId);
    },

    listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]> {
      return store.listRuns(filter);
    },

    listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]> {
      return store.listOpenGates(filter);
    },
  };

  return engine;
}

function projectAttempt(
  run: WorkflowRunSnapshot,
  attemptId: string,
  patch: SettleStepAttemptInput["attempt"],
  lastGate?: WorkflowRunSnapshot["lastGate"],
): WorkflowRunSnapshot {
  const attempts = run.attempts.map((item) =>
    item.id === attemptId ? { ...item, ...patch, wait: undefined } : item,
  );
  return lastGate === undefined ? { ...run, attempts } : { ...run, attempts, lastGate };
}

function selectBranchTarget(
  workflow: WorkflowIR,
  run: WorkflowRunSnapshot,
  step: BranchStepIR,
  attempt: StepAttemptRecord,
): BranchStepIR["else"] {
  const ctx = buildExpressionContext(workflow, run, attempt);
  const taken = step.cases.find((item) => isTruthyJson(evaluateExpression(item.if, ctx)));
  return taken?.target ?? step.else;
}

function isWaitingOnCall(run: WorkflowRunSnapshot): boolean {
  const live = run.status === "running" || run.status === "waiting";
  return live && findWorkflowCall(run) !== undefined;
}

/** The run's last attempt, when it is of the step the run is at. */
function currentAttempt(run: WorkflowRunSnapshot): StepAttemptRecord | undefined {
  const last = run.attempts.at(-1);
  return last?.stepId === run.currentState ? last : undefined;
}

/** The current step's attempt, when its agent has yet to start and can be retried. */
function findParkedAttempt(run: WorkflowRunSnapshot): StepAttemptRecord | undefined {
  return run.attempts.find(
    (attempt) =>
      attempt.stepId === run.currentState &&
      attempt.status === "waiting" &&
      attempt.wait?.kind === "pending",
  );
}

/** Whether `driveRun` should hold a run as-is or proceed (optionally resuming a parked attempt). */
function findResumableAttempt(
  run: WorkflowRunSnapshot,
  now: Date,
): { readonly kind: "hold" } | { readonly kind: "proceed"; readonly parked?: StepAttemptRecord } {
  if (run.status !== "running" && run.status !== "waiting") {
    return { kind: "hold" };
  }
  const parked = findParkedAttempt(run);
  if (parked !== undefined && isBackoffNotDue(parked, now)) {
    return { kind: "hold" };
  }
  if (run.status !== "running" && parked === undefined) {
    return { kind: "hold" };
  }
  return { kind: "proceed", parked };
}

function isBackoffNotDue(attempt: StepAttemptRecord, now: Date): boolean {
  const wait = attempt.wait;
  return (
    wait?.kind === "pending" &&
    wait.reason === STEP_RETRY_BACKOFF_REASON &&
    wait.wakeAt !== undefined &&
    wait.wakeAt.getTime() > now.getTime()
  );
}

function isRetryDue(run: WorkflowRunSnapshot, now: Date): boolean {
  const wait = findParkedAttempt(run)?.wait;
  return wait?.kind === "pending" && wait.wakeAt !== undefined && wait.wakeAt <= now;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTruthyJson(value: JsonValue): boolean {
  return value !== false && value !== null && value !== 0 && value !== "";
}

function matchPayloadField(actual: JsonValue | undefined, expected: JsonValue): boolean {
  if (Array.isArray(expected)) {
    if (Array.isArray(actual)) {
      return expected.some((item) => actual.includes(item));
    }
    return expected.includes(actual as JsonValue);
  }
  if (Array.isArray(actual)) {
    return actual.includes(expected);
  }
  return JSON.stringify(actual) === JSON.stringify(expected);
}

function matchSingleFilter(
  event: NormalizedIntegrationEvent,
  key: string,
  expected: JsonValue,
): boolean {
  if (key === "from_users" && Array.isArray(expected)) {
    const actorLogin = event.actor?.login;
    const actorId = event.actor?.id;
    return expected.some((item) => item === actorLogin || item === actorId);
  }
  if (key === "contains" && typeof expected === "string") {
    return extractEventText(event).includes(expected);
  }
  if (key === "exclude_contains" && typeof expected === "string") {
    return !extractEventText(event).includes(expected);
  }
  if (key === "pattern" && typeof expected === "string") {
    return new RegExp(expected, "u").test(extractEventText(event));
  }
  return matchPayloadField(event.payload[key], expected);
}

function matchGenericFilters(event: NormalizedIntegrationEvent, filters: JsonObject): boolean {
  for (const [key, expected] of Object.entries(filters)) {
    if (!matchSingleFilter(event, key, expected)) {
      return false;
    }
  }
  return true;
}

function extractEventText(event: NormalizedIntegrationEvent): string {
  if (typeof event.prompt === "string" && event.prompt.length > 0) {
    return event.prompt;
  }
  if (typeof event.payload["body"] === "string") {
    return event.payload["body"];
  }
  if (typeof event.payload["text"] === "string") {
    return event.payload["text"];
  }
  return "";
}
