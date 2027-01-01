import type {
  AcpIncomingRequest,
  AcpRequestContext,
  AcpRequestResult,
} from "@getpaseo/plugin/server/acp";
import type {
  JsonValue,
  ProviderPermissionAction,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const ASK_METHODS = new Set(["_x.ai/ask_user_question", "x.ai/ask_user_question"]);
const PLAN_METHODS = new Set(["_x.ai/exit_plan_mode", "x.ai/exit_plan_mode"]);
const ELICIT_METHODS = new Set(["_x.ai/mcp/elicit", "x.ai/mcp/elicit"]);

const MAX_HEADER_LENGTH = 48;
const MAX_TITLE_LENGTH = 120;
const DEFAULT_UI_DENY_MESSAGE = "Denied by user";
const EMPTY_PLAN_FALLBACK = "The agent exited plan mode without writing a plan.";

const PLAN_APPROVAL_ACTIONS: ProviderPermissionAction[] = [
  {
    id: "dismiss",
    label: "Dismiss",
    behavior: "deny",
    variant: "danger",
    intent: "dismiss",
  },
  {
    id: "implement",
    label: "Implement",
    behavior: "allow",
    variant: "primary",
    intent: "implement",
  },
];

const questionOptionSchema = z.object({
  id: z.string().optional(),
  label: z.string(),
  description: z.string().optional(),
});

const askRequestSchema = z.object({
  sessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  questions: z
    .array(
      z.object({
        id: z.string().optional(),
        question: z.string(),
        multiSelect: z.boolean().nullish(),
        options: z.array(questionOptionSchema),
      }),
    )
    .min(1),
});

const planRequestSchema = z.object({
  sessionId: z.string().optional(),
  toolCallId: z.string().optional(),
  planContent: z.string().nullish(),
});

const elicitRequestSchema = z.looseObject({
  serverName: z.string().optional(),
  message: z.string(),
  mode: z.string().optional(),
  requestedSchema: z.unknown().optional(),
});

interface NormalizedQuestion {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: Array<{ id?: string; label: string; description?: string }>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function uniqueHeader(candidate: string, used: Set<string>): string {
  const base = truncate(candidate.trim() || "Question", MAX_HEADER_LENGTH);
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let suffix = 2; ; suffix += 1) {
    const tag = ` (${suffix})`;
    const next = `${truncate(base, MAX_HEADER_LENGTH - tag.length)}${tag}`;
    if (!used.has(next)) {
      used.add(next);
      return next;
    }
  }
}

/** Strips leading YAML frontmatter so plan markdown renders cleanly in `PlanCard`. */
export function stripPlanFrontmatter(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return EMPTY_PLAN_FALLBACK;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(trimmed);
  if (!match) return trimmed;
  if (!/^[A-Za-z_][\w-]*\s*:/m.test(match[1]!)) return trimmed;
  const body = trimmed.slice(match[0].length).trim();
  return body || trimmed;
}

function normalizeAskQuestions(
  raw: z.infer<typeof askRequestSchema>["questions"],
): NormalizedQuestion[] {
  const usedHeaders = new Set<string>();
  return raw.map((q, index) => {
    const header = uniqueHeader(q.id?.trim() || q.question, usedHeaders);
    return {
      id: q.id ?? `q${index + 1}`,
      header,
      question: q.question,
      multiSelect: q.multiSelect === true,
      options: q.options.map((opt) => ({
        ...(opt.id ? { id: opt.id } : {}),
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      })),
    };
  });
}

function toQuestionCardJson(question: NormalizedQuestion): JsonValue {
  return {
    question: question.question,
    header: question.header,
    multiSelect: question.multiSelect,
    allowOther: true,
    options: question.options.map((opt) => ({
      label: opt.label,
      ...(opt.description ? { description: opt.description } : {}),
    })),
  };
}

function readAnswerMap(response: ProviderPermissionResponse): Record<string, unknown> {
  if (response.behavior !== "allow") return {};
  const answers = response.updatedInput?.answers;
  return isPlainRecord(answers) ? answers : {};
}

function readQuestionAnswer(
  answers: Record<string, unknown>,
  question: NormalizedQuestion,
): unknown {
  if (Object.hasOwn(answers, question.question)) return answers[question.question];
  if (Object.hasOwn(answers, question.header)) return answers[question.header];
  return undefined;
}

/**
 * Splits a QuestionFormCard multi-select string (`"A, B, custom"`) against known labels
 * so labels containing commas survive round-tripping.
 */
function parseMultiSelectString(
  raw: string,
  knownLabels: readonly string[],
): { selected: string[]; other: string[] } {
  const remaining = raw.trim();
  if (!remaining) return { selected: [], other: [] };
  const byLength = [...knownLabels].sort((a, b) => b.length - a.length);
  const selected: string[] = [];
  const other: string[] = [];
  let cursor = remaining;
  while (cursor.length > 0) {
    const matched = byLength.find((label) => cursor === label || cursor.startsWith(`${label}, `));
    if (matched) {
      selected.push(matched);
      cursor = cursor.slice(matched.length).replace(/^,\s*/, "");
      continue;
    }
    const nextComma = cursor.indexOf(", ");
    if (nextComma === -1) {
      if (cursor.trim()) other.push(cursor.trim());
      break;
    }
    const piece = cursor.slice(0, nextComma).trim();
    if (piece) other.push(piece);
    cursor = cursor.slice(nextComma + 2);
  }
  return { selected, other };
}

function partitionMultiSelect(
  raw: unknown,
  knownLabels: readonly string[],
  knownSet: ReadonlySet<string>,
): { selected: string[]; other: string[] } {
  if (typeof raw === "string") return parseMultiSelectString(raw, knownLabels);
  if (!Array.isArray(raw)) return { selected: [], other: [] };
  const selected: string[] = [];
  const other: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (knownSet.has(trimmed)) selected.push(trimmed);
    else other.push(trimmed);
  }
  return { selected, other };
}

