import { createHash } from "node:crypto";

import type { AgentTimelineItem } from "../../agent-sdk-types.js";

const TASK_NOTIFICATION_MARKER = "<task-notification>";
const TASK_NOTIFICATION_CLOSE_MARKER = "</task-notification>";

const TAG_TOOL_USE_ID_HYPHEN = /<tool-use-id>\s*([\s\S]*?)\s*<\/tool-use-id>/i;
const TAG_TOOL_USE_ID_UNDERSCORE = /<tool_use_id>\s*([\s\S]*?)\s*<\/tool_use_id>/i;
const TAG_STATUS = /<status>\s*([\s\S]*?)\s*<\/status>/i;
const TAG_SUMMARY = /<summary>\s*([\s\S]*?)\s*<\/summary>/i;
const TAG_OUTPUT_FILE_HYPHEN = /<output-file>\s*([\s\S]*?)\s*<\/output-file>/i;
const TAG_OUTPUT_FILE_UNDERSCORE = /<output_file>\s*([\s\S]*?)\s*<\/output_file>/i;
const TASK_ID_TAG_PATTERN = /<task-id>([\s\S]*?)<\/task-id>/gi;
const REPLAY_WRAPPER_TAG_PATTERN = /<\/?task-notification>/gi;
const REPLAY_KNOWN_FIELD_TAG_PATTERN =
  /<(task-id|tool-use-id|tool_use_id|status|summary|output-file|output_file)>[\s\S]*?<\/\1>/gi;

export interface TaskNotificationEnvelope {
  notificationId?: string | undefined;
  messageId: string | null;
  taskIds: string[];
  toolUseId: string | null;
  status: string | null;
  summary: string | null;
  outputFile: string | null;
  rawText: string | null;
}

export interface MapTaskNotificationUserContentToToolCallInput {
  content?: unknown;
  messageId?: string | null | undefined;
  notificationId?: string | undefined;
}

interface TaskNotificationHistoryRecord {
  notificationId?: string;
  type?: string;
  operation?: string;
  subtype?: string;
  uuid?: string;
  message_id?: string;
  task_id?: string;
  tool_use_id?: string;
  origin?: unknown;
  status?: string;
  summary?: string;
  output_file?: string;
  content?: string;
  message?: { content?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

type TaskNotificationLifecycle =
  | { status: "completed"; error: null }
  | { status: "failed"; error: unknown }
  | { status: "canceled"; error: null };

export interface TaskNotificationSystemMessageLike {
  type: "system";
  subtype: "task_notification";
  uuid?: string;
  task_id?: string;
  status?: "completed" | "failed" | "stopped";
  summary?: string;
  output_file?: string;
  content?: string;
}

interface BuildTaskNotificationStatusInput {
  status: string | null;
  summary: string | null;
}

type TaskNotificationToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hasTaskNotificationOrigin(origin: unknown): boolean {
  return isRecord(origin) && origin.kind === "task-notification";
}

function validateTaskNotificationHistoryRecord(
  record: Record<string, unknown>,
): TaskNotificationHistoryRecord | null {
  if (
    !isOptionalString(record.notificationId) ||
    !isOptionalString(record.type) ||
    !isOptionalString(record.operation) ||
    !isOptionalString(record.subtype) ||
    !isOptionalString(record.uuid) ||
    !isOptionalString(record.message_id) ||
    !isOptionalString(record.task_id) ||
    !isOptionalString(record.tool_use_id) ||
    !isOptionalString(record.status) ||
    !isOptionalString(record.summary) ||
    !isOptionalString(record.output_file) ||
    !isOptionalString(record.content)
  ) {
    return null;
  }
  const message = record.message;
  if (message !== undefined && !isRecord(message)) {
    return null;
  }
  return record as TaskNotificationHistoryRecord;
}

function hasTaskNotificationInUserContentBlocks(blocks: readonly unknown[]): boolean {
  let hasMarker = false;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!isRecord(block)) {
      return false;
    }
    const text = block.text;
    if (text !== undefined && typeof text !== "string") {
      return false;
    }
    const input = block.input;
    if (input !== undefined && typeof input !== "string") {
      return false;
    }
    if (
      !hasMarker &&
      ((typeof text === "string" && text.includes(TASK_NOTIFICATION_MARKER)) ||
        (typeof input === "string" && input.includes(TASK_NOTIFICATION_MARKER)))
    ) {
      hasMarker = true;
    }
  }
  return hasMarker;
}

