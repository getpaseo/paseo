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
 * `--since` never ends the walk by itself: an entry keeps its place but carries the time of its
 * latest update, so an older page can hold newer timestamps than the page after it.
 */
export async function readLogHistory(
  client: Pick<DaemonClient, "fetchAgentTimelinePages">,
  agentId: string,
  query: LogHistoryQuery,
  { timeoutMs, catchUp = false }: ReadLogHistoryOptions = {},
): Promise<AgentTimelineItem[]> {
  const { tail, filter, sinceTimestampMs, view } = query;
  if (tail === 0) return [];

  const matches = (entry: FetchAgentTimelinePayload["entries"][number]) =>
    (sinceTimestampMs === undefined || Date.parse(entry.timestamp) >= sinceTimestampMs) &&
    matchesFilter(entry.item, filter);
  const pageOptions: PaseoAgentTimelinePagesOptions = { projection: "projected", timeoutMs };
  // Small pages only when every row counts; a selective query may have to read far back.
  const selective = filter !== undefined || sinceTimestampMs !== undefined;
  const lookBehind = view === "transcript" ? 1 : 0;
  const limit =
    tail === undefined || selective
      ? DEFAULT_TIMELINE_PAGE_LIMIT
      : Math.min(DEFAULT_TIMELINE_PAGE_LIMIT, tail + lookBehind);

  const countSettled = view === "transcript" ? createSettledActivityCounter() : undefined;
  const pages: FetchAgentTimelinePayload["entries"][] = [];
  let covered = 0;
  let newest: FetchAgentTimelinePayload["endCursor"] = null;
  for await (const page of client.fetchAgentTimelinePages(agentId, {
    ...pageOptions,
    direction: "tail",
    limit,
  })) {
    newest ??= page.endCursor;
    const matched = page.entries.filter(matches);
    pages.push(matched);
    if (tail === undefined) continue;
    covered = countSettled
      ? countSettled(matched.map((entry) => entry.item))
      : covered + matched.length;
    if (covered >= tail) break;
  }
  let entries = pages.toReversed().flat();

  if (catchUp && pages.length > 1 && newest) {
    const rows = new Map(entries.map((entry) => [entry.seqStart, entry]));
    for await (const page of client.fetchAgentTimelinePages(agentId, {
      ...pageOptions,
      direction: "after",
      cursor: newest,
    })) {
      for (const entry of page.entries.filter(matches)) rows.set(entry.seqStart, entry);
    }
    entries = [...rows.values()].sort((left, right) => left.seqStart - right.seqStart);
  }

  return entries.map((entry) => entry.item);
}
