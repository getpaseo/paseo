import { z } from "zod";
import { parseDurationMs, type DurationInput } from "./internal/duration.js";
import {
  buildTemplateExpr,
  containsTemplateInterpolation,
  isJsonObject,
  isJsonValue,
  parseExprPath,
  parseExpression,
  parseTemplateExpression,
  type ExprNode,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
} from "./internal/expression.js";
import { isZodSchema, normalizeJsonSchema, zodToJsonSchema } from "./internal/json-schema.js";
import { untimedStepRefusal } from "./internal/routes.js";
import { PACE_FORMAT_REFUSAL, parsePace, UNLIMITED_STEP_REFUSAL } from "./internal/step-limits.js";
import {
  normalizeStepRetry,
  UNERRORABLE_STEP_REFUSAL,
  UNRETRYABLE_STEP_REFUSAL,
} from "./internal/step-retry.js";
import {
  DEFAULT_CONFLICT_POLICY,
  validateWorkflowIR,
  type ActiveConflictPolicy,
  type AgentSpecIR,
  type AgentStepIR,
  type AgentTargetIR,
  type AllowOutputIR,
  type AuthGrantIR,
  type BranchCaseIR,
  type BranchStepIR,
  type ConflictPolicyIR,
  type ContinuationIR,
  type FinishStatus,
  type FinishTargetIR,
  type GateChoiceIR,
  type GateStepIR,
  type InputSpecIR,
  type IntegrationStepIR,
  type OutcomeIR,
  type SleepStepIR,
  type StepIR,
  type StepLimitsIR,
  type StepPaceIR,
  type StepRetryBackoffStrategy,
  type StepRetryIR,
  type SuccessConflictPolicy,
  type TransitionTargetIR,
  type TriggerIR,
  type TriggerRecurrenceIR,
  type WorkflowCallConflictOverrideIR,
  type WorkflowConflictPolicyOverrideIR,
  WorkflowValidationError,
  type WorkflowIR,
  type WorkflowStepIR,
  type WorktreeTargetIR,
} from "./ir.js";

export type ExprInput = ExprNode | JsonValue;
export type StringExprInput = ExprNode | string;

export type FinishTargetInput =
  | {
      readonly finish: "success" | "skipped";
      readonly outcome?: string;
      readonly reason?: string;
      readonly outputs?: Readonly<Record<string, ExprInput>>;
    }
  | {
      readonly finish: "failed";
      readonly reason?: string;
    };

export type TransitionTargetInput = string | StepHandle | TransitionTargetIR | FinishTargetInput;

export type WorkflowConflictPolicyInput = "replace" | WorkflowConflictPolicyOverrideIR;

/** Routes by reported outcome. `*` catches the outcomes with no route of their own. */
export type OutcomeRoutes<TOutcome extends string = string> = Readonly<
  Partial<Record<TOutcome | "*", TransitionTargetInput>>
>;

export interface StepHandle<TId extends string = string> {
  readonly __kind: "step_handle";
  readonly id: TId;
  readonly blueprint: StepBlueprint;
  out(path: string): ExprNode;
  outcome(): ExprNode;
  attempts(): ExprNode;
  status(): ExprNode;
  error(): ExprNode;
}

export interface StepBlueprint {
  readonly __kind: "step_blueprint";
  compile(id: string, extraTransitions?: Readonly<Record<string, TransitionTargetInput>>): StepIR;
}

/** Reference a runtime path in pure IR data (zero closures). */
export function ref(path: string): ExprNode {
  return { kind: "path", path: parseExprPath(path) };
}

/** Tagged template literal that compiles to a canonical JSON `ExprNode`. */
export function tpl(
  strings: TemplateStringsArray,
  ...values: readonly (ExprNode | string | number | boolean)[]
): ExprNode {
  const parts: (string | ExprNode)[] = [];
  for (let i = 0; i < strings.length; i += 1) {
    const literalPart = strings[i]!;
    if (literalPart.length > 0) {
      parts.push(literalPart);
    }
    if (i < values.length) {
      const interpolated = values[i]!;
      if (isExprNode(interpolated)) {
        parts.push(interpolated);
      } else {
        parts.push(String(interpolated));
      }
    }
  }
  return buildTemplateExpr(parts);
}

/** Pure data expression constructors (compile directly to JSON `ExprNode`s). */
export const expr = {
  literal(value: JsonValue): ExprNode {
    return { kind: "literal", value };
  },
  ref(path: string): ExprNode {
    return ref(path);
  },
  event(subpath?: string): ExprNode {
    const segments =
      subpath === undefined || subpath.trim() === ""
        ? []
        : subpath
            .trim()
            .split(".")
            .filter((segment) => segment.length > 0);
    return { kind: "path", path: { namespace: "event", path: segments } };
  },
  input(name: string): ExprNode {
    return { kind: "path", path: { namespace: "inputs", name } };
  },
  runKey(): ExprNode {
    return { kind: "path", path: { namespace: "run", field: "key" } };
  },
  stepOutcome(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "outcome" } };
  },
  stepAttempts(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "attempts" } };
  },
  stepStatus(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "status" } };
  },
  stepError(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "error" } };
  },
  stepOutput(stepId: string, subpath: string): ExprNode {
    const segments = subpath
      .trim()
      .split(".")
      .filter((segment) => segment.length > 0);
    return {
      kind: "path",
      path: { namespace: "steps", stepId, field: "outputs", path: segments },
    };
  },
  gate(field: "choice" | "note" | "actor"): ExprNode {
    return { kind: "path", path: { namespace: "gate", field } };
  },
  executionId(): ExprNode {
    return { kind: "path", path: { namespace: "execution", field: "id" } };
  },
  prompt(): ExprNode {
    return { kind: "path", path: { namespace: "paseo", field: "prompt" } };
  },
  value(name: string): ExprNode {
    return { kind: "path", path: { namespace: "values", name } };
  },
  not(value: ExprInput): ExprNode {
    return { kind: "not", value: toExprNode(value) };
  },
  eq(left: ExprInput, right: ExprInput): ExprNode {
    return { kind: "binary", operator: "==", left: toExprNode(left), right: toExprNode(right) };
  },
  neq(left: ExprInput, right: ExprInput): ExprNode {
    return { kind: "binary", operator: "!=", left: toExprNode(left), right: toExprNode(right) };
  },
  and(left: ExprInput, right: ExprInput): ExprNode {
    return { kind: "binary", operator: "&&", left: toExprNode(left), right: toExprNode(right) };
  },
  or(left: ExprInput, right: ExprInput): ExprNode {
    return { kind: "binary", operator: "||", left: toExprNode(left), right: toExprNode(right) };
  },
  coalesce(first: ExprInput, second: ExprInput, ...rest: readonly ExprInput[]): ExprNode {
    let acc: ExprNode = {
      kind: "binary",
      operator: "??",
      left: toExprNode(first),
      right: toExprNode(second),
    };
    for (const next of rest) {
      acc = { kind: "binary", operator: "??", left: acc, right: toExprNode(next) };
    }
    return acc;
  },
} as const;

export interface FinishOptions {
  readonly outcome?: string;
  readonly reason?: string;
  readonly outputs?: Readonly<Record<string, ExprInput>>;
}

