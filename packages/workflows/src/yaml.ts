import { load as parseYaml } from "js-yaml";
import { assembleWorkflowIR, canonicalizeStep } from "./dsl.js";
import { parseDurationMs } from "./internal/duration.js";
import {
  containsTemplateInterpolation,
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
  type FinishStatus,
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
  type SuccessConflictPolicy,
  type TransitionTargetIR,
  type TriggerIR,
  type WorkflowCallConflictOverrideIR,
  type WorkflowConflictPolicyOverrideIR,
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

const KNOWN_BRANCH_STEP_KEYS = new Set([
  "kind",
  "max_loops",
  "maxLoops",
  "cases",
  "else",
  "on_max_loops_exceeded",
  "onMaxLoopsExceeded",
]);

const KNOWN_WORKFLOW_STEP_KEYS = new Set([
  "kind",
  "workflow",
  "inputs",
  "on_conflict",
  "onConflict",
  "timeout",
  "max_loops",
  "maxLoops",
  "on",
  "on_timeout",
  "onTimeout",
  "on_max_loops_exceeded",
  "onMaxLoopsExceeded",
  "on_error",
  "onError",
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

function parseWorkflowStates(
  raw: Record<string, unknown>,
  hasRun: boolean,
): Record<string, StepIR> {
  if (hasRun) {
    if (!isPlainObject(raw["run"])) {
      throw new WorkflowYamlError("run", '"run" must be a mapping');
    }
    return { run: parseAgentStep("run", raw["run"], "run", true) };
  }
  const rawStates = raw["states"] ?? raw["steps"];
  if (!isPlainObject(rawStates)) {
    throw new WorkflowYamlError("$", 'workflow must declare "states" (or 1-state "run")');
  }
  const states: Record<string, StepIR> = {};
  for (const [stateId, stateBody] of Object.entries(rawStates)) {
    states[stateId] = parseStep(stateId, stateBody, `states.${stateId}`);
  }
  return states;
}

/** Compile an already-parsed plain YAML object into pure validated JSON `WorkflowIR`. */
export function compileWorkflowObject(raw: unknown): WorkflowIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError("$", "workflow document must be a YAML mapping");
  }

  if (raw["subject"] !== undefined) {
    throw new WorkflowYamlError(
      "subject",
      '"subject" was removed; use top-level "key" and "on_conflict"',
    );
  }
  if (raw["publish"] !== undefined) {
    throw new WorkflowYamlError(
      "publish",
      '"publish" was removed; use finish outputs and kind: workflow',
    );
  }

  const id = readOptionalString(raw, "id", "$") ?? readOptionalString(raw, "name", "$");
  if (id === undefined || id.trim().length === 0) {
    throw new WorkflowYamlError("$", 'workflow requires a non-empty "id" or "name"');
  }

  const hasRun = raw["run"] !== undefined;
  const hasStates = raw["states"] !== undefined || raw["steps"] !== undefined;
  if (hasRun && hasStates) {
    throw new WorkflowYamlError("$", 'workflow cannot declare both "run" and "states"/"steps"');
  }

  const keyRaw = readOptionalString(raw, "key", "$");
  const onConflictRaw = raw["on_conflict"] ?? raw["onConflict"];
  const maxRuntimeRaw = raw["max_runtime"] ?? raw["maxRuntime"];

  const ir = assembleWorkflowIR({
    id,
    enabled: readOptionalBoolean(raw, "enabled", "$") ?? true,
    on: parseOnList(raw["on"], "on", hasRun ? "run" : undefined),
    intake: parseOptionalJsonObject(raw["intake"], "intake"),
    inputs: parseOptionalInputs(raw["inputs"], "inputs"),
    values: parseOptionalExprRecord(raw["values"], "values"),
    key: keyRaw === undefined ? undefined : parseTemplateExpression(keyRaw),
    onConflict:
      onConflictRaw === undefined
        ? undefined
        : parseTopLevelConflictPolicy(onConflictRaw, "on_conflict"),
    maxRuntimeMs:
      maxRuntimeRaw === undefined ? undefined : parseYamlDuration(maxRuntimeRaw, "max_runtime"),
    states: parseWorkflowStates(raw, hasRun),
  });

  return validateWorkflowIR(ir);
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
      inputs?: Readonly<Record<string, ExprNode>>;
      onConflict?: WorkflowConflictPolicyOverrideIR;
      next: string;
    } = { event, next };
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
    if (rawTrigger["inputs"] !== undefined) {
      trigger.inputs = parseExprRecord(rawTrigger["inputs"], `${itemPath}.inputs`);
    }
    const onConflictRaw = rawTrigger["on_conflict"] ?? rawTrigger["onConflict"];
    if (onConflictRaw !== undefined) {
      trigger.onConflict = parseConflictOverride(onConflictRaw, `${itemPath}.on_conflict`);
    }
    return trigger;
  });
}

