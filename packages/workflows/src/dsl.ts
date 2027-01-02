import { z } from "zod";
import { parseDurationMs, type DurationInput } from "./internal/duration.js";
import {
  buildTemplateExpr,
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
import { normalizeStepRetry, UNRETRYABLE_STEP_REFUSAL } from "./internal/step-retry.js";
import {
  readFinishTarget,
  readTransitionTarget,
  type TargetReader,
} from "./internal/transition-target.js";
import {
  validateWorkflowIR,
  type AgentSpecIR,
  type AgentStepIR,
  type AgentTargetIR,
  type AllowOutputIR,
  type AuthGrantIR,
  type BranchStepIR,
  type ContinuationIR,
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
  type SubjectConflictPolicy,
  type FinishStatus,
  type FinishTargetIR,
  type TransitionTargetIR,
  type TriggerIR,
  type WaitWorkflowStepIR,
  WorkflowValidationError,
  type WorkflowIR,
  type WorktreeTargetIR,
} from "./ir.js";

export type ExprInput = ExprNode | JsonValue;
export type StringExprInput = ExprNode | string;

export interface FinishOptions {
  /** A literal name for how the run ended. Defaults to the finish status. */
  readonly outcome?: string;
  /** A diagnostic for people. Nothing routes on it. */
  readonly reason?: string;
  readonly outputs?: Readonly<Record<string, ExprInput>>;
}

export type FinishInput =
  | ({ readonly finish: "success" | "skipped" } & FinishOptions)
  | { readonly finish: "failed"; readonly reason?: string };

/** A step name, `"success"`, `"failed"` or `"skipped"`, a step handle, or a finish. */
export type TransitionTargetInput = string | StepHandle | { readonly next: string } | FinishInput;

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
  subjectKey(): ExprNode {
    return { kind: "path", path: { namespace: "subject", field: "key" } };
  },
  subjectData(subpath: string): ExprNode {
    const segments = subpath
      .trim()
      .split(".")
      .filter((segment) => segment.length > 0);
    return { kind: "path", path: { namespace: "subject", field: "data", path: segments } };
  },
  stepOutcome(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "outcome" } };
  },
  stepAttempts(stepId: string): ExprNode {
    return { kind: "path", path: { namespace: "steps", stepId, field: "attempts" } };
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

function makeFinish(
  status: FinishStatus,
  reasonOrOptions: string | FinishOptions = {},
): FinishTargetIR {
  let options = reasonOrOptions;
  if (typeof options === "string") {
    options = { reason: options };
  }
  return readFinishTarget({ ...options, finish: status }, targetReader("finish"));
}

/** Ends the run. Cancellation is external, so there is no way to finish as cancelled. */
export const finish = {
  success(reasonOrOptions?: string | FinishOptions): FinishTargetIR {
    return makeFinish("success", reasonOrOptions);
  },
  failed(reasonOrOptions?: string | Pick<FinishOptions, "reason">): FinishTargetIR {
    return makeFinish("failed", reasonOrOptions);
  },
  skipped(reasonOrOptions?: string | FinishOptions): FinishTargetIR {
    return makeFinish("skipped", reasonOrOptions);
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

export interface WaitWorkflowStepConfig extends TimedEngineRouteConfig {
  readonly maxLoops?: number;
  readonly workflow?: string | WorkflowIR;
  readonly outputKey?: StringExprInput;
  readonly correlationKey?: StringExprInput;
  readonly dispatchIfMissing?: boolean;
  readonly inputs?: Readonly<Record<string, ExprInput>>;
  readonly timeout?: DurationInput;
  readonly on?: Readonly<Record<string, TransitionTargetInput>>;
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

export type BranchCaseInput = { readonly if: ExprNode | string } & (
  | { readonly next: string | StepHandle }
  | FinishInput
);

export interface BranchStepConfig extends EngineRouteConfig {
  readonly maxLoops?: number;
  /** The first case whose condition holds wins. */
  readonly cases: readonly BranchCaseInput[];
  readonly else: TransitionTargetInput;
}

const BRANCH_CONFIG_KEYS = new Set(["cases", "else", "maxLoops", "onMaxLoopsExceeded"]);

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
  };
}

function buildAgentBlueprint(config: AgentStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): AgentStepIR {
      refuseRemovedFields(id, config);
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
        on: compileTransitions(id, config.on, extraTransitions),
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
        ...compileEngineRoutes(id, config),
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
      refuseRemovedFields(id, config);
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
        on: compileTransitions(id, config.on, extraTransitions),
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
        ...compileEngineRoutes(id, config),
      }) as IntegrationStepIR;
    },
  };
}