function joinValidatedUserContentBlocks(blocks: readonly unknown[]): string | null {
  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as Record<string, unknown>;
    const text = toNonEmptyString(block.text);
    if (text) {
      parts.push(text);
    }
    const input = toNonEmptyString(block.input);
    if (input) {
      parts.push(input);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

function extractTaskNotificationUserContentText(content: unknown): string | null {
  if (typeof content === "string") {
    return content.includes(TASK_NOTIFICATION_MARKER) ? content.trim() : null;
  }
  if (!Array.isArray(content) || !hasTaskNotificationInUserContentBlocks(content)) {
    return null;
  }
  return joinValidatedUserContentBlocks(content);
}

function readTaskNotificationTagValue(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  if (!match) {
    return null;
  }
  return toNonEmptyString(match[1]);
}

function readTaskNotificationTaskIds(rawText: string | null, structuredTaskId?: string): string[] {
  const taskIds: string[] = [];
  const taskId = toNonEmptyString(structuredTaskId);
  if (taskId) taskIds.push(taskId);
  if (rawText) {
    for (const match of rawText.matchAll(TASK_ID_TAG_PATTERN)) {
      const taggedTaskId = toNonEmptyString(match[1]);
      if (taggedTaskId && !taskIds.includes(taggedTaskId)) {
        taskIds.push(taggedTaskId);
      }
    }
  }
  return taskIds;
}

function buildUserContentEnvelope(
  rawText: string,
  messageId: string | null | undefined,
  notificationId: string | undefined,
): TaskNotificationEnvelope {
  return {
    notificationId,
    messageId: toNonEmptyString(messageId),
    taskIds: readTaskNotificationTaskIds(rawText),
    toolUseId:
      readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_HYPHEN) ??
      readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_UNDERSCORE),
    status: readTaskNotificationTagValue(rawText, TAG_STATUS),
    summary: readTaskNotificationTagValue(rawText, TAG_SUMMARY),
    outputFile:
      readTaskNotificationTagValue(rawText, TAG_OUTPUT_FILE_HYPHEN) ??
      readTaskNotificationTagValue(rawText, TAG_OUTPUT_FILE_UNDERSCORE),
    rawText,
  };
}

function buildSystemRecordEnvelope(
  systemRecord: TaskNotificationHistoryRecord,
): TaskNotificationEnvelope {
  const rawText = toNonEmptyString(systemRecord.content);
  return {
    notificationId: systemRecord.notificationId,
    messageId: toNonEmptyString(systemRecord.uuid) ?? toNonEmptyString(systemRecord.message_id),
    taskIds: readTaskNotificationTaskIds(rawText, systemRecord.task_id),
    toolUseId:
      toNonEmptyString(systemRecord.tool_use_id) ??
      (rawText
        ? (readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_HYPHEN) ??
          readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_UNDERSCORE))
        : null),
    status:
      toNonEmptyString(systemRecord.status) ??
      (rawText ? readTaskNotificationTagValue(rawText, TAG_STATUS) : null),
    summary:
      toNonEmptyString(systemRecord.summary) ??
      (rawText ? readTaskNotificationTagValue(rawText, TAG_SUMMARY) : null),
    outputFile:
      toNonEmptyString(systemRecord.output_file) ??
      (rawText
        ? (readTaskNotificationTagValue(rawText, TAG_OUTPUT_FILE_HYPHEN) ??
          readTaskNotificationTagValue(rawText, TAG_OUTPUT_FILE_UNDERSCORE))
        : null),
    rawText,
  };
}

