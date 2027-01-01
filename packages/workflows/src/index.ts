import type { z } from "zod";
import { createWorkflowEngineImpl } from "./internal/engine.js";
import type {
  ActiveConflictPolicy,
  AgentSpecIR,
  AgentTargetIR,
  AllowOutputIR,
  AuthGrantIR,
  BranchCaseIR,
  BranchStepIR,
  ConflictPolicyIR,
  FinishStatus,
  FinishTargetIR,
  GateChoiceIR,
  JsonObject,
  JsonSchema,
  JsonValue,
  OutcomeIR,
  StepAttemptStatus,
  StepLimitsIR,
  StepPaceIR,
  StepRetryBackoffStrategy,
  StepRetryIR,
  SuccessConflictPolicy,
  WorkflowCallConflictOverrideIR,
  WorkflowConflictPolicyOverrideIR,
  WorkflowIR,
  WorkflowStepIR,
} from "./ir.js";

export type {
  ActiveConflictPolicy,
  AgentSpecIR,
  AgentTargetIR,
  AllowOutputIR,
  AuthGrantIR,
  BranchCaseIR,
  BranchStepIR,
  ConflictPolicyIR,
  FinishStatus,
  FinishTargetIR,
  GateChoiceIR,
  JsonObject,
  JsonSchema,
  JsonValue,
  OutcomeIR,
  StepAttemptStatus,
  StepLimitsIR,
  StepPaceIR,
  StepRetryBackoffStrategy,
  StepRetryIR,
  SuccessConflictPolicy,
  WorkflowCallConflictOverrideIR,
  WorkflowConflictPolicyOverrideIR,
  WorkflowIR,
  WorkflowStepIR,
};
export {
  DEFAULT_CONFLICT_POLICY,
  evaluateExpression,
  evaluateStringExpression,
  evaluateWorkflowKey,
  finishOutcomeOf,
  RESERVED_STEP_IDS,
  resolveConflictPolicy,
  resolveWorkflowInputs,
  validateWorkflowIR,
  WorkflowInputError,
  WorkflowKeyError,
  WorkflowValidationError,
} from "./ir.js";
export type {
  ExpressionContext,
  GateEvalState,
  ResolveWorkflowInputsOptions,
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

export type TerminalWorkflowRunStatus = "succeeded" | "failed" | "skipped" | "cancelled";

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "paused"
  | TerminalWorkflowRunStatus;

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
      readonly workflowId: string;
      /** Target run id, or `null` if the target run was deleted. */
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
  readonly pausedFromStatus?: "running" | "waiting";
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
  readonly finishOutcome?: string;
  readonly finishReason?: string;
  readonly finishOutputs?: JsonObject;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly completedAt?: Date;
}

export interface AcceptWorkflowRunInput {
  readonly workflowId: string;
  readonly initialState: string;
  readonly key?: string;
  readonly onConflict?: ConflictPolicyIR;
  readonly inputs: Readonly<Record<string, JsonValue>>;
  readonly event?: NormalizedIntegrationEvent;
  readonly now: Date;
}

export type AcceptWorkflowRunResult =
  | { readonly action: "started"; readonly run: WorkflowRunSnapshot }
  | { readonly action: "queued"; readonly run: WorkflowRunSnapshot }
  | { readonly action: "kept"; readonly existingRun: WorkflowRunSnapshot }
  | { readonly action: "reused"; readonly existingRun: WorkflowRunSnapshot }
  | {
      readonly action: "replaced";
      readonly run: WorkflowRunSnapshot;
      readonly cancelledRun: WorkflowRunSnapshot;
    };

export interface CallWorkflowInput {
  readonly callerRunId: string;
  readonly callerAttemptId: string;
  readonly wakeAt?: Date;
  readonly target: AcceptWorkflowRunInput;
}

export type CallWorkflowResult =
  | { readonly action: "caller_taken" }
  | { readonly action: "reused"; readonly targetRun: WorkflowRunSnapshot }
  | {
      readonly action: "joined";
      readonly targetRun: WorkflowRunSnapshot;
      readonly callerAttempt: StepAttemptRecord;
    }
  | {
      readonly action: "queued";
      readonly targetRun: WorkflowRunSnapshot;
      readonly callerAttempt: StepAttemptRecord;
    }
  | {
      readonly action: "started";
      readonly targetRun: WorkflowRunSnapshot;
      readonly callerAttempt: StepAttemptRecord;
    }
  | {
      readonly action: "replaced";
      readonly targetRun: WorkflowRunSnapshot;
      readonly cancelledRun: WorkflowRunSnapshot;
      readonly callerAttempt: StepAttemptRecord;
    };

