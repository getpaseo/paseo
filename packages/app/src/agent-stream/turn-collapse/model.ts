import {
  continuesProjectedTrigger,
  isTurnBoundary,
  isTurnTrigger,
  turnSource,
} from "../turn-membership";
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

/** The turn still running, and the ids of the calls the reader could have opened inside it. */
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
  /** The latest turn while it is running. Its rows render flat and fold when it ends. */
  liveTurn: LiveTurnInfo | null;
}

export interface CollapseTurnsInput {
  tail: StreamItem[];
  /** The latest turn is still producing output, so it stays unfolded. */
  isLatestTurnOpen: boolean;
  expandedHostIds: ReadonlySet<string>;
  /** Turns that ended with a tool call or group open; they stay as they ran. */
  unfoldedHostIds: ReadonlySet<string>;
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
  tools: OverviewSummary,
  previous: TurnSummaryItem | undefined,
): TurnSummaryItem {
  if (
    previous &&
    previous.expanded === expanded &&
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
    tools,
  };
}

function staysVisibleWhenCollapsed(item: StreamItem): boolean {
  const { kind } = turnSource(item);
  return isTurnTrigger(item) || kind === "compaction" || kind === "provider_switch";
}

function canHostSummary(item: StreamItem): boolean {
  return (
    item.kind === "user_message" ||
    item.kind === "tool_call" ||
    (item.kind === "plugin" && isTurnTrigger(item))
  );
}

/**
 * The folded rows that stay in the chat: mid-turn messages, lifecycle events, and the first
 * reply after each message a person sent mid-turn. Agents answer a steer in passing and keep
 * working, so that answer is rarely the turn's last message; folding it would hide it above the
 * question. Replies after delivered notifications stay folded, since they narrate work.
 */
function findRowsKeptVisible(folded: readonly StreamItem[]): ReadonlySet<string> {
  const kept = new Set<string>();
  // A transformer can split one reply into several cards; keep every card of a kept reply.
  const keptMessageIds = new Set<string>();
  let awaitingAnswer = false;
  for (const item of folded) {
    const source = item.kind === "plugin" ? item.source : item;
    const isMidTurnMessage = source?.kind === "user_message";
    if (isMidTurnMessage || staysVisibleWhenCollapsed(item)) {
      kept.add(item.id);
      if (isMidTurnMessage) awaitingAnswer = true;
      continue;
    }
    if (!getAssistantReply(item)) continue;
    const messageId = getStreamItemMessageId(item);
    if (awaitingAnswer) {
      keptMessageIds.add(messageId);
      awaitingAnswer = false;
    }
    if (keptMessageIds.has(messageId)) kept.add(item.id);
  }
  return kept;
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

function collectCallIds(
  items: readonly StreamItem[],
  getGroupedCalls: CollapseTurnsInput["getGroupedCalls"],
): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool_call" && item.kind !== "thought") continue;
    if (isTurnTrigger(item)) continue;
    ids.add(item.id);
    for (const call of getGroupedCalls(item.id) ?? []) ids.add(call.id);
  }
  return [...ids];
}

/**
 * Folds each answered turn behind a summary row under its user message: everything the agent
 * did before its last message collapses into that row, and the last message stays in the chat.
 * Mid-turn messages and the reply that answers each of them stay in the chat too.
 * A turn folds only once it is complete, its user message is loaded, and it sent messages or
 * called tools before its reply. Reasoning is revealed only when the turn opens. The running
 * turn is not folded; it reports the calls inside it so the view can leave it as it ran when
 * the reader had one open.
 */
export function collapseTurns(input: CollapseTurnsInput): TurnCollapse {
  const { tail } = input;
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
    const hasHost = host && canHostSummary(host);
    if (hasHost && !isClosed) {
      liveTurn = {
        hostId: host.id,
        callIds: collectCallIds(tail.slice(runStart, runEnd), input.getGroupedCalls),
      };
    }
    const replyIndex = findLastReplyIndex(tail, runStart, runEnd);
    if (!hasHost || !isClosed || replyIndex <= runStart || input.unfoldedHostIds.has(host.id)) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const folded = tail.slice(runStart, replyIndex);
    const tools = summarizeTurn(folded, input.getGroupedCalls);
    const keptIds = findRowsKeptVisible(folded);
    if (
      !hasWork(tools) &&
      !folded.some((item) => !keptIds.has(item.id) && getAssistantReply(item))
    ) {
      output.push(...tail.slice(runStart, runEnd));
      return;
    }
    const expanded = input.expandedHostIds.has(host.id);
    const summary = summaryRow(
      host,
      expanded,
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
    for (const item of revealed) {
      if (keptIds.has(item.id)) continue;
      hostIdByFoldedMessageId.set(getStreamItemMessageId(item), host.id);
      if (expanded) nestedItemIds.add(item.id);
      else hostIdByHiddenRowId.set(item.id, host.id);
    }
    output.push(summary, ...(expanded ? revealed : folded.filter((item) => keptIds.has(item.id))));
    output.push(...tail.slice(replyIndex, runEnd));
  };

  for (let index = 0; index < tail.length; index += 1) {
    const item = tail[index]!;
    const previous = tail[index - 1] ?? null;
    if (index === runStart && previous && continuesProjectedTrigger(previous, item)) {
      output.push(item);
      runStart = index + 1;
      continue;
    }
    if (!(index === 0 && isTurnTrigger(item)) && !isTurnBoundary(previous, item)) continue;
    flushRun(index);
    output.push(item);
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
      liveTurn,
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
