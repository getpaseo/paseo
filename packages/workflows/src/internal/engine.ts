import {
  createIntegrationRegistry,
  type ActiveAuthLease,
  type AgentStepRequest,
  type AgentStepStartResult,
  type CompleteAgentStepInput,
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
  type SettleWorkflowCallTransition,
  type StartWorkflowInput,
  type StepAttemptRecord,
  type StepLimitWaitReason,
  type SuspendedWaitRecord,
  type TerminalWorkflowRunStatus,
  type TickResult,
  type WorkflowEngine,
  type WorkflowEngineOptions,
  type WorkflowGateRecord,
  type WorkflowRunSnapshot,
  type WorkflowRunStatus,
} from "../index.js";
import {
  evaluateWorkflowKey,
  finishOutcomeOf,
  resolveConflictPolicy,
  resolveWorkflowInputs,
  validateWorkflowIR,
  type AgentStepIR,
  type AuthGrantIR,
  type BranchStepIR,
  type ExprNode,
  type FinishStatus,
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
  evaluateStringExpression,
  type ExpressionContext,
} from "./expression.js";
import { buildExpressionContext } from "./expression-context.js";
import { validateAgainstSchema } from "./json-schema.js";
import {
  resolveTransition,
  resolveTransitionTarget,
  type StepEnding,
  type TransitionResolution,
} from "./machine.js";
import { checkAgentOutcome, checkOutcome, integrationOutcomes } from "./outcomes.js";
import { errorRoute, hasTriggerConditions, hasTriggerFilters, outcomeRoute } from "./routes.js";
import { refuseUnenforcedLimits, stepLimitsOf } from "./step-limits.js";
import {
  computeBackoffMs,
  isErrorRetryable,
  refuseUnsupportedStepRetry,
  STEP_RETRY_BACKOFF_REASON,
  trailingStepFailures,
} from "./step-retry.js";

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

function isTerminalRunStatus(status: WorkflowRunStatus): status is TerminalWorkflowRunStatus {
  return (
    status === "succeeded" || status === "failed" || status === "skipped" || status === "cancelled"
  );
}