export interface FinishRunInput {
  readonly runId: string;
  readonly status: TerminalWorkflowRunStatus;
  readonly finishOutcome?: string;
  readonly finishReason?: string;
  readonly finishOutputs?: JsonObject;
  readonly now: Date;
}

export interface FinishRunResult {
  readonly run: WorkflowRunSnapshot;
  /** `waiting` callers whose `workflow` wait pointed at this run. */
  readonly waitingCallers: readonly SuspendedWaitRecord[];
  /** Oldest `queued` run promoted to `running` if no active run holds this key. */
  readonly promotedRun?: WorkflowRunSnapshot;
}

export type SettleWorkflowCallTransition =
  | { readonly kind: "next"; readonly currentState: string }
  | {
      readonly kind: "finish";
      readonly status: "succeeded" | "failed" | "skipped";
      readonly finishOutcome?: string;
      readonly finishReason?: string;
      readonly finishOutputs?: JsonObject;
    };

export interface SettleWorkflowCallInput {
  readonly runId: string;
  readonly attemptId: string;
  readonly attempt:
    | { readonly status: "completed"; readonly outcome: string; readonly output?: JsonObject }
    | { readonly status: "failed"; readonly error: string }
    | { readonly status: "timed_out" };
  readonly transition: SettleWorkflowCallTransition;
  readonly now: Date;
}

export interface SettleWorkflowCallResult {
  readonly settled: boolean;
  readonly run: WorkflowRunSnapshot;
  readonly waitingCallers: readonly SuspendedWaitRecord[];
  readonly promotedRun?: WorkflowRunSnapshot;
}

export interface BeginStepAttemptInput {
  readonly runId: string;
  readonly stepId: string;
  readonly incrementLoop: boolean;
  /** Set for a step with `concurrency` or `pace`: the store admits the attempt or parks it. */
  readonly limits?: StepLimitsIR;
  /** Atomically park the new attempt on a pending wait (e.g. `step_retry_backoff`) without starting it. */
  readonly park?: Extract<StepWaitSpec, { readonly kind: "pending" }>;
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

/** Only a completed attempt has an outcome. */
export type CompleteStepAttemptInput = {
  readonly runId: string;
  readonly attemptId: string;
  readonly output?: JsonObject;
  readonly error?: string;
  readonly now: Date;
} & (
  | { readonly status: "completed"; readonly outcome: string }
  | {
      readonly status: "failed" | "cancelled" | "timed_out";
      readonly outcome?: never;
    }
);

export interface TransitionRunInput {
  readonly runId: string;
  readonly status: "running" | "waiting" | "paused";
  readonly currentState?: string;
  readonly pausedFromStatus?: "running" | "waiting";
  readonly lastGate?: WorkflowRunSnapshot["lastGate"];
  readonly now: Date;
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
   * Set once `beginStepAttempt` honors `park` atomically without starting the attempt. Without it
   * the engine refuses to register a workflow that uses step `retry`.
   */
  readonly supportsStepRetry?: true;

  /**
   * Resolves `(workflowId, key)` against `onConflict` atomically:
   * - Active run (`running | waiting | paused`) exists:
   *   - `active: "keep"` -> returns `{ action: "kept", existingRun }`.
   *   - `active: "queue"` -> inserts a `queued` run.
   *   - `active: "replace"` -> cancels the active run (without waking its waiting callers or
   *     promoting queued runs), inserts the new `running` run, and atomically moves all waiting
   *     callers from the old run to the new run.
   * - No active run and `success: "keep"`: inspects the latest finished run for `(workflowId, key)`
   *   and returns `{ action: "reused", existingRun }` ONLY if that latest finished run ended
   *   `succeeded`.
   * - Otherwise inserts a new `running` run.
   */
  acceptRun(input: AcceptWorkflowRunInput): Promise<AcceptWorkflowRunResult>;

  /**
   * Atomically verifies the caller attempt is still `running` (and caller run `running` or
   * `waiting`), resolves the target run under `target.onConflict` (same rules as `acceptRun`),
   * and — unless `reused` — suspends the caller attempt on `{ kind: "workflow", targetRunId }`
   * in the same transaction. Returns `{ action: "caller_taken" }` with zero mutations if the
   * caller was paused or cancelled first.
   */
  callWorkflow(input: CallWorkflowInput): Promise<CallWorkflowResult>;

  /**
   * Atomically completes the caller's `workflow` step attempt, deletes its wait, and transitions
   * or finishes the caller run (including returning the caller's own waiting callers and promoted
   * queued run when the transition finishes the caller). No-ops (`settled: false`) if the attempt
   * is no longer `waiting`/`running` or the run is paused/terminal.
   */
  settleWorkflowCall(input: SettleWorkflowCallInput): Promise<SettleWorkflowCallResult>;

