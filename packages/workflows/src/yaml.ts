import { load as parseYaml } from "js-yaml";
import { assembleWorkflowIR, canonicalizeStep } from "./dsl.js";
import {
  readCallConflictPolicy,
  readConflictPolicy,
  type ConflictPolicyIR,
  type RefuseConflictPolicy,
} from "./internal/conflict-policy.js";
import { parseDurationMs } from "./internal/duration.js";
import {
  isJsonObject,
  isJsonValue,
  parseExpression,
  parseTemplateExpression,
  type ExprNode,
  type JsonObject,
  type JsonPrimitive,
  type JsonSchema,
  type JsonValue,
} from "./internal/expression.js";
import { normalizeJsonSchema } from "./internal/json-schema.js";
import { untimedStepRefusal } from "./internal/routes.js";
import { PACE_FORMAT_REFUSAL, parsePace, UNLIMITED_STEP_REFUSAL } from "./internal/step-limits.js";
import { normalizeStepRetry, UNRETRYABLE_STEP_REFUSAL } from "./internal/step-retry.js";
import { readTransitionTarget } from "./internal/transition-target.js";
import {
  validateWorkflowIR,
  type AgentSpecIR,
  type AgentStepIR,
  type AgentTargetIR,
  type AllowOutputIR,
  type AuthGrantIR,
  type BranchCaseIR,
  type BranchStepIR,
  type GateChoiceIR,
  type GateStepIR,
  type InputSpecIR,
  type IntegrationStepIR,
  type OutcomeIR,
  type SleepStepIR,
  type StepIR,
  type StepLimitsIR,
  type StepPaceIR,
  type StepRetryIR,
  type TransitionTargetIR,
  type TriggerIR,
  type WorkflowIR,
  type WorkflowStepIR,
  type WorktreeTargetIR,
} from "./ir.js";

export class WorkflowYamlError extends Error {
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`${path}: ${message}`, options);
    this.name = "WorkflowYamlError";
  }
}

const KNOWN_AGENT_STEP_KEYS = new Set([
  "kind",
  "max_loops",
  "maxLoops",
  "concurrency",
  "pace",
  "retry",
  "target",
  "agent",
  "continuation",
  "title",
  "prompt",
  "max_runtime",
  "maxRuntime",
  "idle_timeout",
  "idleTimeout",
  "startup_timeout",
  "startupTimeout",
  "auto_archive",
  "autoArchive",
  "background",
  "env",
  "auth",
  "tools",
  "outcomes",
  "output",
  "outputs",
  "allow_outputs",
  "allowOutputs",
  "on",
  "on_max_loops_exceeded",
  "onMaxLoopsExceeded",
  "on_error",
  "onError",
]);

const REMOVED_STEP_KEYS = ["when", "if", "on_skipped", "onSkipped"];

const REMOVED_WORKFLOW_KEYS = {
  subject: 'use top-level "key" and "on_conflict"',
  publish: 'give the finish "outputs" and call the workflow from a "kind: workflow" step',
};

const BRANCH_STEP_KEYS = new Set([
  "kind",
  "cases",
  "else",
  "max_loops",
  "maxLoops",
  "on_max_loops_exceeded",
  "onMaxLoopsExceeded",
]);

const WORKFLOW_STEP_KEYS = new Set([
  "kind",
  "workflow",
  "inputs",
  "on_conflict",
  "onConflict",
  "timeout",
  "max_loops",
  "maxLoops",
  "on",
  "on_error",
  "onError",
  "on_timeout",
  "onTimeout",
  "on_max_loops_exceeded",
  "onMaxLoopsExceeded",
]);

/** Keys a workflow step is likely to be given by mistake, or from before 0.7.0. */
const WORKFLOW_STEP_KEY_HINTS = new Map([
  ["input", 'a workflow step passes its inputs under "inputs"; use "inputs"'],
  ["output_key", '"output_key" was removed; the called workflow\'s "key" finds its run'],
  ["correlation_key", '"correlation_key" was removed; the called workflow\'s "key" finds its run'],
  ["dispatch_if_missing", '"dispatch_if_missing" was removed; a call always starts a missing run'],
]);

const KNOWN_RETRY_KEYS = new Set(["max", "backoff", "strategy", "max_backoff", "maxBackoff"]);

/**
 * Compile a YAML workflow document into pure validated JSON `WorkflowIR`.
 * Supports multi-state workflows (`on` list with `next` + `states`/`steps`) and
 * 1-state shorthand (`name` + `on` list + `run`).
 */
export function compileWorkflowYaml(source: string): WorkflowIR {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (error) {
    throw new WorkflowYamlError("$", "failed to parse YAML", { cause: error });
  }
  return compileWorkflowObject(raw);
}

