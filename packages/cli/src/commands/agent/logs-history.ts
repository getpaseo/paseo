import {
  DEFAULT_TIMELINE_PAGE_LIMIT,
  type DaemonClient,
  type FetchAgentTimelinePayload,
  type PaseoAgentTimelinePagesOptions,
} from "@getpaseo/client/internal/daemon-client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  createSettledActivityCounter,
  projectAgentActivityItems,
} from "@getpaseo/server/agent-activity";

/** What `--tail` counts: raw timeline items (`--json`) or curated transcript entries. */
export type LogView = "items" | "transcript";

type TimelineEntry = FetchAgentTimelinePayload["entries"][number];

export interface LogHistoryQuery {
  tail: number | undefined;
  filter: string | undefined;
  sinceTimestampMs: number | undefined;
  view: LogView;
}

export interface ReadLogHistoryOptions {
  timeoutMs?: number;
  /** Also read what arrived while older pages were being read, for a caller about to follow. */
  catchUp?: boolean;
}

export function matchesFilter(item: AgentTimelineItem, filter?: string): boolean {
  if (!filter) return true;

  const filterLower = filter.toLowerCase();
  const type = item.type.toLowerCase();

  switch (filterLower) {
    case "tools":
      return type === "tool_call";
    case "text":
      return type === "user_message" || type === "assistant_message" || type === "reasoning";
    case "errors":
      return type === "error";
    case "permissions":
      // Permissions might be in tool_call status or a separate event type
      return type.includes("permission");
    default:
      // If filter doesn't match predefined types, match against the actual type
      return type.includes(filterLower);
  }
}

/** The entries `--tail` keeps, as the view counts them. */
export function selectLogTail(
  items: readonly AgentTimelineItem[],
  tail: number | undefined,
  view: LogView,
): AgentTimelineItem[] {
  if (tail === 0) return [];
  const entries = view === "transcript" ? projectAgentActivityItems(items) : [...items];
  return tail === undefined ? entries : entries.slice(-tail);
}

/**
 * Matching history, oldest first, read newest page first only as far back as `tail` needs.
 *
 * An entry keeps its place but carries the time of its latest update, so a tool call that started
 * long before `--since` can finish after it. Once a whole page is older than `--since`, reading
 * forward from that page finds those entries by their updates instead of walking to the start.
 */
export async function readLogHistory(
  client: Pick<DaemonClient, "fetchAgentTimelinePages">,
  agentId: string,
  query: LogHistoryQuery,
  { timeoutMs, catchUp = false }: ReadLogHistoryOptions = {},
): Promise<AgentTimelineItem[]> {
  const { tail, filter, sinceTimestampMs, view } = query;
  if (tail === 0) return [];

  const isRecent = (entry: TimelineEntry) =>
    sinceTimestampMs === undefined || Date.parse(entry.timestamp) >= sinceTimestampMs;
  const matches = (entry: TimelineEntry) => isRecent(entry) && matchesFilter(entry.item, filter);
  const pageOptions: PaseoAgentTimelinePagesOptions = { projection: "projected", timeoutMs };
  // Small pages only when every row counts; a selective query may have to read far back.
  const selective = filter !== undefined || sinceTimestampMs !== undefined;
  const lookBehind = view === "transcript" ? 1 : 0;
  const limit =
    tail === undefined || selective
      ? DEFAULT_TIMELINE_PAGE_LIMIT
      : Math.min(DEFAULT_TIMELINE_PAGE_LIMIT, tail + lookBehind);

  const countSettled = view === "transcript" ? createSettledActivityCounter() : undefined;
  const rows = new Map<number, TimelineEntry>();
  let pagesRead = 0;
  let covered = 0;
  let newest: FetchAgentTimelinePayload["endCursor"] = null;
  let cutoff: FetchAgentTimelinePayload["startCursor"] = null;
  for await (const page of client.fetchAgentTimelinePages(agentId, {
    ...pageOptions,
    direction: "tail",
    limit,
  })) {
    newest ??= page.endCursor;
    const matched = page.entries.filter(matches);
    for (const entry of matched) rows.set(entry.seqStart, entry);
    pagesRead += 1;
    if (tail !== undefined) {
      covered = countSettled
        ? countSettled(matched.map((entry) => entry.item))
        : covered + matched.length;
      if (covered >= tail) break;
    }
    // A page can come back empty when this client cannot show its rows. That says nothing about time.
    if (page.hasOlder && page.entries.length > 0 && !page.entries.some(isRecent)) {
      cutoff = page.startCursor;
      break;
    }
  }

  const forwardFrom = cutoff ?? (catchUp && pagesRead > 1 ? newest : null);
  if (forwardFrom) {
    for await (const page of client.fetchAgentTimelinePages(agentId, {
      ...pageOptions,
      direction: "after",
      cursor: forwardFrom,
    })) {
      removeRewoundRows(rows, page.retirements);
      for (const entry of page.entries.filter(matches)) rows.set(entry.seqStart, entry);
    }
  }

  return [...rows.values()]
    .sort((left, right) => left.seqStart - right.seqStart)
    .map((entry) => entry.item);
}

/** A rewind keeps the epoch, so rows read before it would otherwise stay in the output. */
function removeRewoundRows(
  rows: Map<number, TimelineEntry>,
  retirements: FetchAgentTimelinePayload["retirements"] = [],
): void {
  for (const { seq, retireFromSeq } of retirements) {
    for (const seqStart of rows.keys()) {
      if (seqStart >= retireFromSeq && seqStart < seq) rows.delete(seqStart);
    }
  }
}