function parseTaskNotificationFromUserContent(
  input: MapTaskNotificationUserContentToToolCallInput,
): TaskNotificationEnvelope | null {
  if (!isRecord(input)) {
    return null;
  }
  const messageId = input.messageId;
  if (messageId !== undefined && messageId !== null && typeof messageId !== "string") {
    return null;
  }
  const notificationId = input.notificationId;
  if (notificationId !== undefined && typeof notificationId !== "string") {
    return null;
  }

  const rawText = extractTaskNotificationUserContentText(input.content);
  if (rawText === null) {
    return null;
  }

  return buildUserContentEnvelope(rawText, messageId, notificationId);
}

function parseTaskNotificationFromSystemRecord(record: unknown): TaskNotificationEnvelope | null {
  if (!isRecord(record)) {
    return null;
  }
  const type = record.type;
  if (type === "system") {
    if (record.subtype !== "task_notification") {
      return null;
    }
  } else if (type === "queue-operation") {
    if (typeof record.content !== "string" || !record.content.includes(TASK_NOTIFICATION_MARKER)) {
      return null;
    }
  } else {
    return null;
  }

  const systemRecord = validateTaskNotificationHistoryRecord(record);
  if (!systemRecord) {
    return null;
  }
  return buildSystemRecordEnvelope(systemRecord);
}

/** Normalize notification identity for one transcript traversal. Queue bookkeeping and delivery
 * are separate records of the same occurrence; each source counts repeated identical bodies
 * independently so the second event is not merged with the first. */
export async function* assignTaskNotificationReplayIds<T>(
  entries: AsyncIterable<T>,
): AsyncGenerator<T> {
  const occurrences = new Map<string, Map<string, number>>();
  for await (const entry of entries) {
    if (!isRecord(entry)) {
      yield entry;
      continue;
    }
    const type = entry.type;
    let envelope: TaskNotificationEnvelope | null = null;
    let source: string | null = null;
    if (type === "user") {
      const message = entry.message;
      if (isRecord(message)) {
        const rawText = extractTaskNotificationUserContentText(message.content);
        if (rawText !== null && validateTaskNotificationHistoryRecord(entry) !== null) {
          envelope = buildUserContentEnvelope(rawText, undefined, undefined);
          source = "user";
        }
      }
    } else if (type === "system") {
      if (entry.subtype === "task_notification") {
        const validated = validateTaskNotificationHistoryRecord(entry);
        if (validated !== null) {
          envelope = buildSystemRecordEnvelope(validated);
          source = "system";
        }
      }
    } else if (type === "queue-operation") {
      if (typeof entry.content === "string" && entry.content.includes(TASK_NOTIFICATION_MARKER)) {
        const validated = validateTaskNotificationHistoryRecord(entry);
        if (validated !== null) {
          envelope = buildSystemRecordEnvelope(validated);
          source = `queue-${validated.operation}`;
        }
      }
    }

    if (!envelope || envelope.taskIds.length === 0 || source === null) {
      yield entry;
      continue;
    }
    const signature = taskNotificationReplaySignature(envelope);
    let counts = occurrences.get(signature);
    if (!counts) {
      counts = new Map<string, number>();
      occurrences.set(signature, counts);
    }
    const occurrence = (counts.get(source) ?? 0) + 1;
    counts.set(source, occurrence);
    yield { ...entry, notificationId: `task_notification_${signature}_${occurrence}` };
  }
}

function taskNotificationReplaySignature(envelope: TaskNotificationEnvelope): string {
  // Known fields are canonical across XML user/queue records and structured system records.
  // Keep the remaining body too: Monitor events share a summary but carry different <event>s.
  const remainder = (envelope.rawText ?? "")
    .replace(REPLAY_WRAPPER_TAG_PATTERN, "")
    .replace(REPLAY_KNOWN_FIELD_TAG_PATTERN, "")
    .trim();
  return createHash("sha1")
    .update(
      JSON.stringify([
        envelope.taskIds.length > 1 ? envelope.taskIds : (envelope.taskIds[0] ?? null),
        envelope.toolUseId,
        envelope.status,
        envelope.summary,
        envelope.outputFile,
        remainder,
      ]),
    )
    .digest("hex");
}