/** Compile an already-parsed plain YAML object into pure validated JSON `WorkflowIR`. */
export function compileWorkflowObject(raw: unknown): WorkflowIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError("$", "workflow document must be a YAML mapping");
  }

  const id = readOptionalString(raw, "id", "$") ?? readOptionalString(raw, "name", "$");
  if (id === undefined || id.trim().length === 0) {
    throw new WorkflowYamlError("$", 'workflow requires a non-empty "id" or "name"');
  }

  refuseRemovedWorkflowKeys(raw);

  const enabled = readOptionalBoolean(raw, "enabled", "$") ?? true;
  const intake = parseOptionalJsonObject(raw["intake"], "intake");
  const inputs = parseOptionalInputs(raw["inputs"], "inputs");
  const values = parseOptionalExprRecord(raw["values"], "values");
  const maxRuntimeRaw = raw["max_runtime"] ?? raw["maxRuntime"];
  const maxRuntimeMs =
    maxRuntimeRaw === undefined ? undefined : parseYamlDuration(maxRuntimeRaw, "max_runtime");

  const hasRun = raw["run"] !== undefined;
  const hasStates = raw["states"] !== undefined || raw["steps"] !== undefined;
  if (hasRun && hasStates) {
    throw new WorkflowYamlError("$", 'workflow cannot declare both "run" and "states"/"steps"');
  }

  const on = parseOnList(raw["on"], "on", hasRun ? "run" : undefined);

  let states: Record<string, StepIR>;

  if (hasRun) {
    if (!isPlainObject(raw["run"])) {
      throw new WorkflowYamlError("run", '"run" must be a mapping');
    }
    refuseRemovedStepKeys(raw["run"], "run");
    states = {
      run: parseAgentStep("run", raw["run"], "run", true),
    };
  } else {
    const rawStates = raw["states"] ?? raw["steps"];
    if (!isPlainObject(rawStates)) {
      throw new WorkflowYamlError("$", 'workflow must declare "states" (or 1-state "run")');
    }
    states = {};
    for (const [stateId, stateBody] of Object.entries(rawStates)) {
      states[stateId] = parseStep(stateId, stateBody, `states.${stateId}`);
    }
  }

  const keyRaw = readOptionalString(raw, "key", "$");
  const key = keyRaw === undefined ? undefined : parseTemplateExpression(keyRaw);
  const onConflict = parseOptionalConflictPolicy(readRawConflictPolicy(raw), "on_conflict");

  const ir = assembleWorkflowIR({
    id,
    enabled,
    on,
    intake,
    inputs,
    values,
    key,
    onConflict,
    maxRuntimeMs,
    states,
  });

  return validateWorkflowIR(ir);
}

function refuseRemovedWorkflowKeys(raw: Record<string, unknown>): void {
  for (const [removed, instead] of Object.entries(REMOVED_WORKFLOW_KEYS)) {
    if (raw[removed] !== undefined) {
      throw new WorkflowYamlError(removed, `"${removed}" was removed; ${instead}`);
    }
  }
}

function parseOnList(value: unknown, path: string, shorthandNext?: string): readonly TriggerIR[] {
  if (!Array.isArray(value)) {
    throw new WorkflowYamlError(path, '"on" must be a list of triggers, each with an "event"');
  }
  return value.map((rawTrigger, index) => {
    const itemPath = `${path}.${index}`;
    if (!isPlainObject(rawTrigger)) {
      throw new WorkflowYamlError(itemPath, "trigger must be a mapping");
    }
    const event = readRequiredString(rawTrigger, "event", itemPath);
    if (shorthandNext !== undefined && rawTrigger["next"] !== undefined) {
      throw new WorkflowYamlError(
        `${itemPath}.next`,
        'single-state "run" triggers do not take "next"',
      );
    }
    const next = shorthandNext ?? readRequiredString(rawTrigger, "next", itemPath);
    const trigger: {
      event: string;
      connection?: string;
      filters?: JsonObject;
      recurrence?: TriggerIR["recurrence"];
      inputs?: TriggerIR["inputs"];
      onConflict?: ConflictPolicyIR;
      next: string;
    } = { event, next };
    const inputs = parseOptionalExprRecord(rawTrigger["inputs"], `${itemPath}.inputs`);
    if (inputs !== undefined) {
      trigger.inputs = inputs;
    }
    const onConflict = parseOptionalConflictPolicy(
      readRawConflictPolicy(rawTrigger),
      `${itemPath}.on_conflict`,
    );
    if (onConflict !== undefined) {
      trigger.onConflict = onConflict;
    }
    const connection = readOptionalString(rawTrigger, "connection", itemPath);
    if (connection !== undefined) {
      trigger.connection = connection;
    }
    const filters = parseOptionalJsonObject(rawTrigger["filters"], `${itemPath}.filters`);
    if (filters !== undefined) {
      trigger.filters = filters;
    }
    if (rawTrigger["recurrence"] !== undefined) {
      const rec = rawTrigger["recurrence"];
      if (!isPlainObject(rec)) {
        throw new WorkflowYamlError(`${itemPath}.recurrence`, "recurrence must be a mapping");
      }
      const start = readRequiredString(rec, "start", `${itemPath}.recurrence`);
      const rule = readRequiredString(rec, "rule", `${itemPath}.recurrence`);
      const timezone = readOptionalString(rec, "timezone", `${itemPath}.recurrence`);
      trigger.recurrence = timezone === undefined ? { start, rule } : { start, rule, timezone };
    }
    return trigger;
  });
}

