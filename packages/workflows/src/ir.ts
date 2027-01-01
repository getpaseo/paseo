import { z } from "zod";
import { parseDurationMs, type DurationInput } from "./internal/duration.js";
import {
  collectExprPaths,
  evaluateExpression,
  evaluateStringExpression,
  isJsonObject,
  isJsonValue,
  type BinaryOperator,
  type ExprNode,
  type ExprPath,
  type ExpressionContext,
  type GateEvalState,
  type JsonObject,
  type JsonPrimitive,
  type JsonSchema,
  type JsonValue,
  type StepEvalState,
} from "./internal/expression.js";
import {
  conflictPolicyRefusal,
  mergeConflictPolicy,
  readCallConflictPolicy,
  readConflictPolicy,
  type ActiveConflictRule,
  type CallConflictPolicyIR,
  type ConflictPolicy,
  type ConflictPolicyIR,
  type RefuseConflictPolicy,
  type SuccessConflictRule,
} from "./internal/conflict-policy.js";
import {
  compileJsonSchema,
  findUndeclaredProperty,
  isZodSchema,
  zodToPathSchema,
} from "./internal/json-schema.js";
import { validateStateGraph } from "./internal/machine.js";
import {
  toIntegrationLookup,
  validateOutcomeRoutes,
  type IntegrationLookup,
} from "./internal/outcomes.js";
import { hasTriggerConditions, routesOf } from "./internal/routes.js";
import { FINISH_STATUSES, readTransitionTarget } from "./internal/transition-target.js";
import type { IntegrationRegistry, WorkflowIntegration } from "./index.js";

export type {
  BinaryOperator,
  DurationInput,
  ExprNode,
  ExprPath,
  ExpressionContext,
  GateEvalState,
  JsonObject,
  JsonPrimitive,
  JsonSchema,
  JsonValue,
  StepEvalState,
};
export { evaluateExpression, evaluateStringExpression, parseDurationMs };

/** How a workflow can end its own run. Cancellation is external and is never one of them. */
export type FinishStatus = "success" | "failed" | "skipped";
export type {
  ActiveConflictRule,
  CallConflictPolicyIR,
  ConflictPolicy,
  ConflictPolicyIR,
  SuccessConflictRule,
};

export type FinishTargetIR =
  | {
      readonly finish: "success" | "skipped";
      /** A literal name for how the run ended. Absent means the finish status. */
      readonly outcome?: string;
      /** A diagnostic for people. Nothing routes on it. */
      readonly reason?: string;
      readonly outputs?: Readonly<Record<string, ExprNode>>;
    }
  | { readonly finish: "failed"; readonly reason?: string };

export type TransitionTargetIR = { readonly next: string } | FinishTargetIR;

export interface TriggerRecurrenceIR {
  readonly start: string;
  readonly rule: string;
  readonly timezone?: string;
}

export interface TriggerIR {
  readonly event: string;
  readonly connection?: string;
  readonly filters?: JsonObject;
  readonly recurrence?: TriggerRecurrenceIR;
  /** Fills the workflow's inputs from the event. Inputs the caller passes win. */
  readonly inputs?: Readonly<Record<string, ExprNode>>;
  /** Overrides the workflow's `onConflict` for runs this trigger starts. */
  readonly onConflict?: ConflictPolicyIR;
  readonly next: string;
}

export interface InputSpecIR {
  readonly type: "string" | "number" | "boolean";
  readonly required?: boolean;
  readonly default?: JsonPrimitive;
  readonly choices?: readonly JsonPrimitive[];
}

export type WorktreeTargetIR =
  | { readonly mode: "branch-off"; readonly newBranch: ExprNode; readonly base?: string }
  | { readonly mode: "checkout-branch"; readonly branch: ExprNode }
  | { readonly mode: "checkout-pr"; readonly prNumber: ExprNode };

export interface AgentTargetIR {
  readonly daemon?: string;
  readonly cwd?: string;
  readonly environment?: string;
  readonly worktree?: WorktreeTargetIR;
}

export interface AgentSpecIR {
  readonly provider: string;
  readonly model?: string;
  readonly mode?: string;
  readonly thinkingOptionId?: string;
  readonly options?: JsonObject;
}

