import { isGroupableToolCall } from "@/tool-calls/detail-level/grouping";
import type { StreamItem } from "@/types/stream";
import { isTurnBoundary } from "./turn-membership";

/**
 * Put this turn's operations beside the latest one so the normal group and
 * its details sheet include earlier calls, even across assistant updates.
 * This only changes the open turn's display. The source timeline stays in order.
 */
export function gatherActiveSteps(rows: StreamItem[], autoExpandReasoning = false): StreamItem[] {
  let first = rows.length;
  let last = -1;
  let count = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (isGroupableToolCall(row, autoExpandReasoning)) {
      if (last < 0) last = i;
      first = i;
      count++;
    }
    if (isTurnBoundary(rows[i - 1] ?? null, row)) break;
  }
  if (count < 2 || last - first + 1 === count) return rows;
  const messages = rows.slice(0, first);
  const steps: StreamItem[] = [];
  for (let i = first; i <= last; i++) {
    const row = rows[i]!;
    if (isGroupableToolCall(row, autoExpandReasoning)) steps.push(row);
    else messages.push(row);
  }
  return messages.concat(steps, rows.slice(last + 1));
}