function parseStep(stateId: string, raw: unknown, path: string): StepIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "step definition must be a mapping");
  }
  const kind = readRequiredString(raw, "kind", path);
  refuseRemovedStepKeys(raw, path);

  if (kind === "branch") {
    return parseBranchStep(stateId, raw, path);
  }
  if (kind === "agent") {
    return parseAgentStep(stateId, raw, path, false);
  }
  if (kind === "workflow") {
    return parseWorkflowStep(stateId, raw, path);
  }
  // Before the dotted form, which would read "wait.workflow" as an integration step.
  if (kind === "wait.workflow" || kind === "wait_workflow") {
    const message = `"${kind}" was removed; call the other workflow with "kind: workflow"`;
    throw new WorkflowYamlError(`${path}.kind`, message);
  }
  if (kind === "gate") {
    return parseGateStep(stateId, raw, path);
  }
  if (kind === "sleep") {
    return parseSleepStep(stateId, raw, path);
  }
  if (kind === "integration") {
    const integration = readRequiredString(raw, "integration", path);
    const stepName = readRequiredString(raw, "step", path);
    return parseIntegrationStep(stateId, integration, stepName, raw, path);
  }
  const dotIndex = kind.indexOf(".");
  if (dotIndex > 0 && dotIndex < kind.length - 1) {
    const integration = kind.slice(0, dotIndex);
    const stepName = kind.slice(dotIndex + 1);
    return parseIntegrationStep(stateId, integration, stepName, raw, path);
  }
  throw new WorkflowYamlError(`${path}.kind`, `unsupported step kind "${kind}"`);
}

function refuseRemovedStepKeys(raw: Record<string, unknown>, path: string): void {
  const key = REMOVED_STEP_KEYS.find((item) => raw[item] !== undefined);
  if (key !== undefined) {
    throw new WorkflowYamlError(
      `${path}.${key}`,
      `"${key}" was removed; decide where to go in a "kind: branch" step before this one`,
    );
  }
}

function parseBranchStep(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
): BranchStepIR {
  const extra = Object.keys(raw).find((key) => !BRANCH_STEP_KEYS.has(key));
  if (extra !== undefined) {
    throw new WorkflowYamlError(
      `${path}.${extra}`,
      `a branch step only decides where to go; "${extra}" does not apply`,
    );
  }
  const cases = raw["cases"];
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new WorkflowYamlError(`${path}.cases`, "a branch step requires a non-empty cases list");
  }
  if (raw["else"] === undefined) {
    throw new WorkflowYamlError(`${path}.else`, 'a branch step requires "else"');
  }
  return canonicalizeStep({
    id: stateId,
    kind: "branch",
    maxLoops: parseOptionalPositiveInt(raw["max_loops"] ?? raw["maxLoops"], `${path}.max_loops`),
    cases: cases.map((entry, index) => parseBranchCase(entry, `${path}.cases.${index}`)),
    else: parseTransitionTarget(raw["else"], `${path}.else`),
    ...parseEngineRoutes(raw, path),
  }) as BranchStepIR;
}

/** A case is its condition plus a transition target. */
function parseBranchCase(raw: unknown, path: string): BranchCaseIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "a case must be a mapping");
  }
  const { if: condition, ...target } = raw;
  if (typeof condition !== "string") {
    throw new WorkflowYamlError(`${path}.if`, 'a case requires "if", a string expression');
  }
  return { if: parseExpression(condition), target: parseTransitionTarget(target, path) };
}

function parseOptionalYamlDuration(raw: unknown, path: string): number | undefined {
  return raw === undefined ? undefined : parseYamlDuration(raw, path);
}

function parseAgentTransitions(
  rawOn: unknown,
  path: string,
  isShorthand: boolean,
): Readonly<Record<string, TransitionTargetIR>> {
  if (rawOn !== undefined) {
    return parseTransitions(rawOn, `${path}.on`);
  }
  if (isShorthand) {
    return { ok: { finish: "success" } };
  }
  return {};
}

