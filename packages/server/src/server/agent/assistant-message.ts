import { continuesAssistantReply } from "@getpaseo/protocol/timeline-turn";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

type MessageRow = Pick<AgentTimelineRow, "item" | "turnId">;
type AssistantMessage = Extract<AgentTimelineItem, { type: "assistant_message" }>;

export interface AssistantReply {
  seqStart: number;
  text: string;
}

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
  return (
    findAssistantReply(rows, (row) => turnId === undefined || row.turnId === turnId)?.text ?? null
  );
}

export function findAssistantReply<Row extends MessageRow>(
  rows: readonly Row[],
  matches: (row: Row) => boolean,
): { row: Row; text: string } | null {
  function* newestFirst() {
    const start = rows.findLastIndex(
      (row) => row.item.type === "assistant_message" && matches(row),
    );
    for (let index = start; index >= 0; index--) yield rows[index];
  }
  return readLastAssistantMessage(newestFirst());
}

/** The row order lets durable backends load text only for chunks in the selected reply. */
export function readLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string = (_row, item) => item.text,
): { row: Row; text: string } | null {
  const chunks: string[] = [];
  let last: Row | undefined;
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
      last ??= row;
      chunks.push(readText(row, item));
      next = { item, turnId };
    }
  }
  return last ? { row: last, text: chunks.toReversed().join("") } : null;
}