function buildWaitWorkflowBlueprint(
  workflowRef: string | WorkflowIR | undefined,
  config: WaitWorkflowStepConfig,
): StepBlueprint {
  const resolvedWorkflow = workflowRef ?? config.workflow;
  if (resolvedWorkflow === undefined) {
    throw new Error("waitWorkflow step requires a target workflow id or WorkflowIR");
  }
  const workflowId = typeof resolvedWorkflow === "string" ? resolvedWorkflow : resolvedWorkflow.id;
  const rawKey = config.outputKey ?? config.correlationKey;
  if (rawKey === undefined) {
    throw new Error("waitWorkflow step requires outputKey (or correlationKey)");
  }

  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): WaitWorkflowStepIR {
      refuseRemovedFields(id, config);
      refuseStepLimits(id, config);
      refuseStepRetry(id, config);
      const compiled: {
        id: string;
        kind: "wait_workflow";
        maxLoops?: number;
        workflow: string;
        outputKey: ExprNode;
        dispatchIfMissing?: boolean;
        inputs?: Readonly<Record<string, ExprNode>>;
        timeoutMs?: number;
        on: Readonly<Record<string, TransitionTargetIR>>;
      } = {
        id,
        kind: "wait_workflow",
        workflow: workflowId,
        outputKey: toStringExprNode(rawKey),
        on: compileTransitions(id, config.on, extraTransitions),
      };
      if (config.maxLoops !== undefined) {
        compiled.maxLoops = config.maxLoops;
      }
      if (config.dispatchIfMissing !== undefined) {
        compiled.dispatchIfMissing = config.dispatchIfMissing;
      }
      if (config.inputs !== undefined) {
        compiled.inputs = compileExprRecord(config.inputs);
      }
      if (config.timeout !== undefined) {
        compiled.timeoutMs = parseDurationMs(config.timeout, `${id}.timeout`);
      }
      return canonicalizeStep({
        ...compiled,
        ...compileEngineRoutes(id, config),
      }) as WaitWorkflowStepIR;
    },
  };
}

function buildGateBlueprint(config: GateStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): GateStepIR {
      refuseRemovedFields(id, config);
      refuseStepLimits(id, config);
      refuseStepRetry(id, config);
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
        on: compileTransitions(id, config.on, extraTransitions),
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
      return canonicalizeStep({ ...compiled, ...compileEngineRoutes(id, config) }) as GateStepIR;
    },
  };
}

function buildSleepBlueprint(config: SleepStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): SleepStepIR {
      refuseRemovedFields(id, config);
      refuseTimeoutRoute(id, "sleep", config);
      refuseStepLimits(id, config);
      refuseStepRetry(id, config);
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
        on: compileTransitions(id, config.on, extraTransitions),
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
      return canonicalizeStep({ ...compiled, ...compileEngineRoutes(id, config) }) as SleepStepIR;
    },
  };
}

/** A step handle in `next` becomes its id, so that the rest of the target is still checked. */
function withStepId(
  target: { readonly next: string | StepHandle } | FinishInput,
): TransitionTargetInput {
  if ("next" in target && isStepHandle(target.next)) {
    return { ...target, next: target.next.id };
  }
  return target as TransitionTargetInput;
}