function parseAgentStep(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
  isShorthand: boolean,
): AgentStepIR {
  refuseTimeoutRoute("agent", raw, path);
  const titleRaw = readOptionalString(raw, "title", path);
  const autoArchiveKey = raw["auto_archive"] !== undefined ? "auto_archive" : "autoArchive";
  const allowOutputsRaw = raw["allow_outputs"] ?? raw["allowOutputs"] ?? raw["outputs"];
  const outcomes = parseOptionalOutcomes(raw["outcomes"], `${path}.outcomes`);

  const step: AgentStepIR = {
    id: stateId,
    kind: "agent",
    maxLoops: parseOptionalPositiveInt(raw["max_loops"] ?? raw["maxLoops"], `${path}.max_loops`),
    ...parseStepLimits(raw, path),
    ...parseStepRetry(stateId, raw, path),
    target: parseOptionalAgentTarget(raw["target"], `${path}.target`),
    agent: parseOptionalAgentSpec(raw["agent"], `${path}.agent`),
    continuation: parseOptionalContinuation(raw["continuation"], `${path}.continuation`),
    title: titleRaw === undefined ? undefined : parseTemplateExpression(titleRaw),
    prompt: parsePromptField(raw["prompt"], `${path}.prompt`),
    maxRuntimeMs: parseOptionalYamlDuration(
      raw["max_runtime"] ?? raw["maxRuntime"],
      `${path}.max_runtime`,
    ),
    idleTimeoutMs: parseOptionalYamlDuration(
      raw["idle_timeout"] ?? raw["idleTimeout"],
      `${path}.idle_timeout`,
    ),
    startupTimeoutMs: parseOptionalYamlDuration(
      raw["startup_timeout"] ?? raw["startupTimeout"],
      `${path}.startup_timeout`,
    ),
    autoArchive: readOptionalBoolean(raw, autoArchiveKey, path),
    background: readOptionalBoolean(raw, "background", path),
    env: parseOptionalStringExprRecord(raw["env"], `${path}.env`),
    auth: parseStepAuth(raw, path, KNOWN_AGENT_STEP_KEYS),
    tools: parseOptionalTools(raw["tools"], `${path}.tools`),
    outcomes,
    outputSchema: parseOptionalOutputSchema(raw["output"], `${path}.output`),
    allowOutputs: parseOptionalAllowOutputs(allowOutputsRaw, `${path}.outputs`),
    on: parseAgentTransitions(raw["on"], path, isShorthand && outcomes === undefined),
    ...parseEngineRoutes(raw, path),
  };

  return canonicalizeStep(step) as AgentStepIR;
}

function parseIntegrationStep(
  stateId: string,
  integration: string,
  stepName: string,
  raw: Record<string, unknown>,
  path: string,
): IntegrationStepIR {
  const maxLoops = parseOptionalPositiveInt(
    raw["max_loops"] ?? raw["maxLoops"],
    `${path}.max_loops`,
  );
  const inputRaw = raw["input"];
  const input = inputRaw === undefined ? {} : parseExprRecord(inputRaw, `${path}.input`);
  const auth = parseExplicitAuth(raw["auth"], `${path}.auth`);
  const timeoutRaw = raw["timeout"];
  const timeoutMs =
    timeoutRaw === undefined ? undefined : parseYamlDuration(timeoutRaw, `${path}.timeout`);
  const on = parseTransitions(raw["on"] ?? {}, `${path}.on`);

  const step: {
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
    id: stateId,
    kind: "integration",
    integration,
    step: stepName,
    input,
    on,
  };
  if (maxLoops !== undefined) step.maxLoops = maxLoops;
  if (auth !== undefined) step.auth = auth;
  if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
  return canonicalizeStep({
    ...step,
    ...parseStepLimits(raw, path),
    ...parseStepRetry(stateId, raw, path),
    ...parseTimedEngineRoutes(raw, path),
  }) as IntegrationStepIR;
}

function parseWorkflowStep(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
): WorkflowStepIR {
  refuseStepLimits(raw, path);
  refuseStepRetry(raw, path, ["retry"]);
  const unknown = Object.keys(raw).find((key) => !WORKFLOW_STEP_KEYS.has(key));
  if (unknown !== undefined) {
    const hint = WORKFLOW_STEP_KEY_HINTS.get(unknown);
    throw new WorkflowYamlError(
      `${path}.${unknown}`,
      hint ?? `"${unknown}" does not apply to a workflow step`,
    );
  }
  const inputs =
    raw["inputs"] === undefined ? {} : parseExprRecord(raw["inputs"], `${path}.inputs`);
  const onConflictRaw = readRawConflictPolicy(raw);
  const onConflict =
    onConflictRaw === undefined
      ? undefined
      : readCallConflictPolicy(onConflictRaw, conflictRefusal(`${path}.on_conflict`));

  return canonicalizeStep({
    id: stateId,
    kind: "workflow",
    maxLoops: parseOptionalPositiveInt(raw["max_loops"] ?? raw["maxLoops"], `${path}.max_loops`),
    workflow: readRequiredString(raw, "workflow", path),
    inputs,
    onConflict,
    timeoutMs: parseOptionalYamlDuration(raw["timeout"], `${path}.timeout`),
    on: parseTransitions(raw["on"] ?? {}, `${path}.on`),
    ...parseTimedEngineRoutes(raw, path),
    onError: parseOptionalRoute(raw["on_error"] ?? raw["onError"], `${path}.on_error`),
  }) as WorkflowStepIR;
}