function mapAskResponse(
  questions: readonly NormalizedQuestion[],
  response: ProviderPermissionResponse,
): JsonValue {
  if (response.behavior === "deny") {
    return { outcome: "cancelled" };
  }
  const rawAnswers = readAnswerMap(response);
  const answers: Record<string, JsonValue> = {};
  const annotations: Record<string, JsonValue> = {};
  for (const question of questions) {
    const raw = readQuestionAnswer(rawAnswers, question);
    if (raw === undefined || raw === null) continue;
    const knownLabels = question.options.map((opt) => opt.label);
    const knownSet = new Set(knownLabels);

    if (question.multiSelect) {
      const { selected, other } = partitionMultiSelect(raw, knownLabels, knownSet);
      const otherText = other.join(", ").trim();
      if (otherText) {
        if (!selected.includes("Other")) selected.push("Other");
        annotations[question.question] = { notes: otherText };
      }
      if (selected.length > 0) {
        answers[question.question] = selected;
      }
      continue;
    }

    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (knownSet.has(trimmed)) {
      answers[question.question] = trimmed;
    } else {
      answers[question.question] = "Other";
      annotations[question.question] = { notes: trimmed };
    }
  }
  return {
    outcome: "accepted",
    answers,
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

async function handleAskUserQuestion(
  params: JsonValue,
  context: AcpRequestContext,
): Promise<AcpRequestResult> {
  const parsed = askRequestSchema.safeParse(params);
  if (!parsed.success) {
    return { handled: true, result: { outcome: "cancelled" } };
  }
  const questions = normalizeAskQuestions(parsed.data.questions);
  const title =
    questions.length === 1
      ? truncate(
          questions[0]!.question.split("\n", 1)[0] ?? questions[0]!.question,
          MAX_TITLE_LENGTH,
        )
      : `Questions (${questions.length})`;
  const response = await context.promptPermission({
    name: "AskUserQuestion",
    kind: "question",
    title,
    input: { questions: questions.map(toQuestionCardJson) },
    ...(parsed.data.toolCallId ? { metadata: { toolCallId: parsed.data.toolCallId } } : {}),
  });
  return { handled: true, result: mapAskResponse(questions, response) };
}

function classifyPlanDeny(
  response: Extract<ProviderPermissionResponse, { behavior: "deny" }>,
): { outcome: "abandoned" } | { outcome: "revise"; feedback: string } {
  if (response.selectedActionId === "dismiss" || response.selectedActionId === "reject") {
    return { outcome: "abandoned" };
  }
  const feedback = response.message?.trim();
  if (feedback && feedback !== DEFAULT_UI_DENY_MESSAGE) {
    return { outcome: "revise", feedback };
  }
  return { outcome: "abandoned" };
}

async function handleExitPlanMode(
  params: JsonValue,
  context: AcpRequestContext,
  planCounter: { value: number },
): Promise<AcpRequestResult> {
  const parsed = planRequestSchema.safeParse(params);
  const rawPlan = parsed.success ? (parsed.data.planContent ?? "") : "";
  const planMarkdown = stripPlanFrontmatter(rawPlan);
  const suffix =
    parsed.success && parsed.data.toolCallId ? parsed.data.toolCallId : String(++planCounter.value);
  const planItemId = `grok-plan:${suffix}`;

  context.emit({
    type: "timeline",
    item: {
      id: planItemId,
      type: "tool_call",
      callId: planItemId,
      name: "ExitPlanMode",
      status: "running",
      error: null,
      detail: { type: "plan", text: planMarkdown },
    },
  });

  const response = await context.promptPermission({
    name: "ExitPlanMode",
    kind: "plan",
    title: "Plan",
    description: "Review the proposed plan before implementation starts.",
    input: { plan: planMarkdown },
    metadata: { planText: planMarkdown },
    actions: PLAN_APPROVAL_ACTIONS,
  });

  if (response.behavior === "allow") {
    context.emit({
      type: "timeline",
      item: {
        id: planItemId,
        type: "tool_call",
        callId: planItemId,
        name: "ExitPlanMode",
        status: "completed",
        error: null,
        detail: { type: "plan", text: planMarkdown },
        metadata: { approved: true },
      },
    });
    return { handled: true, result: { outcome: "approved" } };
  }

  const decision = classifyPlanDeny(response);
  const failureMessage = decision.outcome === "revise" ? decision.feedback : "Plan abandoned";
  context.emit({
    type: "timeline",
    item: {
      id: planItemId,
      type: "tool_call",
      callId: planItemId,
      name: "ExitPlanMode",
      status: "failed",
      error: { message: failureMessage },
      detail: { type: "plan", text: planMarkdown },
      metadata: { approved: false },
    },
  });
  return { handled: true, result: decision };
}

interface ElicitField {
  key: string;
  question: NormalizedQuestion;
  decode(raw: string | undefined): { ok: true; value: JsonValue } | { ok: false };
}

interface TitledChoice {
  value: string;
  label: string;
  description?: string;
}

function readChoiceEntries(value: unknown): TitledChoice[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: TitledChoice[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      out.push({ value: item, label: item });
      continue;
    }
    if (!isPlainRecord(item) || typeof item.const !== "string") return null;
    out.push({
      value: item.const,
      label: nonEmpty(item.title) ?? item.const,
      ...(nonEmpty(item.description) ? { description: nonEmpty(item.description) } : {}),
    });
  }
  return out;
}

function readStringChoices(schema: Record<string, unknown>): TitledChoice[] | null | undefined {
  if (schema.oneOf !== undefined) return readChoiceEntries(schema.oneOf);
  if (schema.enum !== undefined) return readChoiceEntries(schema.enum);
  return undefined;
}

function readArrayRawChoices(items: Record<string, unknown>): unknown {
  if (items.anyOf !== undefined) return items.anyOf;
  if (items.oneOf !== undefined) return items.oneOf;
  return items.enum;
}

function toOptionJson(opt: { label: string; description?: string }): JsonValue {
  if (opt.description) return { label: opt.label, description: opt.description };
  return { label: opt.label };
}

function parseElicitField(
  key: string,
  schema: Record<string, unknown>,
  required: boolean,
  usedHeaders: Set<string>,
): ElicitField | null {
  if (schema.allOf !== undefined || schema.not !== undefined) return null;
  const title = nonEmpty(schema.title) ?? key;
  const promptText = nonEmpty(schema.description) ?? title;
  const header = uniqueHeader(title, usedHeaders);

  if (schema.type === "boolean") {
    const question: NormalizedQuestion = {
      id: key,
      header,
      question: promptText,
      multiSelect: false,
      options: [{ label: "Yes" }, { label: "No" }],
    };
    return {
      key,
      question,
      decode(raw) {
        if (raw === undefined || raw === "") {
          return required ? { ok: false } : { ok: true, value: null };
        }
        if (raw === "Yes") return { ok: true, value: true };
        if (raw === "No") return { ok: true, value: false };
        return { ok: false };
      },
    };
  }

  if (schema.type === "integer" || schema.type === "number") {
    const isInt = schema.type === "integer";
    const question: NormalizedQuestion = {
      id: key,
      header,
      question: promptText,
      multiSelect: false,
      options: [],
    };
    return {
      key,
      question,
      decode(raw) {
        const trimmed = raw?.trim();
        if (!trimmed) return required ? { ok: false } : { ok: true, value: null };
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || (isInt && !Number.isInteger(parsed))) return { ok: false };
        return { ok: true, value: parsed };
      },
    };
  }

  if (schema.type === "string") {
    const choices = readStringChoices(schema);
    if (choices === null || schema.anyOf !== undefined) return null;
    if (choices) {
      const byLabel = new Map(choices.map((c) => [c.label, c.value]));
      const question: NormalizedQuestion = {
        id: key,
        header,
        question: promptText,
        multiSelect: false,
        options: choices.map((c) =>
          c.description ? { label: c.label, description: c.description } : { label: c.label },
        ),
      };
      return {
        key,
        question,
        decode(raw) {
          const trimmed = raw?.trim();
          if (!trimmed) return required ? { ok: false } : { ok: true, value: null };
          const mapped = byLabel.get(trimmed);
          return mapped === undefined ? { ok: false } : { ok: true, value: mapped };
        },
      };
    }
    const question: NormalizedQuestion = {
      id: key,
      header,
      question: promptText,
      multiSelect: false,
      options: [],
    };
    return {
      key,
      question,
      decode(raw) {
        if (raw === undefined || raw === "") {
          return required ? { ok: false } : { ok: true, value: "" };
        }
        return { ok: true, value: raw };
      },
    };
  }

  if (schema.type === "array" && isPlainRecord(schema.items)) {
    const choices = readChoiceEntries(readArrayRawChoices(schema.items));
    if (!choices) return null;
    const byLabel = new Map(choices.map((c) => [c.label, c.value]));
    const question: NormalizedQuestion = {
      id: key,
      header,
      question: promptText,
      multiSelect: true,
      options: choices.map((c) =>
        c.description ? { label: c.label, description: c.description } : { label: c.label },
      ),
    };
    return {
      key,
      question,
      decode(raw) {
        if (!raw?.trim()) return required ? { ok: false } : { ok: true, value: [] };
        const parsed = parseMultiSelectString(
          raw,
          choices.map((c) => c.label),
        );
        if (parsed.other.length > 0) return { ok: false };
        const values = parsed.selected.flatMap((label) => {
          const mapped = byLabel.get(label);
          return mapped === undefined ? [] : [mapped];
        });
        return { ok: true, value: values };
      },
    };
  }

  return null;
}