  /**
   * Atomically records a run's terminal status, collects any `waiting` callers waiting on it,
   * and promotes the oldest `queued` run for `(workflowId, key)` ONLY when no active run
   * (`running | waiting | paused`) holds that key. Idempotent if the run is already terminal.
   */
  finishRun(input: FinishRunInput): Promise<FinishRunResult>;

  loadRun(runId: string): Promise<WorkflowRunSnapshot | undefined>;
  listRuns(filter?: ListRunsFilter): Promise<readonly WorkflowRunSnapshot[]>;

  /**
   * Adds an attempt. With `limits`, the same atomic write decides admission across every run of the
   * workflow, so concurrent callers cannot both take the last place:
   *
   * - `concurrency` attempts of the step are `running`: the attempt is `waiting` on
   *   `{ kind: "pending", reason: "step_concurrency_limit" }`, with `wakeAt` 60 seconds out as a
   *   backstop for a lost wakeup.
   * - `pace.max` starts fall in `(now - pace.windowMs, now]`: `waiting` on `step_pace_limit`, with
   *   `wakeAt` when the oldest of them leaves the window.
   * - Otherwise it is `running`, started at `now`.
   *
   * A start is an admitted attempt. An attempt parked on a `pending` wait is not one, even if it
   * is cancelled there. A waiting or running run takes the attempt's status. A paused or ended run
   * keeps its own, and its attempt is recorded `cancelled`, so it holds no place.
   */
  beginStepAttempt(input: BeginStepAttemptInput): Promise<StepAttemptRecord>;
  setAttemptLeases(attemptId: string, leases: readonly ActiveAuthLease[]): Promise<void>;
  setAttemptExecutionId(attemptId: string, executionId: string): Promise<void>;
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
   * The wait of the oldest attempt of the step that is held for one of `reasons` and whose run is
   * `waiting`. A store without this leaves held runs to their `wakeAt`.
   */
  findNextStepLimitWait?(
    workflowId: string,
    stepId: string,
    reasons: readonly StepLimitWaitReason[],
  ): Promise<SuspendedWaitRecord | undefined>;
  completeStepAttempt(input: CompleteStepAttemptInput): Promise<WorkflowRunSnapshot>;
  transitionRun(input: TransitionRunInput): Promise<WorkflowRunSnapshot>;

  listSuspendedWaits(
    kind?: StepWaitSpec["kind"],
    options?: { readonly includePaused?: boolean },
  ): Promise<readonly SuspendedWaitRecord[]>;
  findExpiredWaits(now: Date): Promise<readonly SuspendedWaitRecord[]>;

  openGate(input: OpenGateInput): Promise<WorkflowGateRecord>;
  getGate(gateId: string): Promise<WorkflowGateRecord | undefined>;
  listOpenGates(filter?: ListOpenGatesFilter): Promise<readonly WorkflowGateRecord[]>;
  resolveGate(gateId: string, resolution: GateResolution): Promise<WorkflowGateRecord | undefined>;
  expireGate(gateId: string): Promise<WorkflowGateRecord | undefined>;
  /** Cancels one gate. Resolves to `undefined`, changing nothing, unless it is open. */
  cancelGate(gateId: string): Promise<WorkflowGateRecord | undefined>;
  cancelRunGates(runId: string): Promise<readonly WorkflowGateRecord[]>;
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
   * `running` is cancelled again, so accept repeated and unknown ids.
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
  readonly key?: string;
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
   * Called when another run should be advanced (step limit freed, called workflow started,
   * queued run promoted, waiting caller woken, or retry backoff due). Without this the engine
   * advances woken runs inline, so a host that serializes runs per worker must provide it.
   */
  readonly scheduleRunWakeup?: (runId: string, at: Date) => Promise<void>;
}

/** Opaque durable execution engine interface (storage- and runtime-agnostic). */
export interface WorkflowEngine {
  registerWorkflow(workflow: WorkflowIR): void;
  ingest(event: NormalizedIntegrationEvent): Promise<IngestResult>;
  start(input: StartWorkflowInput): Promise<WorkflowRunSnapshot>;
  /**
   * Continues a run that was accepted durably but not yet executed, retries a `pending` step, or
   * settles a `workflow` wait whose target run has already finished (recovery). Safe to call on
   * any run: terminal, paused, queued, or actively waiting runs are returned unchanged. Resolves
   * to `undefined` when the run does not exist.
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
  pause(runId: string): Promise<WorkflowRunSnapshot>;
  resume(runId: string): Promise<WorkflowRunSnapshot>;
  /**
   * Ends the run and releases its agents, leases and gates. Repeat it on a cancelled run to release
   * what is still held: the run keeps its end time and no queued run starts. A run that is
   * succeeded, failed, or skipped is returned unchanged.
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
