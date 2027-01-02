import type { z } from "zod";
import { createWorkflowEngineImpl } from "./internal/engine.js";
import type { WorkflowStart } from "./internal/workflow-start.js";
import type {
  AgentSpecIR,
  AgentTargetIR,
  AllowOutputIR,
  AuthGrantIR,
  GateChoiceIR,
  JsonObject,
  JsonSchema,
  JsonValue,
  OutcomeIR,
  StepLimitsIR,
  StepPaceIR,
  StepRetryBackoffStrategy,
  StepRetryIR,
  FinishStatus,
  WorkflowIR,
} from "./ir.js";

export type {
  AgentSpecIR,
  AgentTargetIR,
  AllowOutputIR,
  AuthGrantIR,
  GateChoiceIR,
  JsonObject,
  JsonSchema,
  JsonValue,
  OutcomeIR,
  StepLimitsIR,
  StepPaceIR,
  StepRetryBackoffStrategy,
  StepRetryIR,
  FinishStatus,
  WorkflowIR,
};
export type {
  ActiveConflictRule,
  CallConflictPolicyIR,
  ConflictPolicy,
  ConflictPolicyIR,
  SuccessConflictRule,
} from "./internal/conflict-policy.js";
export { resolveWorkflowStart, WorkflowStartError } from "./internal/workflow-start.js";
export type { ResolveWorkflowStartInput, WorkflowStart } from "./internal/workflow-start.js";
export {
  evaluateExpression,
  evaluateStringExpression,
  validateWorkflowIR,
  WorkflowValidationError,
} from "./ir.js";
export type {
  ExpressionContext,
  GateEvalState,
  StepEvalState,
  ValidateWorkflowOptions,
} from "./ir.js";
export { buildExpressionContext } from "./internal/expression-context.js";
export { createIntegrationRegistry } from "./internal/integration-registry.js";

export interface Clock {
  now(): Date;
}

export interface EventActor {
  readonly id: string;
  readonly login?: string;
  readonly isBot: boolean;
  readonly isSelfApp: boolean;
}

export interface NormalizedIntegrationEvent {
  readonly id: string;
  readonly type: string;
  readonly connection?: string;
  readonly actor?: EventActor;
  readonly payload: JsonObject;
  readonly prompt?: string;
  readonly occurredAt: Date;
}

export interface IntegrationStorageEntry {
  readonly key: string;
  readonly value: JsonValue;
}

/**
 * Narrow scoped key-value/document storage provided to integrations.
 * Backed by one generic table or store in the host runtime — never a raw database handle.
 */