export interface FinishFailedOptions {
  readonly reason?: string;
}

function makeFinish(status: "success" | "skipped", options: FinishOptions = {}): FinishTargetIR {
  const target: {
    finish: "success" | "skipped";
    outcome?: string;
    reason?: string;
    outputs?: Readonly<Record<string, ExprNode>>;
  } = { finish: status };
  if (options.outcome !== undefined) {
    assertLiteralOutcome(options.outcome, "finish.outcome");
    target.outcome = options.outcome;
  }
  if (options.reason !== undefined) {
    target.reason = options.reason;
  }
  if (options.outputs !== undefined) {
    target.outputs = compileExprRecord(options.outputs);
  }
  return target;
}

export const finish = {
  success(options?: FinishOptions): FinishTargetIR {
    return makeFinish("success", options);
  },
  skipped(options?: FinishOptions): FinishTargetIR {
    return makeFinish("skipped", options);
  },
  failed(reasonOrOptions?: string | FinishFailedOptions): FinishTargetIR {
    const options: FinishFailedOptions =
      typeof reasonOrOptions === "string" ? { reason: reasonOrOptions } : (reasonOrOptions ?? {});
    return options.reason === undefined
      ? { finish: "failed" }
      : { finish: "failed", reason: options.reason };
  },
} as const;

export type WorktreeTargetInput =
  | { readonly mode: "branch-off"; readonly newBranch: StringExprInput; readonly base?: string }
  | { readonly mode: "checkout-branch"; readonly branch: StringExprInput }
  | { readonly mode: "checkout-pr"; readonly prNumber: ExprInput };

export interface AgentTargetInput {
  readonly daemon?: string;
  readonly cwd?: string;
  readonly environment?: string;
  readonly worktree?: WorktreeTargetInput;
}

/** Routes for the engine results any step can have. */
export interface EngineRouteConfig {
  readonly onMaxLoopsExceeded?: TransitionTargetInput;
}

/** Routes for the engine results of a step that can also time out. */
export interface TimedEngineRouteConfig extends EngineRouteConfig {
  readonly onTimeout?: TransitionTargetInput;
}

/** `"2 / 1h"`, or the same as an object. */
export type PaceInput = string | { readonly max: number; readonly per: DurationInput };

/** For agent and integration steps. */
export interface StepRetryConfig {
  /** Positive integer (`>= 1`): retries after the first failure (`2` = up to 3 total attempts). */
  readonly max: number;
  /** Delay before the first retry (and base delay for exponential). Defaults to `"30s"`. */
  readonly backoff?: DurationInput;
  /** Backoff growth strategy. Defaults to `"exponential"` (factor 2). */
  readonly strategy?: StepRetryBackoffStrategy;
  /** Optional ceiling on exponential backoff delay (`>= backoff`). */
  readonly maxBackoff?: DurationInput;
}

/** For agent and integration steps. */
export interface StepLimitConfig {
  /** Most attempts of this step running at once, across the workflow's runs. */
  readonly concurrency?: number;
  /** Most starts of this step in a rolling window, across the workflow's runs. */
  readonly pace?: PaceInput;
}

export interface AgentStepConfig<TOutcome extends string = string>
  extends EngineRouteConfig, StepLimitConfig {
  readonly retry?: StepRetryConfig;
  readonly onError?: TransitionTargetInput;
  readonly maxLoops?: number;
  readonly target?: AgentTargetInput;
  readonly agent?: AgentSpecIR;
  readonly continuation?: ContinuationIR;
  readonly title?: StringExprInput;
  readonly prompt: StringExprInput;
  readonly maxRuntime?: DurationInput;
  readonly idleTimeout?: DurationInput;
  readonly startupTimeout?: DurationInput;
  readonly autoArchive?: boolean;
  readonly background?: boolean;
  readonly env?: Readonly<Record<string, StringExprInput>>;
  readonly auth?: Readonly<Record<string, AuthGrantIR>>;
  readonly tools?: Readonly<Record<string, JsonValue>>;
  /** The names the agent can report. Without any, the step's one outcome is `ok`. */
  readonly outcomes?: readonly TOutcome[];
  readonly output?: z.ZodType | JsonSchema;
  readonly outputs?: Readonly<Record<string, AllowOutputIR>>;
  readonly allowOutputs?: Readonly<Record<string, AllowOutputIR>>;
  readonly on?: OutcomeRoutes<NoInfer<TOutcome>>;
}

export interface IntegrationStepConfig extends TimedEngineRouteConfig, StepLimitConfig {
  readonly retry?: StepRetryConfig;
  readonly onError?: TransitionTargetInput;
  readonly maxLoops?: number;
  readonly input?: Readonly<Record<string, ExprInput>>;
  readonly auth?: Readonly<Record<string, AuthGrantIR>>;
  readonly timeout?: DurationInput;
  readonly on?: Readonly<Record<string, TransitionTargetInput>>;
}

export interface WorkflowStepConfig extends TimedEngineRouteConfig {
  readonly maxLoops?: number;
  readonly workflow?: string | WorkflowIR;
  readonly inputs?: Readonly<Record<string, ExprInput>>;
  /** Callers may override `success` only, never `active`. */
  readonly onConflict?: WorkflowCallConflictOverrideIR;
  readonly timeout?: DurationInput;
  readonly on?: Readonly<Record<string, TransitionTargetInput>>;
  readonly onError?: TransitionTargetInput;
}

export type BranchCaseInput =
  | { readonly if: ExprNode | string; readonly target: TransitionTargetInput }
  | { readonly if: ExprNode | string; readonly next: string | StepHandle }
  | {
      readonly if: ExprNode | string;
      readonly finish: "success" | "skipped";
      readonly outcome?: string;
      readonly reason?: string;
      readonly outputs?: Readonly<Record<string, ExprInput>>;
    }
  | {
      readonly if: ExprNode | string;
      readonly finish: "failed";
      readonly reason?: string;
    };

export interface BranchStepConfig extends EngineRouteConfig {
  readonly maxLoops?: number;
  readonly cases: readonly BranchCaseInput[];
  readonly else: TransitionTargetInput;
}

export interface GateStepConfig<TChoice extends string = string> extends TimedEngineRouteConfig {
  readonly maxLoops?: number;
  readonly title: StringExprInput;
  readonly summary?: StringExprInput;
  readonly recommended?: string;
  readonly choices: readonly (GateChoiceIR & { readonly id: TChoice })[];
  readonly timeout?: DurationInput;
  readonly on?: OutcomeRoutes<NoInfer<TChoice>>;
}

export interface SleepStepConfig extends EngineRouteConfig {
  readonly maxLoops?: number;
  readonly duration?: DurationInput;
  readonly until?: StringExprInput;
  readonly on?: OutcomeRoutes<"done">;
}

function createHandle<TId extends string>(id: TId, blueprint: StepBlueprint): StepHandle<TId> {
  return {
    __kind: "step_handle",
    id,
    blueprint,
    out(path: string): ExprNode {
      return expr.stepOutput(id, path);
    },
    outcome(): ExprNode {
      return expr.stepOutcome(id);
    },
    attempts(): ExprNode {
      return expr.stepAttempts(id);
    },
    status(): ExprNode {
      return expr.stepStatus(id);
    },
    error(): ExprNode {
      return expr.stepError(id);
    },
  };
}

