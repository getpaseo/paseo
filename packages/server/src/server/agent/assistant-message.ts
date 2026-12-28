import { continuesAssistantReply } from "@getpaseo/protocol/timeline-turn";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

type MessageRow = Pick<AgentTimelineRow, "item" | "turnId">;
type AssistantMessage = Extract<AgentTimelineItem, { type: "assistant_message" }>;

/** Applies to replayed history as well. */
export function continuesAssistantMessage(previous: MessageRow, next: MessageRow): boolean {
  return (
    previous.item.type === "assistant_message" &&
    next.item.type === "assistant_message" &&
    continuesAssistantReply(
      { turnId: previous.turnId, messageId: previous.item.messageId },
      { turnId: next.turnId, messageId: next.item.messageId },
    )
  );
}

export function lastAssistantMessageText(
  rows: readonly MessageRow[],
  turnId?: string,
): string | null {
  function* newestFirst() {
    const start =
      turnId === undefined
        ? rows.length - 1
        : rows.findLastIndex(
            (row) => row.turnId === turnId && row.item.type === "assistant_message",
          );
    for (let index = start; index >= 0; index--) yield rows[index];
  }
  return readLastAssistantMessage(newestFirst());
}

/** The row order lets durable backends load text only for chunks in the selected reply. */
export function readLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string = (_row, item) => item.text,
): string | null {
  const chunks: string[] = [];
  let next: { item: AssistantMessage; turnId: string | undefined } | undefined;

  for (const row of newestFirst) {
    const { item, turnId } = row;
    if (next && !continuesAssistantMessage(row, next)) {
      // A notice can interrupt a stream. Only a matching message ID can join chunks across it.
      if (
        item.type === "notification" &&
        next.item.messageId !== undefined &&
        (turnId === undefined || turnId === next.turnId)
      ) {
        continue;
      }
      break;
    }
    if (item.type === "assistant_message") {
      chunks.push(readText(row, item));
      next = { item, turnId };
    }
  }
  return chunks.length ? chunks.toReversed().join("") : null;
}
