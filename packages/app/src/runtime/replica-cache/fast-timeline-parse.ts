import type {
  AgentMetric,
  ToolCallDetail,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import type { AgentTimelineCursorState } from "@/stores/session-store";
import type { UnsettledTurn } from "@/timeline/turn-liveness";
import type { AgentToolCallData, StreamItem, TimelinePosition } from "@/types/stream";
import type { CachedTimeline } from "./index";

type JsonObject = Record<string, unknown>;

interface FastItemBase {
  id: string;
  timelineCursor?: TimelinePosition;
  turnId?: string;
  turnMetrics?: AgentMetric[];
  timestamp: Date;
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNullableString(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === "string";
}

// Fast ISO-8601 check: Date.prototype.toISOString() always has 'T' at index 10 and >= 20 chars.
function parseIsoDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length < 20 || value.charCodeAt(10) !== 84) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function parseAnchoredCursor(
  value: unknown,
): { ok: true; value?: TimelinePosition } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (!isRecord(value)) return { ok: false };
  if (typeof value.epoch !== "string" || !isNonNegInt(value.seq) || !isNonNegInt(value.anchorSeq)) {
    return { ok: false };
  }
  return {
    ok: true,
    value: { epoch: value.epoch, seq: value.seq, anchorSeq: value.anchorSeq },
  };
}

function parseRange(
  value: unknown,
): { ok: true; value: AgentTimelineCursorState | null } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (!isRecord(value)) return { ok: false };
  if (
    typeof value.epoch !== "string" ||
    !isNonNegInt(value.startSeq) ||
    !isNonNegInt(value.endSeq) ||
    (value.activeSegmentStartSeq !== undefined && !isNonNegInt(value.activeSegmentStartSeq))
  ) {
    return { ok: false };
  }
  for (const key in value) {
    if (
      key !== "epoch" &&
      key !== "startSeq" &&
      key !== "endSeq" &&
      key !== "activeSegmentStartSeq"
    ) {
      return { ok: false };
    }
  }
  return {
    ok: true,
    value: {
      epoch: value.epoch,
      startSeq: value.startSeq,
      endSeq: value.endSeq,
      ...(value.activeSegmentStartSeq !== undefined
        ? { activeSegmentStartSeq: value.activeSegmentStartSeq }
        : {}),
    },
  };
}

function parseUnsettledTurn(value: unknown): { ok: true; value?: UnsettledTurn } | { ok: false } {
  if (value === undefined) return { ok: true };
  if (!isRecord(value)) return { ok: false };
  for (const key in value) {
    if (key !== "turnId" && key !== "startedAt") return { ok: false };
  }
  if (value.turnId !== null && typeof value.turnId !== "string") return { ok: false };
  if (value.startedAt === null) {
    return { ok: true, value: { turnId: value.turnId, startedAt: null } };
  }
  const startedAt = parseIsoDate(value.startedAt);
  if (!startedAt) return { ok: false };
  return { ok: true, value: { turnId: value.turnId, startedAt } };
}

function isValidMetrics(value: unknown): value is AgentMetric[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    if (!isRecord(entry) || typeof entry.label !== "string" || typeof entry.value !== "string") {
      return false;
    }
    if (
      entry.tone !== undefined &&
      entry.tone !== "default" &&
      entry.tone !== "ok" &&
      entry.tone !== "warning" &&
      entry.tone !== "danger"
    ) {
      return false;
    }
  }
  return true;
}

function isValidAuthor(value: unknown): value is UserMessageAuthor {
  return (
    isRecord(value) &&
    typeof value.accountId === "string" &&
    typeof value.label === "string" &&
    isOptionalNullableString(value.avatarRevision)
  );
}

function isValidToolDetail(detail: unknown): detail is ToolCallDetail {
  if (!isRecord(detail) || typeof detail.type !== "string") return false;
  switch (detail.type) {
    case "shell":
      return typeof detail.command === "string";
    case "read":
    case "edit":
    case "write":
      return typeof detail.filePath === "string";
    case "search":
      return typeof detail.query === "string";
    case "fetch":
      return typeof detail.url === "string";
    case "plan":
      return typeof detail.text === "string";
    case "sub_agent":
    case "plain_text":
      return true;
    case "unknown":
      return "input" in detail && "output" in detail;
    case "worktree_setup":
      return (
        typeof detail.worktreePath === "string" &&
        typeof detail.branchName === "string" &&
        typeof detail.log === "string" &&
        Array.isArray(detail.commands)
      );
    default:
      return false;
  }
}

function isValidMcpIdentity(value: unknown): value is NonNullable<AgentToolCallData["mcp"]> {
  return isRecord(value) && typeof value.server === "string" && typeof value.tool === "string";
}

function parseToolOptionalFields(
  rawTool: JsonObject,
): Pick<AgentToolCallData, "mcp" | "metadata" | "agentMessage"> | null {
  if (rawTool.mcp !== undefined && !isValidMcpIdentity(rawTool.mcp)) return null;
  if (rawTool.metadata !== undefined && !isRecord(rawTool.metadata)) return null;
  if (rawTool.agentMessage !== undefined && !isRecord(rawTool.agentMessage)) return null;
  return {
    ...(isValidMcpIdentity(rawTool.mcp) ? { mcp: rawTool.mcp } : {}),
    ...(isRecord(rawTool.metadata)
      ? { metadata: rawTool.metadata as AgentToolCallData["metadata"] }
      : {}),
    ...(isRecord(rawTool.agentMessage)
      ? { agentMessage: rawTool.agentMessage as unknown as AgentToolCallData["agentMessage"] }
      : {}),
  };
}

