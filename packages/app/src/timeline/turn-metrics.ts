import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { findTimelineTurnFooter } from "@getpaseo/protocol/timeline-turn";
import { continuesRuntimeTurn, isTurnTrigger } from "@/agent-stream/turn-membership";
import type { StreamItem, TimelinePosition } from "@/types/stream";

/** Runtime metrics prefer the last reply, then the last non-trigger row. */
export function stampCompletedTurnMetrics(
  items: StreamItem[],
  metrics: AgentMetric[] | undefined,
  turnId: string | undefined,
): StreamItem[] {
  if (!metrics || metrics.length === 0) return items;
  const last = lastIndexOfTurn(items, turnId);
  if (last === null) return items;
  const index = findTimelineTurnFooter(rowsEndingAt(items, last));
  if (index === null) return items;
  return replaceAt(items, index, metrics);
}

/** A repeated snapshot can update an earlier row. Resolve the footer after reduction. */
export function stampTimelineTurnMetrics(
  items: StreamItem[],
  epoch: string,
  entries: ReadonlyArray<{ seqEnd: number; turnMetrics?: AgentMetric[] }>,
): StreamItem[] {
  const metricsBySeq = new Map<number, AgentMetric[]>();
  for (const entry of entries) {
    if (entry.turnMetrics && entry.turnMetrics.length > 0) {
      metricsBySeq.set(entry.seqEnd, entry.turnMetrics);
    }
  }
  if (metricsBySeq.size === 0) return items;

  let next = items;
  items.forEach((item, index) => {
    const metrics = metricsBySeq.get(cursorSeqIn(item.timelineCursor, epoch) ?? -1);
    if (!metrics) return;
    let last = index;
    while (last + 1 < items.length && continuesRuntimeTurn(items[last], items[last + 1])) last++;
    const footer = findTimelineTurnFooter(rowsEndingAt(items, last));
    if (footer !== null) next = replaceAt(next, footer, metrics);
  });
  return next;
}

function* rowsEndingAt(items: StreamItem[], last: number) {
  for (let position = last; position >= 0; position--) {
    const item = items[position];
    yield { position, type: item.kind, turnId: item.turnId, isTrigger: isTurnTrigger(item) };
  }
}

function lastIndexOfTurn(items: StreamItem[], turnId: string | undefined): number | null {
  const tail = items.length - 1;
  if (tail < 0) return null;
  if (turnId === undefined) return tail;
  const index = items.findLastIndex((item) => item.turnId === turnId);
  if (index >= 0) return index;
  // Rows from daemons without turn ids belong to the trailing turn. A tail owned by another
  // turn means this turn wrote no rows.
  return items[tail].turnId === undefined ? tail : null;
}

function cursorSeqIn(cursor: TimelinePosition | undefined, epoch: string): number | null {
  return cursor?.epoch === epoch ? cursor.seq : null;
}

/** Returns `items` itself when the row already shows these metrics, so unchanged rows keep identity. */
function replaceAt(items: StreamItem[], index: number, metrics: AgentMetric[]): StreamItem[] {
  const item = items[index];
  if (!item || areMetricsEqual(item.turnMetrics, metrics)) {
    return items;
  }
  const next = [...items];
  next[index] = { ...item, turnMetrics: metrics };
  return next;
}

function areMetricsEqual(left: AgentMetric[] | undefined, right: AgentMetric[]): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every(
      (metric, index) =>
        metric.label === right[index].label &&
        metric.value === right[index].value &&
        metric.tone === right[index].tone,
    )
  );
}