export interface IntegrationStorage {
  get<T extends JsonValue = JsonValue>(key: string): Promise<T | undefined>;
  set(key: string, value: JsonValue, options?: { readonly ttlMs?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<readonly IntegrationStorageEntry[]>;
  withLock<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T>;
}

export interface IntegrationConnectionRecord {
  readonly id: string;
  readonly name: string;
  readonly integration: string;
  readonly config?: JsonObject;
  readonly secret?: JsonObject;
}

export interface IntegrationConnections {
  get(connectionNameOrId: string): Promise<IntegrationConnectionRecord | undefined>;
  list(): Promise<readonly IntegrationConnectionRecord[]>;
}

export interface IntegrationLogger {
  debug(message: string, meta?: JsonObject): void;
  info(message: string, meta?: JsonObject): void;
  warn(message: string, meta?: JsonObject): void;
  error(message: string, meta?: JsonObject): void;
}

/**
 * The ONLY host context passed into integration hooks (`triggers`, `steps`, `auth`, `tools`).
 * Deliberately excludes database handles, SQL clients, and workflow engine internals.
 */
export interface IntegrationContext {
  readonly scopeId: string;
  readonly storage: IntegrationStorage;
  readonly connections: IntegrationConnections;
  readonly ingest: (event: NormalizedIntegrationEvent) => Promise<void>;
  readonly fetch: typeof globalThis.fetch;
  readonly log: IntegrationLogger;
  readonly now: () => Date;
}

export interface IntegrationTriggerSpec {
  readonly event: string;
  readonly filterSchema?: z.ZodType;
  readonly normalize?: (
    raw: JsonObject,
    ctx: IntegrationContext,
  ) => Promise<NormalizedIntegrationEvent> | NormalizedIntegrationEvent;
  readonly matchFilters?: (event: NormalizedIntegrationEvent, filters: JsonObject) => boolean;
}

export type IntegrationStepExecuteResult =
  | { readonly status: "completed"; readonly outcome: string; readonly output?: JsonObject }
  | { readonly status: "suspended"; readonly waitKey: string; readonly timeoutMs?: number };

export type IntegrationStepEventResult =
  | { readonly status: "completed"; readonly outcome: string; readonly output?: JsonObject }
  | { readonly status: "still_waiting" };

/** Uniform contract covering both synchronous actions and suspended event waits. */
export interface IntegrationStepSpec {
  readonly inputSchema: JsonSchema | z.ZodType;
  readonly outputSchema?: JsonSchema | z.ZodType;
  readonly outcomes: readonly string[];
  execute(input: JsonObject, ctx: IntegrationContext): Promise<IntegrationStepExecuteResult>;
  onEvent?(
    event: NormalizedIntegrationEvent,
    input: JsonObject,
    ctx: IntegrationContext,
  ): Promise<IntegrationStepEventResult>;
}

export interface IntegrationAuthLease {
  readonly leaseId: string;
  readonly env: Readonly<Record<string, string>>;
  readonly expiresAt?: Date;
}

export interface IntegrationAuthSlot {
  /**
   * Shape of `step.auth.<integrationId>`. Hosts validate against it at deploy time; the engine
   * validates again before minting. It only validates: `mint` receives the authored grant.
   */
  readonly grantSchema?: z.ZodType;
  mint(scope: AuthGrantIR, ctx: IntegrationContext): Promise<IntegrationAuthLease>;
  /**
   * Throw if the lease may still be live: its id then stays on the attempt, and a retried agent
   * step revokes it again before minting. Make this idempotent, because it can be repeated.
   */
  revoke(leaseId: string, ctx: IntegrationContext): Promise<void>;
}

export interface IntegrationToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

export interface IntegrationToolsSlot {
  readonly grantSchema: z.ZodType<JsonValue>;
  readonly tools: readonly IntegrationToolDefinition[];
  execute(
    tool: string,
    args: JsonObject,
    grant: JsonValue,
    ctx: IntegrationContext,
  ): Promise<JsonValue>;
}

/** 4-slot opt-in integration contract (triggers, steps, auth, tools). */
export interface WorkflowIntegration {
  readonly id: string;
  readonly triggers?: Readonly<Record<string, IntegrationTriggerSpec>>;
  readonly steps?: Readonly<Record<string, IntegrationStepSpec>>;
  readonly auth?: IntegrationAuthSlot;
  readonly tools?: IntegrationToolsSlot;
}

export interface IntegrationRegistry {
  get(id: string): WorkflowIntegration | undefined;
  list(): readonly WorkflowIntegration[];
}

export interface ActiveAuthLease {
  readonly integrationId: string;
  readonly leaseId: string;
}

/** A run ends once. `cancelled` is an external stop, never something a workflow chooses. */
export type TerminalWorkflowRunStatus = "succeeded" | "failed" | "skipped" | "cancelled";

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | TerminalWorkflowRunStatus;

export type StepAttemptStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out";

export type StepWaitSpec =
  | {
      readonly kind: "integration";
      readonly integrationId: string;
      readonly stepName: string;
      readonly waitKey: string;
      readonly input: JsonObject;
      readonly wakeAt?: Date;
    }
  | {
      readonly kind: "workflow";
      /** The called workflow. */
      readonly workflowId: string;
      /** The run being waited on. `null` once that run is deleted. */
      readonly targetRunId: string | null;
      readonly wakeAt?: Date;
    }
  | {
      readonly kind: "gate";
      readonly gateId: string;
      readonly wakeAt?: Date;
    }
  | {
      readonly kind: "sleep";
      readonly wakeAt: Date;
    }
  | {
      /**
       * A step that has not started: its agent could not, a `concurrency` or `pace` limit holds
       * it (`StepLimitWaitReason`), or a retry is sleeping through backoff (`StepRetryWaitReason`).
       * Leases still on its attempt failed to revoke.
       *
       * When `reason` is `"step_retry_backoff"`, `advance()` and `resume()` keep the run waiting
       * until `wakeAt`. For other reasons, `wakeAt` is a backstop for `tick()` and `advance()` /
       * `resume()` retry immediately.
       */
      readonly kind: "pending";
      readonly reason: string;
      /** When `tick()` retries. Absent means only `advance()` or `resume()` retries. */
      readonly wakeAt?: Date;
    };

export interface StepAttemptRecord {
  readonly id: string;
  readonly runId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly executionId: string;
  readonly status: StepAttemptStatus;
  readonly outcome?: string;
  readonly output?: JsonObject;
  readonly error?: string;
  readonly wait?: StepWaitSpec;
  readonly activeLeases: readonly ActiveAuthLease[];
  readonly startedAt: Date;
  readonly finishedAt?: Date;
}

export interface WorkflowGateRecord {
  readonly id: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly title: string;
  readonly summary?: string;
  readonly recommended?: string;
  readonly choices: readonly GateChoiceIR[];
  readonly status: "open" | "resolved" | "expired" | "cancelled";
  readonly openedAt: Date;
  readonly expiresAt?: Date;
  readonly resolution?: GateResolution;
}

export interface GateResolution {
  readonly choice: string;
  readonly note?: string;
  readonly actor?: string;
  readonly resolvedAt: Date;
}

export interface GateResolutionInput {
  readonly choice: string;
  readonly note?: string;
  readonly actor?: string;
}

export interface SuspendedWaitRecord {
  readonly runId: string;
  readonly attemptId: string;
  readonly stepId: string;
  readonly wait: StepWaitSpec;
}

export interface WorkflowRunSnapshot {
  readonly id: string;
  readonly workflowId: string;
  readonly status: WorkflowRunStatus;
  /** The workflow's `key` for this run. Absent when the workflow has none. */
  readonly key?: string;
  readonly inputs: Readonly<Record<string, JsonValue>>;
  readonly event?: NormalizedIntegrationEvent;
  readonly currentState: string;
  readonly loopCounts: Readonly<Record<string, number>>;
  readonly attempts: readonly StepAttemptRecord[];
  readonly lastGate?: {
    readonly choice: string;
    readonly note: string | null;
    readonly actor: string | null;
  };
  /** Names how a `succeeded` or `skipped` run ended. Always set on those. */
  readonly finishOutcome?: string;
  /** A diagnostic for people. */
  readonly terminalReason?: string;
  readonly terminalOutputs?: JsonObject;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt?: Date;
}

export interface AcceptWorkflowRunInput extends WorkflowStart {
  readonly event?: NormalizedIntegrationEvent;
  readonly now: Date;
}

export type AcceptWorkflowRunResult =
  | { readonly action: "started"; readonly run: WorkflowRunSnapshot }
  | { readonly action: "queued"; readonly run: WorkflowRunSnapshot }
  /** No new run: the key's active run, or its latest finished run if that one succeeded. */
  | { readonly action: "kept"; readonly run: WorkflowRunSnapshot }
  | {
      readonly action: "replaced";
      readonly run: WorkflowRunSnapshot;
      /** The run it replaced, as the write left it: `cancelled`, with its attempts. */
      readonly cancelledRun: WorkflowRunSnapshot;
      /** The execution ids of its attempts that were `running`. Their agents are still to stop. */
      readonly cancelledExecutions: readonly string[];
    };

export interface CallWorkflowInput {
  /** The caller and its `kind: workflow` attempt. */
  readonly runId: string;
  readonly attemptId: string;
  /** The step's `timeout`. */
  readonly wakeAt?: Date;
  readonly target: AcceptWorkflowRunInput;
}

export interface BeginStepAttemptInput {
  readonly runId: string;
  readonly stepId: string;
  /** Set for a step with `concurrency` or `pace`: the store admits the attempt or parks it. */
  readonly limits?: StepLimitsIR;
  readonly now: Date;
}

/** The `pending` reasons of an attempt that a step limit holds back. */
export type StepLimitWaitReason = "step_concurrency_limit" | "step_pace_limit";

/** The engine-reserved `pending` reason of a retry sleeping through backoff until `wakeAt`. */
export type StepRetryWaitReason = "step_retry_backoff";

export interface ResumeStepAttemptOptions {
  /** Checked again before the attempt is admitted. */
  readonly limits?: StepLimitsIR;
  /** Becomes the attempt's `startedAt` when it is admitted. */
  readonly now?: Date;
}

/** What a run ends with, in the shape the store records it. */
export type WorkflowRunEnd = {
  readonly terminalReason?: string;
  readonly terminalOutputs?: JsonObject;
} & (
  | {
      readonly status: "succeeded" | "skipped";
      /** A store records it: a caller waiting on the run routes on it. */
      readonly finishOutcome: string;
    }
  | { readonly status: "failed" | "cancelled"; readonly finishOutcome?: never }
);

export interface FinishRunResult {
  /** The run that ended. */
  readonly run: WorkflowRunSnapshot;
  /** `workflow` waits on the run that just ended, whose own run is `waiting`. */
  readonly waitingCallers: readonly SuspendedWaitRecord[];
  /** The queued run that took over the ended run's key. */
  readonly promotedRun?: WorkflowRunSnapshot;
}

export type StepSettlementNext =
  /** Move `currentState` to `stateId`. Keeps `status: "paused"` if paused; else sets `"running"`. */
  | { readonly kind: "continue"; readonly stateId: string }
  /**
   * End the run atomically (promoting queued run, returning waitingCallers, cancelling open gates).
   * If `run.status === "paused"`, keeps `"paused"` and persists `pendingEnd` until `resumeRun`.
   */
  | { readonly kind: "end"; readonly end: WorkflowRunEnd }
  /** Add a parked retry attempt with the same visit number. Keeps `"paused"` if paused; else `"waiting"`. */
  | { readonly kind: "retry"; readonly wait: Extract<StepWaitSpec, { readonly kind: "pending" }> }
  /** End the attempt without advancing the run (e.g. withdrawing an unlaunched attempt). */
  | { readonly kind: "none" };

export type GateSettlement =
  | { readonly gateId: string; readonly status: "resolved"; readonly resolution: GateResolution }
  | { readonly gateId: string; readonly status: "expired" };

export interface SettleStepAttemptInput {
  readonly runId: string;
  readonly attemptId: string;
  /** For `workflow` waits: voids the write if `replace` moved the wait to a new target. */
  readonly expectedTargetRunId?: string | null;
  /**
   * When present, atomically updates the open gate in the same transaction (and records `lastGate`
   * when `status === "resolved"`). Voids the write if the gate is no longer `open`.
   */
  readonly gate?: GateSettlement;
  /**
   * `true` for push completions (`deliverEvent`, `resolveGate`); `false` for pull/timer settlement
   * (`workflow` calls, `tick()` expirations). Defaults to `true`.
   */
  readonly allowPaused?: boolean;
  readonly attempt:
    | { readonly status: "completed"; readonly outcome: string; readonly output?: JsonObject }
    | { readonly status: "failed"; readonly error: string }
    | { readonly status: "cancelled"; readonly error?: string }
    | { readonly status: "timed_out" };
  readonly next: StepSettlementNext;
  readonly now: Date;
}

export interface SettleStepAttemptResult {
  readonly run: WorkflowRunSnapshot;
  /** Present when `next.kind === "end"` ended a non-paused run. */
  readonly ended?: FinishRunResult;
  /** Present when `input.gate` was applied. */
  readonly gate?: WorkflowGateRecord;
}

export interface TransitionStateInput {
  readonly runId: string;
  readonly expectedStatus: readonly WorkflowRunStatus[];
  /** When set, voids the write unless `run.currentState === expectedState`. */
  readonly expectedState?: string;
  readonly next:
    | { readonly kind: "continue"; readonly stateId: string }
    | { readonly kind: "end"; readonly end: WorkflowRunEnd };
  readonly now: Date;
}

export interface TransitionStateResult {
  readonly run: WorkflowRunSnapshot;
  readonly ended?: FinishRunResult;
  /** Execution IDs of any `running` attempts cancelled when `next.kind === "end"`. */
  readonly cancelledExecutions: readonly string[];
}

export type SetAttemptExecutionIdResult =
  | { readonly active: true }
  | { readonly active: false; readonly reason: string };

export interface PauseRunResult {
  readonly run: WorkflowRunSnapshot;
  /** Execution IDs of `running` attempts atomically marked `cancelled` (`error: "paused"`). */
  readonly cancelledExecutions: readonly string[];
}

export type ResumeRunResult =
  | { readonly action: "resumed"; readonly run: WorkflowRunSnapshot }
  /** A push event completed the final step while paused; `resumeRun` committed it. */
  | { readonly action: "ended"; readonly finished: FinishRunResult };

export interface CancelRunInput {
  readonly runId: string;
  readonly reason: string;
  readonly now: Date;
}

export interface CancelRunResult extends FinishRunResult {
  /** Execution IDs of `running` attempts atomically marked `cancelled` by this write. */
  readonly cancelledExecutions: readonly string[];
}

export interface OpenGateInput {
  readonly runId: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly attemptId: string;
  readonly title: string;
  readonly summary?: string;
  readonly recommended?: string;
  readonly choices: readonly GateChoiceIR[];
  readonly openedAt: Date;
  readonly expiresAt?: Date;
}

export interface ListRunsFilter {
  readonly workflowId?: string;
  readonly key?: string;
  readonly status?: WorkflowRunStatus | readonly WorkflowRunStatus[];
}

export interface ListOpenGatesFilter {
  readonly workflowId?: string;
  readonly runId?: string;
}

/** Persistence seam implemented by host storage backends (remote, embedded, or in-memory). */
export interface WorkflowStore {
  /**
   * Set once `beginStepAttempt` and `resumeStepAttempt` apply `limits`. Without it the engine
   * refuses to register a workflow that has a limit.
   */
  readonly enforcesStepLimits?: true;
  /**
   * Set once `settleStepAttempt` applies `next.kind === "retry"` in the same write. Without it the
   * engine refuses to register a workflow that uses step `retry`.
   */
  readonly supportsStepRetry?: true;
  /**
   * Applies `onConflict` to the runs of `(workflowId, key)` in one atomic write. At most one of
   * them is active (`running`, `waiting` or `paused`). A start without a `key` conflicts with
   * nothing.
   *
   * With an active run:
   * - `active: "keep"` returns it as `kept`.
   * - `active: "queue"` adds a `queued` run behind it.
   * - `active: "replace"` cancels it with its attempts and open gates, terminal reason
   *   `superseded_by_new_run`, starts a run, and moves every `workflow` wait on the old run to
   *   the new one. It wakes no waiter and promotes no queued run.
   *
   * Without one, `success: "keep"` returns the run of the key that finished last as `kept`, if it
   * `succeeded`. Otherwise a run starts.
   */
  acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult>;
  loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
  listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]>;
  /**
   * Atomically transitions a `running` or `waiting` run to `paused`, cancelling all `running`
   * attempts (`error: "paused"`) while leaving `waiting` attempts intact. Resolves to `undefined`
   * if the run is not `running` or `waiting`.
   */
  pauseRun(runId: string, now: Date): Promise<PauseRunResult | undefined>;
  /**
   * Atomically resumes a `paused` run: if `pendingEnd` was recorded while paused, ends the run
   * (cancelling open gates, promoting queued run, returning waitingCallers); otherwise sets
   * `status` to `"waiting"` if the current step has an active `waiting` attempt, else `"running"`.
   * Resolves to `undefined` if the run is not `paused`.
   */
  resumeRun(runId: string, now: Date): Promise<ResumeRunResult | undefined>;
  /**
   * Atomically cancels a non-terminal run (`queued | running | waiting | paused`), cancels all
   * `running`/`waiting` attempts and open gates, promotes the oldest queued run if key is free,
   * and returns waiting callers + `cancelledExecutions`. Resolves to `undefined` if already
   * terminal.
   */
  cancelRun(input: CancelRunInput): Promise<CancelRunResult | undefined>;
  /**
   * Guarded state move or run end outside step settlement (e.g. `max_loops_exceeded`, unknown
   * state, unreadable stored IR). Resolves to `undefined`, changing nothing, unless the run is
   * non-terminal, matches `expectedStatus`, and (when set) matches `expectedState`. When
   * `next.kind === "end"`, atomically cancels any `running`/`waiting` attempts and open gates,
   * promotes the oldest queued run if key is free, and returns `cancelledExecutions`.
   */
  transitionState(input: TransitionStateInput): Promise<TransitionStateResult | undefined>;

  /**
   * Adds an attempt and counts one more loop of its step. With `limits`, the same atomic write
   * decides admission across every run of the workflow, so concurrent callers cannot both take
   * the last place:
   *
   * - `concurrency` attempts of the step are `running` in runs that have not ended: the attempt is
   *   `waiting` on `{ kind: "pending", reason: "step_concurrency_limit" }`, with `wakeAt` 60
   *   seconds out as a backstop for a lost wakeup.
   * - `pace.max` starts fall in `(now - pace.windowMs, now]`: `waiting` on `step_pace_limit`, with
   *   `wakeAt` when the oldest of them leaves the window.
   * - Otherwise it is `running`, started at `now`.
   *
   * A start is an admitted attempt. An attempt parked on a `pending` wait is not one, even if it
   * is cancelled there. A waiting or running run takes the attempt's status. A paused or ended
   * run keeps its own and returns a `cancelled` attempt without incrementing `loopCounts` or
   * mutating history, so it holds no place.
   */
  beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord>;
  setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void>;
  /**
   * Persists `executionId` if changed on a `running` or `cancelled` attempt (so cancel/pause
   * retries target the real ID), skipping the write when unchanged or when the attempt already
   * completed/failed/timed out. Returns `{ active: false, reason }` when the attempt was taken
   * (cancelled, paused, or its run ended without settling it) so the engine stops the execution;
   * returns `{ active: true }` when the attempt is still `running` on a `running` run or already
   * settled on its own.
   */
  setAttemptExecutionId(
    attemptId: string,
    executionId: string,
  ): Promise<SetAttemptExecutionIdResult>;
  /**
   * Parks a running attempt in one atomic write: the attempt moves to `waiting` with its wait, and
   * its run moves to `waiting` on the attempt's step, updated at `now`. Resolves to `undefined`,
   * changing nothing, unless the attempt is running and its run is waiting or running. So a
   * waiting run always has its timer, and a cancelled or paused run stays that way.
   */
  suspendStepAttempt(
    attemptId: string,
    wait: StepWaitSpec,
    now: Date,
  ): Promise<StepAttemptRecord | undefined>;
  /**
   * Claims a waiting attempt in one atomic write: the attempt and its run both move to `running`
   * and the wait is dropped, keeping the attempt number and execution id. Resolves to
   * `undefined`, changing nothing, unless the attempt is waiting and its run is waiting or
   * running. So only one caller can claim it, and a cancelled or paused run stays that way.
   * With `limits`, a claim over a limit stays `waiting`, on the new wait, and is returned so.
   */
  resumeStepAttempt(
    attemptId: string,
    options?: ResumeStepAttemptOptions,
  ): Promise<StepAttemptRecord | undefined>;
  /**
   * `acceptRun` for `target`, and in the same write the caller's attempt and run move to `waiting`
   * on `{ kind: "workflow", targetRunId }`, naming the run that `acceptRun` returned. The wait is
   * written even when that run has already ended. Resolves to `undefined`, changing nothing,
   * unless the attempt is running and its run is waiting or running.
   */
  callWorkflow(input: CallWorkflowInput): Promise<AcceptWorkflowRunResult | undefined>;
  /**
   * Atomically settles a `running` or `waiting` attempt (optionally updating its open gate and
   * `lastGate`, guarding `expectedTargetRunId` for `workflow` waits, and advancing `currentState`,
   * parking a `retry`, or ending the run). On a `paused` run (`allowPaused !== false`), keeps
   * `status: "paused"` and persists `pendingEnd` for `next.kind === "end"`. Resolves to
   * `undefined`, changing nothing, if any guard fails.
   */
  settleStepAttempt(input: SettleStepAttemptInput): Promise<SettleStepAttemptResult | undefined>;

  listSuspendedWaits(
    kind?: StepWaitSpec["kind"],
    options?: { readonly includePaused?: boolean },
  ): Promise<readonly SuspendedWaitRecord[]>;
  findExpiredWaits(now: Date): Promise<readonly SuspendedWaitRecord[]>;
  /**
   * The wait of the oldest attempt of the step that is held for one of `reasons` and whose run is
   * `waiting`. A store without this leaves held runs to their `wakeAt`.
   */
  findNextStepLimitWait?(
    workflowId: string,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): Promise<SuspendedWaitRecord | undefined>;

  /**
   * Atomically inserts an open gate AND suspends the running attempt on
   * `{ kind: "gate", gateId, wakeAt }`. Resolves to `undefined`, changing nothing, unless the
   * attempt is `running` and its run is `running` or `waiting`.
   */
  openGate(input: OpenGateInput): Promise<WorkflowGateRecord | undefined>;
  getGate(gateId: string): Promise<WorkflowGateRecord | undefined>;
  listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]>;
}