function normalizeTaskNotificationCallIdSegment(segment: string): string | null {
  const normalized = segment.trim().replace(/[^a-zA-Z0-9._:-]+/g, "_");
  return normalized.length > 0 ? normalized : null;
}

function buildTaskNotificationCallId(envelope: TaskNotificationEnvelope): string {
  if (envelope.notificationId) return envelope.notificationId;
  const messageSegment = envelope.messageId
    ? normalizeTaskNotificationCallIdSegment(envelope.messageId)
    : null;
  if (messageSegment) return `task_notification_${messageSegment}`;

  const [taskId] = envelope.taskIds;
  const taskSegment = taskId ? normalizeTaskNotificationCallIdSegment(taskId) : null;
  if (taskSegment) return `task_notification_${taskSegment}`;

  const seed =
    [envelope.status, envelope.summary, envelope.outputFile, envelope.rawText]
      .filter((value): value is string => typeof value === "string")
      .join("|") || "task_notification";
  const digest = createHash("sha1").update(seed).digest("hex").slice(0, 12);
  return `task_notification_${digest}`;
}

function buildTaskNotificationLabel(envelope: TaskNotificationEnvelope): string {
  if (envelope.summary) {
    return envelope.summary;
  }
  if (envelope.status) {
    return `Background task ${envelope.status.toLowerCase()}`;
  }
  return "Background task notification";
}

function buildTaskNotificationStatus(
  input: BuildTaskNotificationStatusInput,
): TaskNotificationLifecycle {
  const normalizedStatus = input.status?.toLowerCase() ?? null;
  if (normalizedStatus === "failed" || normalizedStatus === "error") {
    return {
      status: "failed",
      error: { message: input.summary ?? "Background task failed" },
    };
  }
  if (normalizedStatus === "canceled" || normalizedStatus === "cancelled") {
    return { status: "canceled", error: null };
  }
  return { status: "completed", error: null };
}

function toTaskNotificationToolCall(
  envelope: TaskNotificationEnvelope,
): TaskNotificationToolCallItem {
  const lifecycle = buildTaskNotificationStatus({
    status: envelope.status,
    summary: envelope.summary,
  });
  const label = buildTaskNotificationLabel(envelope);
  const detailText = envelope.rawText ?? envelope.summary ?? undefined;
  const [taskId] = envelope.taskIds;
  const metadata: Record<string, unknown> = {
    synthetic: true,
    source: "claude_task_notification",
    ...(taskId ? { taskId } : {}),
    ...(envelope.toolUseId ? { toolUseId: envelope.toolUseId } : {}),
    ...(envelope.status ? { status: envelope.status } : {}),
    ...(envelope.outputFile ? { outputFile: envelope.outputFile } : {}),
  };

  const base = {
    type: "tool_call" as const,
    callId: buildTaskNotificationCallId(envelope),
    name: "task_notification",
    detail: {
      type: "plain_text" as const,
      label,
      icon: "wrench" as const,
      ...(detailText ? { text: detailText } : {}),
    },
    metadata,
  };

  if (lifecycle.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: lifecycle.error,
    };
  }
  if (lifecycle.status === "canceled") {
    return {
      ...base,
      status: "canceled",
      error: null,
    };
  }

  return {
    ...base,
    status: "completed",
    error: null,
  };
}

export function isTaskNotificationUserContent(content: unknown): boolean {
  if (typeof content === "string") {
    return content.includes(TASK_NOTIFICATION_MARKER);
  }
  if (!Array.isArray(content)) {
    return false;
  }
  return hasTaskNotificationInUserContentBlocks(content);
}

