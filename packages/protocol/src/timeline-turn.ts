/** Canonical run identity wins over trigger-shaped rows steered into that run. */
export function continuesTimelineTurn(
  previousTurnId: string | undefined,
  nextTurnId: string | undefined,
  nextIsTrigger: boolean,
): boolean {
  if (previousTurnId !== undefined && nextTurnId !== undefined) {
    return previousTurnId === nextTurnId;
  }
  // Missing IDs cannot recover historical batching or steering. Each visible
  // trigger deterministically starts a turn in both paging and presentation.
  return !nextIsTrigger;
}

/** Where one assistant message ends: a turn or message ID change starts a new reply. */
export function continuesAssistantReply(
  previous: { turnId?: string; messageId?: string },
  next: { turnId?: string; messageId?: string },
): boolean {
  return (
    previous.turnId === next.turnId &&
    (next.messageId === undefined || next.messageId === previous.messageId)
  );
}

/** Tool calls the daemon projects from prompts it delivered: schedules, messages, notifications. */
const DELIVERED_PROMPT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "heartbeat",
  "agent_message",
  "agent_finished",
  "agent_errored",
  "agent_needs_permission",
  "agent_closed",
]);

const PROVIDER_IMAGE_MESSAGE_ID_PREFIX = "tool-image:";

/** Synthetic message ID for assistant-image rows materialized from a tool call output. */
export function createProviderImageMessageId(
  toolCallId: string | null | undefined,
  imageIndex = 0,
): string | undefined {
  const normalized = toolCallId?.trim();
  if (!normalized) {
    return undefined;
  }
  return `${PROVIDER_IMAGE_MESSAGE_ID_PREFIX}${normalized}:${imageIndex}`;
}

/** Whether a timeline message ID was emitted for a materialized tool-output image. */
export function isProviderImageMessageId(messageId: string | null | undefined): boolean {
  return typeof messageId === "string" && messageId.startsWith(PROVIDER_IMAGE_MESSAGE_ID_PREFIX);
}

export function isTimelineTurnTrigger(item: { type: string; name?: string }): boolean {
  return (
    item.type === "user_message" ||
    item.type === "provider_switch" ||
    (item.type === "tool_call" &&
      item.name !== undefined &&
      DELIVERED_PROMPT_TOOL_NAMES.has(item.name))
  );
}

/** Extend a known metrics position through untagged appends, never into another tagged run. */
export function continuesMetricTurn(
  originTurnId: string | undefined,
  nextTurnId: string | undefined,
  nextIsTrigger: boolean,
): boolean {
  if (nextTurnId !== undefined) return nextTurnId === originTurnId;
  return !nextIsTrigger;
}

interface TimelineTurnRow {
  position: number;
  turnId: string | undefined;
  isTrigger: boolean;
  type: string;
}

/**
 * Scan newest first, stopping at the first reply or runtime turn boundary.
 * Positions are local to the caller (an array index or a stored sequence).
 */
export function findTimelineTurnFooter(rows: Iterable<TimelineTurnRow>): number | null {
  let next: TimelineTurnRow | undefined;
  let runtimeId: string | undefined;
  let fallback: number | null = null;
  for (const row of rows) {
    if (next && !continuesTimelineTurn(row.turnId, next.turnId, next.isTrigger)) break;
    const tagged = runtimeId !== undefined && row.turnId !== undefined;
    if (tagged && row.turnId !== runtimeId) break;
    runtimeId ??= row.turnId;
    if (row.type === "assistant_message") return row.position;
    if (!row.isTrigger) fallback ??= row.position;
    next = row;
  }
  return fallback;
}