function parseGateStep(stateId: string, raw: Record<string, unknown>, path: string): GateStepIR {
  refuseStepLimits(raw, path);
  refuseStepRetry(raw, path);
  const maxLoops = parseOptionalPositiveInt(
    raw["max_loops"] ?? raw["maxLoops"],
    `${path}.max_loops`,
  );
  const title = readRequiredString(raw, "title", path);
  const summary = readOptionalString(raw, "summary", path);
  const recommended = readOptionalString(raw, "recommended", path);
  if (!Array.isArray(raw["choices"]) || raw["choices"].length === 0) {
    throw new WorkflowYamlError(`${path}.choices`, "gate step requires a non-empty choices array");
  }
  const choices: GateChoiceIR[] = raw["choices"].map((entry, index) => {
    const choicePath = `${path}.choices[${index}]`;
    if (!isPlainObject(entry)) {
      throw new WorkflowYamlError(choicePath, "gate choice must be a mapping");
    }
    const choiceId = readRequiredString(entry, "id", choicePath);
    const label = readRequiredString(entry, "label", choicePath);
    const description = readOptionalString(entry, "description", choicePath);
    return description === undefined
      ? { id: choiceId, label }
      : { id: choiceId, label, description };
  });
  const timeoutRaw = raw["timeout"];
  const timeoutMs =
    timeoutRaw === undefined ? undefined : parseYamlDuration(timeoutRaw, `${path}.timeout`);

  const on = parseTransitions(raw["on"] ?? {}, `${path}.on`);

  const step: {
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
    id: stateId,
    kind: "gate",
    title: parseTemplateExpression(title),
    choices,
    on,
  };
  if (maxLoops !== undefined) step.maxLoops = maxLoops;
  if (summary !== undefined) step.summary = parseTemplateExpression(summary);
  if (recommended !== undefined) step.recommended = recommended;
  if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
  return canonicalizeStep({ ...step, ...parseTimedEngineRoutes(raw, path) }) as GateStepIR;
}

function parseSleepStep(stateId: string, raw: Record<string, unknown>, path: string): SleepStepIR {
  refuseTimeoutRoute("sleep", raw, path);
  refuseStepLimits(raw, path);
  refuseStepRetry(raw, path);
  const maxLoops = parseOptionalPositiveInt(
    raw["max_loops"] ?? raw["maxLoops"],
    `${path}.max_loops`,
  );
  const durationRaw = raw["duration"];
  const durationMs =
    durationRaw === undefined ? undefined : parseYamlDuration(durationRaw, `${path}.duration`);
  const untilRaw = readOptionalString(raw, "until", path);
  const on = parseTransitions(raw["on"] ?? {}, `${path}.on`);

  const step: {
    id: string;
    kind: "sleep";
    maxLoops?: number;
    durationMs?: number;
    until?: ExprNode;
    on: Readonly<Record<string, TransitionTargetIR>>;
  } = {
    id: stateId,
    kind: "sleep",
    on,
  };
  if (maxLoops !== undefined) step.maxLoops = maxLoops;
  if (durationMs !== undefined) step.durationMs = durationMs;
  if (untilRaw !== undefined) step.until = parseTemplateExpression(untilRaw);
  return canonicalizeStep({ ...step, ...parseEngineRoutes(raw, path) }) as SleepStepIR;
}

function refuseStepLimits(raw: Record<string, unknown>, path: string): void {
  const field = ["concurrency", "pace"].find((key) => raw[key] !== undefined);
  if (field !== undefined) {
    throw new WorkflowYamlError(`${path}.${field}`, UNLIMITED_STEP_REFUSAL);
  }
}

function parseStepLimits(raw: Record<string, unknown>, path: string): StepLimitsIR {
  return {
    concurrency: parseOptionalPositiveInt(raw["concurrency"], `${path}.concurrency`),
    pace: parseOptionalPace(raw["pace"], `${path}.pace`),
  };
}

function refuseStepRetry(
  raw: Record<string, unknown>,
  path: string,
  fields: readonly string[] = ["retry", "on_error", "onError"],
): void {
  const field = fields.find((key) => raw[key] !== undefined);
  if (field !== undefined) {
    throw new WorkflowYamlError(`${path}.${field}`, UNRETRYABLE_STEP_REFUSAL);
  }
}

function parseStepRetry(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
): { readonly retry?: StepRetryIR; readonly onError?: TransitionTargetIR } {
  const onError = parseOptionalRoute(raw["on_error"] ?? raw["onError"], `${path}.on_error`);
  const retryRaw = raw["retry"];
  if (retryRaw === undefined) {
    return { onError };
  }
  if (!isPlainObject(retryRaw)) {
    throw new WorkflowYamlError(`${path}.retry`, "retry must be a mapping");
  }
  const unknownKey = Object.keys(retryRaw).find((key) => !KNOWN_RETRY_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw new WorkflowYamlError(
      `${path}.retry.${unknownKey}`,
      `unknown retry property "${unknownKey}"`,
    );
  }
  const parsed = normalizeStepRetry({
    stepId: stateId,
    max: retryRaw["max"],
    backoff: retryRaw["backoff"],
    strategy: retryRaw["strategy"],
    maxBackoff: retryRaw["max_backoff"] ?? retryRaw["maxBackoff"],
    maxBackoffField: "max_backoff",
  });
  if (!parsed.ok) {
    throw new WorkflowYamlError(`${path}.retry.${parsed.field}`, parsed.message);
  }
  return { retry: parsed.retry, onError };
}