function refuseRemovedStepFields(id: string, config: object): void {
  const rec = config as Record<string, unknown>;
  if (rec["when"] !== undefined) {
    throw new WorkflowValidationError([
      {
        path: `states.${id}.when`,
        message: `step "${id}": "when" was removed; use a kind: branch step instead`,
      },
    ]);
  }
  if (rec["onSkipped"] !== undefined) {
    throw new WorkflowValidationError([
      {
        path: `states.${id}.onSkipped`,
        message: `step "${id}": "onSkipped" was removed; use a kind: branch step instead`,
      },
    ]);
  }
}

function buildAgentBlueprint(config: AgentStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): AgentStepIR {
      refuseRemovedStepFields(id, config);
      refuseTimeoutRoute(id, "agent", config);
      const compiled: {
        id: string;
        kind: "agent";
        maxLoops?: number;
        target?: AgentTargetIR;
        agent?: AgentSpecIR;
        continuation?: ContinuationIR;
        title?: ExprNode;
        prompt: ExprNode;
        maxRuntimeMs?: number;
        idleTimeoutMs?: number;
        startupTimeoutMs?: number;
        autoArchive?: boolean;
        background?: boolean;
        env?: Readonly<Record<string, ExprNode>>;
        auth?: Readonly<Record<string, AuthGrantIR>>;
        tools?: Readonly<Record<string, JsonValue>>;
        outcomes?: readonly OutcomeIR[];
        outputSchema?: JsonSchema;
        allowOutputs?: Readonly<Record<string, AllowOutputIR>>;
        on: Readonly<Record<string, TransitionTargetIR>>;
      } = {
        id,
        kind: "agent",
        prompt: toStringExprNode(config.prompt),
        on: compileTransitions(config.on, extraTransitions),
      };

      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.target !== undefined) {
        compiled.target = compileAgentTarget(config.target);
      }
      if (config.agent !== undefined) {
        compiled.agent = compileAgentSpec(config.agent);
      }
      if (config.continuation !== undefined) {
        compiled.continuation = { mode: config.continuation.mode };
      }
      if (config.title !== undefined) {
        compiled.title = toStringExprNode(config.title);
      }
      if (config.maxRuntime !== undefined) {
        compiled.maxRuntimeMs = parseDurationMs(config.maxRuntime, `${id}.maxRuntime`);
      }
      if (config.idleTimeout !== undefined) {
        compiled.idleTimeoutMs = parseDurationMs(config.idleTimeout, `${id}.idleTimeout`);
      }
      if (config.startupTimeout !== undefined) {
        compiled.startupTimeoutMs = parseDurationMs(config.startupTimeout, `${id}.startupTimeout`);
      }
      if (config.autoArchive !== undefined) {
        compiled.autoArchive = config.autoArchive;
      }
      if (config.background !== undefined) {
        compiled.background = config.background;
      }
      if (config.env !== undefined) {
        compiled.env = compileStringExprRecord(config.env);
      }
      if (config.auth !== undefined && Object.keys(config.auth).length > 0) {
        compiled.auth = cloneJsonObjectMap(config.auth);
      }
      if (config.tools !== undefined) {
        compiled.tools = structuredClone(config.tools);
      }
      if (config.output !== undefined) {
        compiled.outputSchema = compileSchemaInput(config.output);
      }
      const allowOutputs = config.allowOutputs ?? config.outputs;
      if (allowOutputs !== undefined) {
        compiled.allowOutputs = compileAllowOutputs(allowOutputs);
      }
      return canonicalizeStep({
        ...compiled,
        ...compileStepLimits(id, config),
        ...compileStepRetry(id, config),
        outcomes: compileOutcomes(config.outcomes),
        ...compileEngineRoutes(config),
      }) as AgentStepIR;
    },
  };
}

function buildIntegrationBlueprint(
  qualifiedName: string,
  config: IntegrationStepConfig,
): StepBlueprint {
  const dotIndex = qualifiedName.indexOf(".");
  if (dotIndex <= 0 || dotIndex === qualifiedName.length - 1) {
    throw new Error(
      `integration step name must have format "<integration>.<step>" (got ${JSON.stringify(qualifiedName)})`,
    );
  }
  const integration = qualifiedName.slice(0, dotIndex);
  const stepName = qualifiedName.slice(dotIndex + 1);

  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): IntegrationStepIR {
      refuseRemovedStepFields(id, config);
      const compiled: {
        id: string;
        kind: "integration";
        maxLoops?: number;
        integration: string;
        step: string;
        input: Readonly<Record<string, ExprNode>>;
        auth?: Readonly<Record<string, AuthGrantIR>>;
        timeoutMs?: number;
        on: Readonly<Record<string, TransitionTargetIR>>;
      } = {
        id,
        kind: "integration",
        integration,
        step: stepName,
        input: compileExprRecord(config.input ?? {}),
        on: compileTransitions(config.on, extraTransitions),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.auth !== undefined && Object.keys(config.auth).length > 0) {
        compiled.auth = cloneJsonObjectMap(config.auth);
      }
      if (config.timeout !== undefined) {
        compiled.timeoutMs = parseDurationMs(config.timeout, `${id}.timeout`);
      }
      return canonicalizeStep({
        ...compiled,
        ...compileStepLimits(id, config),
        ...compileStepRetry(id, config),
        ...compileEngineRoutes(config),
      }) as IntegrationStepIR;
    },
  };
}

function buildWorkflowBlueprint(
  workflowRef: string | WorkflowIR | undefined,
  config: WorkflowStepConfig,
): StepBlueprint {
  const resolvedWorkflow = workflowRef ?? config.workflow;
  if (resolvedWorkflow === undefined) {
    throw new Error("workflow step requires a target workflow id or WorkflowIR");
  }
  const workflowId = typeof resolvedWorkflow === "string" ? resolvedWorkflow : resolvedWorkflow.id;

  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): WorkflowStepIR {
      refuseRemovedStepFields(id, config);
      refuseStepLimits(id, config);
      refuseStepRetryOnly(id, config);
      const compiled: {
        id: string;
        kind: "workflow";
        maxLoops?: number;
        workflow: string;
        inputs?: Readonly<Record<string, ExprNode>>;
        onConflict?: WorkflowCallConflictOverrideIR;
        timeoutMs?: number;
        on: Readonly<Record<string, TransitionTargetIR>>;
        onError?: TransitionTargetIR;
      } = {
        id,
        kind: "workflow",
        workflow: workflowId,
        on: compileTransitions(config.on, extraTransitions),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.inputs !== undefined) {
        compiled.inputs = compileExprRecord(config.inputs);
      }
      if (config.onConflict !== undefined) {
        compiled.onConflict = compileWorkflowCallConflictOverride(
          config.onConflict,
          `states.${id}.onConflict`,
        );
      }
      if (config.timeout !== undefined) {
        compiled.timeoutMs = parseDurationMs(config.timeout, `${id}.timeout`);
      }
      if (config.onError !== undefined) {
        compiled.onError = compileTransitionTarget(config.onError);
      }
      return canonicalizeStep({
        ...compiled,
        ...compileEngineRoutes(config),
      }) as WorkflowStepIR;
    },
  };
}