function refuseRemovedStepFields(raw: Record<string, unknown>, path: string): void {
  for (const field of ["when", "if", "on_skipped", "onSkipped"] as const) {
    if (raw[field] !== undefined) {
      throw new WorkflowYamlError(
        `${path}.${field}`,
        `"${field}" was removed; use a kind: branch step instead`,
      );
    }
  }
}

function parseStep(stateId: string, raw: unknown, path: string): StepIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "step definition must be a mapping");
  }
  refuseRemovedStepFields(raw, path);
  const kind = readRequiredString(raw, "kind", path);

  if (kind === "agent") {
    return parseAgentStep(stateId, raw, path, false);
  }
  if (kind === "workflow") {
    return parseWorkflowStep(stateId, raw, path);
  }
  if (kind === "branch") {
    return parseBranchStep(stateId, raw, path);
  }
  if (kind === "wait.workflow" || kind === "wait_workflow") {
    throw new WorkflowYamlError(
      `${path}.kind`,
      `"${kind}" was removed; use kind: workflow instead`,
    );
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
  return isShorthand ? { ok: { finish: "success" } } : {};
}

function parseAgentStep(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
  isShorthand: boolean,
): AgentStepIR {
  refuseRemovedStepFields(raw, path);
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
  refuseStepRetryOnly(raw, path);
  for (const removed of [
    "output_key",
    "outputKey",
    "correlation_key",
    "correlationKey",
    "dispatch_if_missing",
    "dispatchIfMissing",
  ] as const) {
    if (raw[removed] !== undefined) {
      throw new WorkflowYamlError(
        `${path}.${removed}`,
        `"${removed}" was removed in kind: workflow`,
      );
    }
  }
  const unknownKey = Object.keys(raw).find((key) => !KNOWN_WORKFLOW_STEP_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw new WorkflowYamlError(
      `${path}.${unknownKey}`,
      `unknown workflow step property "${unknownKey}"`,
    );
  }
  const maxLoops = parseOptionalPositiveInt(
    raw["max_loops"] ?? raw["maxLoops"],
    `${path}.max_loops`,
  );
  const workflow = readRequiredString(raw, "workflow", path);
  const inputs =
    raw["inputs"] === undefined ? undefined : parseExprRecord(raw["inputs"], `${path}.inputs`);
  const onConflictRaw = raw["on_conflict"] ?? raw["onConflict"];
  const onConflict =
    onConflictRaw === undefined
      ? undefined
      : parseWorkflowCallConflictOverride(onConflictRaw, `${path}.on_conflict`);
  const timeoutRaw = raw["timeout"];
  const timeoutMs =
    timeoutRaw === undefined ? undefined : parseYamlDuration(timeoutRaw, `${path}.timeout`);
  const on = parseTransitions(raw["on"] ?? {}, `${path}.on`);
  const onError = parseOptionalRoute(raw["on_error"] ?? raw["onError"], `${path}.on_error`);

  const step: {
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
    id: stateId,
    kind: "workflow",
    workflow,
    on,
  };
  if (maxLoops !== undefined) step.maxLoops = maxLoops;
  if (inputs !== undefined) step.inputs = inputs;
  if (onConflict !== undefined) step.onConflict = onConflict;
  if (timeoutMs !== undefined) step.timeoutMs = timeoutMs;
  if (onError !== undefined) step.onError = onError;
  return canonicalizeStep({ ...step, ...parseTimedEngineRoutes(raw, path) }) as WorkflowStepIR;
}

