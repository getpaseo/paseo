import { z } from "zod";
import { parseDurationMs, type DurationInput } from "./internal/duration.js";
import {
  collectExprPaths,
  containsTemplateInterpolation,
  evaluateExpression,
  evaluateStringExpression,
  evaluateWorkflowKey,
  isJsonObject,
  isJsonValue,
  WorkflowKeyError,
  type BinaryOperator,
  type ExprNode,
  type ExprPath,
  type ExpressionContext,
  type GateEvalState,
  type JsonObject,
  type JsonPrimitive,
  type JsonSchema,
  type JsonValue,
  type StepAttemptStatus,
  type StepEvalState,
} from "./internal/expression.js";
import {
  compileJsonSchema,
  toJsonSchema,
  validateSchemaPropertyPath,
} from "./internal/json-schema.js";
import { validateStateGraph } from "./internal/machine.js";
import {
  toIntegrationLookup,
  validateOutcomeRoutes,
  type IntegrationLookup,
} from "./internal/outcomes.js";
import { hasTriggerConditions, routesOf } from "./internal/routes.js";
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
  StepAttemptStatus,
  StepEvalState,
};
export {
  evaluateExpression,
  evaluateStringExpression,
  evaluateWorkflowKey,
  parseDurationMs,
  WorkflowKeyError,
};

export type FinishStatus = "success" | "failed" | "skipped";
export type ActiveConflictPolicy = "keep" | "queue" | "replace";
export type SuccessConflictPolicy = "keep" | "replace";

export interface ConflictPolicyIR {
  readonly active: ActiveConflictPolicy;
  readonly success: SuccessConflictPolicy;
}

export interface WorkflowConflictPolicyOverrideIR {
  readonly active?: ActiveConflictPolicy;
  readonly success?: SuccessConflictPolicy;
}

/** Callers (`kind: workflow`) may override `success` only, never `active`. */
export interface WorkflowCallConflictOverrideIR {
  readonly success?: SuccessConflictPolicy;
}

export const DEFAULT_CONFLICT_POLICY: ConflictPolicyIR = {
  active: "keep",
  success: "replace",
};

export const RESERVED_STEP_IDS: ReadonlySet<string> = new Set(["success", "failed", "skipped"]);

export type FinishTargetIR =
  | {
      readonly finish: "success";
      readonly outcome?: string;
      readonly reason?: string;
      readonly outputs?: Readonly<Record<string, ExprNode>>;
    }
  | {
      readonly finish: "skipped";
      readonly outcome?: string;
      readonly reason?: string;
      readonly outputs?: Readonly<Record<string, ExprNode>>;
    }
  | {
      readonly finish: "failed";
      readonly reason?: string;
    };

export type TransitionTargetIR = { readonly next: string } | FinishTargetIR;

/** Resolved literal outcome for a `finish` target (`undefined` for `failed`). */
export function finishOutcomeOf(target: FinishTargetIR): string | undefined {
  if (target.finish === "failed") {
    return undefined;
  }
  return target.outcome ?? target.finish;
}

/** Effective conflict policy combining workflow defaults, optional trigger override, and optional caller override. */
export function resolveConflictPolicy(
  workflow: Pick<WorkflowIR, "onConflict">,
  triggerOverride?: WorkflowConflictPolicyOverrideIR,
  callerOverride?: WorkflowCallConflictOverrideIR,
): ConflictPolicyIR {
  const base = workflow.onConflict ?? DEFAULT_CONFLICT_POLICY;
  const active = triggerOverride?.active ?? base.active;
  const success = callerOverride?.success ?? triggerOverride?.success ?? base.success;
  return { active, success };
}

export class WorkflowInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInputError";
  }
}

export interface ResolveWorkflowInputsOptions {
  readonly trigger?: TriggerIR;
  readonly event?: {
    readonly payload: JsonObject;
    readonly prompt?: string;
  };
}

/**
 * Resolves a workflow's inputs at start time across event triggers, `manual.run`, and
 * `workflow.call`:
 * 1. Evaluates `trigger.inputs` mappings (when the matched trigger declares them).
 * 2. Merges explicitly provided inputs over trigger-mapped values.
 * 3. Applies declared `default` values and enforces `required: true`, primitive `type`, and
 *    `choices` uniformly for every entry point.
 */