function buildBranchBlueprint(config: BranchStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id): BranchStepIR {
      refuseRemovedStepFields(id, config);
      refuseTimeoutRoute(id, "branch", config);
      refuseStepLimits(id, config);
      refuseStepRetryAndError(id, config);
      const cases: BranchCaseIR[] = config.cases.map((entry) => ({
        if: toConditionExpr(entry.if),
        target: compileBranchCaseTarget(entry),
      }));
      const compiled: {
        id: string;
        kind: "branch";
        maxLoops?: number;
        cases: readonly BranchCaseIR[];
        else: TransitionTargetIR;
        onMaxLoopsExceeded?: TransitionTargetIR;
      } = {
        id,
        kind: "branch",
        cases,
        else: compileTransitionTarget(config.else),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.onMaxLoopsExceeded !== undefined) {
        compiled.onMaxLoopsExceeded = compileTransitionTarget(config.onMaxLoopsExceeded);
      }
      return canonicalizeStep(compiled) as BranchStepIR;
    },
  };
}

function compileBranchCaseTarget(entry: BranchCaseInput): TransitionTargetIR {
  if ("target" in entry) {
    return compileTransitionTarget(entry.target);
  }
  if ("next" in entry) {
    return isStepHandle(entry.next) ? { next: entry.next.id } : { next: entry.next };
  }
  return compileTransitionTarget(entry);
}

function buildGateBlueprint(config: GateStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): GateStepIR {
      refuseRemovedStepFields(id, config);
      refuseStepLimits(id, config);
      refuseStepRetryAndError(id, config);
      const compiled: {
        id: string;
        kind: "gate";
        maxLoops?: number;
        title: ExprNode;
        summary?: ExprNode;
        recommended?: string;
        choices: readonly GateChoiceIR[];
        timeoutMs?: number;
        on: Readonly<Record<string, TransitionTargetIR>>;
      } = {
        id,
        kind: "gate",
        title: toStringExprNode(config.title),
        choices: config.choices.map((choice) => {
          const item: { id: string; label: string; description?: string } = {
            id: choice.id,
            label: choice.label,
          };
          if (choice.description !== undefined) {
            item.description = choice.description;
          }
          return item;
        }),
        on: compileTransitions(config.on, extraTransitions),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.summary !== undefined) {
        compiled.summary = toStringExprNode(config.summary);
      }
      if (config.recommended !== undefined) {
        compiled.recommended = config.recommended;
      }
      if (config.timeout !== undefined) {
        compiled.timeoutMs = parseDurationMs(config.timeout, `${id}.timeout`);
      }
      return canonicalizeStep({ ...compiled, ...compileEngineRoutes(config) }) as GateStepIR;
    },
  };
}

function buildSleepBlueprint(config: SleepStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): SleepStepIR {
      refuseRemovedStepFields(id, config);
      refuseTimeoutRoute(id, "sleep", config);
      refuseStepLimits(id, config);
      refuseStepRetryAndError(id, config);
      const compiled: {
        id: string;
        kind: "sleep";
        maxLoops?: number;
        durationMs?: number;
        until?: ExprNode;
        on: Readonly<Record<string, TransitionTargetIR>>;
      } = {
        id,
        kind: "sleep",
        on: compileTransitions(config.on, extraTransitions),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.duration !== undefined) {
        compiled.durationMs = parseDurationMs(config.duration, `${id}.duration`);
      }
      if (config.until !== undefined) {
        compiled.until = toStringExprNode(config.until);
      }
      return canonicalizeStep({ ...compiled, ...compileEngineRoutes(config) }) as SleepStepIR;
    },
  };
}

function agentStep<TOutcome extends string = "ok">(
  config: AgentStepConfig<TOutcome>,
): StepBlueprint;
function agentStep<TId extends string, TOutcome extends string = "ok">(
  id: TId,
  config: AgentStepConfig<TOutcome>,
): StepHandle<TId>;
function agentStep(
  idOrConfig: string | AgentStepConfig,
  maybeConfig?: AgentStepConfig,
): StepBlueprint | StepHandle {
  if (typeof idOrConfig === "string") {
    if (maybeConfig === undefined) {
      throw new Error("step.agent(id, config) requires a config object");
    }
    return createHandle(idOrConfig, buildAgentBlueprint(maybeConfig));
  }
  return buildAgentBlueprint(idOrConfig);
}

function integrationStep(qualifiedName: string, config?: IntegrationStepConfig): StepBlueprint;
function integrationStep<TId extends string>(
  id: TId,
  qualifiedName: string,
  config?: IntegrationStepConfig,
): StepHandle<TId>;
function integrationStep(
  first: string,
  second?: string | IntegrationStepConfig,
  third?: IntegrationStepConfig,
): StepBlueprint | StepHandle {
  if (typeof second === "string") {
    return createHandle(first, buildIntegrationBlueprint(second, third ?? {}));
  }
  return buildIntegrationBlueprint(first, second ?? {});
}

function workflowStep(config: WorkflowStepConfig): StepBlueprint;
function workflowStep<TId extends string>(id: TId, config: WorkflowStepConfig): StepHandle<TId>;
function workflowStep<TId extends string>(
  id: TId,
  workflow: string | WorkflowIR,
  config: WorkflowStepConfig,
): StepHandle<TId>;
function workflowStep(
  first: string | WorkflowStepConfig,
  second?: string | WorkflowIR | WorkflowStepConfig,
  third?: WorkflowStepConfig,
): StepBlueprint | StepHandle {
  if (typeof first === "string") {
    if (third !== undefined) {
      return createHandle(first, buildWorkflowBlueprint(second as string | WorkflowIR, third));
    }
    if (second === undefined || typeof second === "string" || "states" in second) {
      throw new Error("step.workflow(id, ...) requires a config object");
    }
    return createHandle(first, buildWorkflowBlueprint(undefined, second));
  }
  return buildWorkflowBlueprint(undefined, first);
}

function branchStep(config: BranchStepConfig): StepBlueprint;
function branchStep<TId extends string>(id: TId, config: BranchStepConfig): StepHandle<TId>;
function branchStep(
  idOrConfig: string | BranchStepConfig,
  maybeConfig?: BranchStepConfig,
): StepBlueprint | StepHandle {
  if (typeof idOrConfig === "string") {
    if (maybeConfig === undefined) {
      throw new Error("step.branch(id, config) requires a config object");
    }
    return createHandle(idOrConfig, buildBranchBlueprint(maybeConfig));
  }
  return buildBranchBlueprint(idOrConfig);
}

function gateStep<TChoice extends string>(config: GateStepConfig<TChoice>): StepBlueprint;
function gateStep<TId extends string, TChoice extends string>(
  id: TId,
  config: GateStepConfig<TChoice>,
): StepHandle<TId>;
function gateStep(
  idOrConfig: string | GateStepConfig,
  maybeConfig?: GateStepConfig,
): StepBlueprint | StepHandle {
  if (typeof idOrConfig === "string") {
    if (maybeConfig === undefined) {
      throw new Error("step.gate(id, config) requires a config object");
    }
    return createHandle(idOrConfig, buildGateBlueprint(maybeConfig));
  }
  return buildGateBlueprint(idOrConfig);
}

