import { isTurnBoundary, isTurnTrigger } from "../turn-membership";
import {
  getStreamItemMessageId,
  getAssistantReply,
  type StreamItem,
  type ThoughtItem,
  type TimelinePosition,
  type ToolCallItem,
  type TurnSummaryItem,
} from "@/types/stream";
import { summarizeToolCalls, type OverviewSummary } from "@/tool-calls/detail-level/overview/model";

export interface LiveTurnInfo {
  hostId: string;
  callIds: readonly string[];
}

export interface TurnCollapse {
  tail: StreamItem[];
  /** Rows of expanded turns, which render inside the turn's indent rail. */
  nestedItemIds: ReadonlySet<string>;
  /** The host of the turn a folded message belongs to, for surfaces that must reveal it. */
  hostIdByFoldedMessageId: ReadonlyMap<string, string>;
  /** Mounted rows replaced by a closed turn's host, for preserving the reading position. */
  hostIdByHiddenRowId: ReadonlyMap<string, string>;
  /**
   * The summary rows by host. A mounted row renders again only when its item changes, so a fold
   * keeps the previous row object for a turn whose work and open state are unchanged.
   */
  summaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
  /** Currently running turn that has a live turn summary mounted. */
  liveTurn: LiveTurnInfo | null;
}

export interface CollapseTurnsInput {
  tail: StreamItem[];
  /** Streaming head items used to detect whether the tail's trailing reply was superseded. */
  head?: readonly StreamItem[];
  /** The latest turn is still producing output; mounts an expanded live turn rail once work starts. */
  isLatestTurnOpen: boolean;
  expandedHostIds: ReadonlySet<string>;
  /** Hosts manually collapsed by the user while the turn is still running. */
  collapsedLiveHostIds?: ReadonlySet<string>;
  /** The calls a tool-call group row stands for; undefined for a single call. */
  getGroupedCalls: (itemId: string) => readonly (ToolCallItem | ThoughtItem)[] | undefined;
  /** The previous fold of the same history, whose unchanged summary rows are reused. */
  previousSummaryRowsByHostId: ReadonlyMap<string, TurnSummaryItem>;
}

const EMPTY_IDS: ReadonlySet<string> = new Set();
const EMPTY_ROWS: ReadonlyMap<string, TurnSummaryItem> = new Map();
const EMPTY_HOSTS: ReadonlyMap<string, string> = new Map();

function summarizeTurn(
  items: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): OverviewSummary {
  const calls: (ToolCallItem | ThoughtItem)[] = [];
  const countedSources = new Set<string>();
  for (const item of items) {
    const source = item.kind === "plugin" ? item.source : item;
    if (!source || (source.kind !== "tool_call" && source.kind !== "thought")) continue;
    if (isTurnTrigger(source) || countedSources.has(source.id)) continue;
    // One source tool call can render as several plugin cards.
    countedSources.add(source.id);
    calls.push(...(getGroupedCalls(source.id) ?? [source]));
  }
  return summarizeToolCalls(calls);
}

function hasWork(tools: OverviewSummary): boolean {
  const { paseoActions, thoughtCount: _thoughtCount, ...counts } = tools;
  return Object.keys(paseoActions).length > 0 || Object.values(counts).some((count) => count > 0);
}

function hasSameWork(a: OverviewSummary, b: OverviewSummary): boolean {
  const { paseoActions: actionsA, ...countsA } = a;
  const { paseoActions: actionsB, ...countsB } = b;
  return hasSameCounts(countsA, countsB) && hasSameCounts(actionsA, actionsB);
}

function hasSamePosition(a: TimelinePosition | undefined, b: TimelinePosition | undefined) {
  return a === b || (a !== undefined && b !== undefined && a.epoch === b.epoch && a.seq === b.seq);
}

function hasSameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function summaryRow(
  host: StreamItem,
  expanded: boolean,
  isLive: boolean,
  tools: OverviewSummary,
  previous: TurnSummaryItem | undefined,
): TurnSummaryItem {
  if (
    previous &&
    previous.expanded === expanded &&
    Boolean(previous.isLive) === isLive &&
    hasSameWork(previous.tools, tools) &&
    hasSamePosition(previous.timelineCursor, host.timelineCursor)
  ) {
    return previous;
  }
  return {
    kind: "turn_summary",
    id: `turn-summary:${host.id}`,
    // The row stands at its host's place in the timeline, so the reading position over it
    // still resolves to the turn's prompt.
    ...(host.timelineCursor !== undefined ? { timelineCursor: host.timelineCursor } : {}),
    ...(host.turnId !== undefined ? { turnId: host.turnId } : {}),
    timestamp: host.timestamp,
    hostId: host.id,
    expanded,
    ...(isLive ? { isLive: true } : {}),
    tools,
  };
}

function staysVisibleWhenCollapsed(item: StreamItem): boolean {
  return isTurnTrigger(item) || item.kind === "compaction" || item.kind === "provider_switch";
}

function findLastReplyIndex(tail: StreamItem[], start: number, end: number): number {
  for (let index = end - 1; index >= start; index -= 1) {
    const item = tail[index]!;
    if (!getAssistantReply(item)) continue;
    const messageId = getStreamItemMessageId(item);
    // A transformer can split one reply into several cards; keep the whole reply visible.
    while (index > start) {
      const previous = tail[index - 1]!;
      if (!getAssistantReply(previous) || getStreamItemMessageId(previous) !== messageId) break;
      index -= 1;
    }
    return index;
  }
  return -1;
}

export function doesHeadSupersedeReply(
  replyMessageId: string,
  head: readonly StreamItem[],
): boolean {
  return head.some((headItem) => {
    if (getAssistantReply(headItem)) {
      return getStreamItemMessageId(headItem) !== replyMessageId;
    }
    return (
      (headItem.kind === "tool_call" && !isTurnTrigger(headItem)) || headItem.kind === "thought"
    );
  });
}

