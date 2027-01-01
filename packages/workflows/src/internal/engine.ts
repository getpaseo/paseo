import {
  createIntegrationRegistry,
  type ActiveAuthLease,
  type AgentStepRequest,
  type AgentStepStartResult,
  type CompleteAgentStepInput,
  type FinishRunResult,
  type GateResolutionInput,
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
  type SettleWorkflowCallInput,
  type StartWorkflowInput,
  type StepAttemptRecord,
  type StepLimitWaitReason,
  type StepWaitSpec,
  type TickResult,
  type WorkflowEngine,
  type WorkflowEngineOptions,
  type WorkflowGateRecord,
  type WorkflowRunEnd,
  type WorkflowRunSnapshot,
  type WorkflowRunStatus,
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
import { decideAfterFailure, decideAfterStep, isRunOver, type AfterStep } from "./step-ending.js";
import { refuseUnenforcedLimits, stepLimitsOf } from "./step-limits.js";
import {
  computeBackoffMs,
  isErrorRetryable,
  refuseUnsupportedStepRetry,
  STEP_RETRY_BACKOFF_REASON,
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
  /** `taken`: the attempt was cancelled or paused before `start`, so no agent was launched. */
  readonly result: AgentStepStartResult | { readonly status: "taken" };
  /** Minted for this launch. */
  readonly leases: readonly ActiveAuthLease[];
}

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
  // Runs inside advanceRun, which never runs one twice at once.
  const advancingRuns = new Set<string>();
  // Runs woken while inside advanceRun, which takes them round once more.
  const rewake = new Set<string>();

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

  /** Gets a run that has something new to do advanced, by the host or else here. */
  const wake = async (runId: string): Promise<void> => {
    if (options.scheduleRunWakeup !== undefined) {
      await options.scheduleRunWakeup(runId, clock.now());
    } else {
      await advanceRun(runId);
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

  const finishRun = async (
    runId: string,
    end: WorkflowRunEnd,
    expectedStatus: readonly WorkflowRunStatus[] = ["running", "waiting"],
  ): Promise<WorkflowRunSnapshot> => {
    const finished = await store.finishRun({ ...end, runId, expectedStatus, now: clock.now() });
    if (finished !== undefined) {
      await afterRunEnded(finished);
      return finished.run;
    }
    // It ended another way, or a pause took it. Whoever did that does its own follow-up.
    const current = await store.loadRun(runId);
    if (current === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    return current;
  };

  const applyAfterStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    stepId: string,
    decision: AfterStep,
  ): Promise<WorkflowRunSnapshot> => {
    if (decision.kind === "hold") {
      return run;
    }
    if (decision.kind === "end") {
      return finishRun(run.id, decision.end);
    }
    const moved = await store.transitionRun({
      runId: run.id,
      expectedStatus: ["running", "waiting"],
      status: "running",
      currentState: decision.stateId,
      now: clock.now(),
    });
    await wakeNextInLine(workflow.id, stepId);
    return moved;
  };

  const transitionAfterStep = async (
    workflow: WorkflowIR,
    runId: string,
    stepId: string,
    ending: StepEnding,
  ): Promise<WorkflowRunSnapshot> => {
    const run = await store.loadRun(runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    const decision = decideAfterStep(workflow, run, stepId, ending);
    return applyAfterStep(workflow, run, stepId, decision);
  };

  /** A rejected stop is logged and passed over: the agent may still be working. */
  const cancelExecution = async (executionId: string, reason: string): Promise<void> => {
    try {
      await runner.cancel(executionId, reason);
    } catch (error) {
      log.warn("agent runner cancel failed", { executionId, error: errorMessage(error) });
    }
  };

  // cancel(), pause() and a superseding run take an attempt away. Neither mark is ever undone.
  const findTakenAttempt = async (
    runId: string,
    attemptId: string,
  ): Promise<{ readonly reason: string } | undefined> => {
    const run = await store.loadRun(runId);
    const attempt = run?.attempts.find((item) => item.id === attemptId);
    if (run?.status !== "cancelled" && attempt?.status !== "cancelled") {
      return undefined;
    }
    return { reason: attempt?.error ?? run?.terminalReason ?? "cancelled" };
  };

  const parkAgentStep = async (
    attemptId: string,
    reason: string,
    retryAfterMs: number | undefined,
  ): Promise<void> => {
    const now = clock.now();
    const wakeAt = retryAfterMs === undefined ? undefined : new Date(now.getTime() + retryAfterMs);
    await store.suspendStepAttempt(attemptId, { kind: "pending", reason, wakeAt }, now);
  };

  /** Routes a terminal failure through `onError` when configured, else fails the run. */
  const settleErrorOutcome = async (
    workflow: WorkflowIR,
    runId: string,
    stepId: string,
    error: string,
  ): Promise<boolean> => {
    const run = await store.loadRun(runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    const decision = decideAfterFailure(workflow, run, stepId, error);
    await applyAfterStep(workflow, run, stepId, decision);
    return decision.kind === "continue";
  };

  /** The wait for the retry that failing this attempt earns, if the step has one left. */
  const retryWait = async (
    runId: string,
    step: StepIR,
    attempt: StepAttemptRecord,
    now: Date,
  ): Promise<Extract<StepWaitSpec, { readonly kind: "pending" }> | undefined> => {
    const retry = "retry" in step ? step.retry : undefined;
    if (retry === undefined) {
      return undefined;
    }
    const run = await store.loadRun(runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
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

  /** Waits out the backoff of a parked retry. `done` when it can run now. */
  const awaitRetry = async (
    run: WorkflowRunSnapshot,
    now: Date,
  ): Promise<{ readonly done: boolean }> => {
    const parked = currentAttempt(run);
    // Nothing to wait for: the run is held or over, or this failure was not the one to record.
    if (
      run.status !== "waiting" ||
      parked?.wait?.kind !== "pending" ||
      parked.wait.reason !== STEP_RETRY_BACKOFF_REASON ||
      parked.wait.wakeAt === undefined
    ) {
      return { done: false };
    }
    if (parked.wait.wakeAt.getTime() <= now.getTime()) {
      return { done: true };
    }
    if (options.scheduleRunWakeup !== undefined) {
      await options.scheduleRunWakeup(run.id, parked.wait.wakeAt);
    }
    return { done: false };
  };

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
    const retry = retryable ? await retryWait(runId, step, attempt, now) : undefined;
    const run = await store.completeStepAttempt({
      runId,
      attemptId: attempt.id,
      status: "failed",
      error,
      retry,
      now,
    });

    // Free the step's concurrency slot immediately so waiting runs proceed while this run backs off.
    await wakeNextInLine(workflow.id, step.id, PLACE_FREED);

    // Only a failure that is still the last thing to happen to the run routes it. A retry parked
    // behind it does not, and neither does a late report on an attempt that had already ended.
    const latest = run.attempts.at(-1);
    if (latest?.id !== attempt.id || latest.status !== "failed") {
      return awaitRetry(run, now);
    }

    const routed = await settleErrorOutcome(workflow, runId, step.id, error);
    return { done: routed };
  };

  /**
   * Records a result whose outcome the caller has checked, then routes on it. An output that
   * fails the step's schema fails the step without retrying. Callers must already have revoked
   * the attempt's leases.
   */
  const recordAgentResult = async (
    workflow: WorkflowIR,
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
    await store.completeStepAttempt({
      runId,
      attemptId: attempt.id,
      status: "completed",
      outcome,
      output,
      now: clock.now(),
    });
    await transitionAfterStep(workflow, runId, step.id, { outcome });
    return { done: true };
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
      const auth = await mintStepAuth(attempt.id, authSpec);
      leases = auth.leases;
      if (await findTakenAttempt(request.runId, attempt.id)) {
        return { result: { status: "taken" }, leases };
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
      return { done: false };
    }

    const taken = await findTakenAttempt(runId, attempt.id);
    if (taken !== undefined) {
      if (result.status === "running") {
        await cancelExecution(result.executionId ?? attempt.executionId, taken.reason);
        await revokeLeases(attempt.id, leases);
      }
      return { done: false };
    }

    if (result.status === "running") {
      if (result.executionId !== undefined && result.executionId !== attempt.executionId) {
        await store.setAttemptExecutionId(attempt.id, result.executionId);
      }
      return { done: false };
    }
    if (result.status === "pending") {
      if (result.reason === STEP_RETRY_BACKOFF_REASON) {
        const message = `pending reason "${STEP_RETRY_BACKOFF_REASON}" is reserved by the engine`;
        return handleStepFailure(workflow, runId, step, attempt, message, false, []);
      }
      await parkAgentStep(attempt.id, result.reason, result.retryAfterMs);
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

    return recordAgentResult(workflow, step, attempt, checked, result.output);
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

    return settleAgentLaunch(workflow, step, attempt, launch);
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

    let mintedLeases: ActiveAuthLease[] = [];
    let execResult;
    try {
      const authResult = await mintStepAuth(attempt.id, step.auth);
      mintedLeases = authResult.leases;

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

    await store.completeStepAttempt({
      runId: run.id,
      attemptId: attempt.id,
      status: "completed",
      outcome: execResult.outcome,
      output: execResult.output,
      now: clock.now(),
    });
    await transitionAfterStep(workflow, run.id, step.id, { outcome: execResult.outcome });
    return { done: true };
  };

  /**
   * Ends the call the run is waiting on, once the called run has ended or the step has expired.
   * `true` when the run then has a next step to take.
   */
  const settleCall = async (
    workflow: WorkflowIR,
    runId: string,
    { expiredAttemptId }: { readonly expiredAttemptId?: string } = {},
  ): Promise<boolean> => {
    const run = await store.loadRun(runId);
    const call = run === undefined ? undefined : findWorkflowCall(run);
    const step = call === undefined ? undefined : workflow.states[call.attempt.stepId];
    if (run === undefined || call === undefined || step?.kind !== "workflow") {
      return false;
    }

    const { targetRunId } = call.wait;
    const target = targetRunId === null ? undefined : await store.loadRun(targetRunId);
    let result: SettleWorkflowCallInput["attempt"] | undefined = readCallResult(step, target);
    // An expiry is for the attempt it was listed for: the run may have moved on to a later call.
    if (result === undefined && call.attempt.id === expiredAttemptId) {
      result = { status: "timed_out" };
    }
    if (result === undefined) {
      return false;
    }

    // Routes and outputs read the step as it will be once this attempt has ended.
    const ended: StepAttemptRecord = { ...call.attempt, ...result, wait: undefined };
    const attempts = run.attempts.map((item) => (item.id === ended.id ? ended : item));
    const projected = { ...run, attempts };
    let decision: AfterStep;
    if (result.status === "failed") {
      decision = decideAfterFailure(workflow, projected, step.id, result.error);
    } else {
      const ending: StepEnding =
        result.status === "completed" ? { outcome: result.outcome } : { engineResult: "timed_out" };
      decision = decideAfterStep(workflow, projected, step.id, ending);
    }
    if (decision.kind === "hold") {
      return false;
    }

    const settled = await store.settleWorkflowCall({
      runId,
      attemptId: call.attempt.id,
      expectedTargetRunId: targetRunId,
      attempt: result,
      next: decision,
      now: clock.now(),
    });
    // Taken meanwhile: paused, cancelled, or now waiting on the run that replaced the target.
    if (settled === undefined) {
      return false;
    }
    if (decision.kind === "continue") {
      await wakeNextInLine(workflow.id, step.id);
      return true;
    }
    await afterRunEnded(settled);
    return false;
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
      await supersede(accepted.cancelledRun, () => wake(accepted.run.id));
    }
    if (accepted.action === "started") {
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

    const suspended = await store.suspendStepAttempt(
      attempt.id,
      { kind: "gate", gateId: gate.id, wakeAt: expiresAt },
      openedAt,
    );
    // The attempt was taken while its gate opened, so nobody should answer it. The run may
    // already have a replacement gate, which stays open.
    if (suspended === undefined) {
      await store.cancelGate(gate.id);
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
        await store.completeStepAttempt({
          runId: run.id,
          attemptId: attempt.id,
          status: "failed",
          error: message,
          now,
        });
        await finishRun(run.id, { status: "failed", terminalReason: message });
        return { done: false };
      }
      wakeAt = parsed;
    } else {
      wakeAt = now;
    }

    if (wakeAt.getTime() <= now.getTime()) {
      await store.completeStepAttempt({
        runId: run.id,
        attemptId: attempt.id,
        status: "completed",
        outcome: "done",
        now,
      });
      await transitionAfterStep(workflow, run.id, step.id, { outcome: "done" });
      return { done: true };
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
    await store.completeStepAttempt({
      runId: run.id,
      attemptId: attempt.id,
      status: "completed",
      // A branch reports nothing, so it ends like any step that declares no outcomes.
      outcome: "ok",
      now: clock.now(),
    });
    await transitionAfterStep(workflow, run.id, step.id, { target });
    return { done: true };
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

  /** Routes past a step that has spent its loops. */
  const bypassStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: StepIR,
  ): Promise<boolean> => {
    const executedCount = run.loopCounts[step.id] ?? 0;
    if (step.maxLoops !== undefined && executedCount >= step.maxLoops) {
      await transitionAfterStep(workflow, run.id, step.id, {
        engineResult: "max_loops_exceeded",
      });
      return true;
    }
    return false;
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
            incrementLoop: true,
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
    // A recorded call waits, so a running one never reached the store and is made again.
    if (step.kind === "workflow" && active?.status === "running") {
      return active;
    }
    if (active !== undefined) {
      return undefined;
    }
    if (await bypassStep(workflow, run, step)) {
      return "bypassed";
    }
    return claimAttempt(run, step, undefined);
  };

  /** A step that ended while the run was paused is routed on resume, not run again. */
  const routeAttemptEndedWhilePaused = async (
    workflow: WorkflowIR,
    restored: WorkflowRunSnapshot,
  ): Promise<void> => {
    const attempt = currentAttempt(restored);
    const step = attempt === undefined ? undefined : workflow.states[attempt.stepId];
    if (attempt === undefined || step === undefined) {
      return;
    }
    let ending = endingOf(attempt);
    // A branch records no route, so its cases are read again, with its attempt as it was then.
    if (step.kind === "branch" && ending !== undefined) {
      const running = { ...attempt, status: "running" as const };
      const attempts = [...restored.attempts.slice(0, -1), running];
      ending = { target: selectBranchTarget(workflow, { ...restored, attempts }, step, running) };
    }
    if (ending !== undefined) {
      await transitionAfterStep(workflow, restored.id, attempt.stepId, ending);
      return;
    }
    if (attempt.status !== "failed") {
      return;
    }
    // A retry is parked in the write that records its failure, so this failure has none.
    const reason = attempt.error ?? `step "${attempt.stepId}" failed while paused`;
    await settleErrorOutcome(workflow, restored.id, attempt.stepId, reason);
  };

  /**
   * Takes the run as far as it can go now. Reports a step that stopped to wait after claiming its
   * place, with the held waits that can now be admitted.
   */
  const driveRun = async (
    runId: string,
    onSuspended: (stepId: string, reasons: readonly StepLimitWaitReason[]) => void,
  ): Promise<WorkflowRunSnapshot> => {
    while (true) {
      const run = await store.loadRun(runId);
      if (run === undefined) {
        throw new Error(`run "${runId}" not found`);
      }
      if (isWaitingOnCall(run)) {
        if (await settleCall(getWorkflowOrThrow(run.workflowId), run.id)) {
          continue;
        }
        return (await store.loadRun(run.id)) ?? run;
      }
      const next = findResumableAttempt(run, clock.now());
      if (next.kind === "hold") {
        return run;
      }
      const { parked } = next;
      const workflow = getWorkflowOrThrow(run.workflowId);
      const step: StepIR | undefined = workflow.states[run.currentState];
      if (step === undefined) {
        const terminalReason = `unknown state "${run.currentState}"`;
        return finishRun(run.id, { status: "failed", terminalReason });
      }

      const attempt = await takeAttempt(workflow, run, step, parked);
      if (attempt === "bypassed") {
        continue;
      }
      if (attempt === undefined) {
        return (await store.loadRun(run.id)) ?? run;
      }

      const freshRun = (await store.loadRun(run.id)) ?? run;
      const result = await dispatchStepExecution(workflow, freshRun, step, attempt);

      if (!result.done) {
        const finalSnap = await store.loadRun(run.id);
        if (finalSnap === undefined) {
          throw new Error(`run "${run.id}" not found`);
        }
        const settled = finalSnap.attempts.find((item) => item.id === attempt.id);
        if (settled?.status === "waiting") {
          // Parked as `pending`, it never started.
          onSuspended(step.id, settled.wait?.kind === "pending" ? START_WITHDRAWN : PLACE_FREED);
        }
        return finalSnap;
      }
    }
  };

  const advanceRun = async (runId: string): Promise<WorkflowRunSnapshot> => {
    if (advancingRuns.has(runId)) {
      // The advance in progress may already be past what this call saw, so it looks again.
      rewake.add(runId);
      const existing = await store.loadRun(runId);
      if (existing === undefined) {
        throw new Error(`run "${runId}" not found`);
      }
      return existing;
    }
    advancingRuns.add(runId);
    let suspended: { stepId: string; reasons: readonly StepLimitWaitReason[] } | undefined;
    let run: WorkflowRunSnapshot;
    try {
      do {
        run = await driveRun(runId, (stepId, reasons) => {
          suspended = { stepId, reasons };
        });
      } while (rewake.delete(runId));
    } finally {
      advancingRuns.delete(runId);
      // Still set only when the advance failed. Only a recorded call is looked at again, before the
      // error is reported: elsewhere another pass could repeat a step that failed to route.
      if (rewake.delete(runId)) {
        const failed = await store.loadRun(runId);
        if (failed !== undefined && isWaitingOnCall(failed)) {
          await advanceRun(runId);
        }
      }
    }
    // Nudge only now: an event for this run's wait can arrive while the next run starts, and it
    // has to be able to advance this one.
    if (suspended !== undefined) {
      await wakeNextInLine(run.workflowId, suspended.stepId, suspended.reasons);
    }
    return run;
  };

  const deliverEventToSuspendedRuns = async (
    event: NormalizedIntegrationEvent,
  ): Promise<WorkflowRunSnapshot[]> => {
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
      if (unusable !== undefined) {
        await store.completeStepAttempt({
          runId: run.id,
          attemptId: entry.attemptId,
          status: "failed",
          error: unusable,
          now: clock.now(),
        });
        if (run.status !== "paused") {
          const routed = await settleErrorOutcome(workflow, run.id, entry.stepId, unusable);
          resumed.push(routed ? await advanceRun(run.id) : ((await store.loadRun(run.id)) ?? run));
        }
        continue;
      }

      await store.completeStepAttempt({
        runId: run.id,
        attemptId: entry.attemptId,
        status: "completed",
        outcome: eventResult.outcome,
        output: eventResult.output,
        now: clock.now(),
      });
      if (run.status === "paused") {
        // Record the completed wait without advancing until resume() is called.
        continue;
      }
      await transitionAfterStep(workflow, run.id, entry.stepId, { outcome: eventResult.outcome });
      resumed.push(await advanceRun(run.id));
    }

    return resumed;
  };

  const cancelRunInternal = async (
    runId: string,
    reason = "cancelled",
  ): Promise<WorkflowRunSnapshot> => {
    const run = await store.loadRun(runId);
    if (run === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    // A cancelled run can still hold leases, gates or agents: the store may have superseded it, or
    // a revocation may have failed. So it goes through the cleanup again.
    if (isRunOver(run.status) && run.status !== "cancelled") {
      return run;
    }

    for (const attempt of run.attempts) {
      if (attempt.status === "running") {
        await cancelExecution(attempt.executionId, reason);
      }
      if (attempt.activeLeases.length > 0) {
        await revokeLeases(attempt.id, attempt.activeLeases);
      }
      if (attempt.status === "running" || attempt.status === "waiting") {
        await store.completeStepAttempt({
          runId: run.id,
          attemptId: attempt.id,
          status: "cancelled",
          error: reason,
          now: clock.now(),
        });
      }
    }

    await store.cancelRunGates(run.id);
    // It already ended, and finishing it again would move its end time.
    if (run.status === "cancelled") {
      // A stop that was rejected before may have just freed its place.
      await wakeNextInLine(run.workflowId, run.currentState);
      return (await store.loadRun(run.id)) ?? run;
    }
    return finishRun(run.id, { status: "cancelled", terminalReason: reason }, [
      "queued",
      "running",
      "waiting",
      "paused",
    ]);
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

  const cleanupSupersededRun = async (cancelledRun: WorkflowRunSnapshot): Promise<void> => {
    for (const attempt of cancelledRun.attempts) {
      if (attempt.status === "running") {
        await runner.cancel(attempt.executionId, "superseded_by_new_run");
      }
      if (attempt.activeLeases.length > 0) {
        await revokeLeases(attempt.id, attempt.activeLeases);
      }
    }
    await store.cancelRunGates(cancelledRun.id);
    await wakeNextInLine(cancelledRun.workflowId, cancelledRun.currentState);
  };

  /**
   * Cleans up the replaced run, then starts its replacement. Waiting callers have already moved to
   * the replacement, so it starts even when the cleanup fails.
   */
  const supersede = async <Started>(
    cancelledRun: WorkflowRunSnapshot,
    startReplacement: () => Promise<Started>,
  ): Promise<Started> => {
    try {
      await cleanupSupersededRun(cancelledRun);
    } catch (error) {
      await startReplacement();
      throw error;
    }
    return startReplacement();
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
      return supersede(accepted.cancelledRun, () => advanceRun(accepted.run.id));
    }
    return advanceRun(accepted.run.id);
  };

  const engine: WorkflowEngine = {
    registerWorkflow,

    async start(input: StartWorkflowInput): Promise<WorkflowRunSnapshot> {
      const workflow = getWorkflowOrThrow(input.workflowId);
      return startRun(workflow, resolveTriggerForStart(workflow, input.event), input);
    },

    async advance(runId: string): Promise<WorkflowRunSnapshot | undefined> {
      const run = await store.loadRun(runId);
      return run === undefined ? undefined : advanceRun(runId);
    },

    async ingest(event: NormalizedIntegrationEvent): Promise<IngestResult> {
      const resumedRuns = await deliverEventToSuspendedRuns(event);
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
      const run = await store.loadRun(input.runId);
      if (run === undefined) {
        throw new Error(`run "${input.runId}" not found`);
      }
      const attempt = run.attempts.find(
        (item) => item.executionId === input.executionId && item.status === "running",
      );
      if (attempt === undefined) {
        throw new Error(
          `no running agent step attempt with executionId "${input.executionId}" on run "${input.runId}"`,
        );
      }

      const workflow = getWorkflowOrThrow(run.workflowId);
      const step = workflow.states[attempt.stepId];
      if (step === undefined || step.kind !== "agent") {
        throw new Error(`state "${attempt.stepId}" is not an agent step`);
      }

      if (input.error !== undefined) {
        const result = await handleStepFailure(
          workflow,
          run.id,
          step,
          attempt,
          input.error,
          input.retryable !== false,
          attempt.activeLeases,
        );
        if (result.done) {
          return advanceRun(run.id);
        }
        return (await store.loadRun(run.id)) ?? run;
      }

      // A refused outcome leaves the attempt running with its credentials, so the agent can retry.
      const checked = checkAgentOutcome(step, input.outcome);
      if ("refusal" in checked) {
        throw new Error(checked.refusal);
      }

      await revokeLeases(attempt.id, attempt.activeLeases);
      await recordAgentResult(workflow, step, attempt, checked, input.output);
      return advanceRun(run.id);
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

      const now = clock.now();
      const resolved = await store.resolveGate(gateId, {
        choice: resolution.choice,
        note: resolution.note,
        actor: resolution.actor,
        resolvedAt: now,
      });
      if (resolved === undefined) {
        throw new Error(`gate "${gateId}" could not be resolved`);
      }

      await gates.onGateResolved?.(resolved);

      const gateState = {
        choice: resolution.choice,
        note: resolution.note ?? null,
        actor: resolution.actor ?? null,
      };
      await store.completeStepAttempt({
        runId: resolved.runId,
        attemptId: resolved.attemptId,
        status: "completed",
        outcome: resolution.choice,
        output: gateState,
        now,
      });
      // A paused run records the decision too, and holds until resume() routes on it.
      await store.transitionRun({
        runId: resolved.runId,
        expectedStatus: ["running", "waiting", "paused"],
        currentState: resolved.stepId,
        lastGate: gateState,
        now,
      });

      const workflow = getWorkflowOrThrow(resolved.workflowId);
      await transitionAfterStep(workflow, resolved.runId, resolved.stepId, {
        outcome: resolution.choice,
      });
      return advanceRun(resolved.runId);
    },

    async pause(runId: string): Promise<WorkflowRunSnapshot> {
      const run = await store.loadRun(runId);
      if (run === undefined) {
        throw new Error(`run "${runId}" not found`);
      }
      if (run.status === "paused") {
        return run;
      }
      if (run.status !== "running" && run.status !== "waiting") {
        throw new Error(`cannot pause run "${runId}" in status "${run.status}"`);
      }

      // Cancel any in-flight agent execution and revoke its leases so paused runs hold zero tokens.
      for (const attempt of run.attempts) {
        if (attempt.status === "running") {
          await runner.cancel(attempt.executionId, "paused");
          await revokeLeases(attempt.id, attempt.activeLeases);
          await store.completeStepAttempt({
            runId: run.id,
            attemptId: attempt.id,
            status: "cancelled",
            error: "paused",
            now: clock.now(),
          });
        }
      }

      const paused = await store.transitionRun({
        runId: run.id,
        expectedStatus: ["running", "waiting"],
        status: "paused",
        pausedFromStatus: run.status,
        now: clock.now(),
      });
      await wakeNextInLine(run.workflowId, run.currentState);
      return paused;
    },

    async resume(runId: string): Promise<WorkflowRunSnapshot> {
      const run = await store.loadRun(runId);
      if (run === undefined) {
        throw new Error(`run "${runId}" not found`);
      }
      if (run.status !== "paused") {
        throw new Error(`cannot resume run "${runId}" in status "${run.status}"`);
      }

      const workflow = getWorkflowOrThrow(run.workflowId);
      // The attempts say where the run stopped better than what pause() read of its status.
      const restored = await store.transitionRun({
        runId: run.id,
        expectedStatus: ["paused"],
        status: currentAttempt(run)?.status === "waiting" ? "waiting" : "running",
        now: clock.now(),
      });
      if (restored.status !== "running" && restored.status !== "waiting") {
        return restored;
      }

      await routeAttemptEndedWhilePaused(workflow, restored);

      // A wake sent while paused was ignored, so look again now instead of waiting for another.
      const advanced = await advanceRun(runId);
      if (advanced.status !== "waiting") {
        return advanced;
      }
      const parked = findParkedAttempt(advanced);
      if (parked !== undefined && isBackoffNotDue(parked, clock.now())) {
        if (options.scheduleRunWakeup !== undefined && parked.wait?.wakeAt !== undefined) {
          await options.scheduleRunWakeup(runId, parked.wait.wakeAt);
        }
        return advanced;
      }
      // Timers and timeouts that expired while paused.
      await engine.tick();
      return (await store.loadRun(runId)) ?? advanced;
    },

    async cancel(runId: string, reason?: string): Promise<WorkflowRunSnapshot> {
      return cancelRunInternal(runId, reason);
    },

    async tick(): Promise<TickResult> {
      const now = clock.now();
      const expired = await store.findExpiredWaits(now);
      const wokenRuns: WorkflowRunSnapshot[] = [];

      for (const entry of expired) {
        const run = await store.loadRun(entry.runId);
        if (run === undefined || run.status !== "waiting") {
          continue;
        }
        if (entry.wait.kind === "pending") {
          // The list predates earlier entries: a host may have retried and re-parked this run since.
          if (isRetryDue(run, now)) {
            wokenRuns.push(await advanceRun(run.id));
          }
          continue;
        }
        const workflow = getWorkflowOrThrow(run.workflowId);
        if (entry.wait.kind === "workflow") {
          await settleCall(workflow, run.id, { expiredAttemptId: entry.attemptId });
          wokenRuns.push(await advanceRun(run.id));
          continue;
        }
        if (entry.wait.kind === "sleep") {
          await store.completeStepAttempt({
            runId: run.id,
            attemptId: entry.attemptId,
            status: "completed",
            outcome: "done",
            now,
          });
          await transitionAfterStep(workflow, run.id, entry.stepId, { outcome: "done" });
          wokenRuns.push(await advanceRun(run.id));
          continue;
        }

        if (entry.wait.kind === "gate") {
          const expiredGate = await store.expireGate(entry.wait.gateId);
          if (expiredGate !== undefined) {
            await gates.onGateExpired?.(expiredGate);
          }
        }

        await store.completeStepAttempt({
          runId: run.id,
          attemptId: entry.attemptId,
          status: "timed_out",
          now,
        });
        await transitionAfterStep(workflow, run.id, entry.stepId, { engineResult: "timed_out" });
        wokenRuns.push(await advanceRun(run.id));
      }

      return { wokenRuns };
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

/** How a stored attempt says to route on, or `undefined` when it has not ended in a way that does. */
function endingOf(attempt: StepAttemptRecord): StepEnding | undefined {
  switch (attempt.status) {
    case "completed":
      return { outcome: attempt.outcome ?? "ok" };
    case "timed_out":
      return { engineResult: "timed_out" };
    default:
      return undefined;
  }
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