function parseOptionalPace(raw: unknown, path: string): StepPaceIR | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const pace = typeof raw === "string" ? parsePace(raw) : undefined;
  if (pace === undefined) {
    throw new WorkflowYamlError(path, PACE_FORMAT_REFUSAL);
  }
  return pace;
}

type EngineRoutes = Pick<GateStepIR, "onMaxLoopsExceeded" | "onTimeout">;

function refuseTimeoutRoute(
  kind: "agent" | "sleep",
  raw: Record<string, unknown>,
  path: string,
): void {
  const field = ["on_timeout", "onTimeout"].find((key) => raw[key] !== undefined);
  if (field !== undefined) {
    throw new WorkflowYamlError(`${path}.${field}`, untimedStepRefusal(kind, "on_timeout"));
  }
}

function parseEngineRoutes(raw: Record<string, unknown>, path: string): EngineRoutes {
  return {
    onMaxLoopsExceeded: parseOptionalRoute(
      raw["on_max_loops_exceeded"] ?? raw["onMaxLoopsExceeded"],
      `${path}.on_max_loops_exceeded`,
    ),
  };
}

/** For the step kinds that can also time out. */
function parseTimedEngineRoutes(raw: Record<string, unknown>, path: string): EngineRoutes {
  return {
    ...parseEngineRoutes(raw, path),
    onTimeout: parseOptionalRoute(raw["on_timeout"] ?? raw["onTimeout"], `${path}.on_timeout`),
  };
}

function parseOptionalRoute(raw: unknown, path: string): TransitionTargetIR | undefined {
  return raw === undefined ? undefined : parseTransitionTarget(raw, path);
}

function parseOptionalOutcomes(raw: unknown, path: string): readonly OutcomeIR[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string" && name.length > 0)) {
    throw new WorkflowYamlError(path, "outcomes must be a list of names");
  }
  return raw.length === 0 ? undefined : raw.map((id: string) => ({ id }));
}

function parsePromptField(value: unknown, path: string): ExprNode {
  if (typeof value === "string") {
    return parseTemplateExpression(value);
  }
  if (Array.isArray(value)) {
    const blocks: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const entry = value[i];
      if (isPlainObject(entry) && typeof entry["text"] === "string") {
        blocks.push(entry["text"]);
      } else {
        throw new WorkflowYamlError(
          `${path}[${i}]`,
          "prompt array blocks must be { text: string }",
        );
      }
    }
    return parseTemplateExpression(blocks.join("\n"));
  }
  throw new WorkflowYamlError(path, 'agent step requires a string "prompt"');
}

/**
 * Normalize explicit `auth: { <integration>: ... }` as well as legacy 1-state shorthand
 * provider blocks (`<integration>: { connection: "...", ... }`) without hardcoding any
 * provider identifiers.
 */
function parseStepAuth(
  raw: Record<string, unknown>,
  path: string,
  knownKeys: ReadonlySet<string>,
): Readonly<Record<string, AuthGrantIR>> | undefined {
  const combined: Record<string, AuthGrantIR> = {};
  const explicit = parseExplicitAuth(raw["auth"], `${path}.auth`);
  if (explicit !== undefined) {
    Object.assign(combined, explicit);
  }

  for (const [key, value] of Object.entries(raw)) {
    if (knownKeys.has(key)) {
      continue;
    }
    if (isPlainObject(value) && typeof value["connection"] === "string" && isJsonObject(value)) {
      combined[key] = structuredClone(value);
      continue;
    }
    throw new WorkflowYamlError(`${path}.${key}`, `unknown agent step property "${key}"`);
  }

  return Object.keys(combined).length === 0 ? undefined : combined;
}

function parseExplicitAuth(
  raw: unknown,
  path: string,
): Readonly<Record<string, AuthGrantIR>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, '"auth" must be a mapping of integration id to auth grant');
  }
  const out: Record<string, AuthGrantIR> = {};
  for (const [integrationId, grant] of Object.entries(raw)) {
    if (!isJsonObject(grant)) {
      throw new WorkflowYamlError(`${path}.${integrationId}`, "auth grant must be a JSON object");
    }
    out[integrationId] = structuredClone(grant);
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function parseOptionalAgentTarget(raw: unknown, path: string): AgentTargetIR | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "target must be a mapping");
  }
  const out: {
    daemon?: string;
    cwd?: string;
    environment?: string;
    worktree?: WorktreeTargetIR;
  } = {};
  const daemon = readOptionalString(raw, "daemon", path);
  const cwd = readOptionalString(raw, "cwd", path);
  const environment = readOptionalString(raw, "environment", path);
  if (daemon !== undefined) out.daemon = daemon;
  if (cwd !== undefined) out.cwd = cwd;
  if (environment !== undefined) out.environment = environment;
  if (raw["worktree"] !== undefined) {
    out.worktree = parseWorktreeTarget(raw["worktree"], `${path}.worktree`);
  }
  return out;
}