function sleepStep(config: SleepStepConfig): StepBlueprint;
function sleepStep<TId extends string>(id: TId, config: SleepStepConfig): StepHandle<TId>;
function sleepStep(
  idOrConfig: string | SleepStepConfig,
  maybeConfig?: SleepStepConfig,
): StepBlueprint | StepHandle {
  if (typeof idOrConfig === "string") {
    if (maybeConfig === undefined) {
      throw new Error("step.sleep(id, config) requires a config object");
    }
    return createHandle(idOrConfig, buildSleepBlueprint(maybeConfig));
  }
  return buildSleepBlueprint(idOrConfig);
}

export const step = {
  agent: agentStep,
  integration: integrationStep,
  workflow: workflowStep,
  branch: branchStep,
  gate: gateStep,
  sleep: sleepStep,
} as const;

export interface TriggerInput {
  readonly event: string;
  readonly connection?: string;
  readonly filters?: JsonObject;
  readonly recurrence?: TriggerRecurrenceIR;
  readonly inputs?: Readonly<Record<string, ExprInput>>;
  readonly onConflict?: WorkflowConflictPolicyInput;
  readonly next: string | StepHandle;
}

export type ShorthandTriggerInput = Omit<TriggerInput, "next">;

export interface DefineWorkflowInput {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly on: readonly TriggerInput[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprInput>>;
  readonly key?: StringExprInput;
  readonly onConflict?: WorkflowConflictPolicyInput;
  readonly maxRuntime?: DurationInput;
  readonly steps?: Readonly<Record<string, StepBlueprint | StepHandle>>;
  readonly transitions?: Readonly<Record<string, Readonly<Record<string, TransitionTargetInput>>>>;
}

export interface DefineTriggerInput<TOutcome extends string = string> {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly on: readonly ShorthandTriggerInput[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprInput>>;
  readonly key?: StringExprInput;
  readonly onConflict?: WorkflowConflictPolicyInput;
  readonly maxRuntime?: DurationInput;
  readonly run: AgentStepConfig<TOutcome>;
}

function collectStepBlueprints(input: DefineWorkflowInput): Map<string, StepBlueprint> {
  const blueprintMap = new Map<string, StepBlueprint>();
  if (input.steps !== undefined) {
    for (const [key, entry] of Object.entries(input.steps)) {
      if (isStepHandle(entry)) {
        if (entry.id !== key) {
          throw new Error(`step handle id "${entry.id}" does not match steps key "${key}"`);
        }
        blueprintMap.set(key, entry.blueprint);
      } else {
        blueprintMap.set(key, entry);
      }
    }
  }

  for (const trigger of input.on) {
    if (isStepHandle(trigger.next) && !blueprintMap.has(trigger.next.id)) {
      blueprintMap.set(trigger.next.id, trigger.next.blueprint);
    }
  }
  if (input.transitions !== undefined) {
    for (const targetMap of Object.values(input.transitions)) {
      for (const target of Object.values(targetMap)) {
        if (isStepHandle(target) && !blueprintMap.has(target.id)) {
          blueprintMap.set(target.id, target.blueprint);
        }
      }
    }
  }
  return blueprintMap;
}

function assertTriggerList(on: unknown): void {
  if (!Array.isArray(on)) {
    throw new WorkflowValidationError([
      { path: "on", message: '"on" must be a list of triggers, each with an "event"' },
    ]);
  }
}

function compileTopLevelConflictPolicy(input: WorkflowConflictPolicyInput): ConflictPolicyIR {
  const override = compileConflictOverride(input, "onConflict");
  return {
    active: override.active ?? DEFAULT_CONFLICT_POLICY.active,
    success: override.success ?? DEFAULT_CONFLICT_POLICY.success,
  };
}

function compileConflictOverride(input: unknown, path: string): WorkflowConflictPolicyOverrideIR {
  if (input === "replace") {
    return { active: "replace", success: "replace" };
  }
  if (typeof input === "string") {
    throw new WorkflowValidationError([
      {
        path,
        message: `invalid on_conflict shorthand ${JSON.stringify(input)}; use "replace" or { active, success }`,
      },
    ]);
  }
  if (!isPlainObject(input)) {
    throw new WorkflowValidationError([
      { path, message: 'on_conflict must be a mapping or "replace"' },
    ]);
  }
  const out: { active?: ActiveConflictPolicy; success?: SuccessConflictPolicy } = {};
  for (const key of Object.keys(input)) {
    if (key !== "active" && key !== "success") {
      throw new WorkflowValidationError([
        { path: `${path}.${key}`, message: `unknown on_conflict property "${key}"` },
      ]);
    }
  }
  if (input["active"] !== undefined) {
    const active = input["active"];
    if (active !== "keep" && active !== "queue" && active !== "replace") {
      throw new WorkflowValidationError([
        { path: `${path}.active`, message: `invalid on_conflict.active ${JSON.stringify(active)}` },
      ]);
    }
    out.active = active;
  }
  if (input["success"] !== undefined) {
    const success = input["success"];
    if (success !== "keep" && success !== "replace") {
      throw new WorkflowValidationError([
        {
          path: `${path}.success`,
          message: `invalid on_conflict.success ${JSON.stringify(success)}`,
        },
      ]);
    }
    out.success = success;
  }
  return out;
}

function compileWorkflowCallConflictOverride(
  input: unknown,
  path: string,
): WorkflowCallConflictOverrideIR {
  if (!isPlainObject(input)) {
    throw new WorkflowValidationError([
      { path, message: 'workflow step on_conflict must be a mapping containing only "success"' },
    ]);
  }
  if ("active" in input && input["active"] !== undefined) {
    throw new WorkflowValidationError([
      {
        path: `${path}.active`,
        message: "workflow step callers may override on_conflict.success only, never active",
      },
    ]);
  }
  for (const key of Object.keys(input)) {
    if (key !== "success") {
      throw new WorkflowValidationError([
        { path: `${path}.${key}`, message: `unknown workflow step on_conflict property "${key}"` },
      ]);
    }
  }
  const success = input["success"];
  if (success !== undefined && success !== "keep" && success !== "replace") {
    throw new WorkflowValidationError([
      {
        path: `${path}.success`,
        message: `invalid on_conflict.success ${JSON.stringify(success)}`,
      },
    ]);
  }
  return success === undefined ? {} : { success };
}

/**
 * Compile a declarative multi-step workflow into pure validated JSON `WorkflowIR` (zero closures).
 */
export function defineWorkflow(input: DefineWorkflowInput): WorkflowIR {
  const rawRecord = input as unknown as Record<string, unknown>;
  if (rawRecord["subject"] !== undefined) {
    throw new WorkflowValidationError([
      { path: "subject", message: '"subject" was removed; use top-level "key" and "onConflict"' },
    ]);
  }
  if (rawRecord["publish"] !== undefined) {
    throw new WorkflowValidationError([
      { path: "publish", message: '"publish" was removed; use finish outputs and kind: workflow' },
    ]);
  }
  const workflowId = input.id ?? input.name;
  if (workflowId === undefined || workflowId.trim().length === 0) {
    throw new Error("defineWorkflow requires a non-empty id (or name)");
  }
  assertTriggerList(input.on);

  const blueprintMap = collectStepBlueprints(input);
  const states: Record<string, StepIR> = {};
  for (const [stepId, blueprint] of blueprintMap.entries()) {
    const extraTransitions = input.transitions?.[stepId];
    states[stepId] = blueprint.compile(stepId, extraTransitions);
  }

  const on: TriggerIR[] = input.on.map((trigger, index) => ({
    event: trigger.event,
    ...(trigger.connection === undefined ? {} : { connection: trigger.connection }),
    ...(trigger.filters === undefined ? {} : { filters: trigger.filters }),
    ...(trigger.recurrence === undefined ? {} : { recurrence: trigger.recurrence }),
    ...(trigger.inputs === undefined || Object.keys(trigger.inputs).length === 0
      ? {}
      : { inputs: compileExprRecord(trigger.inputs) }),
    ...(trigger.onConflict === undefined
      ? {}
      : { onConflict: compileConflictOverride(trigger.onConflict, `on.${index}.onConflict`) }),
    next: isStepHandle(trigger.next) ? trigger.next.id : trigger.next,
  }));

  const ir = assembleWorkflowIR({
    id: workflowId,
    enabled: input.enabled ?? true,
    on,
    intake: input.intake,
    inputs: input.inputs,
    values: input.values === undefined ? undefined : compileExprRecord(input.values),
    key: input.key === undefined ? undefined : toStringExprNode(input.key),
    onConflict:
      input.onConflict === undefined ? undefined : compileTopLevelConflictPolicy(input.onConflict),
    maxRuntimeMs:
      input.maxRuntime === undefined ? undefined : parseDurationMs(input.maxRuntime, "maxRuntime"),
    states,
  });

  return validateWorkflowIR(ir);
}

/**
 * Compile a 1-state trigger shorthand (`name`, `on`, `run`) into the exact same
 * 1-state `WorkflowIR` (`on[i].next === "run"`, `states.run.kind === "agent"`).
 */
export function defineTrigger<TOutcome extends string = "ok">(
  input: DefineTriggerInput<TOutcome>,
): WorkflowIR {
  const workflowId = input.id ?? input.name;
  if (workflowId === undefined || workflowId.trim().length === 0) {
    throw new Error("defineTrigger requires a non-empty name (or id)");
  }
  assertTriggerList(input.on);

  // Declared outcomes need their own routes; only a step without any gets `ok: success`.
  const declares = (input.run.outcomes?.length ?? 0) > 0;
  const runConfig: AgentStepConfig = {
    ...input.run,
    on: input.run.on ?? (declares ? {} : { ok: finish.success() }),
  };

  return defineWorkflow({
    id: workflowId,
    enabled: input.enabled ?? true,
    on: input.on.map((trigger) => ({ ...trigger, next: "run" })),
    intake: input.intake,
    inputs: input.inputs,
    values: input.values,
    key: input.key,
    onConflict: input.onConflict,
    maxRuntime: input.maxRuntime,
    steps: {
      run: buildAgentBlueprint(runConfig),
    },
  });
}

/** Idempotently validate and return pure JSON `WorkflowIR`. */
export function compileWorkflow(workflow: WorkflowIR): WorkflowIR {
  return validateWorkflowIR(JSON.parse(JSON.stringify(workflow)));
}

function normalizeConflictOverride(
  override: WorkflowConflictPolicyOverrideIR | undefined,
): WorkflowConflictPolicyOverrideIR | undefined {
  if (override === undefined) {
    return undefined;
  }
  const clean: { active?: ActiveConflictPolicy; success?: SuccessConflictPolicy } = {};
  if (override.active !== undefined) clean.active = override.active;
  if (override.success !== undefined) clean.success = override.success;
  return Object.keys(clean).length === 0 ? undefined : clean;
}

function normalizeTriggers(on: readonly TriggerIR[]): readonly TriggerIR[] {
  return on.map((trigger): TriggerIR => {
    const onConflict = normalizeConflictOverride(trigger.onConflict);
    return {
      event: trigger.event,
      ...(trigger.connection === undefined ? {} : { connection: trigger.connection }),
      ...(trigger.filters === undefined ? {} : { filters: structuredClone(trigger.filters) }),
      ...(trigger.recurrence === undefined
        ? {}
        : {
            recurrence:
              trigger.recurrence.timezone === undefined
                ? { start: trigger.recurrence.start, rule: trigger.recurrence.rule }
                : {
                    start: trigger.recurrence.start,
                    rule: trigger.recurrence.rule,
                    timezone: trigger.recurrence.timezone,
                  },
          }),
      ...(trigger.inputs === undefined || Object.keys(trigger.inputs).length === 0
        ? {}
        : { inputs: trigger.inputs }),
      ...(onConflict === undefined ? {} : { onConflict }),
      next: trigger.next,
    };
  });
}

function normalizeInputSpecs(
  inputs: Readonly<Record<string, InputSpecIR>>,
): Readonly<Record<string, InputSpecIR>> {
  const cleanInputs: Record<string, InputSpecIR> = {};
  for (const [name, spec] of Object.entries(inputs)) {
    const entry: Record<string, unknown> = { type: spec.type };
    if (spec.required !== undefined) entry["required"] = spec.required;
    if (spec.default !== undefined) entry["default"] = spec.default;
    if (spec.choices !== undefined) entry["choices"] = [...spec.choices];
    cleanInputs[name] = entry as unknown as InputSpecIR;
  }
  return cleanInputs;
}

function pickDefined(
  source: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) {
      ordered[key] = source[key];
    }
  }
  return ordered;
}