function parseBranchStep(
  stateId: string,
  raw: Record<string, unknown>,
  path: string,
): BranchStepIR {
  refuseStepLimits(raw, path);
  refuseStepRetryAndError(raw, path);
  refuseTimeoutRoute("branch", raw, path);
  if (raw["timeout"] !== undefined) {
    throw new WorkflowYamlError(`${path}.timeout`, untimedStepRefusal("branch", "timeout"));
  }
  const unknownKey = Object.keys(raw).find((key) => !KNOWN_BRANCH_STEP_KEYS.has(key));
  if (unknownKey !== undefined) {
    throw new WorkflowYamlError(
      `${path}.${unknownKey}`,
      `unknown branch step property "${unknownKey}"`,
    );
  }
  const maxLoops = parseOptionalPositiveInt(
    raw["max_loops"] ?? raw["maxLoops"],
    `${path}.max_loops`,
  );
  if (!Array.isArray(raw["cases"]) || raw["cases"].length === 0) {
    throw new WorkflowYamlError(`${path}.cases`, "branch step requires a non-empty cases list");
  }
  const cases: BranchCaseIR[] = raw["cases"].map((entry, index) => {
    const casePath = `${path}.cases[${index}]`;
    if (!isPlainObject(entry)) {
      throw new WorkflowYamlError(casePath, "branch case must be a mapping");
    }
    const ifRaw = entry["if"];
    if (typeof ifRaw !== "string" || ifRaw.trim().length === 0) {
      throw new WorkflowYamlError(
        `${casePath}.if`,
        'branch case requires a string "if" expression',
      );
    }
    const { if: _cond, ...targetFields } = entry;
    return {
      if: parseExpression(ifRaw),
      target: parseTransitionTarget(targetFields, casePath),
    };
  });
  if (raw["else"] === undefined) {
    throw new WorkflowYamlError(`${path}.else`, 'branch step requires an "else" target');
  }
  const elseTarget = parseTransitionTarget(raw["else"], `${path}.else`);

  const step: {
    id: string;
    kind: "branch";
    maxLoops?: number;
    cases: readonly BranchCaseIR[];
    else: TransitionTargetIR;
    onMaxLoopsExceeded?: TransitionTargetIR;
  } = {
    id: stateId,
    kind: "branch",
    cases,
    else: elseTarget,
  };
  if (maxLoops !== undefined) step.maxLoops = maxLoops;
  const onMaxLoopsExceeded = parseOptionalRoute(
    raw["on_max_loops_exceeded"] ?? raw["onMaxLoopsExceeded"],
    `${path}.on_max_loops_exceeded`,
  );
  if (onMaxLoopsExceeded !== undefined) step.onMaxLoopsExceeded = onMaxLoopsExceeded;
  return canonicalizeStep(step) as BranchStepIR;
}

function parseGateStep(stateId: string, raw: Record<string, unknown>, path: string): GateStepIR {
  refuseStepLimits(raw, path);
  refuseStepRetryAndError(raw, path);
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
  refuseStepRetryAndError(raw, path);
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

function refuseStepRetryOnly(raw: Record<string, unknown>, path: string): void {
  if (raw["retry"] !== undefined) {
    throw new WorkflowYamlError(`${path}.retry`, UNRETRYABLE_STEP_REFUSAL);
  }
}

function refuseStepRetryAndError(raw: Record<string, unknown>, path: string): void {
  refuseStepRetryOnly(raw, path);
  const field = ["on_error", "onError"].find((key) => raw[key] !== undefined);
  if (field !== undefined) {
    throw new WorkflowYamlError(`${path}.${field}`, UNERRORABLE_STEP_REFUSAL);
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
  kind: "agent" | "sleep" | "branch",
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

function parseTopLevelConflictPolicy(raw: unknown, path: string): ConflictPolicyIR {
  const override = parseConflictOverride(raw, path);
  return {
    active: override.active ?? DEFAULT_CONFLICT_POLICY.active,
    success: override.success ?? DEFAULT_CONFLICT_POLICY.success,
  };
}

function parseConflictOverride(raw: unknown, path: string): WorkflowConflictPolicyOverrideIR {
  if (raw === "replace") {
    return { active: "replace", success: "replace" };
  }
  if (typeof raw === "string") {
    throw new WorkflowYamlError(
      path,
      `invalid on_conflict shorthand ${JSON.stringify(raw)}; use "replace" or { active, success }`,
    );
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, 'on_conflict must be a mapping or "replace"');
  }
  for (const key of Object.keys(raw)) {
    if (key !== "active" && key !== "success") {
      throw new WorkflowYamlError(`${path}.${key}`, `unknown on_conflict property "${key}"`);
    }
  }
  const out: { active?: ActiveConflictPolicy; success?: SuccessConflictPolicy } = {};
  if (raw["active"] !== undefined) {
    const active = raw["active"];
    if (active !== "keep" && active !== "queue" && active !== "replace") {
      throw new WorkflowYamlError(
        `${path}.active`,
        `invalid on_conflict.active ${JSON.stringify(active)}; expected "keep", "queue", or "replace"`,
      );
    }
    out.active = active;
  }
  if (raw["success"] !== undefined) {
    const success = raw["success"];
    if (success !== "keep" && success !== "replace") {
      throw new WorkflowYamlError(
        `${path}.success`,
        `invalid on_conflict.success ${JSON.stringify(success)}; expected "keep" or "replace"`,
      );
    }
    out.success = success;
  }
  return out;
}

function parseWorkflowCallConflictOverride(
  raw: unknown,
  path: string,
): WorkflowCallConflictOverrideIR {
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(
      path,
      'workflow step on_conflict must be a mapping containing only "success"',
    );
  }
  if (raw["active"] !== undefined) {
    throw new WorkflowYamlError(
      `${path}.active`,
      "workflow step callers may override on_conflict.success only, never active",
    );
  }
  for (const key of Object.keys(raw)) {
    if (key !== "success") {
      throw new WorkflowYamlError(
        `${path}.${key}`,
        `unknown workflow step on_conflict property "${key}"`,
      );
    }
  }
  const success = raw["success"];
  if (success !== undefined && success !== "keep" && success !== "replace") {
    throw new WorkflowYamlError(
      `${path}.success`,
      `invalid on_conflict.success ${JSON.stringify(success)}; expected "keep" or "replace"`,
    );
  }
  return success === undefined ? {} : { success };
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

function assertAllowedKeys(
  raw: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  label: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new WorkflowYamlError(`${path}.${key}`, `unknown ${label} property "${key}"`);
    }
  }
}