function parseWorktreeTarget(raw: unknown, path: string): WorktreeTargetIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "worktree must be a mapping");
  }
  const mode = readRequiredString(raw, "mode", path);
  if (mode === "branch-off") {
    const newBranch = readRequiredString(raw, "newBranch", path);
    const base = readOptionalString(raw, "base", path);
    return base === undefined
      ? { mode: "branch-off", newBranch: parseTemplateExpression(newBranch) }
      : { mode: "branch-off", newBranch: parseTemplateExpression(newBranch), base };
  }
  if (mode === "checkout-branch") {
    const branch = readRequiredString(raw, "branch", path);
    return { mode: "checkout-branch", branch: parseTemplateExpression(branch) };
  }
  if (mode === "checkout-pr") {
    const prRaw = raw["prNumber"];
    if (typeof prRaw === "number") {
      return { mode: "checkout-pr", prNumber: { kind: "literal", value: prRaw } };
    }
    if (typeof prRaw === "string") {
      return { mode: "checkout-pr", prNumber: parseTemplateExpression(prRaw) };
    }
    throw new WorkflowYamlError(`${path}.prNumber`, "prNumber must be a number or expression");
  }
  throw new WorkflowYamlError(`${path}.mode`, `unsupported worktree mode "${mode}"`);
}

function parseOptionalAgentSpec(raw: unknown, path: string): AgentSpecIR | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "agent must be a mapping");
  }
  const provider = readRequiredString(raw, "provider", path);
  const out: {
    provider: string;
    model?: string;
    mode?: string;
    thinkingOptionId?: string;
    options?: JsonObject;
  } = { provider };
  const model = readOptionalString(raw, "model", path);
  const mode = readOptionalString(raw, "mode", path);
  const thinkingOptionId = readOptionalString(raw, "thinkingOptionId", path);
  const options = parseOptionalJsonObject(raw["options"], `${path}.options`);
  if (model !== undefined) out.model = model;
  if (mode !== undefined) out.mode = mode;
  if (thinkingOptionId !== undefined) out.thinkingOptionId = thinkingOptionId;
  if (options !== undefined) out.options = options;
  return out;
}

function parseOptionalContinuation(
  raw: unknown,
  path: string,
): { readonly mode: string } | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "continuation must be a mapping");
  }
  return { mode: readRequiredString(raw, "mode", path) };
}

function parseOptionalTools(
  raw: unknown,
  path: string,
): Readonly<Record<string, JsonValue>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "tools must be a mapping");
  }
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!isJsonValue(value)) {
      throw new WorkflowYamlError(`${path}.${key}`, "tool grant must be a JSON value");
    }
    out[key] = structuredClone(value);
  }
  return out;
}

function parseOptionalOutputSchema(raw: unknown, path: string): JsonSchema | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "output must be a mapping");
  }
  const schema = raw["schema"] ?? raw;
  if (!isJsonObject(schema)) {
    throw new WorkflowYamlError(`${path}.schema`, "output schema must be a JSON Schema object");
  }
  return normalizeJsonSchema(schema);
}

function parseOptionalAllowOutputs(
  raw: unknown,
  path: string,
): Readonly<Record<string, AllowOutputIR>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const out: Record<string, AllowOutputIR> = {};
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      const entry = raw[i];
      if (!isPlainObject(entry)) {
        throw new WorkflowYamlError(`${path}[${i}]`, "allow_outputs entry must be a mapping");
      }
      const type = readRequiredString(entry, "type", `${path}[${i}]`);
      const max = parseOptionalPositiveInt(entry["max"], `${path}[${i}].max`);
      const required = readOptionalBoolean(entry, "required", `${path}[${i}]`);
      const clean: { max?: number; required?: boolean } = {};
      if (max !== undefined) clean.max = max;
      if (required !== undefined) clean.required = required;
      out[type] = clean;
    }
    return out;
  }
  if (isPlainObject(raw)) {
    for (const [eventType, entry] of Object.entries(raw)) {
      if (entry === null || entry === undefined) {
        out[eventType] = {};
        continue;
      }
      if (!isPlainObject(entry)) {
        throw new WorkflowYamlError(`${path}.${eventType}`, "output policy must be a mapping");
      }
      const max = parseOptionalPositiveInt(entry["max"], `${path}.${eventType}.max`);
      const required = readOptionalBoolean(entry, "required", `${path}.${eventType}`);
      const clean: { max?: number; required?: boolean } = {};
      if (max !== undefined) clean.max = max;
      if (required !== undefined) clean.required = required;
      out[eventType] = clean;
    }
    return out;
  }
  throw new WorkflowYamlError(path, "outputs must be a mapping or array");
}

function conflictRefusal(path: string): RefuseConflictPolicy {
  return (field, message) => {
    throw new WorkflowYamlError(field === "" ? path : `${path}.${field}`, message);
  };
}

/** An empty `on_conflict:` is YAML `null`, which the policy reader refuses. It is not absence. */
function readRawConflictPolicy(raw: Readonly<Record<string, unknown>>): unknown {
  return raw["on_conflict"] === undefined ? raw["onConflict"] : raw["on_conflict"];
}