/**
 * While a turn is running, we cannot know which assistant message will be final,
 * but everything before a tool call or newer assistant message is guaranteed intermediate work.
 * Keeps a trailing assistant reply outside at the bottom unless superseded by newer work or
 * another assistant message in `head`.
 */
function findOpenTurnSplitIndex(
  tail: readonly StreamItem[],
  start: number,
  end: number,
  head: readonly StreamItem[],
): number {
  for (let index = end - 1; index >= start; index -= 1) {
    const item = tail[index]!;
    if (getAssistantReply(item)) {
      const messageId = getStreamItemMessageId(item);
      let replyStart = index;
      while (replyStart > start) {
        const previous = tail[replyStart - 1]!;
        if (!getAssistantReply(previous) || getStreamItemMessageId(previous) !== messageId) break;
        replyStart -= 1;
      }
      return doesHeadSupersedeReply(messageId, head) ? end : replyStart;
    }
    if ((item.kind === "tool_call" && !isTurnTrigger(item)) || item.kind === "thought") {
      return end;
    }
  }
  return end;
}

function indexTurnFoldedItems(input: {
  revealed: readonly StreamItem[];
  hostId: string;
  expanded: boolean;
  isLive: boolean;
  hostIdByFoldedMessageId: Map<string, string>;
  nestedItemIds: Set<string>;
  hostIdByHiddenRowId: Map<string, string>;
}): string[] {
  const liveCallIds: string[] = [];
  for (const item of input.revealed) {
    if (staysVisibleWhenCollapsed(item)) continue;
    if (input.isLive && (item.kind === "tool_call" || item.kind === "thought")) {
      liveCallIds.push(item.id);
    }
    input.hostIdByFoldedMessageId.set(getStreamItemMessageId(item), input.hostId);
    if (input.expanded) input.nestedItemIds.add(item.id);
    else input.hostIdByHiddenRowId.set(item.id, input.hostId);
  }
  return liveCallIds;
}

/**
 * Folds each answered turn behind a summary row under its user message: everything the agent
 * did before its last message collapses into that row, and the last message stays in the chat.
 * While a turn is still running (`isLatestTurnOpen`), once work or a superseded reply appears, the
 * summary row mounts expanded right beneath its host so intermediate work stays inside the rail and
 * the latest reply stays outside at the bottom.
 */
export function collapseTurns(input: CollapseTurnsInput): TurnCollapse {
  const { tail } = input;
  const head = input.head ?? [];
  const output: StreamItem[] = [];
  const summaryRowsByHostId = new Map<string, TurnSummaryItem>();
  const nestedItemIds = new Set<string>();
  const hostIdByFoldedMessageId = new Map<string, string>();
  const hostIdByHiddenRowId = new Map<string, string>();
  let liveTurn: LiveTurnInfo | null = null;

  let runStart = 0;
  const flushRun = (runEnd: number) => {
    const host = tail[runStart - 1];
    const isClosed = runEnd < tail.length || !input.isLatestTurnOpen;
    if (!host || (host.kind !== "user_message" && host.kind !== "tool_call")) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const splitIndex = isClosed
      ? findLastReplyIndex(tail, runStart, runEnd)
      : findOpenTurnSplitIndex(tail, runStart, runEnd, head);
    if (splitIndex <= runStart) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const folded = tail.slice(runStart, splitIndex);
    const tools = summarizeTurn(folded, input.getGroupedCalls);
    if (!hasWork(tools) && !folded.some((item) => getAssistantReply(item))) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const isLive = !isClosed;
    const expanded = isLive
      ? !input.collapsedLiveHostIds?.has(host.id)
      : input.expandedHostIds.has(host.id);
    const summary = summaryRow(
      host,
      expanded,
      isLive,
      tools,
      input.previousSummaryRowsByHostId.get(host.id),
    );
    summaryRowsByHostId.set(host.id, summary);
    const revealed = expanded
      ? folded.flatMap<StreamItem>((item) =>
          item.kind === "tool_call" || item.kind === "thought"
            ? [...(input.getGroupedCalls(item.id) ?? [item])]
            : [item],
        )
      : folded;
    const liveCallIds = indexTurnFoldedItems({
      revealed,
      hostId: host.id,
      expanded,
      isLive,
      hostIdByFoldedMessageId,
      nestedItemIds,
      hostIdByHiddenRowId,
    });
    if (isLive) {
      liveTurn = { hostId: host.id, callIds: liveCallIds };
    }
    output.push(
      summary,
      ...(expanded ? revealed : folded.filter((item) => staysVisibleWhenCollapsed(item))),
    );
    output.push(...tail.slice(splitIndex, runEnd));
  };

  for (let index = 0; index < tail.length; index += 1) {
    if (
      !(index === 0 && isTurnTrigger(tail[index]!)) &&
      !isTurnBoundary(tail[index - 1] ?? null, tail[index] ?? null)
    )
      continue;
    flushRun(index);
    output.push(tail[index]!);
    runStart = index + 1;
  }
  flushRun(tail.length);

  if (summaryRowsByHostId.size === 0) {
    return {
      tail,
      nestedItemIds: EMPTY_IDS,
      hostIdByFoldedMessageId: EMPTY_HOSTS,
      hostIdByHiddenRowId: EMPTY_HOSTS,
      summaryRowsByHostId: EMPTY_ROWS,
      liveTurn: null,
    };
  }
  return {
    tail: output,
    nestedItemIds,
    hostIdByFoldedMessageId,
    hostIdByHiddenRowId,
    summaryRowsByHostId,
    liveTurn,
  };
}
