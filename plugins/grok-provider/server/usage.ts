import type { AcpTurnEndContext, AcpVendorUpdate } from "@getpaseo/plugin/server/acp";
import type {
  ProviderError,
  ProviderTimelineItem,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const SESSION_NOTIFICATION_METHODS = new Set([
  "_x.ai/session_notification",
  "x.ai/session_notification",
  "_x.ai/session/update",
  "x.ai/session/update",
]);
const TASK_NOTIFICATION_METHODS = new Set([
  "_x.ai/task_backgrounded",
  "x.ai/task_backgrounded",
  "_x.ai/task_completed",
  "x.ai/task_completed",
]);

const nonNegativeInt = z.number().int().nonnegative();
const positiveInt = z.number().int().positive();

const usagePayloadSchema = z.looseObject({
  inputTokens: nonNegativeInt.optional(),
  outputTokens: nonNegativeInt.optional(),
  cachedReadTokens: nonNegativeInt.optional(),
  cacheCreationTokens: nonNegativeInt.optional(),
  reasoningTokens: nonNegativeInt.optional(),
  totalTokens: nonNegativeInt.optional(),
  input_tokens: nonNegativeInt.optional(),
  output_tokens: nonNegativeInt.optional(),
  cache_read_input_tokens: nonNegativeInt.optional(),
  cache_creation_input_tokens: nonNegativeInt.optional(),
  reasoning_tokens: nonNegativeInt.optional(),
  total_tokens: nonNegativeInt.optional(),
});

const resultMetaSchema = z.looseObject({
  totalTokens: nonNegativeInt.optional(),
  inputTokens: nonNegativeInt.optional(),
  outputTokens: nonNegativeInt.optional(),
  cachedReadTokens: nonNegativeInt.optional(),
  usage: usagePayloadSchema.optional(),
  cancellationCategory: z.string().optional(),
  cancellationContext: z.looseObject({ reason: z.string().optional() }).nullish(),
});

const envelopeSchema = z.looseObject({
  sessionId: z.string().optional(),
  update: z.unknown(),
});

const turnCompletedSchema = z.looseObject({
  sessionUpdate: z.literal("turn_completed"),
  prompt_id: z.string().optional(),
  usage: usagePayloadSchema.optional(),
});

const responseCompletedSchema = z.looseObject({
  sessionUpdate: z.literal("response_completed"),
  usage: usagePayloadSchema.optional(),
});

const retryStateSchema = z.looseObject({
  sessionUpdate: z.literal("retry_state"),
  type: z.string(),
  message: z.string().optional(),
});

const taskSchema = z.looseObject({
  task_id: z.string().min(1),
  command: z.string().optional(),
  description: z.string().nullish(),
  monitor_description: z.string().nullish(),
  display_command: z.string().nullish(),
  summary: z.string().optional(),
  error: z.string().optional(),
  output: z.string().optional(),
  exit_code: z.number().int().nullish(),
  signal: z.union([z.string(), z.number()]).nullish(),
  explicitly_killed: z.boolean().optional(),
});

const taskBackgroundedSchema = taskSchema.extend({
  sessionUpdate: z.literal("task_backgrounded"),
});

const taskCompletedSchema = z.looseObject({
  sessionUpdate: z.literal("task_completed"),
  task_snapshot: taskSchema,
});

function readPositive(value: number | undefined): number | undefined {
  return value !== undefined && value > 0 ? value : undefined;
}

function hasPositiveCount(values: ReadonlyArray<number | undefined>): boolean {
  return values.some((value) => (value ?? 0) > 0);
}

/**
 * Normalizes camelCase (`turn_completed` / `_meta.usage`) or snake_case (`response_completed`)
 * usage records. Returns `null` when every count is zero or missing (as `2.0.31` sends on
 * `response_completed`), so zero payloads never overwrite real counts.
 */
export function parseGrokUsage(raw: unknown): ProviderUsage | null {
  const parsed = usagePayloadSchema.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const inputTokens = data.inputTokens ?? data.input_tokens;
  const outputTokens = data.outputTokens ?? data.output_tokens;
  const cachedInputTokens = data.cachedReadTokens ?? data.cache_read_input_tokens;
  const reasoning = data.reasoningTokens ?? data.reasoning_tokens;
  const total = data.totalTokens ?? data.total_tokens;
  if (!hasPositiveCount([inputTokens, outputTokens, cachedInputTokens, reasoning, total])) {
    return null;
  }

  const usage: ProviderUsage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (cachedInputTokens !== undefined) usage.cachedInputTokens = cachedInputTokens;
  return Object.keys(usage).length > 0 ? usage : null;
}

function buildBackgroundTaskItem(
  task: z.infer<typeof taskSchema>,
  status: "running" | "completed" | "failed" | "canceled",
): ProviderTimelineItem {
  const id = `grok-task:${task.task_id}`;
  const label =
    task.monitor_description?.trim() ||
    task.description?.trim() ||
    task.display_command?.trim() ||
    task.command?.trim() ||
    task.task_id;
  const command = task.command ?? task.display_command ?? label;
  const output = status === "running" ? undefined : task.output || task.summary || undefined;
  const exitCode = task.exit_code ?? undefined;
  const detail = {
    type: "shell" as const,
    command,
    ...(output ? { output } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
  if (status === "failed") {
    return {
      id,
      type: "tool_call",
      callId: id,
      name: "BackgroundTask",
      status: "failed",
      error: { message: task.error?.trim() || "Background task failed" },
      detail,
    };
  }
  return {
    id,
    type: "tool_call",
    callId: id,
    name: "BackgroundTask",
    status,
    error: null,
    detail,
  };
}

function completedTaskStatus(
  task: z.infer<typeof taskSchema>,
): "completed" | "failed" | "canceled" {
  if (task.explicitly_killed) return "canceled";
  const failed =
    task.signal != null ||
    Boolean(task.error?.trim()) ||
    (task.exit_code != null && task.exit_code !== 0);
  return failed ? "failed" : "completed";
}

function mapTaskUpdate(rawUpdate: unknown): AcpVendorUpdate | null {
  const backgrounded = taskBackgroundedSchema.safeParse(rawUpdate);
  if (backgrounded.success) {
    return { type: "timeline", item: buildBackgroundTaskItem(backgrounded.data, "running") };
  }
  const completed = taskCompletedSchema.safeParse(rawUpdate);
  if (!completed.success) return null;
  const task = completed.data.task_snapshot;
  return { type: "timeline", item: buildBackgroundTaskItem(task, completedTaskStatus(task)) };
}

/** Handles usage, retry notices, and background task updates from Grok notifications. */
export function mapGrokSessionNotification(
  method: string,
  params: unknown,
  retryCounter: { value: number },
): AcpVendorUpdate | null {
  if (!SESSION_NOTIFICATION_METHODS.has(method) && !TASK_NOTIFICATION_METHODS.has(method)) {
    return null;
  }
  const envelope = envelopeSchema.safeParse(params);
  if (!envelope.success) return null;
  const update = envelope.data.update;

  const taskUpdate = mapTaskUpdate(update);
  if (taskUpdate) return taskUpdate;

  const turnCompleted = turnCompletedSchema.safeParse(update);
  if (turnCompleted.success) {
    const usage = parseGrokUsage(turnCompleted.data.usage);
    if (!usage) return null;
    return {
      type: "usage",
      usage,
      ...(turnCompleted.data.prompt_id ? { turnId: turnCompleted.data.prompt_id } : {}),
    };
  }

  const responseCompleted = responseCompletedSchema.safeParse(update);
  if (responseCompleted.success) {
    const usage = parseGrokUsage(responseCompleted.data.usage);
    return usage ? { type: "usage", usage } : null;
  }

  const retry = retryStateSchema.safeParse(update);
  if (retry.success && retry.data.type === "failed" && retry.data.message?.trim()) {
    return {
      type: "notice",
      notice: {
        id: `grok:retry-failed:${++retryCounter.value}`,
        severity: "error",
        title: "Grok request failed",
        description: retry.data.message.trim(),
      },
    };
  }

  return null;
}

/**
 * Emits turn-end usage from `session/prompt` result `_meta` and maps `HookDenied`
 * cancellations to a failed turn instead of a user cancel.
 *
 * In Grok 2.0.31, `_meta.totalTokens` is the last-call context size while `_meta.usage.*`
 * holds cumulative turn tokens (including subagents).
 */
export function handleGrokTurnEnd(
  context: AcpTurnEndContext,
  getContextWindowMaxTokens: () => number | undefined,
): { state: "failed"; error: ProviderError } | null {
  const parsed = resultMetaSchema.safeParse(context.resultMeta);
  if (parsed.success) {
    const meta = parsed.data;
    const usage: ProviderUsage = {
      ...(parseGrokUsage(meta.usage) ?? parseGrokUsage(meta)),
    };
    const contextUsed = readPositive(meta.totalTokens);
    if (contextUsed !== undefined) {
      usage.contextWindowUsedTokens = contextUsed;
      const maxTokens = positiveInt.safeParse(getContextWindowMaxTokens()).data;
      if (maxTokens !== undefined) {
        usage.contextWindowMaxTokens = maxTokens;
      }
    }
    if (Object.keys(usage).length > 0) {
      context.emit?.({ type: "usage", usage });
    }
    if (meta.cancellationCategory === "HookDenied") {
      const reason = meta.cancellationContext?.reason?.trim();
      return { state: "failed", error: { message: reason || "Blocked by hook" } };
    }
  }
  return null;
}