export interface ContinuationIR {
  readonly mode: string;
}

export interface AuthGrantIR {
  readonly connection?: string;
  readonly [key: string]: JsonValue | undefined;
}

export interface AllowOutputIR {
  readonly max?: number;
  readonly required?: boolean;
}

export interface GateChoiceIR {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** A name a step can report when it finishes. An object, so fields can be added later. */
export interface OutcomeIR {
  readonly id: string;
}

/** What every step has, whether or not it reports an outcome. */
export interface StepCommonIR {
  readonly id: string;
  readonly maxLoops?: number;
  readonly onMaxLoopsExceeded?: TransitionTargetIR;
}

export interface StepBaseIR extends StepCommonIR {
  /**
   * Routes by reported outcome. `*` catches the outcomes with no route of their own. Engine
   * results each have their own route: `on` and `*` never apply to them.
   */
  readonly on: Readonly<Record<string, TransitionTargetIR>>;
}

/** A step that waits on something outside the run, and so can time out. */
export interface TimedStepBaseIR extends StepBaseIR {
  readonly timeoutMs?: number;
  readonly onTimeout?: TransitionTargetIR;
}

/** At most `max` starts in any `windowMs`. */
export interface StepPaceIR {
  readonly max: number;
  readonly windowMs: number;
}

/** Backoff growth strategy between failed step attempts. */
export type StepRetryBackoffStrategy = "fixed" | "exponential";

/** Retry policy on one agent or integration step. */
export interface StepRetryIR {
  /** Positive integer (`>= 1`): retries after the first failure. */
  readonly max: number;
  /** Delay before the first retry (and base delay for exponential). */
  readonly backoffMs: number;
  /** Backoff growth rule (`"exponential"` uses factor 2). */
  readonly strategy: StepRetryBackoffStrategy;
  /** Optional ceiling on exponential backoff delay (`>= backoffMs`). */
  readonly maxBackoffMs?: number;
}

/** Limits on one step across all runs of its workflow. */
export interface StepLimitsIR {
  /** Most attempts running at once. */
  readonly concurrency?: number;
  readonly pace?: StepPaceIR;
}

export interface AgentStepIR extends StepBaseIR, StepLimitsIR {
  readonly kind: "agent";
  readonly retry?: StepRetryIR;
  readonly onError?: TransitionTargetIR;
  readonly target?: AgentTargetIR;
  readonly agent?: AgentSpecIR;
  readonly continuation?: ContinuationIR;
  readonly title?: ExprNode;
  readonly prompt: ExprNode;
  readonly maxRuntimeMs?: number;
  readonly idleTimeoutMs?: number;
  readonly startupTimeoutMs?: number;
  readonly autoArchive?: boolean;
  readonly background?: boolean;
  readonly env?: Readonly<Record<string, ExprNode>>;
  readonly auth?: Readonly<Record<string, AuthGrantIR>>;
  readonly tools?: Readonly<Record<string, JsonValue>>;
  /** Absent means the single outcome `ok`. */
  readonly outcomes?: readonly OutcomeIR[];
  readonly outputSchema?: JsonSchema;
  readonly allowOutputs?: Readonly<Record<string, AllowOutputIR>>;
}

export interface IntegrationStepIR extends TimedStepBaseIR, StepLimitsIR {
  readonly kind: "integration";
  readonly retry?: StepRetryIR;
  readonly onError?: TransitionTargetIR;
  readonly integration: string;
  readonly step: string;
  readonly input: Readonly<Record<string, ExprNode>>;
  readonly auth?: Readonly<Record<string, AuthGrantIR>>;
}

/** Runs another workflow and routes on how it ends. `on` maps that workflow's finish outcomes. */
export interface WorkflowStepIR extends TimedStepBaseIR {
  readonly kind: "workflow";
  readonly workflow: string;
  readonly inputs: Readonly<Record<string, ExprNode>>;
  readonly onConflict?: CallConflictPolicyIR;
  readonly onError?: TransitionTargetIR;
}

export interface GateStepIR extends TimedStepBaseIR {
  readonly kind: "gate";
  readonly title: ExprNode;
  readonly summary?: ExprNode;
  readonly recommended?: string;
  readonly choices: readonly GateChoiceIR[];
}

export interface SleepStepIR extends StepBaseIR {
  readonly kind: "sleep";
  readonly durationMs?: number;
  readonly until?: ExprNode;
}

export interface BranchCaseIR {
  readonly if: ExprNode;
  readonly target: TransitionTargetIR;
}

/** Takes the first case whose condition holds, else `else`. Runs nothing and reports nothing. */
export interface BranchStepIR extends StepCommonIR {
  readonly kind: "branch";
  readonly cases: readonly BranchCaseIR[];
  readonly else: TransitionTargetIR;
}

export type StepIR =
  | AgentStepIR
  | IntegrationStepIR
  | WorkflowStepIR
  | GateStepIR
  | SleepStepIR
  | BranchStepIR;

export interface WorkflowIR {
  readonly version: 1;
  readonly id: string;
  readonly enabled: boolean;
  readonly on: readonly TriggerIR[];
  readonly intake?: JsonObject;
  readonly inputs?: Readonly<Record<string, InputSpecIR>>;
  readonly values?: Readonly<Record<string, ExprNode>>;
  /** Identifies the unit of work a run is about. Absent means every run is its own. */
  readonly key?: ExprNode;
  readonly onConflict?: ConflictPolicyIR;
  readonly maxRuntimeMs?: number;
  readonly states: Readonly<Record<string, StepIR>>;
}

export interface WorkflowValidationIssue {
  readonly path: string;
  readonly message: string;
}

export class WorkflowValidationError extends Error {
  constructor(readonly issues: readonly WorkflowValidationIssue[]) {
    super(
      `Invalid workflow IR:\n${issues.map((issue) => `- ${issue.path}: ${issue.message}`).join("\n")}`,
    );
    this.name = "WorkflowValidationError";
  }
}

const JsonValueSchema: z.ZodType<JsonValue> = z.custom<JsonValue>(isJsonValue, {
  message: "expected a valid JSON value",
});

const JsonObjectSchema: z.ZodType<JsonObject> = z.custom<JsonObject>(isJsonObject, {
  message: "expected a plain JSON object",
});

const ExprPathSchema: z.ZodType<ExprPath> = z.union([
  z.object({ namespace: z.literal("event"), path: z.array(z.string().min(1)) }).strict(),
  z.object({ namespace: z.literal("inputs"), name: z.string().min(1) }).strict(),
  z.object({ namespace: z.literal("run"), field: z.literal("key") }).strict(),
  z
    .object({
      namespace: z.literal("steps"),
      stepId: z.string().min(1),
      field: z.enum(["outcome", "attempts", "status", "error"]),
    })
    .strict(),
  z
    .object({
      namespace: z.literal("steps"),
      stepId: z.string().min(1),
      field: z.literal("outputs"),
      path: z.array(z.string().min(1)).min(1),
    })
    .strict(),
  z
    .object({
      namespace: z.literal("gate"),
      field: z.enum(["choice", "note", "actor"]),
    })
    .strict(),
  z.object({ namespace: z.literal("execution"), field: z.literal("id") }).strict(),
  z.object({ namespace: z.literal("paseo"), field: z.literal("prompt") }).strict(),
  z.object({ namespace: z.literal("values"), name: z.string().min(1) }).strict(),
]);

export const ExprNodeSchema: z.ZodType<ExprNode> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("literal"), value: JsonValueSchema }).strict(),
    z.object({ kind: z.literal("path"), path: ExprPathSchema }).strict(),
    z.object({ kind: z.literal("not"), value: ExprNodeSchema }).strict(),
    z
      .object({
        kind: z.literal("binary"),
        operator: z.enum(["==", "!=", "&&", "||", "??"]),
        left: ExprNodeSchema,
        right: ExprNodeSchema,
      })
      .strict(),
    z
      .object({
        kind: z.literal("template"),
        parts: z.array(z.union([z.string(), ExprNodeSchema])),
      })
      .strict(),
  ]),
);