export interface AgentStepRequest {
  readonly runId: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly attempt: number;
  readonly executionId: string;
  readonly prompt: string;
  readonly title?: string;
  readonly target?: AgentTargetIR;
  readonly agent?: AgentSpecIR;
  readonly continuation?: { readonly mode: string };
  /** The step's authored `env`. Safe to persist. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * Credentials minted from the step's `auth`, as environment variables. Merge them over `env`
   * when launching the agent. Keep them in memory: runners must never persist them.
   */
  readonly secrets: Readonly<Record<string, string>>;
  /** The step's declared outcomes. Absent means the agent is not asked for one. */
  readonly outcomes?: readonly OutcomeIR[];
  readonly outputSchema?: JsonSchema;
  readonly tools?: Readonly<Record<string, JsonValue>>;
  readonly allowOutputs?: Readonly<Record<string, AllowOutputIR>>;
  readonly maxRuntimeMs?: number;
  readonly idleTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly autoArchive?: boolean;
  readonly background?: boolean;
}

export type AgentStepStartResult =
  | { readonly status: "completed"; readonly outcome?: string; readonly output?: JsonObject }
  | { readonly status: "running"; readonly executionId?: string }
  | { readonly status: "failed"; readonly error: string; readonly retryable?: boolean }
  /**
   * The agent did not start and can be retried. The engine revokes the step's credentials and
   * calls `start` again later with fresh ones, for the same attempt and execution id.
   */
  | { readonly status: "pending"; readonly reason: string; readonly retryAfterMs?: number };

