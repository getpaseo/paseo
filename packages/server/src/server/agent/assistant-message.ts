import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";

type MessageRow = Pick<AgentTimelineRow, "item" | "turnId">;
type AssistantMessage = Extract<AgentTimelineItem, { type: "assistant_message" }>;

/** A turn or message ID change starts a new reply, including in replayed history. */
export function continuesAssistantMessage(previous: MessageRow, next: MessageRow): boolean {
  return (
    previous.item.type === "assistant_message" &&
    next.item.type === "assistant_message" &&
    previous.turnId === next.turnId &&
    (next.item.messageId === undefined || next.item.messageId === previous.item.messageId)
  );
}

export function lastAssistantMessageText(
  rows: readonly MessageRow[],
  turnId?: string,
): string | null {
  return selectLastAssistantMessage(rows, turnId).text;
}

/**
 * Selects the last assistant message from a chronological page buffer and reports whether an
 * earlier row in the buffer already bounded the reply so older pages cannot add more chunks.
 */
export function selectLastAssistantMessage(
  rows: readonly MessageRow[],
  turnId?: string,
): { text: string | null; complete: boolean } {
  function* newestFirst() {
    const start =
      turnId === undefined
        ? rows.length - 1
        : rows.findLastIndex(
            (row) => row.turnId === turnId && row.item.type === "assistant_message",
          );
    for (let index = start; index >= 0; index--) yield rows[index];
  }
  return scanLastAssistantMessage(newestFirst(), (_row, item) => item.text);
}

function scanLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string,
): { text: string | null; complete: boolean } {
  const chunks: string[] = [];
  let next: { item: AssistantMessage; turnId: string | undefined } | undefined;
  let bounded = false;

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
      bounded = true;
      break;
    }
    if (item.type === "assistant_message") {
      chunks.push(readText(row, item));
      next = { item, turnId };
    }
  }
  return {
    text: chunks.length ? chunks.toReversed().join("") : null,
    complete: bounded,
  };
}

/** The row order lets durable backends load text only for chunks in the selected reply. */
export function readLastAssistantMessage<Row extends MessageRow>(
  newestFirst: Iterable<Row>,
  readText: (row: Row, item: AssistantMessage) => string = (_row, item) => item.text,
): string | null {
  return scanLastAssistantMessage(newestFirst, readText).text;
}