function toElicitQuestionJson(field: ElicitField, required: boolean): JsonValue {
  const { question } = field;
  return {
    question: question.question,
    header: question.header,
    multiSelect: question.multiSelect,
    allowOther: question.options.length === 0,
    allowEmpty: !required,
    options: question.options.map(toOptionJson),
  };
}

function parseElicitFormFields(
  requestedSchema: unknown,
): { title: string | undefined; fields: ElicitField[]; requiredSet: Set<string> } | null {
  if (
    !isPlainRecord(requestedSchema) ||
    (requestedSchema.type !== undefined && requestedSchema.type !== "object") ||
    !isPlainRecord(requestedSchema.properties)
  ) {
    return null;
  }
  const entries = Object.entries(requestedSchema.properties);
  if (entries.length === 0) return null;
  const requiredSet = new Set(
    Array.isArray(requestedSchema.required)
      ? requestedSchema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
  const usedHeaders = new Set<string>();
  const fields: ElicitField[] = [];
  for (const [key, rawSchema] of entries) {
    if (!isPlainRecord(rawSchema)) return null;
    const field = parseElicitField(key, rawSchema, requiredSet.has(key), usedHeaders);
    if (!field) return null;
    fields.push(field);
  }
  return { title: nonEmpty(requestedSchema.title), fields, requiredSet };
}

async function handleMcpElicit(
  params: JsonValue,
  context: AcpRequestContext,
): Promise<AcpRequestResult> {
  const parsed = elicitRequestSchema.safeParse(params);
  if (!parsed.success || parsed.data.mode === "url") {
    return { handled: true, result: { outcome: "decline" } };
  }
  const form = parseElicitFormFields(parsed.data.requestedSchema);
  if (!form) {
    return { handled: true, result: { outcome: "decline" } };
  }
  const { serverName, message } = parsed.data;
  const { fields, requiredSet } = form;
  const description = serverName?.trim() ? `${serverName.trim()}: ${message}` : message;
  const title =
    form.title ??
    truncate(fields.length === 1 ? fields[0]!.question.question : description, MAX_TITLE_LENGTH);
  const response = await context.promptPermission({
    name: "AskUserQuestion",
    kind: "question",
    title,
    description,
    input: {
      questions: fields.map((field) => toElicitQuestionJson(field, requiredSet.has(field.key))),
    },
  });

  if (response.behavior === "deny") {
    return { handled: true, result: { outcome: "decline" } };
  }
  const rawAnswers = readAnswerMap(response);
  const contentEntries: Array<[string, JsonValue]> = [];
  for (const field of fields) {
    const raw = readQuestionAnswer(rawAnswers, field.question);
    const decoded = field.decode(typeof raw === "string" ? raw : undefined);
    if (!decoded.ok) {
      return { handled: true, result: { outcome: "decline" } };
    }
    if (decoded.value !== null) {
      contentEntries.push([field.key, decoded.value]);
    }
  }
  return {
    handled: true,
    result: { outcome: "accept", content: Object.fromEntries(contentEntries) },
  };
}

export function createGrokRequestHandler() {
  const planCounter = { value: 0 };
  return async function handleGrokRequest(
    request: AcpIncomingRequest,
    context: AcpRequestContext,
  ): Promise<AcpRequestResult> {
    if (ASK_METHODS.has(request.method)) {
      return handleAskUserQuestion(request.params, context);
    }
    if (PLAN_METHODS.has(request.method)) {
      return handleExitPlanMode(request.params, context, planCounter);
    }
    if (ELICIT_METHODS.has(request.method)) {
      return handleMcpElicit(request.params, context);
    }
    return { handled: false };
  };
}