export interface AgentRunner {
  /** Checked before credentials are minted. `false` parks the step without calling `start`. */
  canStart?(target: AgentTargetIR | undefined): Promise<boolean>;
  start(request: AgentStepRequest): Promise<AgentStepStartResult>;
  /**
   * Stops an execution. A `start` that was in flight during a cancel or pause and then reports
   * `running` is cancelled again, and a repeated `engine.cancel()` stops every cancelled attempt of
   * the run again, whatever its step. So accept repeated and unknown ids.
   */
  cancel(executionId: string, reason: string): Promise<void>;
  inspect?(executionId: string): Promise<AgentStepStartResult>;
}

export interface GateSink {
  onGateOpened(gate: WorkflowGateRecord): Promise<void>;
  onGateResolved?(gate: WorkflowGateRecord): Promise<void>;
  onGateExpired?(gate: WorkflowGateRecord): Promise<void>;
}

export interface StartWorkflowInput {
  readonly workflowId: string;
  readonly inputs?: Readonly<Record<string, JsonValue>>;
  readonly event?: NormalizedIntegrationEvent;
}

export interface CompleteAgentStepInput {
  readonly runId: string;
  readonly executionId: string;
  readonly outcome?: string;
  readonly output?: JsonObject;
  readonly error?: string;
  /** Default `true`; host sets `false` on permanent denials so retries are skipped. */
  readonly retryable?: boolean;
}