function applyTriggerInputMappings(
  workflow: Pick<WorkflowIR, "values">,
  provided: Readonly<Record<string, JsonValue>> | undefined,
  options: ResolveWorkflowInputsOptions,
): Record<string, JsonValue> {
  const resolved: Record<string, JsonValue> = {};
  if (options.trigger?.inputs !== undefined) {
    const mappingCtx: ExpressionContext = {
      event: options.event?.payload ?? null,
      prompt: options.event?.prompt ?? "",
      inputs: provided ?? {},
      run: { key: null },
      steps: {},
      gate: { choice: null, note: null, actor: null },
      values: workflow.values ?? {},
      executionId: null,
    };
    for (const [name, exprNode] of Object.entries(options.trigger.inputs)) {
      const value = evaluateExpression(exprNode, mappingCtx);
      if (value !== null) {
        resolved[name] = value;
      }
    }
  }
  if (provided !== undefined) {
    for (const [name, value] of Object.entries(provided)) {
      if (value !== undefined) {
        resolved[name] = value;
      }
    }
  }
  return resolved;
}

function applyInputSpec(
  workflowId: string,
  name: string,
  spec: InputSpecIR,
  resolved: Record<string, JsonValue>,
): void {
  const current = resolved[name];
  if (current === undefined || current === null) {
    if (spec.default !== undefined) {
      resolved[name] = spec.default;
    } else if (spec.required === true) {
      throw new WorkflowInputError(`workflow "${workflowId}": missing required input "${name}"`);
    }
  }
  const value = resolved[name];
  if (value === undefined || value === null) {
    return;
  }
  const typeOk =
    spec.type === "number"
      ? typeof value === "number" && Number.isFinite(value)
      : typeof value === spec.type;
  if (!typeOk) {
    throw new WorkflowInputError(
      `workflow "${workflowId}": input "${name}" must be of type "${spec.type}"`,
    );
  }
  if (spec.choices !== undefined && !spec.choices.includes(value as JsonPrimitive)) {
    throw new WorkflowInputError(
      `workflow "${workflowId}": input "${name}" must be one of: ${spec.choices.map(String).join(", ")}`,
    );
  }
}

export function resolveWorkflowInputs(
  workflow: Pick<WorkflowIR, "id" | "inputs" | "values">,
  provided?: Readonly<Record<string, JsonValue>>,
  options: ResolveWorkflowInputsOptions = {},
): Record<string, JsonValue> {
  const resolved = applyTriggerInputMappings(workflow, provided, options);
  if (workflow.inputs !== undefined) {
    for (const [name, spec] of Object.entries(workflow.inputs)) {
      applyInputSpec(workflow.id, name, spec, resolved);
    }
  }
  return resolved;
}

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
  readonly inputs?: Readonly<Record<string, ExprNode>>;
  readonly onConflict?: WorkflowConflictPolicyOverrideIR;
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