export function mapTaskNotificationUserContentToToolCall(
  input: MapTaskNotificationUserContentToToolCallInput,
): TaskNotificationToolCallItem | null {
  const parsed = parseTaskNotificationFromUserContent(input);
  if (!parsed) {
    return null;
  }
  return toTaskNotificationToolCall(parsed);
}

export function mapTaskNotificationSystemRecordToToolCall(
  record: unknown,
): TaskNotificationToolCallItem | null {
  const parsed = parseTaskNotificationFromSystemRecord(record);
  if (!parsed) {
    return null;
  }
  return toTaskNotificationToolCall(parsed);
}

export function readTaskNotificationToolUseIdFromHistoryRecord(record: unknown): string | null {
  if (!isRecord(record)) {
    return null;
  }
  const type = record.type;
  if (type === "user") {
    const message = record.message;
    if (!isRecord(message)) {
      return null;
    }
    const rawText = extractTaskNotificationUserContentText(message.content);
    if (rawText === null) {
      return null;
    }
    if (validateTaskNotificationHistoryRecord(record) === null) {
      return null;
    }
    return (
      readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_HYPHEN) ??
      readTaskNotificationTagValue(rawText, TAG_TOOL_USE_ID_UNDERSCORE)
    );
  }
  if (type === "system" || type === "queue-operation") {
    return parseTaskNotificationFromSystemRecord(record)?.toolUseId ?? null;
  }
  return null;
}

export function readTaskNotificationOutcomeFromHistoryRecord(
  record: unknown,
): TaskNotificationEnvelope | null {
  if (!isRecord(record)) {
    return null;
  }
  const type = record.type;
  if (type === "user") {
    if (!hasTaskNotificationOrigin(record.origin)) {
      return null;
    }
    const message = record.message;
    if (!isRecord(message)) {
      return null;
    }
    const rawText = extractTaskNotificationUserContentText(message.content);
    if (rawText === null) {
      return null;
    }
    const validated = validateTaskNotificationHistoryRecord(record);
    if (validated === null) {
      return null;
    }
    return buildUserContentEnvelope(rawText, validated.uuid ?? validated.message_id, undefined);
  }
  if (type === "queue-operation") {
    if (typeof record.content !== "string") {
      return null;
    }
    const trimmed = record.content.trim();
    if (
      !trimmed.startsWith(TASK_NOTIFICATION_MARKER) ||
      !trimmed.endsWith(TASK_NOTIFICATION_CLOSE_MARKER)
    ) {
      return null;
    }
    const validated = validateTaskNotificationHistoryRecord(record);
    if (validated === null) {
      return null;
    }
    return buildSystemRecordEnvelope(validated);
  }
  if (type === "system") {
    if (record.subtype !== "task_notification") {
      return null;
    }
    const validated = validateTaskNotificationHistoryRecord(record);
    if (validated === null) {
      return null;
    }
    return buildSystemRecordEnvelope(validated);
  }
  return null;
}

export function coerceTaskNotificationHistoryRecordToSystemMessage(
  record: unknown,
): TaskNotificationSystemMessageLike | null {
  const parsed = parseTaskNotificationFromSystemRecord(record);
  if (!parsed) {
    return null;
  }

  const normalizedStatus = parsed.status?.toLowerCase() ?? null;
  let status: "failed" | "stopped" | "completed";
  if (normalizedStatus === "failed" || normalizedStatus === "error") {
    status = "failed";
  } else if (normalizedStatus === "canceled" || normalizedStatus === "cancelled") {
    status = "stopped";
  } else {
    status = "completed";
  }

  const [taskId] = parsed.taskIds;
  return {
    type: "system",
    subtype: "task_notification",
    ...(parsed.messageId ? { uuid: parsed.messageId } : {}),
    ...(taskId ? { task_id: taskId } : {}),
    status,
    ...(parsed.summary ? { summary: parsed.summary } : {}),
    ...(parsed.outputFile ? { output_file: parsed.outputFile } : {}),
    ...(parsed.rawText ? { content: parsed.rawText } : {}),
  };
}