/** Canonical assembly helper shared with YAML compiler so both produce byte-identical IR. */
export function assembleWorkflowIR(parts: {
  readonly id: string;
  readonly enabled: boolean;
  readonly on: readonly TriggerIR[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprNode>>;
  readonly key?: ExprNode;
  readonly onConflict?: ConflictPolicyIR;
  readonly maxRuntimeMs?: number;
  readonly states: Readonly<Record<string, StepIR>>;
}): WorkflowIR {
  const normalized: Record<string, unknown> = {
    version: 1,
    id: parts.id,
    enabled: parts.enabled,
    on: normalizeTriggers(parts.on),
    intake: parts.intake === undefined ? undefined : structuredClone(parts.intake),
    inputs:
      parts.inputs !== undefined && Object.keys(parts.inputs).length > 0
        ? normalizeInputSpecs(parts.inputs)
        : undefined,
    values:
      parts.values !== undefined && Object.keys(parts.values).length > 0 ? parts.values : undefined,
    key: parts.key,
    onConflict:
      parts.onConflict === undefined
        ? undefined
        : { active: parts.onConflict.active, success: parts.onConflict.success },
    maxRuntimeMs: parts.maxRuntimeMs,
    states: parts.states,
  };

  return pickDefined(normalized, [
    "version",
    "id",
    "enabled",
    "on",
    "intake",
    "inputs",
    "values",
    "key",
    "onConflict",
    "maxRuntimeMs",
    "states",
  ]) as unknown as WorkflowIR;
}

const ENGINE_ROUTE_KEYS = ["onMaxLoopsExceeded"];
const TIMED_ENGINE_ROUTE_KEYS = ["onMaxLoopsExceeded", "onTimeout"];

const STEP_KEY_ORDER: Readonly<Record<StepIR["kind"], readonly string[]>> = {
  agent: [
    "id",
    "kind",
    "maxLoops",
    "concurrency",
    "pace",
    "retry",
    "target",
    "agent",
    "continuation",
    "title",
    "prompt",
    "maxRuntimeMs",
    "idleTimeoutMs",
    "startupTimeoutMs",
    "autoArchive",
    "background",
    "env",
    "auth",
    "tools",
    "outcomes",
    "outputSchema",
    "allowOutputs",
    "on",
    ...ENGINE_ROUTE_KEYS,
    "onError",
  ],
  integration: [
    "id",
    "kind",
    "maxLoops",
    "concurrency",
    "pace",
    "retry",
    "integration",
    "step",
    "input",
    "auth",
    "timeoutMs",
    "on",
    ...TIMED_ENGINE_ROUTE_KEYS,
    "onError",
  ],
  workflow: [
    "id",
    "kind",
    "maxLoops",
    "workflow",
    "inputs",
    "onConflict",
    "timeoutMs",
    "on",
    ...TIMED_ENGINE_ROUTE_KEYS,
    "onError",
  ],
  branch: ["id", "kind", "maxLoops", "cases", "else", ...ENGINE_ROUTE_KEYS],
  gate: [
    "id",
    "kind",
    "maxLoops",
    "title",
    "summary",
    "recommended",
    "choices",
    "timeoutMs",
    "on",
    ...TIMED_ENGINE_ROUTE_KEYS,
  ],
  sleep: ["id", "kind", "maxLoops", "durationMs", "until", "on", ...ENGINE_ROUTE_KEYS],
};

export function canonicalizeStep(stepIr: StepIR): StepIR {
  const rec = stepIr as unknown as Record<string, unknown>;
  if (
    stepIr.kind === "workflow" &&
    stepIr.onConflict !== undefined &&
    stepIr.onConflict.success === undefined
  ) {
    const { onConflict: _empty, ...rest } = rec;
    return pickDefined(rest, STEP_KEY_ORDER[stepIr.kind]) as unknown as StepIR;
  }
  return pickDefined(rec, STEP_KEY_ORDER[stepIr.kind]) as unknown as StepIR;
}

function compileAgentTarget(target: AgentTargetInput): AgentTargetIR {
  const out: {
    daemon?: string;
    cwd?: string;
    environment?: string;
    worktree?: WorktreeTargetIR;
  } = {};
  if (target.daemon !== undefined) out.daemon = target.daemon;
  if (target.cwd !== undefined) out.cwd = target.cwd;
  if (target.environment !== undefined) out.environment = target.environment;
  if (target.worktree !== undefined) {
    if (target.worktree.mode === "branch-off") {
      const wt: { mode: "branch-off"; newBranch: ExprNode; base?: string } = {
        mode: "branch-off",
        newBranch: toStringExprNode(target.worktree.newBranch),
      };
      if (target.worktree.base !== undefined) {
        wt.base = target.worktree.base;
      }
      out.worktree = wt;
    } else if (target.worktree.mode === "checkout-branch") {
      out.worktree = {
        mode: "checkout-branch",
        branch: toStringExprNode(target.worktree.branch),
      };
    } else {
      out.worktree = {
        mode: "checkout-pr",
        prNumber: toExprNode(target.worktree.prNumber),
      };
    }
  }
  return out;
}

function compileAgentSpec(spec: AgentSpecIR): AgentSpecIR {
  const out: {
    provider: string;
    model?: string;
    mode?: string;
    thinkingOptionId?: string;
    options?: JsonObject;
  } = { provider: spec.provider };
  if (spec.model !== undefined) out.model = spec.model;
  if (spec.mode !== undefined) out.mode = spec.mode;
  if (spec.thinkingOptionId !== undefined) out.thinkingOptionId = spec.thinkingOptionId;
  if (spec.options !== undefined) out.options = structuredClone(spec.options);
  return out;
}

function compileAllowOutputs(
  outputs: Readonly<Record<string, AllowOutputIR>>,
): Readonly<Record<string, AllowOutputIR>> {
  const out: Record<string, AllowOutputIR> = {};
  for (const [key, entry] of Object.entries(outputs)) {
    const clean: { max?: number; required?: boolean } = {};
    if (entry.max !== undefined) clean.max = entry.max;
    if (entry.required !== undefined) clean.required = entry.required;
    out[key] = clean;
  }
  return out;
}

function compileTransitions(
  base?: OutcomeRoutes,
  extra?: OutcomeRoutes,
): Readonly<Record<string, TransitionTargetIR>> {
  const merged = { ...base, ...extra };
  const out: Record<string, TransitionTargetIR> = {};
  for (const [outcome, target] of Object.entries(merged)) {
    if (target !== undefined) {
      out[outcome] = compileTransitionTarget(target);
    }
  }
  return out;
}

/** An empty list declares nothing, which leaves the step with `ok`. */
function compileOutcomes(outcomes: readonly string[] | undefined): AgentStepIR["outcomes"] {
  return outcomes?.length ? outcomes.map((id) => ({ id })) : undefined;
}

/** The types already say so; this is for a config built without them. */
function refuseTimeoutRoute(id: string, kind: "agent" | "sleep" | "branch", config: object): void {
  const rec = config as Record<string, unknown>;
  if (rec["onTimeout"] !== undefined) {
    const message = `step "${id}": ${untimedStepRefusal(kind, "onTimeout")}`;
    throw new WorkflowValidationError([{ path: `states.${id}.onTimeout`, message }]);
  }
  if (kind === "branch" && rec["timeout"] !== undefined) {
    const message = `step "${id}": ${untimedStepRefusal(kind, "timeout")}`;
    throw new WorkflowValidationError([{ path: `states.${id}.timeout`, message }]);
  }
}

/** A JavaScript caller or a spread can carry limits past the types. */
function refuseStepLimits(id: string, config: object): void {
  for (const field of ["concurrency", "pace"] as const) {
    if ((config as StepLimitConfig)[field] !== undefined) {
      const message = `step "${id}": ${UNLIMITED_STEP_REFUSAL}`;
      throw new WorkflowValidationError([{ path: `states.${id}.${field}`, message }]);
    }
  }
}

function compilePace(id: string, pace: PaceInput): StepPaceIR {
  if (typeof pace !== "string") {
    return { max: pace.max, windowMs: parseDurationMs(pace.per, `${id}.pace.per`) };
  }
  const parsed = parsePace(pace);
  if (parsed === undefined) {
    const message = `step "${id}": pace ${PACE_FORMAT_REFUSAL}`;
    throw new WorkflowValidationError([{ path: `states.${id}.pace`, message }]);
  }
  return parsed;
}

function compileStepLimits(id: string, config: StepLimitConfig): StepLimitsIR {
  return {
    concurrency: config.concurrency,
    pace: config.pace === undefined ? undefined : compilePace(id, config.pace),
  };
}

function refuseStepRetryOnly(id: string, config: object): void {
  if ((config as { retry?: unknown }).retry !== undefined) {
    const message = `step "${id}": ${UNRETRYABLE_STEP_REFUSAL}`;
    throw new WorkflowValidationError([{ path: `states.${id}.retry`, message }]);
  }
}

function refuseStepRetryAndError(id: string, config: object): void {
  refuseStepRetryOnly(id, config);
  if ((config as { onError?: unknown }).onError !== undefined) {
    const message = `step "${id}": ${UNERRORABLE_STEP_REFUSAL}`;
    throw new WorkflowValidationError([{ path: `states.${id}.onError`, message }]);
  }
}

function compileStepRetry(
  id: string,
  config: { readonly retry?: StepRetryConfig; readonly onError?: TransitionTargetInput },
): { readonly retry?: StepRetryIR; readonly onError?: TransitionTargetIR } {
  const onError =
    config.onError === undefined ? undefined : compileTransitionTarget(config.onError);
  if (config.retry === undefined) {
    return { onError };
  }
  const parsed = normalizeStepRetry({
    stepId: id,
    max: config.retry.max,
    backoff: config.retry.backoff,
    strategy: config.retry.strategy,
    maxBackoff: config.retry.maxBackoff,
    maxBackoffField: "maxBackoff",
  });
  if (!parsed.ok) {
    throw new WorkflowValidationError([
      { path: `states.${id}.retry.${parsed.field}`, message: parsed.message },
    ]);
  }
  return { retry: parsed.retry, onError };
}

/** Absent routes stay `undefined`; `canonicalizeStep` drops them. */
function compileEngineRoutes(
  config: TimedEngineRouteConfig,
): Pick<GateStepIR, "onMaxLoopsExceeded" | "onTimeout"> {
  const compile = (target: TransitionTargetInput | undefined): TransitionTargetIR | undefined =>
    target === undefined ? undefined : compileTransitionTarget(target);
  return {
    onMaxLoopsExceeded: compile(config.onMaxLoopsExceeded),
    onTimeout: compile(config.onTimeout),
  };
}

function assertLiteralOutcome(value: string, path: string): void {
  if (value.length === 0) {
    throw new WorkflowValidationError([{ path, message: "finish outcome must be non-empty" }]);
  }
  if (containsTemplateInterpolation(value)) {
    throw new WorkflowValidationError([
      { path, message: "finish outcome must be a literal string, not an expression" },
    ]);
  }
  if (value === "*") {
    throw new WorkflowValidationError([
      { path, message: '"*" is reserved for catch-all routes and cannot be a finish outcome' },
    ]);
  }
}

function compileTransitionTarget(target: TransitionTargetInput): TransitionTargetIR {
  if (typeof target === "string") {
    if (target === "success") {
      return { finish: "success" };
    }
    if (target === "failed") {
      return { finish: "failed" };
    }
    if (target === "skipped") {
      return { finish: "skipped" };
    }
    return { next: target };
  }
  if (isStepHandle(target)) {
    return { next: target.id };
  }
  if ("next" in target) {
    return { next: target.next };
  }
  const raw = target as Record<string, unknown>;
  if ("terminal" in raw) {
    throw new WorkflowValidationError([
      {
        path: "terminal",
        message: '"terminal" was removed; use "finish: success | failed | skipped"',
      },
    ]);
  }
  const status = raw["finish"] as FinishStatus;
  if (status !== "success" && status !== "failed" && status !== "skipped") {
    throw new WorkflowValidationError([
      {
        path: "finish",
        message: `invalid finish status ${JSON.stringify(status)}; expected "success", "failed", or "skipped"`,
      },
    ]);
  }
  if (status === "failed") {
    if (raw["outcome"] !== undefined) {
      throw new WorkflowValidationError([
        { path: "finish.outcome", message: 'finish: "failed" does not accept "outcome"' },
      ]);
    }
    if (raw["outputs"] !== undefined) {
      throw new WorkflowValidationError([
        { path: "finish.outputs", message: 'finish: "failed" does not accept "outputs"' },
      ]);
    }
    const reason = raw["reason"] as string | undefined;
    return reason === undefined ? { finish: "failed" } : { finish: "failed", reason };
  }
  const out: {
    finish: "success" | "skipped";
    outcome?: string;
    reason?: string;
    outputs?: Readonly<Record<string, ExprNode>>;
  } = { finish: status };
  if (raw["outcome"] !== undefined) {
    const outcome = raw["outcome"];
    if (typeof outcome !== "string") {
      throw new WorkflowValidationError([
        { path: "finish.outcome", message: "finish outcome must be a literal string" },
      ]);
    }
    assertLiteralOutcome(outcome, "finish.outcome");
    out.outcome = outcome;
  }
  if (raw["reason"] !== undefined) {
    out.reason = raw["reason"] as string;
  }
  if (raw["outputs"] !== undefined) {
    out.outputs = compileExprRecord(raw["outputs"] as Readonly<Record<string, ExprInput>>);
  }
  return out;
}

function compileSchemaInput(schema: z.ZodType | JsonSchema): JsonSchema {
  if (isZodSchema(schema)) {
    return zodToJsonSchema(schema);
  }
  return normalizeJsonSchema(schema);
}

function compileExprRecord(
  record: Readonly<Record<string, ExprInput>>,
): Readonly<Record<string, ExprNode>> {
  const out: Record<string, ExprNode> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = toExprNode(value);
  }
  return out;
}