/** How a shared reader, which reports to whoever called it, stops reading a field of the IR. */
class FieldRefusal extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
  }
}

function refuseField(field: string, message: string): never {
  throw new FieldRefusal(field, message);
}

/** Turns what `read` refuses into an issue at that field. */
function reportRefusal<Value>(context: z.RefinementCtx, read: () => Value): Value {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof FieldRefusal)) {
      throw error;
    }
    const path = error.field === "" ? [] : error.field.split(".");
    context.addIssue({ code: "custom", path, message: error.message });
    return z.NEVER;
  }
}

function targetOutput(value: unknown, name: string): ExprNode {
  const parsed = ExprNodeSchema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }
  return refuseField(`outputs.${name}`, "an output must be an expression");
}

const TransitionTargetSchema: z.ZodType<TransitionTargetIR> = z
  .unknown()
  .transform((value, context) =>
    reportRefusal(context, () => {
      // IR spells every target out; the string shorthand belongs to the authoring forms.
      if (typeof value === "string") {
        refuseField("", "a transition target is an object");
      }
      return readTransitionTarget(value, { refuse: refuseField, output: targetOutput });
    }),
  );

const TriggerRecurrenceSchema = z
  .object({
    start: z.string().min(1),
    rule: z.string().min(1),
    timezone: z.string().min(1).optional(),
  })
  .strict();

