import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { continuesMetricTurn, findTimelineTurnFooter } from "@getpaseo/protocol/timeline-turn";
import { isTurnTrigger } from "@/agent-stream/turn-membership";
import type { StreamItem, TimelinePosition } from "@/types/stream";

/** Runtime metrics prefer the last reply, then the last non-trigger row. */
export function stampCompletedTurnMetrics(
  items: StreamItem[],
  metrics: AgentMetric[] | undefined,
  turnId: string | undefined,
): StreamItem[] {
  if (!metrics || metrics.length === 0) return items;
  const index = lastIndexOfTurn(items, turnId);
  if (index === null) return items;
  return stampRuntimeFooter(items, index, metrics);
}

export interface TimelineMetricsEntry {
  seqStart: number;
  seqEnd: number;
  turnId?: string;
  turnMetrics?: AgentMetric[];
}

/** A repeated snapshot can update an earlier row. Resolve the footer after reduction. */
export function stampTimelineTurnMetrics(
  items: StreamItem[],
  epoch: string,
  entries: readonly TimelineMetricsEntry[],
): StreamItem[] {
  const metricsBySeq = new Map<number, TimelineMetricsEntry>();
  for (const entry of entries) {
    if (entry.turnMetrics && entry.turnMetrics.length > 0) {
      metricsBySeq.set(entry.seqEnd, entry);
    }
  }
  if (metricsBySeq.size === 0) return items;

  let next = items;
  items.forEach((item, index) => {
    const stamp = metricsBySeq.get(cursorSeqIn(item.timelineCursor, epoch) ?? -1);
    if (!stamp?.turnMetrics) return;
    // A snapshot can update a row above its own prompt. Locate the event in
    // canonical order before resolving the visible footer of that run.
    for (let i = index + 1; i < items.length; i++) {
      const cursor = items[i].timelineCursor;
      const withinSnapshot = cursor?.epoch === epoch && cursor.anchorSeq <= stamp.seqStart;
      if (!withinSnapshot) break;
      if (stamp.turnId === undefined || items[i].turnId === stamp.turnId) index = i;
    }
    next = stampRuntimeFooter(next, index, stamp.turnMetrics);
  });
  return next;
}

// A tagged row or stamped snapshot identifies the run. Untagged plugin cards
// can follow it before the next trigger, even when the daemon stamped an earlier row.
function stampRuntimeFooter(
  items: StreamItem[],
  index: number,
  metrics: AgentMetric[],
): StreamItem[] {
  let last = index;
  while (last + 1 < items.length) {
    const next = items[last + 1];
    if (!continuesMetricTurn(items[index].turnId, next.turnId, isTurnTrigger(next))) break;
    last++;
  }
  const footer = findTimelineTurnFooter(rowsEndingAt(items, last));
  if (footer === null) return items;
  return replaceAt(items, footer, metrics);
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