export interface IngestResult {
  readonly matchedRuns: readonly WorkflowRunSnapshot[];
  readonly resumedRuns: readonly WorkflowRunSnapshot[];
}

export interface TickResult {
  readonly wokenRuns: readonly WorkflowRunSnapshot[];
}

export interface WorkflowEngineOptions {
  readonly store: WorkflowStore;
  readonly runner: AgentRunner;
  readonly gates: GateSink;
  readonly integrations: IntegrationRegistry | readonly WorkflowIntegration[];
  readonly clock: Clock;
  readonly workflows?: readonly WorkflowIR[];
  readonly scopeId?: string;
  readonly storage?: IntegrationStorage;
  readonly connections?: IntegrationConnections;
  readonly fetch?: typeof globalThis.fetch;
  readonly log?: IntegrationLogger;
  /**
   * Called with a run that now has something to do: a step limit has room for it, a run it was
   * waiting on ended, or it was started by a `workflow` step or left the queue. Queue an
   * `advance(runId)` for it. Without this the engine advances that run itself before the current
   * call returns, so a host that serializes runs must provide it. One that then fails to advance is
   * logged and left to a later `advance(runId)`: it does not fail the call that woke it.
   */
  readonly scheduleRunWakeup?: (runId: string, at: Date) => Promise<void>;
}