/** IR holds the expanded rules, so only the object form reaches the shared reader. */
function conflictRulesSchema<Rules>(
  read: (raw: unknown, refuse: RefuseConflictPolicy) => Rules,
): z.ZodType<Rules> {
  return z
    .record(z.string(), z.unknown())
    .transform((raw, context) => reportRefusal(context, () => read(raw, refuseField)));
}

const TriggerIRSchema: z.ZodType<TriggerIR> = z
  .object({
    event: z.string().min(1),
    connection: z.string().min(1).optional(),
    filters: JsonObjectSchema.optional(),
    recurrence: TriggerRecurrenceSchema.optional(),
    inputs: z.record(z.string().min(1), ExprNodeSchema).optional(),
    onConflict: conflictRulesSchema(readConflictPolicy).optional(),
    next: z.string().min(1),
  })
  .strict();

const InputValueSchema = z.union([z.string(), z.number().finite(), z.boolean(), z.null()]);

const InputSpecSchema: z.ZodType<InputSpecIR> = z
  .object({
    type: z.enum(["string", "number", "boolean"]),
    required: z.boolean().optional(),
    default: InputValueSchema.optional(),
    choices: z.array(InputValueSchema).min(1).optional(),
  })
  .strict();

const WorktreeTargetSchema: z.ZodType<WorktreeTargetIR> = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("branch-off"),
      newBranch: ExprNodeSchema,
      base: z.string().min(1).optional(),
    })
    .strict(),
  z.object({ mode: z.literal("checkout-branch"), branch: ExprNodeSchema }).strict(),
  z.object({ mode: z.literal("checkout-pr"), prNumber: ExprNodeSchema }).strict(),
]);

const AgentTargetSchema: z.ZodType<AgentTargetIR> = z
  .object({
    daemon: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    environment: z.string().min(1).optional(),
    worktree: WorktreeTargetSchema.optional(),
  })
  .strict();

const AgentSpecSchema: z.ZodType<AgentSpecIR> = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).optional(),
    mode: z.string().min(1).optional(),
    thinkingOptionId: z.string().min(1).optional(),
    options: JsonObjectSchema.optional(),
  })
  .strict();

const ContinuationSchema: z.ZodType<ContinuationIR> = z
  .object({ mode: z.string().min(1) })
  .strict();

const AuthGrantSchema: z.ZodType<AuthGrantIR> = z.custom<AuthGrantIR>(
  (value) => isJsonObject(value),
  { message: "auth grant must be a plain JSON object" },
);

const AllowOutputSchema: z.ZodType<AllowOutputIR> = z
  .object({
    max: z.number().int().positive().optional(),
    required: z.boolean().optional(),
  })
  .strict();

const GateChoiceSchema: z.ZodType<GateChoiceIR> = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    description: z.string().optional(),
  })
  .strict();

