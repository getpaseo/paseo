import type { AgentQueueSummary, QueuedAgentMessagePayload } from "./messages.js";

export function queuedMessageFirstLine(text: string): string {
  return text.split(/[\n\r\u2028\u2029]/, 1)[0] ?? "";
}

export function summarizeAgentQueue(queue: {
  held: boolean;
  items: readonly QueuedAgentMessagePayload[];
}): AgentQueueSummary {
  return {
    held: queue.held,
    items: queue.items.map((item, index) => {
      const held = item.state === "queued" && queue.held && item.held;
      return {
        position: index + 1,
        messageId: item.id,
        state: held ? "held" : item.state,
        source: item.sender,
        firstLine: queuedMessageFirstLine(item.text),
      };
    }),
  };
}