function parseOptionalConflictPolicy(raw: unknown, path: string): ConflictPolicyIR | undefined {
  return raw === undefined ? undefined : readConflictPolicy(raw, conflictRefusal(path));
}

function parseOptionalInputs(
  raw: unknown,
  path: string,
): Readonly<Record<string, InputSpecIR>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "inputs must be a mapping");
  }
  const out: Record<string, InputSpecIR> = {};
  for (const [name, entry] of Object.entries(raw)) {
    const entryPath = `${path}.${name}`;
    if (!isPlainObject(entry)) {
      throw new WorkflowYamlError(entryPath, "input spec must be a mapping");
    }
    const type = entry["type"];
    if (type !== "string" && type !== "number" && type !== "boolean") {
      throw new WorkflowYamlError(
        `${entryPath}.type`,
        'input type must be "string", "number", or "boolean"',
      );
    }
    const spec: {
      type: InputSpecIR["type"];
      required?: boolean;
      default?: JsonPrimitive;
      choices?: readonly JsonPrimitive[];
    } = { type };
    const required = readOptionalBoolean(entry, "required", entryPath);
    if (required !== undefined) spec.required = required;
    if (entry["default"] !== undefined) {
      if (!isJsonPrimitive(entry["default"])) {
        throw new WorkflowYamlError(`${entryPath}.default`, "default must be a JSON primitive");
      }
      spec.default = entry["default"];
    }
    if (entry["choices"] !== undefined) {
      if (!Array.isArray(entry["choices"]) || !entry["choices"].every(isJsonPrimitive)) {
        throw new WorkflowYamlError(
          `${entryPath}.choices`,
          "choices must be an array of primitives",
        );
      }
      spec.choices = [...entry["choices"]];
    }
    out[name] = spec;
  }
  return out;
}

function parseTransitions(
  raw: unknown,
  path: string,
): Readonly<Record<string, TransitionTargetIR>> {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, '"on" transitions must be a mapping');
  }
  const out: Record<string, TransitionTargetIR> = {};
  for (const [outcome, target] of Object.entries(raw)) {
    out[outcome] = parseTransitionTarget(target, `${path}.${outcome}`);
  }
  return out;
}

function parseTransitionTarget(raw: unknown, path: string): TransitionTargetIR {
  return readTransitionTarget(raw, {
    refuse: (field, message) => {
      let refusedAt = path;
      if (field !== "") {
        refusedAt = `${path}.${field}`;
      }
      throw new WorkflowYamlError(refusedAt, message);
    },
    output: (value, name) => parseYamlExprValue(value, `${path}.outputs.${name}`),
  });
}

function parseOptionalExprRecord(
  raw: unknown,
  path: string,
): Readonly<Record<string, ExprNode>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return parseExprRecord(raw, path);
}

function parseExprRecord(raw: unknown, path: string): Readonly<Record<string, ExprNode>> {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "must be a mapping");
  }
  const out: Record<string, ExprNode> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = parseYamlExprValue(value, `${path}.${key}`);
  }
  return out;
}

function parseOptionalStringExprRecord(
  raw: unknown,
  path: string,
): Readonly<Record<string, ExprNode>> | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "must be a mapping");
  }
  const out: Record<string, ExprNode> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new WorkflowYamlError(`${path}.${key}`, "must be a string or template");
    }
    out[key] = parseTemplateExpression(value);
  }
  return out;
}

function parseYamlExprValue(value: unknown, path: string): ExprNode {
  if (typeof value === "string") {
    return parseTemplateExpression(value);
  }
  if (!isJsonValue(value)) {
    throw new WorkflowYamlError(path, "value must be a JSON-compatible value");
  }
  return { kind: "literal", value: structuredClone(value) };
}

function parseYamlDuration(raw: unknown, path: string): number {
  if (typeof raw !== "string" && typeof raw !== "number") {
    throw new WorkflowYamlError(path, "duration must be a string or positive number of ms");
  }
  try {
    return parseDurationMs(raw, path);
  } catch (error) {
    throw new WorkflowYamlError(path, error instanceof Error ? error.message : String(error), {
      cause: error,
    });
  }
}

function parseOptionalPositiveInt(raw: unknown, path: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new WorkflowYamlError(path, "must be a positive integer");
  }
  return raw;
}

function parseOptionalJsonObject(raw: unknown, path: string): JsonObject | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isJsonObject(raw)) {
    throw new WorkflowYamlError(path, "must be a plain JSON object");
  }
  return structuredClone(raw);
}

function readRequiredString(obj: Record<string, unknown>, key: string, path: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new WorkflowYamlError(`${path}.${key}`, `required non-empty string "${key}"`);
  }
  return value;
}

function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new WorkflowYamlError(`${path}.${key}`, `"${key}" must be a string`);
  }
  return value;
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  path: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new WorkflowYamlError(`${path}.${key}`, `"${key}" must be a boolean`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonPrimitive(value: unknown): value is JsonPrimitive {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