const StepBaseFields = {
  id: z.string().min(1),
  maxLoops: z.number().int().positive().optional(),
  on: z.record(z.string().min(1), TransitionTargetSchema),
  onMaxLoopsExceeded: TransitionTargetSchema.optional(),
};

const TimedStepBaseFields = {
  ...StepBaseFields,
  timeoutMs: z.number().int().positive().optional(),
  onTimeout: TransitionTargetSchema.optional(),
};

const StepLimitFields = {
  concurrency: z.number().int().positive().optional(),
  pace: z
    .object({ max: z.number().int().positive(), windowMs: z.number().int().positive() })
    .strict()
    .optional(),
};

const StepRetrySchema: z.ZodType<StepRetryIR> = z
  .object({
    max: z.number().int().positive(),
    backoffMs: z.number().int().nonnegative(),
    strategy: z.enum(["fixed", "exponential"]),
    maxBackoffMs: z.number().int().nonnegative().optional(),
  })
  .strict();

const StepRetryFields = {
  retry: StepRetrySchema.optional(),
  onError: TransitionTargetSchema.optional(),
};

const AgentStepSchema = z
  .object({
    ...StepBaseFields,
    ...StepLimitFields,
    ...StepRetryFields,
    kind: z.literal("agent"),
    target: AgentTargetSchema.optional(),
    agent: AgentSpecSchema.optional(),
    continuation: ContinuationSchema.optional(),
    title: ExprNodeSchema.optional(),
    prompt: ExprNodeSchema,
    maxRuntimeMs: z.number().int().positive().optional(),
    idleTimeoutMs: z.number().int().positive().optional(),
    startupTimeoutMs: z.number().int().positive().optional(),
    autoArchive: z.boolean().optional(),
    background: z.boolean().optional(),
    env: z.record(z.string().min(1), ExprNodeSchema).optional(),
    auth: z.record(z.string().min(1), AuthGrantSchema).optional(),
    tools: z.record(z.string().min(1), JsonValueSchema).optional(),
    outcomes: z
      .array(z.object({ id: z.string().min(1) }).strict())
      .min(1)
      .optional(),
    outputSchema: JsonObjectSchema.optional(),
    allowOutputs: z.record(z.string().min(1), AllowOutputSchema).optional(),
  })
  .strict();

const IntegrationStepSchema = z
  .object({
    ...TimedStepBaseFields,
    ...StepLimitFields,
    ...StepRetryFields,
    kind: z.literal("integration"),
    integration: z.string().min(1),
    step: z.string().min(1),
    input: z.record(z.string().min(1), ExprNodeSchema),
    auth: z.record(z.string().min(1), AuthGrantSchema).optional(),
  })
  .strict();

const WorkflowStepSchema = z
  .object({
    ...TimedStepBaseFields,
    kind: z.literal("workflow"),
    workflow: z.string().min(1),
    inputs: z.record(z.string().min(1), ExprNodeSchema),
    onConflict: conflictRulesSchema(readCallConflictPolicy).optional(),
    onError: TransitionTargetSchema.optional(),
  })
  .strict();

const GateStepSchema = z
  .object({
    ...TimedStepBaseFields,
    kind: z.literal("gate"),
    title: ExprNodeSchema,
    summary: ExprNodeSchema.optional(),
    recommended: z.string().min(1).optional(),
    choices: z.array(GateChoiceSchema).min(1),
  })
  .strict();

const SleepStepSchema = z
  .object({
    ...StepBaseFields,
    kind: z.literal("sleep"),
    durationMs: z.number().int().positive().optional(),
    until: ExprNodeSchema.optional(),
  })
  .strict();

const BranchStepSchema = z
  .object({
    id: StepBaseFields.id,
    kind: z.literal("branch"),
    maxLoops: StepBaseFields.maxLoops,
    cases: z
      .array(z.object({ if: ExprNodeSchema, target: TransitionTargetSchema }).strict())
      .min(1),
    else: TransitionTargetSchema,
    onMaxLoopsExceeded: StepBaseFields.onMaxLoopsExceeded,
  })
  .strict();