function parseToolCallData(provider: string, rawTool: unknown): AgentToolCallData | null {
  if (!isRecord(rawTool) || rawTool.type !== "tool_call") return null;
  if (typeof rawTool.callId !== "string" || typeof rawTool.name !== "string") return null;
  if (!isValidToolDetail(rawTool.detail)) return null;
  const optional = parseToolOptionalFields(rawTool);
  if (!optional) return null;

  const base = {
    provider,
    callId: rawTool.callId,
    name: rawTool.name,
    detail: rawTool.detail,
    ...optional,
  };
  const status = rawTool.status;
  if (status === "running" || status === "completed" || status === "canceled") {
    return rawTool.error === null ? { ...base, status, error: null } : null;
  }
  if (status === "failed") {
    return rawTool.error !== null && rawTool.error !== undefined
      ? { ...base, status: "failed", error: rawTool.error }
      : null;
  }
  return null;
}

function parseUserMessageItem(base: FastItemBase, rawItem: JsonObject): StreamItem | null {
  if (
    typeof rawItem.text !== "string" ||
    !isOptionalString(rawItem.clientMessageId) ||
    !isOptionalString(rawItem.messageId) ||
    (rawItem.author !== undefined && !isValidAuthor(rawItem.author))
  ) {
    return null;
  }
  // COMPAT(userMessageRowId): mirror storedUserMessageRowId in index.ts.
  const id =
    rawItem.clientMessageId && rawItem.id === rawItem.messageId ? rawItem.clientMessageId : base.id;
  return {
    ...base,
    id,
    kind: "user_message",
    ...(rawItem.clientMessageId ? { clientMessageId: rawItem.clientMessageId } : {}),
    ...(rawItem.messageId ? { messageId: rawItem.messageId } : {}),
    text: rawItem.text,
    ...(rawItem.author ? { author: rawItem.author } : {}),
  };
}

function parseAssistantMessageItem(base: FastItemBase, rawItem: JsonObject): StreamItem | null {
  // Reject old caches containing display fragments; let async fallback refetch complete text.
  if (
    typeof rawItem.text !== "string" ||
    !isOptionalString(rawItem.messageId) ||
    "fragments" in rawItem
  ) {
    return null;
  }
  return {
    ...base,
    kind: "assistant_message",
    ...(rawItem.messageId ? { messageId: rawItem.messageId } : {}),
    text: rawItem.text,
  };
}

function parseFastTimelineItem(
  rawItem: unknown,
  parseRareItem: (raw: unknown) => StreamItem | null,
): StreamItem | null {
  if (!isRecord(rawItem) || typeof rawItem.id !== "string") return null;
  const timestamp = parseIsoDate(rawItem.timestamp);
  if (!timestamp) return null;
  const cursor = parseAnchoredCursor(rawItem.timelineCursor);
  if (!cursor.ok) return null;
  if (!isOptionalString(rawItem.turnId)) return null;
  if (rawItem.turnMetrics !== undefined && !isValidMetrics(rawItem.turnMetrics)) return null;

  const base: FastItemBase = {
    id: rawItem.id,
    ...(cursor.value ? { timelineCursor: cursor.value } : {}),
    ...(rawItem.turnId ? { turnId: rawItem.turnId } : {}),
    ...(rawItem.turnMetrics ? { turnMetrics: rawItem.turnMetrics } : {}),
    timestamp,
  };

  switch (rawItem.kind) {
    case "user_message":
      return parseUserMessageItem(base, rawItem);
    case "assistant_message":
      return parseAssistantMessageItem(base, rawItem);
    case "thought":
      return typeof rawItem.text === "string" &&
        (rawItem.status === "loading" || rawItem.status === "ready")
        ? { ...base, kind: "thought", text: rawItem.text, status: rawItem.status }
        : null;
    case "tool_call": {
      if (typeof rawItem.provider !== "string") return null;
      const data = parseToolCallData(rawItem.provider, rawItem.item);
      return data ? { ...base, kind: "tool_call", payload: { source: "agent", data } } : null;
    }
    default:
      // Rare item kinds reuse the canonical Zod schema so only the 4 hot kinds carry custom checks.
      return parseRareItem(rawItem);
  }
}

/**
 * Fast-path structural parser for synchronous press-path timeline reads.
 * Returns `undefined` on any malformed, legacy, or unexpected shape so callers fall back to
 * async `readTimeline()` (which runs full Zod validation and deletes corrupt rows).
 */
export function parseTimelinePayloadFast(
  payload: string,
  agentId: string,
  parseRareItem: (raw: unknown) => StreamItem | null,
): CachedTimeline | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isRecord(raw)) return undefined;
  for (const key in raw) {
    if (
      key !== "agentId" &&
      key !== "items" &&
      key !== "range" &&
      key !== "hasOlder" &&
      key !== "unsettledTurn"
    ) {
      return undefined;
    }
  }
  if (raw.agentId !== agentId || typeof raw.hasOlder !== "boolean" || !Array.isArray(raw.items)) {
    return undefined;
  }
  const range = parseRange(raw.range);
  if (!range.ok) return undefined;
  const unsettledTurn = parseUnsettledTurn(raw.unsettledTurn);
  if (!unsettledTurn.ok) return undefined;

  const items: StreamItem[] = [];
  for (let i = 0; i < raw.items.length; i += 1) {
    const item = parseFastTimelineItem(raw.items[i], parseRareItem);
    if (!item) return undefined;
    items.push(item);
  }

  return {
    agentId,
    items,
    range: range.value,
    hasOlder: raw.hasOlder,
    ...(unsettledTurn.value ? { unsettledTurn: unsettledTurn.value } : {}),
  };
}