function buildBranchBlueprint(config: BranchStepConfig): StepBlueprint {
  return {
    __kind: "step_blueprint",
    compile(id, extraTransitions): BranchStepIR {
      refuseRemovedFields(id, config);
      let refused = Object.keys(config).find((key) => !BRANCH_CONFIG_KEYS.has(key));
      if (refused === undefined && extraTransitions !== undefined) {
        refused = "transitions";
      }
      if (refused !== undefined) {
        const message = `step "${id}": a branch step only decides where to go; "${refused}" does not apply`;
        throw new WorkflowValidationError([{ path: `states.${id}.${refused}`, message }]);
      }
      return canonicalizeStep({
        id,
        kind: "branch",
        maxLoops: config.maxLoops,
        cases: config.cases.map(({ if: condition, ...target }, index) => ({
          if: toConditionExpr(condition),
          target: compileTransitionTarget(withStepId(target), `states.${id}.cases.${index}`),
        })),
        else: compileTransitionTarget(config.else, `states.${id}.else`),
        ...compileEngineRoutes(id, config),
      }) as BranchStepIR;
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

function waitWorkflowStep(config: WaitWorkflowStepConfig): StepBlueprint;
function waitWorkflowStep<TId extends string>(
  id: TId,
  workflow: string | WorkflowIR,
  config: WaitWorkflowStepConfig,
): StepHandle<TId>;
function waitWorkflowStep(
  first: string | WaitWorkflowStepConfig,
  second?: string | WorkflowIR,
  third?: WaitWorkflowStepConfig,
): StepBlueprint | StepHandle {
  if (typeof first === "string") {
    if (second === undefined || third === undefined) {
      throw new Error("step.waitWorkflow(id, workflow, config) requires workflow and config");
    }
    return createHandle(first, buildWaitWorkflowBlueprint(second, third));
  }
  return buildWaitWorkflowBlueprint(undefined, first);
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

export const step = {
  agent: agentStep,
  integration: integrationStep,
  waitWorkflow: waitWorkflowStep,
  gate: gateStep,
  sleep: sleepStep,
  branch: branchStep,
} as const;

export type TriggerInput = Omit<TriggerIR, "next"> & {
  readonly next: string | StepHandle;
};

export type ShorthandTriggerInput = Omit<TriggerIR, "next">;

export interface DefineWorkflowInput {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly on: readonly TriggerInput[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprInput>>;
  readonly subject?: {
    readonly key: StringExprInput;
    readonly onConflict?: SubjectConflictPolicy;
  };
  readonly maxRuntime?: DurationInput;
  readonly steps?: Readonly<Record<string, StepBlueprint | StepHandle>>;
  readonly transitions?: Readonly<Record<string, Readonly<Record<string, TransitionTargetInput>>>>;
  readonly publish?: {
    readonly key: StringExprInput;
    readonly schema?: z.ZodType | JsonSchema;
    readonly payload: ExprInput | Readonly<Record<string, ExprInput>>;
  };
}

export interface DefineTriggerInput<TOutcome extends string = string> {
  readonly id?: string;
  readonly name?: string;
  readonly enabled?: boolean;
  readonly on: readonly ShorthandTriggerInput[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprInput>>;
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

  // Also collect handles referenced by `on` triggers or `transitions` when authored handle-first.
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

/**
 * Compile a declarative multi-step workflow into pure validated JSON `WorkflowIR` (zero closures).
 */
export function defineWorkflow(input: DefineWorkflowInput): WorkflowIR {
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

  const on: TriggerIR[] = input.on.map((trigger) => ({
    ...trigger,
    next: isStepHandle(trigger.next) ? trigger.next.id : trigger.next,
  }));
  const ir = assembleWorkflowIR({
    id: workflowId,
    enabled: input.enabled ?? true,
    on,
    intake: input.intake,
    inputs: input.inputs,
    values: input.values === undefined ? undefined : compileExprRecord(input.values),
    subject:
      input.subject === undefined
        ? undefined
        : {
            key: toStringExprNode(input.subject.key),
            onConflict: input.subject.onConflict ?? "ignore",
          },
    maxRuntimeMs:
      input.maxRuntime === undefined ? undefined : parseDurationMs(input.maxRuntime, "maxRuntime"),
    states,
    publish: input.publish === undefined ? undefined : compilePublish(input.publish),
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
  let defaultRoutes: AgentStepConfig["on"] = {};
  if (!declares) {
    defaultRoutes = { ok: finish.success() };
  }
  const runConfig: AgentStepConfig = { ...input.run, on: input.run.on ?? defaultRoutes };

  return defineWorkflow({
    id: workflowId,
    enabled: input.enabled ?? true,
    on: input.on.map((trigger) => ({ ...trigger, next: "run" })),
    intake: input.intake,
    inputs: input.inputs,
    values: input.values,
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

function normalizeTriggers(on: readonly TriggerIR[]): readonly TriggerIR[] {
  return on.map(
    (trigger): TriggerIR => ({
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
      next: trigger.next,
    }),
  );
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
  readonly subject?: { readonly key: ExprNode; readonly onConflict: SubjectConflictPolicy };
  readonly maxRuntimeMs?: number;
  readonly states: Readonly<Record<string, StepIR>>;
  readonly publish?: WorkflowIR["publish"];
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
    subject:
      parts.subject === undefined
        ? undefined
        : { key: parts.subject.key, onConflict: parts.subject.onConflict },
    maxRuntimeMs: parts.maxRuntimeMs,
    states: parts.states,
    publish: parts.publish,
  };

  return pickDefined(normalized, [
    "version",
    "id",
    "enabled",
    "on",
    "intake",
    "inputs",
    "values",
    "subject",
    "maxRuntimeMs",
    "states",
    "publish",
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
  wait_workflow: [
    "id",
    "kind",
    "maxLoops",
    "workflow",
    "outputKey",
    "dispatchIfMissing",
    "inputs",
    "timeoutMs",
    "on",
    ...TIMED_ENGINE_ROUTE_KEYS,
  ],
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
  branch: ["id", "kind", "maxLoops", "cases", "else", ...ENGINE_ROUTE_KEYS],
};

export function canonicalizeStep(stepIr: StepIR): StepIR {
  return pickDefined(
    stepIr as unknown as Record<string, unknown>,
    STEP_KEY_ORDER[stepIr.kind],
  ) as unknown as StepIR;
}

function compilePublishPayload(
  payload: NonNullable<DefineWorkflowInput["publish"]>["payload"],
): ExprNode | Readonly<Record<string, ExprNode>> {
  if (isExprNode(payload)) {
    return payload;
  }
  if (isPlainObject(payload)) {
    return compileExprRecord(payload as Readonly<Record<string, ExprInput>>);
  }
  return toExprNode(payload as ExprInput);
}

function compilePublish(
  publish: NonNullable<DefineWorkflowInput["publish"]>,
): WorkflowIR["publish"] {
  const result: {
    key: ExprNode;
    schema?: JsonSchema;
    payload: ExprNode | Readonly<Record<string, ExprNode>>;
  } = {
    key: toStringExprNode(publish.key),
    payload: compilePublishPayload(publish.payload),
  };
  if (publish.schema !== undefined) {
    result.schema = compileSchemaInput(publish.schema);
  }
  return result;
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
  id: string,
  base?: OutcomeRoutes,
  extra?: OutcomeRoutes,
): Readonly<Record<string, TransitionTargetIR>> {
  const merged = { ...base, ...extra };
  const out: Record<string, TransitionTargetIR> = {};
  for (const [outcome, target] of Object.entries(merged)) {
    if (target !== undefined) {
      out[outcome] = compileTransitionTarget(target, `states.${id}.on.${outcome}`);
    }
  }
  return out;
}

/** An empty list declares nothing, which leaves the step with `ok`. */
function compileOutcomes(outcomes: readonly string[] | undefined): AgentStepIR["outcomes"] {
  return outcomes?.length ? outcomes.map((id) => ({ id })) : undefined;
}

/** A JavaScript caller or a spread can carry removed fields past the types. */
function refuseRemovedFields(id: string, config: object): void {
  for (const field of ["when", "onSkipped"]) {
    if ((config as Record<string, unknown>)[field] !== undefined) {
      const message = `step "${id}": "${field}" was removed; decide where to go in a step.branch before this one`;
      throw new WorkflowValidationError([{ path: `states.${id}.${field}`, message }]);
    }
  }
}

/** The types already say so; this is for a config built without them. */
function refuseTimeoutRoute(id: string, kind: "agent" | "sleep", config: object): void {
  if ("onTimeout" in config && config.onTimeout !== undefined) {
    const message = `step "${id}": ${untimedStepRefusal(kind, "onTimeout")}`;
    throw new WorkflowValidationError([{ path: `states.${id}.onTimeout`, message }]);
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

/** A JavaScript caller or a spread can carry retry fields past the types. */
function refuseStepRetry(id: string, config: object): void {
  for (const field of ["retry", "onError"] as const) {
    if ((config as { retry?: unknown; onError?: unknown })[field] !== undefined) {
      const message = `step "${id}": ${UNRETRYABLE_STEP_REFUSAL}`;
      throw new WorkflowValidationError([{ path: `states.${id}.${field}`, message }]);
    }
  }
}

function compileStepRetry(
  id: string,
  config: { readonly retry?: StepRetryConfig; readonly onError?: TransitionTargetInput },
): { readonly retry?: StepRetryIR; readonly onError?: TransitionTargetIR } {
  let onError: TransitionTargetIR | undefined;
  if (config.onError !== undefined) {
    onError = compileTransitionTarget(config.onError, `states.${id}.onError`);
  }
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
  id: string,
  config: TimedEngineRouteConfig,
): Pick<GateStepIR, "onMaxLoopsExceeded" | "onTimeout"> {
  const compile = (field: "onMaxLoopsExceeded" | "onTimeout"): TransitionTargetIR | undefined => {
    const target = config[field];
    if (target === undefined) {
      return undefined;
    }
    return compileTransitionTarget(target, `states.${id}.${field}`);
  };
  return {
    onMaxLoopsExceeded: compile("onMaxLoopsExceeded"),
    onTimeout: compile("onTimeout"),
  };
}

function compileTransitionTarget(target: TransitionTargetInput, path: string): TransitionTargetIR {
  if (isStepHandle(target)) {
    return { next: target.id };
  }
  return readTransitionTarget(target, targetReader(path));
}

function targetReader(path: string): TargetReader {
  return {
    refuse: (field, message) => {
      let refusedAt = path;
      if (field !== "") {
        refusedAt = `${path}.${field}`;
      }
      throw new WorkflowValidationError([{ path: refusedAt, message }]);
    },
    output: (value) => toExprNode(value as ExprInput),
  };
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