const StepIRSchema: z.ZodType<StepIR> = z.discriminatedUnion("kind", [
  AgentStepSchema,
  IntegrationStepSchema,
  WorkflowStepSchema,
  GateStepSchema,
  SleepStepSchema,
  BranchStepSchema,
]);

export const WorkflowIRSchema: z.ZodType<WorkflowIR> = z
  .object({
    version: z.literal(1),
    id: z.string().min(1),
    enabled: z.boolean(),
    on: z.array(TriggerIRSchema).min(1),
    intake: JsonObjectSchema.optional(),
    inputs: z.record(z.string().min(1), InputSpecSchema).optional(),
    values: z.record(z.string().min(1), ExprNodeSchema).optional(),
    key: ExprNodeSchema.optional(),
    onConflict: conflictRulesSchema(readConflictPolicy).optional(),
    maxRuntimeMs: z.number().int().positive().optional(),
    states: z.record(z.string().min(1), StepIRSchema),
  })
  .strict();

/**
 * Validate a `WorkflowIR` structurally and statically:
 * - Schema shape (pure JSON, zero closures)
 * - Non-empty `on` trigger list with existing `next` states and no shadowed triggers
 * - All transition targets exist (or are valid finishes), and no state is named after a finish
 * - `on` routes only outcomes the step can report, and every one of them has a route
 * - `maxLoops` comes with `onMaxLoopsExceeded`, and every cycle contains such a state
 * - All `steps.<id>.*` expression references point to existing states
 * - Gate choices are unique and `recommended` matches a declared choice
 * - Sleep steps declare either `durationMs` or `until` (not neither, not both)
 * - `onConflict` rules can hold together, and no `workflow.call` trigger has conditions
 * - No step calls its own workflow
 * - Output JSON Schemas compile under strict AJV
 */
function validateStateName(key: string, step: StepIR, issues: WorkflowValidationIssue[]): void {
  if ((FINISH_STATUSES as readonly string[]).includes(key)) {
    issues.push({
      path: `states.${key}`,
      message: `"${key}" is reserved for "finish: ${key}" and cannot name a state`,
    });
  }

  if (step.id !== key) {
    issues.push({
      path: `states.${key}.id`,
      message: `step id "${step.id}" must match state key "${key}"`,
    });
  }
}