export interface StepBaseIR {
  readonly id: string;
  readonly maxLoops?: number;
  /** Routes by reported outcome. `*` catches the outcomes with no route of their own. */
  readonly on: Readonly<Record<string, TransitionTargetIR>>;
  /** Engine results. Each has only its own route: `on` and `*` never apply to them. */
  readonly onMaxLoopsExceeded?: TransitionTargetIR;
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

export interface WorkflowStepIR extends TimedStepBaseIR {
  readonly kind: "workflow";
  readonly workflow: string;
  readonly inputs?: Readonly<Record<string, ExprNode>>;
  readonly onConflict?: WorkflowCallConflictOverrideIR;
  readonly onError?: TransitionTargetIR;
}

export interface BranchCaseIR {
  readonly if: ExprNode;
  readonly target: TransitionTargetIR;
}

export interface BranchStepIR {
  readonly id: string;
  readonly kind: "branch";
  readonly maxLoops?: number;
  readonly cases: readonly BranchCaseIR[];
  readonly else: TransitionTargetIR;
  readonly onMaxLoopsExceeded?: TransitionTargetIR;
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

export type StepIR =
  | AgentStepIR
  | IntegrationStepIR
  | WorkflowStepIR
  | BranchStepIR
  | GateStepIR
  | SleepStepIR;

export interface WorkflowIR {
  readonly version: 1;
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

const LiteralOutcomeSchema = z
  .string()
  .min(1)
  .refine((value) => !containsTemplateInterpolation(value), {
    message: "finish outcome must be a literal string, not an expression",
  })
  .refine((value) => value !== "*", {
    message: '"*" is reserved for catch-all routes and cannot be a finish outcome',
  });

const FinishTargetSchema: z.ZodType<FinishTargetIR> = z.discriminatedUnion("finish", [
  z
    .object({
      finish: z.literal("success"),
      outcome: LiteralOutcomeSchema.optional(),
      reason: z.string().min(1).optional(),
      outputs: z.record(z.string().min(1), ExprNodeSchema).optional(),
    })
    .strict(),
  z
    .object({
      finish: z.literal("skipped"),
      outcome: LiteralOutcomeSchema.optional(),
      reason: z.string().min(1).optional(),
      outputs: z.record(z.string().min(1), ExprNodeSchema).optional(),
    })
    .strict(),
  z
    .object({
      finish: z.literal("failed"),
      reason: z.string().min(1).optional(),
    })
    .strict(),
]);

const TransitionTargetSchema: z.ZodType<TransitionTargetIR> = z.union([
  z.object({ next: z.string().min(1) }).strict(),
  FinishTargetSchema,
]);

const ActiveConflictSchema = z.enum(["keep", "queue", "replace"]);
const SuccessConflictSchema = z.enum(["keep", "replace"]);

const ConflictPolicySchema: z.ZodType<ConflictPolicyIR> = z
  .object({
    active: ActiveConflictSchema,
    success: SuccessConflictSchema,
  })
  .strict();

const WorkflowConflictPolicyOverrideSchema: z.ZodType<WorkflowConflictPolicyOverrideIR> = z
  .object({
    active: ActiveConflictSchema.optional(),
    success: SuccessConflictSchema.optional(),
  })
  .strict();

const WorkflowCallConflictOverrideSchema: z.ZodType<WorkflowCallConflictOverrideIR> = z
  .object({
    success: SuccessConflictSchema.optional(),
  })
  .strict();

const TriggerRecurrenceSchema = z
  .object({
    start: z.string().min(1),
    rule: z.string().min(1),
    timezone: z.string().min(1).optional(),
  })
  .strict();

const TriggerIRSchema: z.ZodType<TriggerIR> = z
  .object({
    event: z.string().min(1),
    connection: z.string().min(1).optional(),
    filters: JsonObjectSchema.optional(),
    recurrence: TriggerRecurrenceSchema.optional(),
    inputs: z.record(z.string().min(1), ExprNodeSchema).optional(),
    onConflict: WorkflowConflictPolicyOverrideSchema.optional(),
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
    inputs: z.record(z.string().min(1), ExprNodeSchema).optional(),
    onConflict: WorkflowCallConflictOverrideSchema.optional(),
    onError: TransitionTargetSchema.optional(),
  })
  .strict();

const BranchCaseSchema: z.ZodType<BranchCaseIR> = z
  .object({
    if: ExprNodeSchema,
    target: TransitionTargetSchema,
  })
  .strict();

const BranchStepSchema = z
  .object({
    id: z.string().min(1),
    kind: z.literal("branch"),
    maxLoops: z.number().int().positive().optional(),
    cases: z.array(BranchCaseSchema).min(1),
    else: TransitionTargetSchema,
    onMaxLoopsExceeded: TransitionTargetSchema.optional(),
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

const StepIRSchema: z.ZodType<StepIR> = z.discriminatedUnion("kind", [
  AgentStepSchema,
  IntegrationStepSchema,
  WorkflowStepSchema,
  BranchStepSchema,
  GateStepSchema,
  SleepStepSchema,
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
    onConflict: ConflictPolicySchema.optional(),
    maxRuntimeMs: z.number().int().positive().optional(),
    states: z.record(z.string().min(1), StepIRSchema),
  })
  .strict();

function validateConflictPair(
  policy: ConflictPolicyIR,
  path: string,
  issues: WorkflowValidationIssue[],
): void {
  if (policy.active === "queue" && policy.success === "keep") {
    issues.push({
      path,
      message: 'on_conflict cannot combine active: "queue" with success: "keep"',
    });
  }
}

function validateGateStepChoices(
  key: string,
  step: GateStepIR,
  issues: WorkflowValidationIssue[],
): void {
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

function validateStepDefinition(
  key: string,
  step: StepIR,
  integrations: IntegrationLookup,
  issues: WorkflowValidationIssue[],
): void {
  if (RESERVED_STEP_IDS.has(key)) {
    issues.push({
      path: `states.${key}`,
      message: `step name "${key}" is reserved for finish targets`,
    });
  }
  if (step.id !== key) {
    issues.push({
      path: `states.${key}.id`,
      message: `step id "${step.id}" must match state key "${key}"`,
    });
  }

  if (step.kind === "gate") {
    validateGateStepChoices(key, step, issues);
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
  /** When given, integration steps are checked against their declared outcomes and output schemas. */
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
  if (ir.onConflict !== undefined) {
    validateConflictPair(ir.onConflict, "onConflict", issues);
  }
  validateTriggers(ir, stateIds, issues);

  const integrations = toIntegrationLookup(options.integrations);
  for (const [key, step] of Object.entries(ir.states)) {
    validateStepDefinition(key, step, integrations, issues);
  }

  issues.push(...validateStateGraph(ir.states));
  issues.push(...validateExpressionReferences(ir, stateIds, integrations));

  if (issues.length > 0) {
    throw new WorkflowValidationError(issues);
  }

  return ir;
}

function validateTriggers(
  ir: WorkflowIR,
  stateIds: ReadonlySet<string>,
  issues: WorkflowValidationIssue[],
): void {
  const unconditionedEvents = new Set<string>();
  for (let i = 0; i < ir.on.length; i += 1) {
    const trigger = ir.on[i]!;
    if (!stateIds.has(trigger.next)) {
      issues.push({
        path: `on.${i}.next`,
        message: `step "${trigger.next}" does not exist in states`,
      });
    }
    if (trigger.onConflict !== undefined) {
      validateConflictPair(
        resolveConflictPolicy(ir, trigger.onConflict),
        `on.${i}.onConflict`,
        issues,
      );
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

function validateAgentExprRefs(
  prefix: string,
  step: AgentStepIR,
  checkExpr: (expr: ExprNode | undefined, location: string) => void,
): void {
  checkExpr(step.title, `${prefix}.title`);
  checkExpr(step.prompt, `${prefix}.prompt`);
  const wt = step.target?.worktree;
  if (wt !== undefined) {
    if (wt.mode === "branch-off") {
      checkExpr(wt.newBranch, `${prefix}.target.worktree.newBranch`);
    } else if (wt.mode === "checkout-branch") {
      checkExpr(wt.branch, `${prefix}.target.worktree.branch`);
    } else {
      checkExpr(wt.prNumber, `${prefix}.target.worktree.prNumber`);
    }
  }
  for (const [envKey, envExpr] of Object.entries(step.env ?? {})) {
    checkExpr(envExpr, `${prefix}.env.${envKey}`);
  }
}

function validateStepExpressionReferences(
  prefix: string,
  step: StepIR,
  checkExpr: (expr: ExprNode | undefined, location: string) => void,
): void {
  for (const { path, target } of routesOf(step)) {
    if ("finish" in target && target.finish !== "failed" && target.outputs !== undefined) {
      for (const [outKey, outExpr] of Object.entries(target.outputs)) {
        checkExpr(outExpr, `${prefix}.${path}.outputs.${outKey}`);
      }
    }
  }
  switch (step.kind) {
    case "agent":
      validateAgentExprRefs(prefix, step, checkExpr);
      break;
    case "integration":
      for (const [inputKey, inputExpr] of Object.entries(step.input)) {
        checkExpr(inputExpr, `${prefix}.input.${inputKey}`);
      }
      break;
    case "workflow":
      for (const [inputKey, inputExpr] of Object.entries(step.inputs ?? {})) {
        checkExpr(inputExpr, `${prefix}.inputs.${inputKey}`);
      }
      break;
    case "branch":
      step.cases.forEach((branchCase, index) => {
        checkExpr(branchCase.if, `${prefix}.cases.${index}.if`);
      });
      break;
    case "gate":
      checkExpr(step.title, `${prefix}.title`);
      checkExpr(step.summary, `${prefix}.summary`);
      break;
    case "sleep":
      checkExpr(step.until, `${prefix}.until`);
      break;
  }
}

function collectStepOutputSchemas(
  ir: WorkflowIR,
  integrations: IntegrationLookup,
): Map<string, JsonSchema> {
  const schemas = new Map<string, JsonSchema>();
  for (const [stateId, step] of Object.entries(ir.states)) {
    if (step.kind === "agent" && step.outputSchema !== undefined) {
      schemas.set(stateId, step.outputSchema);
    } else if (step.kind === "integration") {
      const spec = integrations(step.integration)?.steps?.[step.step];
      if (spec?.outputSchema !== undefined) {
        schemas.set(stateId, toJsonSchema(spec.outputSchema));
      }
    }
  }
  return schemas;
}

function validateExpressionReferences(
  ir: WorkflowIR,
  stateIds: ReadonlySet<string>,
  integrations: IntegrationLookup,
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const declaredValues = new Set(Object.keys(ir.values ?? {}));
  const stepOutputSchemas = collectStepOutputSchemas(ir, integrations);

  const validateStepPath = (
    refPath: Extract<ExprPath, { readonly namespace: "steps" }>,
    location: string,
  ): void => {
    if (!stateIds.has(refPath.stepId)) {
      issues.push({
        path: location,
        message: `expression references unknown step "${refPath.stepId}"`,
      });
      return;
    }
    if (refPath.field !== "outputs") {
      return;
    }
    const schema = stepOutputSchemas.get(refPath.stepId);
    if (schema === undefined) {
      return;
    }
    const check = validateSchemaPropertyPath(schema, refPath.path);
    if (!check.ok) {
      issues.push({
        path: location,
        message: `step "${refPath.stepId}" outputs: ${check.message}`,
      });
    }
  };

  const checkExpr = (
    expr: ExprNode | undefined,
    location: string,
    options?: { readonly disallowStepsAndRunKey?: boolean },
  ): void => {
    if (expr === undefined) {
      return;
    }
    for (const refPath of collectExprPaths(expr)) {
      if (options?.disallowStepsAndRunKey === true) {
        if (refPath.namespace === "steps") {
          issues.push({
            path: location,
            message: `expression cannot reference step "${refPath.stepId}" before the run starts`,
          });
          continue;
        }
        if (refPath.namespace === "run") {
          issues.push({
            path: location,
            message: "expression cannot reference run.key before the key is evaluated",
          });
          continue;
        }
      }
      if (refPath.namespace === "steps") {
        validateStepPath(refPath, location);
      }
      if (refPath.namespace === "values" && !declaredValues.has(refPath.name)) {
        issues.push({
          path: location,
          message: `expression references undeclared value "${refPath.name}"`,
        });
      }
    }
  };

  checkExpr(ir.key, "key", { disallowStepsAndRunKey: true });
  ir.on.forEach((trigger, index) => {
    if (trigger.inputs !== undefined) {
      for (const [inputName, inputExpr] of Object.entries(trigger.inputs)) {
        checkExpr(inputExpr, `on.${index}.inputs.${inputName}`, { disallowStepsAndRunKey: true });
      }
    }
  });
  for (const [name, valueExpr] of Object.entries(ir.values ?? {})) {
    checkExpr(valueExpr, `values.${name}`);
  }

  for (const [stateId, step] of Object.entries(ir.states)) {
    validateStepExpressionReferences(`states.${stateId}`, step, checkExpr);
  }

  return issues;
}