/** Opaque durable execution engine interface (storage- and runtime-agnostic). */
export interface WorkflowEngine {
  registerWorkflow(workflow: WorkflowIR): void;
  /**
   * Resumes the runs whose step waits on the event, and returns them. It starts no workflow, so a
   * host that accepts events itself can register every workflow its runs may call.
   */
  deliverEvent(event: NormalizedIntegrationEvent): Promise<readonly WorkflowRunSnapshot[]>;
  /**
   * `deliverEvent`, then starts every enabled workflow it triggers. A workflow that
   * refuses to start does not stop the others: the first `WorkflowStartError` is thrown after them.
   */
  ingest(event: NormalizedIntegrationEvent): Promise<IngestResult>;
  start(input: StartWorkflowInput): Promise<WorkflowRunSnapshot>;
  /**
   * Continues a run that was accepted durably but not yet executed (for example by an ingress
   * that hands execution to a worker), or retries one waiting on a `pending` step (an agent whose
   * target has reconnected, or a step held by a limit), or settles a `workflow` step whose called
   * run ended or whose timeout passed. Safe to call on any run: a terminal, paused or queued run,
   * one waiting on anything else, or one with a step already in flight, is returned unchanged.
   Resolves to `undefined` when the run does not exist.
   *
   * Hosts must not advance the same run from two workers at once: the in-flight guard is local
   * to one engine, so concurrent advancers over a shared store can both start the current step.
   * Serialize per run (a lease, queue partition or advisory lock) before calling.
   */
  advance(runId: string): Promise<WorkflowRunSnapshot | undefined>;
  /**
   * Throws, changing nothing, when `outcome` is not one the step declares, so the agent can call
   * again. A step that declares none takes no outcome.
   */
  completeAgentStep(input: CompleteAgentStepInput): Promise<WorkflowRunSnapshot>;
  resolveGate(gateId: string, resolution: GateResolutionInput): Promise<WorkflowRunSnapshot>;
  /**
   * Holds the run, then stops its agent and revokes its leases. Throws when the agent cannot be
   * stopped: the run is paused by then, and calling it again stops what is still running.
   */
  pause(runId: string): Promise<WorkflowRunSnapshot>;
  /** Continues the run, applying its own timer if that expired meanwhile. Touches no other run's. */
  resume(runId: string): Promise<WorkflowRunSnapshot>;
  /**
   * Ends the run and releases its agents, leases and gates. Repeat it on a cancelled run, replaced
   * ones included, to release what is still held: it stops the cancelled attempts' agents again,
   * the run keeps its end time and no queued run starts. Its workflow need not be registered. A run
   * that ended any other way is returned unchanged.
   */
  cancel(runId: string, reason?: string): Promise<WorkflowRunSnapshot>;
  tick(): Promise<TickResult>;
  getRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
  listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]>;
  listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]>;
}

export function createWorkflowEngine(options: WorkflowEngineOptions): WorkflowEngine {
  return createWorkflowEngineImpl(options);
}