function validateStepDefinition(
  key: string,
  step: StepIR,
  integrations: IntegrationLookup,
  issues: WorkflowValidationIssue[],
): void {
  validateStateName(key, step, issues);

  if (step.kind === "gate") {
    const seenChoiceIds = new Set<string>();
    for (const choice of step.choices) {
      if (seenChoiceIds.has(choice.id)) {
        issues.push({
          path: `states.${key}.choices`,
          message: `duplicate gate choice id "${choice.id}"`,
        });
      }
      seenChoiceIds.add(choice.id);
    }
    if (step.recommended !== undefined && !seenChoiceIds.has(step.recommended)) {
      issues.push({
        path: `states.${key}.recommended`,
        message: `recommended choice "${step.recommended}" is not in choices`,
      });
    }
  }

  if (step.kind === "sleep" && (step.durationMs !== undefined) === (step.until !== undefined)) {
    issues.push({
      path: `states.${key}`,
      message: "sleep step must specify exactly one of durationMs or until",
    });
  }

  issues.push(...validateOutcomeRoutes(step, integrations));

  if (step.maxLoops !== undefined && step.onMaxLoopsExceeded === undefined) {
    issues.push({
      path: `states.${key}`,
      message: `step "${key}": max_loops needs on_max_loops_exceeded`,
    });
  }

  if (
    (step.kind === "agent" || step.kind === "integration") &&
    step.retry !== undefined &&
    step.retry.maxBackoffMs !== undefined &&
    step.retry.maxBackoffMs < step.retry.backoffMs
  ) {
    issues.push({
      path: `states.${key}.retry.maxBackoffMs`,
      message: `step "${key}": retry.max_backoff must be >= retry.backoff`,
    });
  }

  if (step.kind === "agent" && step.outputSchema !== undefined) {
    try {
      compileJsonSchema(step.outputSchema);
    } catch (error) {
      issues.push({
        path: `states.${key}.outputSchema`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export interface ValidateWorkflowOptions {
  /** When given, integration steps are checked against the outcomes their integration lists. */
  readonly integrations?: IntegrationRegistry | readonly WorkflowIntegration[];
}

export function validateWorkflowIR(
  input: unknown,
  options: ValidateWorkflowOptions = {},
): WorkflowIR {
  const parsed = WorkflowIRSchema.safeParse(input);
  if (!parsed.success) {
    throw new WorkflowValidationError(
      parsed.error.issues.map((issue) => ({
        path: issue.path.length === 0 ? "$" : issue.path.join("."),
        message: issue.message,
      })),
    );
  }

  const ir = parsed.data;
  const issues: WorkflowValidationIssue[] = [];
  const stateIds = new Set(Object.keys(ir.states));

  if (stateIds.size === 0) {
    issues.push({ path: "states", message: "workflow must declare at least one state" });
  }
  validateTriggers(ir.on, stateIds, issues);
  validateConflictPolicies(ir, issues);

  const integrations = toIntegrationLookup(options.integrations);
  for (const [key, step] of Object.entries(ir.states)) {
    validateStepDefinition(key, step, integrations, issues);
  }

  for (const [key, step] of Object.entries(ir.states)) {
    if (step.kind === "workflow" && step.workflow === ir.id) {
      issues.push({
        path: `states.${key}.workflow`,
        message: `step "${key}": workflow "${ir.id}" calls itself`,
      });
    }
  }

  issues.push(...validateStateGraph(ir.states));
  issues.push(...validateExpressionReferences(ir, stateIds, integrations));

  if (issues.length > 0) {
    throw new WorkflowValidationError(issues);
  }

  return ir;
}

function validateConflictPolicies(ir: WorkflowIR, issues: WorkflowValidationIssue[]): void {
  const check = (path: string, trigger?: TriggerIR): void => {
    const policy = mergeConflictPolicy(ir.onConflict, trigger?.onConflict);
    const refusal = conflictPolicyRefusal(policy);
    if (refusal !== undefined) {
      issues.push({ path, message: refusal });
    }
  };
  check("onConflict");
  ir.on.forEach((trigger, index) => {
    if (trigger.onConflict !== undefined) {
      check(`on.${index}.onConflict`, trigger);
    }
  });
}

function validateTriggers(
  triggers: readonly TriggerIR[],
  stateIds: ReadonlySet<string>,
  issues: WorkflowValidationIssue[],
): void {
  const unconditionedEvents = new Set<string>();
  for (let i = 0; i < triggers.length; i += 1) {
    const trigger = triggers[i]!;
    if (!stateIds.has(trigger.next)) {
      issues.push({
        path: `on.${i}.next`,
        message: `step "${trigger.next}" does not exist in states`,
      });
    }
    // A call names the workflow it wants, so there is no event to match conditions against.
    if (trigger.event === "workflow.call" && hasTriggerConditions(trigger)) {
      issues.push({
        path: `on.${i}`,
        message: "a workflow.call trigger cannot have a connection or filters",
      });
    }
    if (unconditionedEvents.has(trigger.event)) {
      issues.push({
        path: `on.${i}`,
        message: `never runs: an earlier "${trigger.event}" trigger always matches first`,
      });
    } else if (!hasTriggerConditions(trigger)) {
      unconditionedEvents.add(trigger.event);
    }
  }
}

function validateFinishOutputReferences(
  prefix: string,
  step: StepIR,
  checkExpr: (expr: ExprNode | undefined, location: string) => void,
): void {
  for (const { path, target } of routesOf(step)) {
    if ("finish" in target && "outputs" in target && target.outputs !== undefined) {
      for (const [outKey, outExpr] of Object.entries(target.outputs)) {
        checkExpr(outExpr, `${prefix}.${path}.outputs.${outKey}`);
      }
    }
  }
}

function validateStepExpressionReferences(
  prefix: string,
  step: StepIR,
  checkExpr: (expr: ExprNode | undefined, location: string) => void,
): void {
  validateFinishOutputReferences(prefix, step, checkExpr);
  switch (step.kind) {
    case "agent":
      checkExpr(step.title, `${prefix}.title`);
      checkExpr(step.prompt, `${prefix}.prompt`);
      if (step.target?.worktree !== undefined) {
        const wt = step.target.worktree;
        if (wt.mode === "branch-off") {
          checkExpr(wt.newBranch, `${prefix}.target.worktree.newBranch`);
        } else if (wt.mode === "checkout-branch") {
          checkExpr(wt.branch, `${prefix}.target.worktree.branch`);
        } else {
          checkExpr(wt.prNumber, `${prefix}.target.worktree.prNumber`);
        }
      }
      if (step.env !== undefined) {
        for (const [envKey, envExpr] of Object.entries(step.env)) {
          checkExpr(envExpr, `${prefix}.env.${envKey}`);
        }
      }
      break;
    case "integration":
      for (const [inputKey, inputExpr] of Object.entries(step.input)) {
        checkExpr(inputExpr, `${prefix}.input.${inputKey}`);
      }
      break;
    case "workflow":
      for (const [inputKey, inputExpr] of Object.entries(step.inputs)) {
        checkExpr(inputExpr, `${prefix}.inputs.${inputKey}`);
      }
      break;
    case "gate":
      checkExpr(step.title, `${prefix}.title`);
      checkExpr(step.summary, `${prefix}.summary`);
      break;
    case "sleep":
      checkExpr(step.until, `${prefix}.until`);
      break;
    case "branch":
      step.cases.forEach((branch, index) => checkExpr(branch.if, `${prefix}.cases.${index}.if`));
      break;
  }
}

/** The JSON Schema a step's outputs are validated against, when it declares one. */
function declaredOutputSchema(
  step: StepIR | undefined,
  integrations: IntegrationLookup,
): JsonSchema | undefined {
  if (step?.kind === "agent") {
    return step.outputSchema;
  }
  if (step?.kind !== "integration") {
    return undefined;
  }
  const schema = integrations(step.integration)?.steps?.[step.step]?.outputSchema;
  if (isZodSchema(schema)) {
    return zodToPathSchema(schema);
  }
  return schema;
}

function validateExpressionReferences(
  ir: WorkflowIR,
  stateIds: ReadonlySet<string>,
  integrations: IntegrationLookup,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const declaredValues = new Set(Object.keys(ir.values ?? {}));

  const checkOutputPath = (stepId: string, path: readonly string[], location: string): void => {
    const schema = declaredOutputSchema(ir.states[stepId], integrations);
    if (schema === undefined) {
      return;
    }
    const undeclared = findUndeclaredProperty(schema, path);
    if (undeclared === undefined) {
      return;
    }
    issues.push({
      path: location,
      message:
        `expression references "steps.${stepId}.outputs.${path.join(".")}", ` +
        `but "${undeclared}" is not declared in the output schema of "${stepId}"`,
    });
  };

  const checkExpr = (expr: ExprNode | undefined, location: string): void => {
    if (expr === undefined) {
      return;
    }
    for (const refPath of collectExprPaths(expr)) {
      if (refPath.namespace === "steps" && !stateIds.has(refPath.stepId)) {
        issues.push({
          path: location,
          message: `expression references unknown step "${refPath.stepId}"`,
        });
      }
      if (refPath.namespace === "steps" && refPath.field === "outputs") {
        checkOutputPath(refPath.stepId, refPath.path, location);
      }
      if (refPath.namespace === "values" && !declaredValues.has(refPath.name)) {
        issues.push({
          path: location,
          message: `expression references undeclared value "${refPath.name}"`,
        });
      }
    }
  };

  checkExpr(ir.key, "key");
  for (const [name, valueExpr] of Object.entries(ir.values ?? {})) {
    checkExpr(valueExpr, `values.${name}`);
  }
  ir.on.forEach((trigger, index) => {
    for (const [name, inputExpr] of Object.entries(trigger.inputs ?? {})) {
      checkExpr(inputExpr, `on.${index}.inputs.${name}`);
    }
  });

  for (const [stateId, step] of Object.entries(ir.states)) {
    validateStepExpressionReferences(`states.${stateId}`, step, checkExpr);
  }

  return issues;
}