const NEXT_TARGET_KEYS = new Set(["next"]);
const FINISH_FAILED_KEYS = new Set(["finish", "reason"]);
const FINISH_OUTPUT_KEYS = new Set(["finish", "outcome", "reason", "outputs"]);

function parseLiteralFinishOutcome(raw: Record<string, unknown>, path: string): string | undefined {
  const outcome = readOptionalString(raw, "outcome", path);
  if (outcome === undefined) {
    return undefined;
  }
  if (outcome.length === 0) {
    throw new WorkflowYamlError(`${path}.outcome`, "finish outcome must be non-empty");
  }
  if (containsTemplateInterpolation(outcome)) {
    throw new WorkflowYamlError(
      `${path}.outcome`,
      "finish outcome must be a literal string, not an expression",
    );
  }
  if (outcome === "*") {
    throw new WorkflowYamlError(
      `${path}.outcome`,
      '"*" is reserved for catch-all routes and cannot be a finish outcome',
    );
  }
  return outcome;
}

function parseFinishTarget(raw: Record<string, unknown>, path: string): TransitionTargetIR {
  const status = parseFinishStatus(readRequiredString(raw, "finish", path), `${path}.finish`);
  if (status === "failed") {
    if (raw["outcome"] !== undefined) {
      throw new WorkflowYamlError(`${path}.outcome`, 'finish: "failed" does not accept "outcome"');
    }
    if (raw["outputs"] !== undefined) {
      throw new WorkflowYamlError(`${path}.outputs`, 'finish: "failed" does not accept "outputs"');
    }
    assertAllowedKeys(raw, FINISH_FAILED_KEYS, path, "finish target");
    const reason = readOptionalString(raw, "reason", path);
    return reason === undefined ? { finish: "failed" } : { finish: "failed", reason };
  }
  assertAllowedKeys(raw, FINISH_OUTPUT_KEYS, path, "finish target");
  const outcome = parseLiteralFinishOutcome(raw, path);
  const reason = readOptionalString(raw, "reason", path);
  const outputs =
    raw["outputs"] === undefined ? undefined : parseExprRecord(raw["outputs"], `${path}.outputs`);
  return {
    finish: status,
    ...(outcome === undefined ? {} : { outcome }),
    ...(reason === undefined ? {} : { reason }),
    ...(outputs === undefined ? {} : { outputs }),
  };
}

function parseTransitionTarget(raw: unknown, path: string): TransitionTargetIR {
  if (typeof raw === "string") {
    if (raw === "success" || raw === "failed" || raw === "skipped") {
      return { finish: raw };
    }
    return { next: raw };
  }
  if (!isPlainObject(raw)) {
    throw new WorkflowYamlError(path, "transition target must be a state name or target mapping");
  }
  if (raw["terminal"] !== undefined) {
    throw new WorkflowYamlError(
      `${path}.terminal`,
      '"terminal" was removed; use "finish: success | failed | skipped"',
    );
  }
  if (raw["next"] !== undefined && raw["finish"] !== undefined) {
    throw new WorkflowYamlError(path, 'transition target cannot specify both "next" and "finish"');
  }
  if (raw["next"] !== undefined) {
    assertAllowedKeys(raw, NEXT_TARGET_KEYS, path, "transition target");
    return { next: readRequiredString(raw, "next", path) };
  }
  if (raw["finish"] !== undefined) {
    return parseFinishTarget(raw, path);
  }
  throw new WorkflowYamlError(path, 'transition target requires "next" or "finish"');
}

function parseFinishStatus(rawStatus: string, path: string): FinishStatus {
  if (rawStatus === "success" || rawStatus === "failed" || rawStatus === "skipped") {
    return rawStatus;
  }
  throw new WorkflowYamlError(
    path,
    `invalid finish status "${rawStatus}"; expected "success", "failed", or "skipped"`,
  );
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