function finishStatusToRunStatus(status: FinishStatus): "succeeded" | "failed" | "skipped" {
  return status === "success" ? "succeeded" : status;
}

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
  // Tracks runs currently executing inside advanceRun so synchronous nested workflow completions
  // do not re-enter advanceRun on the same run concurrently.
  const advancingRuns = new Set<string>();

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

  const evaluateExprMap = (
    record: Readonly<Record<string, ExprNode>> | undefined,
    ctx: ExpressionContext,
  ): JsonObject => {
    const out: Record<string, JsonValue> = {};
    if (record === undefined) {
      return out;
    }
    for (const [key, node] of Object.entries(record)) {
      out[key] = evaluateExpression(node, ctx);
    }
    return out;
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

  const scheduleOrAdvanceRun = async (runId: string, at: Date): Promise<void> => {
    if (options.scheduleRunWakeup !== undefined) {
      await options.scheduleRunWakeup(runId, at);
      return;
    }
    if (!advancingRuns.has(runId)) {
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
      if (next === undefined) {
        return;
      }
      await scheduleOrAdvanceRun(next.runId, clock.now());
    } catch (error) {
      // The caller's own step is settled: another run's trouble must not fail it.
      log.warn("step limit wakeup failed", {
        workflowId,
        stepId,
        error: errorMessage(error),
      });
    }
  };

  const notifyAfterRunFinished = async (
    workflowId: string,
    currentState: string,
    waitingCallers: readonly SuspendedWaitRecord[],
    promotedRun: WorkflowRunSnapshot | undefined,
    now: Date,
  ): Promise<void> => {
    // Wake step-limit waiters before promoting a queued run on the same key.
    await wakeNextInLine(workflowId, currentState);

    for (const waiter of waitingCallers) {
      await scheduleOrAdvanceRun(waiter.runId, now);
    }

    if (promotedRun !== undefined) {
      await scheduleOrAdvanceRun(promotedRun.id, now);
    }
  };

  const finalizeRunTerminal = async (
    workflow: WorkflowIR,
    runId: string,
    terminalStatus: TerminalWorkflowRunStatus,
    details: {
      readonly finishOutcome?: string;
      readonly finishReason?: string;
      readonly finishOutputsExpr?: Readonly<Record<string, ExprNode>>;
    } = {},
  ): Promise<WorkflowRunSnapshot> => {
    const latest = await store.loadRun(runId);
    if (latest === undefined) {
      throw new Error(`run "${runId}" not found`);
    }
    // Terminal is final. An agent the runner could not stop may still report afterwards.
    if (isTerminalRunStatus(latest.status)) {
      return latest;
    }
    const ctx = buildExpressionContext(workflow, latest);
    const finishOutputs =
      details.finishOutputsExpr === undefined
        ? undefined
        : evaluateExprMap(details.finishOutputsExpr, ctx);
    const now = clock.now();

    const finished = await store.finishRun({
      runId,
      status: terminalStatus,
      finishOutcome: details.finishOutcome,
      finishReason: details.finishReason,
      finishOutputs,
      now,
    });

    await notifyAfterRunFinished(
      workflow.id,
      finished.run.currentState,
      finished.waitingCallers,
      finished.promotedRun,
      now,
    );

    return finished.run;
  };

  const applyResolution = async (
    workflow: WorkflowIR,
    runId: string,
    stepId: string,
    resolution: TransitionResolution,
  ): Promise<WorkflowRunSnapshot> => {
    if (resolution.kind === "unhandled") {
      return finalizeRunTerminal(workflow, runId, "failed", { finishReason: resolution.reason });
    }
    if (resolution.kind === "finish") {
      return finalizeRunTerminal(
        workflow,
        runId,
        finishStatusToRunStatus(resolution.target.finish),
        {
          finishOutcome: finishOutcomeOf(resolution.target),
          finishReason: resolution.target.reason,
          finishOutputsExpr:
            resolution.target.finish === "failed" ? undefined : resolution.target.outputs,
        },
      );
    }

    const moved = await store.transitionRun({
      runId,
      status: "running",
      currentState: resolution.stateId,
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
    if (run.status === "paused" || isTerminalRunStatus(run.status)) {
      return run;
    }

    const resolution = resolveTransition(workflow.states, stepId, ending, run.loopCounts);
    return applyResolution(workflow, runId, stepId, resolution);
  };

  /** Resolves to `false` when the runner rejects the stop, so the agent may still be working. */
  const cancelExecution = async (executionId: string, reason: string): Promise<boolean> => {
    try {
      await runner.cancel(executionId, reason);
      return true;
    } catch (error) {
      log.warn("agent runner cancel failed", { executionId, error: errorMessage(error) });
      return false;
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
    return { reason: attempt?.error ?? run?.finishReason ?? "cancelled" };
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
    const step = workflow.states[stepId];
    if (step !== undefined && errorRoute(step) !== undefined) {
      await transitionAfterStep(workflow, runId, stepId, { engineResult: "error" });
      return true;
    }
    await finalizeRunTerminal(workflow, runId, "failed", { finishReason: error });
    return false;
  };

  const handleStepFailure = async (
    workflow: WorkflowIR,
    runId: string,
    step: AgentStepIR | IntegrationStepIR,
    attempt: StepAttemptRecord,
    error: string,
    retryable: boolean,
    leases: readonly ActiveAuthLease[],
  ): Promise<{ readonly done: boolean }> => {
    await revokeLeases(attempt.id, leases);
    await store.completeStepAttempt({
      runId,
      attemptId: attempt.id,
      status: "failed",
      error,
      now: clock.now(),
    });

    // Free the step's concurrency slot immediately so waiting runs proceed while this run backs off.
    await wakeNextInLine(workflow.id, step.id, PLACE_FREED);

    if (step.retry !== undefined && retryable) {
      const latest = await store.loadRun(runId);
      if (latest === undefined) {
        throw new Error(`run "${runId}" not found`);
      }
      if (latest.status !== "running" && latest.status !== "waiting") {
        return { done: false };
      }
      const failures = trailingStepFailures(latest.attempts, step.id);
      if (failures <= step.retry.max) {
        const now = clock.now();
        const delayMs = computeBackoffMs(step.retry, failures);
        const wakeAt = new Date(now.getTime() + delayMs);
        const parked = await store.beginStepAttempt({
          runId,
          stepId: step.id,
          incrementLoop: false,
          park: { kind: "pending", reason: STEP_RETRY_BACKOFF_REASON, wakeAt },
          now,
        });
        if (parked.status !== "waiting") {
          return { done: false };
        }
        if (delayMs === 0) {
          return { done: true };
        }
        if (options.scheduleRunWakeup !== undefined) {
          await options.scheduleRunWakeup(runId, wakeAt);
        }
        return { done: false };
      }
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

  const resolveWorkflowSettlement = (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: WorkflowStepIR,
    settlement:
      | { readonly kind: "target_finished"; readonly targetRun: WorkflowRunSnapshot | undefined }
      | { readonly kind: "error"; readonly error: string }
      | { readonly kind: "timed_out" },
  ): {
    readonly attemptPayload: SettleWorkflowCallInput["attempt"];
    readonly resolution: TransitionResolution;
  } => {
    const errorResolution = (error: string): TransitionResolution =>
      step.onError !== undefined
        ? resolveTransitionTarget(workflow.states, step.onError, run.loopCounts)
        : { kind: "unhandled", reason: error };

    if (settlement.kind === "timed_out") {
      return {
        attemptPayload: { status: "timed_out" },
        resolution:
          step.onTimeout !== undefined
            ? resolveTransitionTarget(workflow.states, step.onTimeout, run.loopCounts)
            : {
                kind: "unhandled",
                reason: `step "${step.id}" timed out and has no on_timeout route`,
              },
      };
    }
    if (settlement.kind === "error") {
      return {
        attemptPayload: { status: "failed", error: settlement.error },
        resolution: errorResolution(settlement.error),
      };
    }
    const { targetRun } = settlement;
    if (targetRun === undefined) {
      const error = `called workflow "${step.workflow}" target run not found`;
      return { attemptPayload: { status: "failed", error }, resolution: errorResolution(error) };
    }
    if (targetRun.status === "succeeded" || targetRun.status === "skipped") {
      const calleeOutcome =
        targetRun.finishOutcome ?? (targetRun.status === "succeeded" ? "success" : "skipped");
      const route = outcomeRoute(step.on, calleeOutcome);
      if (route !== undefined) {
        return {
          attemptPayload: {
            status: "completed",
            outcome: calleeOutcome,
            output: targetRun.finishOutputs,
          },
          resolution: resolveTransitionTarget(workflow.states, route, run.loopCounts),
        };
      }
      const error = `unhandled outcome "${calleeOutcome}" from workflow "${step.workflow}"`;
      return { attemptPayload: { status: "failed", error }, resolution: errorResolution(error) };
    }
    const detail = targetRun.finishReason === undefined ? "" : `: ${targetRun.finishReason}`;
    const error = `called workflow "${step.workflow}" ${targetRun.status}${detail}`;
    return { attemptPayload: { status: "failed", error }, resolution: errorResolution(error) };
  };

  /**
   * Atomically settles a `kind: workflow` step attempt and applies the resulting transition or
   * finish in one `store.settleWorkflowCall` call (E1, E2).
   */
  const settleWorkflowStepAtomically = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: WorkflowStepIR,
    attempt: StepAttemptRecord,
    settlement:
      | { readonly kind: "target_finished"; readonly targetRun: WorkflowRunSnapshot | undefined }
      | { readonly kind: "error"; readonly error: string }
      | { readonly kind: "timed_out" },
  ): Promise<{ readonly done: boolean; readonly run: WorkflowRunSnapshot }> => {
    const now = clock.now();
    const { attemptPayload, resolution } = resolveWorkflowSettlement(
      workflow,
      run,
      step,
      settlement,
    );

    const projectedAttempts = run.attempts.map((item) =>
      item.id === attempt.id
        ? {
            ...item,
            status: attemptPayload.status,
            outcome: attemptPayload.status === "completed" ? attemptPayload.outcome : undefined,
            output: attemptPayload.status === "completed" ? attemptPayload.output : undefined,
            error: attemptPayload.status === "failed" ? attemptPayload.error : undefined,
            wait: undefined,
            finishedAt: now,
          }
        : item,
    );
    const projectedRun: WorkflowRunSnapshot = { ...run, attempts: projectedAttempts };

    let transition: SettleWorkflowCallTransition;
    if (resolution.kind === "next") {
      transition = { kind: "next", currentState: resolution.stateId };
    } else if (resolution.kind === "unhandled") {
      transition = { kind: "finish", status: "failed", finishReason: resolution.reason };
    } else {
      const ctx = buildExpressionContext(workflow, projectedRun);
      const finishOutputs =
        resolution.target.finish === "failed" || resolution.target.outputs === undefined
          ? undefined
          : evaluateExprMap(resolution.target.outputs, ctx);
      transition = {
        kind: "finish",
        status: finishStatusToRunStatus(resolution.target.finish),
        finishOutcome: finishOutcomeOf(resolution.target),
        finishReason: resolution.target.reason,
        finishOutputs,
      };
    }

    const settled = await store.settleWorkflowCall({
      runId: run.id,
      attemptId: attempt.id,
      attempt: attemptPayload,
      transition,
      now,
    });

    if (settled.settled && transition.kind === "finish") {
      await notifyAfterRunFinished(
        workflow.id,
        settled.run.currentState,
        settled.waitingCallers,
        settled.promotedRun,
        now,
      );
    }

    return {
      done: settled.settled && !isTerminalRunStatus(settled.run.status),
      run: settled.run,
    };
  };

  const executeWorkflowStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: WorkflowStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const targetWorkflow = workflows.get(step.workflow);
    if (targetWorkflow === undefined) {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "error",
        error: `workflow "${step.workflow}" is not registered`,
      });
    }
    if (!targetWorkflow.enabled) {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "error",
        error: `workflow "${step.workflow}" is disabled`,
      });
    }
    const callTrigger = targetWorkflow.on.find((trigger) => trigger.event === "workflow.call");
    if (callTrigger === undefined) {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "error",
        error: `workflow "${step.workflow}" has no trigger for workflow.call`,
      });
    }

    const callerCtx = buildExpressionContext(workflow, run, attempt);
    const rawInputs = evaluateExprMap(step.inputs, callerCtx);

    let targetInputs: Record<string, JsonValue>;
    let targetKey: string | undefined;
    try {
      targetInputs = resolveWorkflowInputs(targetWorkflow, rawInputs, { trigger: callTrigger });
      if (targetWorkflow.key !== undefined) {
        const keyCtx: ExpressionContext = {
          event: null,
          prompt: "",
          inputs: targetInputs,
          run: { key: null },
          steps: {},
          gate: { choice: null, note: null, actor: null },
          values: targetWorkflow.values ?? {},
          executionId: null,
        };
        targetKey = evaluateWorkflowKey(targetWorkflow.key, keyCtx);
      }
    } catch (error) {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "error",
        error: errorMessage(error),
      });
    }

    const effectivePolicy = resolveConflictPolicy(
      targetWorkflow,
      callTrigger.onConflict,
      step.onConflict,
    );
    if (effectivePolicy.active === "queue" && effectivePolicy.success === "keep") {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "error",
        error: `workflow "${step.workflow}": on_conflict cannot combine active: "queue" with success: "keep"`,
      });
    }

    const now = clock.now();
    const wakeAt =
      step.timeoutMs !== undefined ? new Date(now.getTime() + step.timeoutMs) : undefined;

    const callResult = await store.callWorkflow({
      callerRunId: run.id,
      callerAttemptId: attempt.id,
      wakeAt,
      target: {
        workflowId: targetWorkflow.id,
        initialState: callTrigger.next,
        key: targetKey,
        onConflict: effectivePolicy,
        inputs: targetInputs,
        now,
      },
    });

    if (callResult.action === "caller_taken") {
      return { done: false };
    }
    if (callResult.action === "reused") {
      return settleWorkflowStepAtomically(workflow, run, step, attempt, {
        kind: "target_finished",
        targetRun: callResult.targetRun,
      });
    }
    if (callResult.action === "joined" || callResult.action === "queued") {
      return { done: false };
    }
    if (callResult.action === "replaced") {
      await cleanupSupersededRun(callResult.cancelledRun);
    }

    if (options.scheduleRunWakeup !== undefined) {
      await options.scheduleRunWakeup(callResult.targetRun.id, clock.now());
      return { done: false };
    }

    const targetAfter = await advanceRun(callResult.targetRun.id);
    if (isTerminalRunStatus(targetAfter.status)) {
      // Loop back in driveRun so this caller immediately settles on the finished target.
      return { done: true };
    }
    return { done: false };
  };

  const executeBranchStep = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
    step: BranchStepIR,
    attempt: StepAttemptRecord,
  ): Promise<{ readonly done: boolean }> => {
    const ctx = buildExpressionContext(workflow, run, attempt);
    let matchedIndex = -1;
    for (let i = 0; i < step.cases.length; i += 1) {
      if (isTruthyJson(evaluateExpression(step.cases[i]!.if, ctx))) {
        matchedIndex = i;
        break;
      }
    }
    const target = matchedIndex >= 0 ? step.cases[matchedIndex]!.target : step.else;
    const outcome = matchedIndex >= 0 ? `case_${matchedIndex}` : "else";

    await store.completeStepAttempt({
      runId: run.id,
      attemptId: attempt.id,
      status: "completed",
      outcome,
      now: clock.now(),
    });
    const resolution = resolveTransitionTarget(workflow.states, target, run.loopCounts);
    const updated = await applyResolution(workflow, run.id, step.id, resolution);
    return { done: !isTerminalRunStatus(updated.status) };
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
        await finalizeRunTerminal(workflow, run.id, "failed", { finishReason: message });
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
      case "branch":
        return executeBranchStep(workflow, freshRun, step, attempt);
      case "gate":
        return executeGateStep(workflow, freshRun, step, attempt);
      case "sleep":
        return executeSleepStep(workflow, freshRun, step, attempt);
    }
  };

  /** Routes past a step whose loop budget is spent. */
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

  /** E1 recovery & normal wakeup: settle a `workflow` wait whose target run has ended or vanished. */
  const trySettleWaitingWorkflowCall = async (
    run: WorkflowRunSnapshot,
  ): Promise<
    | { readonly kind: "not_waiting" }
    | { readonly kind: "still_waiting"; readonly run: WorkflowRunSnapshot }
    | {
        readonly kind: "settled";
        readonly continueLoop: boolean;
        readonly run: WorkflowRunSnapshot;
      }
  > => {
    if (run.status !== "waiting") {
      return { kind: "not_waiting" };
    }
    const waitAttempt = findWaitingWorkflowAttempt(run);
    if (waitAttempt?.wait?.kind !== "workflow") {
      return { kind: "not_waiting" };
    }
    const targetId = waitAttempt.wait.targetRunId;
    const targetRun = targetId === null ? undefined : await store.loadRun(targetId);
    if (targetRun !== undefined && !isTerminalRunStatus(targetRun.status)) {
      return { kind: "still_waiting", run };
    }
    const workflow = getWorkflowOrThrow(run.workflowId);
    const step = workflow.states[waitAttempt.stepId];
    if (step?.kind !== "workflow") {
      return { kind: "still_waiting", run };
    }
    const settled = await settleWorkflowStepAtomically(workflow, run, step, waitAttempt, {
      kind: "target_finished",
      targetRun,
    });
    return { kind: "settled", continueLoop: settled.done, run: settled.run };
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

      const workflowWait = await trySettleWaitingWorkflowCall(run);
      if (workflowWait.kind === "still_waiting") {
        return workflowWait.run;
      }
      if (workflowWait.kind === "settled") {
        if (workflowWait.continueLoop) {
          continue;
        }
        return workflowWait.run;
      }

      const next = findResumableAttempt(run, clock.now());
      if (next.kind === "hold") {
        return run;
      }
      const { parked } = next;
      const workflow = getWorkflowOrThrow(run.workflowId);
      const step: StepIR | undefined = workflow.states[run.currentState];
      if (step === undefined) {
        return finalizeRunTerminal(workflow, run.id, "failed", {
          finishReason: `unknown state "${run.currentState}"`,
        });
      }

      if (parked === undefined) {
        const activeAttempt = run.attempts.find(
          (item) =>
            item.stepId === step.id && (item.status === "running" || item.status === "waiting"),
        );
        if (activeAttempt !== undefined) {
          return run;
        }
        if (await bypassStep(workflow, run, step)) {
          continue;
        }
      }

      const attempt = await claimAttempt(run, step, parked);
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
      run = await driveRun(runId, (stepId, reasons) => {
        suspended = { stepId, reasons };
      });
    } finally {
      advancingRuns.delete(runId);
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
    onlyRunId?: string,
  ): Promise<WorkflowRunSnapshot[]> => {
    const resumed: WorkflowRunSnapshot[] = [];
    const waits = await store.listSuspendedWaits("integration", { includePaused: true });

    for (const entry of waits) {
      if (onlyRunId !== undefined && entry.runId !== onlyRunId) {
        continue;
      }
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
    if (run.status === "succeeded" || run.status === "failed" || run.status === "skipped") {
      return run;
    }

    for (const attempt of run.attempts) {
      let stopRejected = false;
      if (attempt.status === "running") {
        stopRejected = !(await cancelExecution(attempt.executionId, reason));
      }
      if (attempt.activeLeases.length > 0) {
        await revokeLeases(attempt.id, attempt.activeLeases);
      }
      // On a run that is already cancelled, `running` is what makes the next call retry the stop.
      if (stopRejected && run.status === "cancelled") {
        continue;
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
    // It already ended. Finalizing again would move its end time and dequeue another queued run.
    if (run.status === "cancelled") {
      // A stop that was rejected before may have just freed its place.
      await wakeNextInLine(run.workflowId, run.currentState);
      return (await store.loadRun(run.id)) ?? run;
    }
    const workflow = getWorkflowOrThrow(run.workflowId);
    return finalizeRunTerminal(workflow, run.id, "cancelled", { finishReason: reason });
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

  const resolveStartKey = (
    workflow: WorkflowIR,
    input: StartWorkflowInput,
    inputs: Readonly<Record<string, JsonValue>>,
  ): string | undefined => {
    if (input.key !== undefined) {
      return input.key;
    }
    if (workflow.key === undefined) {
      return undefined;
    }
    const keyCtx: ExpressionContext = {
      event: input.event?.payload ?? null,
      prompt: input.event?.prompt ?? "",
      inputs,
      run: { key: null },
      steps: {},
      gate: { choice: null, note: null, actor: null },
      values: workflow.values ?? {},
      executionId: null,
    };
    return evaluateWorkflowKey(workflow.key, keyCtx);
  };

  const cleanupSupersededRun = async (cancelledRun: WorkflowRunSnapshot): Promise<void> => {
    for (const attempt of cancelledRun.attempts) {
      if (attempt.status === "running") {
        await cancelExecution(attempt.executionId, "superseded_by_new_run");
      }
      if (attempt.activeLeases.length > 0) {
        await revokeLeases(attempt.id, attempt.activeLeases);
      }
    }
    await store.cancelRunGates(cancelledRun.id);
    await wakeNextInLine(cancelledRun.workflowId, cancelledRun.currentState);
  };

  const resumeWaitAfterPause = async (
    workflow: WorkflowIR,
    run: WorkflowRunSnapshot,
  ): Promise<WorkflowRunSnapshot | undefined> => {
    const parked = findParkedAttempt(run);
    if (parked !== undefined) {
      await store.transitionRun({ runId: run.id, status: "waiting", now: clock.now() });
      if (isBackoffNotDue(parked, clock.now())) {
        if (options.scheduleRunWakeup !== undefined && parked.wait?.wakeAt !== undefined) {
          await options.scheduleRunWakeup(run.id, parked.wait.wakeAt);
        }
        return (await store.loadRun(run.id)) ?? run;
      }
      // A wake sent while paused was ignored, so retry now instead of waiting for another.
      return advanceRun(run.id);
    }
    const lastAttempt = run.attempts[run.attempts.length - 1];
    if (lastAttempt === undefined || lastAttempt.stepId !== run.currentState) {
      return undefined;
    }
    if (lastAttempt.status === "failed") {
      const reason = lastAttempt.error ?? `step "${lastAttempt.stepId}" failed while paused`;
      await store.transitionRun({ runId: run.id, status: "running", now: clock.now() });
      const routed = await settleErrorOutcome(workflow, run.id, lastAttempt.stepId, reason);
      if (routed) {
        return advanceRun(run.id);
      }
      return (await store.loadRun(run.id)) ?? run;
    }
    const ending = endingOf(lastAttempt);
    if (ending !== undefined) {
      await store.transitionRun({
        runId: run.id,
        status: "running",
        now: clock.now(),
      });
      await transitionAfterStep(workflow, run.id, lastAttempt.stepId, ending);
      return advanceRun(run.id);
    }
    if (lastAttempt.status === "waiting" && lastAttempt.wait?.kind === "workflow") {
      const targetId = lastAttempt.wait.targetRunId;
      const targetRun = targetId === null ? undefined : await store.loadRun(targetId);
      if (targetRun === undefined || isTerminalRunStatus(targetRun.status)) {
        await store.transitionRun({ runId: run.id, status: "waiting", now: clock.now() });
        return advanceRun(run.id);
      }
    }
    return undefined;
  };

  const startInternal = async (
    input: StartWorkflowInput,
    matchedTriggerOverride?: TriggerIR,
  ): Promise<WorkflowRunSnapshot> => {
    const workflow = getWorkflowOrThrow(input.workflowId);
    const matchedTrigger = matchedTriggerOverride ?? resolveTriggerForStart(workflow, input.event);
    const inputs = resolveWorkflowInputs(workflow, input.inputs, {
      trigger: matchedTrigger,
      event: input.event,
    });
    const key = resolveStartKey(workflow, input, inputs);
    const onConflict = resolveConflictPolicy(workflow, matchedTrigger.onConflict);

    const accepted = await store.acceptRun({
      workflowId: workflow.id,
      initialState: matchedTrigger.next,
      key,
      onConflict,
      inputs,
      event: input.event,
      now: clock.now(),
    });

    if (accepted.action === "kept" || accepted.action === "reused") {
      return accepted.existingRun;
    }
    if (accepted.action === "queued") {
      return accepted.run;
    }
    if (accepted.action === "replaced") {
      await cleanupSupersededRun(accepted.cancelledRun);
    }

    return advanceRun(accepted.run.id);
  };

  const engine: WorkflowEngine = {
    registerWorkflow,

    async start(input: StartWorkflowInput): Promise<WorkflowRunSnapshot> {
      return startInternal(input);
    },

    async advance(runId: string): Promise<WorkflowRunSnapshot | undefined> {
      const run = await store.loadRun(runId);
      return run === undefined ? undefined : advanceRun(runId);
    },

    async ingest(event: NormalizedIntegrationEvent): Promise<IngestResult> {
      const resumedRuns = await deliverEventToSuspendedRuns(event);
      const matchedRuns: WorkflowRunSnapshot[] = [];

      for (const workflow of workflows.values()) {
        if (!workflow.enabled) {
          continue;
        }
        const matchedTrigger = findMatchingTrigger(workflow, event);
        if (matchedTrigger === undefined) {
          continue;
        }
        const run = await startInternal(
          {
            workflowId: workflow.id,
            event,
          },
          matchedTrigger,
        );
        matchedRuns.push(run);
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

      const runBeforeResolve = await store.loadRun(resolved.runId);
      const isPaused = runBeforeResolve?.status === "paused";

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

      if (isPaused) {
        // Persist gate decision while honoring the pause; resume() will transition and advance.
        return store.transitionRun({
          runId: resolved.runId,
          status: "paused",
          pausedFromStatus: runBeforeResolve.pausedFromStatus ?? "waiting",
          currentState: resolved.stepId,
          lastGate: gateState,
          now,
        });
      }

      await store.transitionRun({
        runId: resolved.runId,
        status: "running",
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
      const restoreStatus = run.pausedFromStatus ?? "running";

      if (restoreStatus === "waiting") {
        const resumedFromWait = await resumeWaitAfterPause(workflow, run);
        if (resumedFromWait !== undefined) {
          return resumedFromWait;
        }
      }

      const restored = await store.transitionRun({
        runId: run.id,
        status: restoreStatus,
        now: clock.now(),
      });

      if (restoreStatus === "running") {
        return advanceRun(restored.id);
      }

      // Reconcile a failure that landed between `resumeWaitAfterPause`'s lookup and `transitionRun`.
      const lastAttempt = restored.attempts[restored.attempts.length - 1];
      if (
        lastAttempt !== undefined &&
        lastAttempt.stepId === restored.currentState &&
        lastAttempt.status === "failed"
      ) {
        const settled = await resumeWaitAfterPause(workflow, restored);
        if (settled !== undefined) {
          return settled;
        }
      }

      // Re-evaluate any due timers or timeouts that expired while paused.
      await engine.tick();
      return (await store.loadRun(runId)) ?? restored;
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

        if (entry.wait.kind === "workflow") {
          const targetRun =
            entry.wait.targetRunId === null
              ? undefined
              : await store.loadRun(entry.wait.targetRunId);
          if (targetRun === undefined || isTerminalRunStatus(targetRun.status)) {
            wokenRuns.push(await advanceRun(run.id));
            continue;
          }
          const step = workflow.states[entry.stepId];
          const attempt = run.attempts.find((item) => item.id === entry.attemptId);
          if (step?.kind === "workflow" && attempt !== undefined) {
            const settled = await settleWorkflowStepAtomically(workflow, run, step, attempt, {
              kind: "timed_out",
            });
            wokenRuns.push(settled.done ? await advanceRun(run.id) : settled.run);
          }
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

/** The current step's attempt, when its agent has yet to start and can be retried. */
function findParkedAttempt(run: WorkflowRunSnapshot): StepAttemptRecord | undefined {
  return run.attempts.find(
    (attempt) =>
      attempt.stepId === run.currentState &&
      attempt.status === "waiting" &&
      attempt.wait?.kind === "pending",
  );
}

/** The current step's attempt when it is waiting on a `kind: workflow` call. */
function findWaitingWorkflowAttempt(run: WorkflowRunSnapshot): StepAttemptRecord | undefined {
  return run.attempts.find(
    (attempt) =>
      attempt.stepId === run.currentState &&
      attempt.status === "waiting" &&
      attempt.wait?.kind === "workflow",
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