function compileStringExprRecord(
  record: Readonly<Record<string, StringExprInput>>,
): Readonly<Record<string, ExprNode>> {
  const out: Record<string, ExprNode> = {};
  for (const [key, value] of Object.entries(record)) {
    out[key] = toStringExprNode(value);
  }
  return out;
}

function toStringExprNode(input: StringExprInput): ExprNode {
  if (isExprNode(input)) {
    return input;
  }
  return parseTemplateExpression(input);
}

function toConditionExpr(input: ExprNode | string): ExprNode {
  if (isExprNode(input)) {
    return input;
  }
  return parseExpression(input);
}

function toExprNode(input: ExprInput): ExprNode {
  if (isExprNode(input)) {
    return input;
  }
  if (typeof input === "string") {
    return parseTemplateExpression(input);
  }
  if (!isJsonValue(input)) {
    throw new Error("expression value must be a JSON value or ExprNode");
  }
  return { kind: "literal", value: structuredClone(input) };
}

function isExprNode(value: unknown): value is ExprNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const kind = (value as { readonly kind?: unknown }).kind;
  return (
    kind === "literal" ||
    kind === "path" ||
    kind === "not" ||
    kind === "binary" ||
    kind === "template"
  );
}

function isStepHandle(value: unknown): value is StepHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly __kind?: unknown }).__kind === "step_handle"
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneJsonObjectMap(
  map: Readonly<Record<string, AuthGrantIR>>,
): Readonly<Record<string, AuthGrantIR>> {
  const out: Record<string, AuthGrantIR> = {};
  for (const [key, value] of Object.entries(map)) {
    if (!isJsonObject(value)) {
      throw new Error(`auth.${key} must be a plain JSON object`);
    }
    out[key] = structuredClone(value);
  }
  return out;
}
