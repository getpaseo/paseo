import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import type { TurnTiming } from "@/timeline/turn-time";
import { getAssistantReply, type StreamItem } from "@/types/stream";
import { getAssistantMessageSpacing, getGapBetweenStreamItems } from "./spacing";
import type { StreamFrameChildOrder, StreamStrategy } from "./strategy";
import {
  continuesResponse,
  continuesTurn,
  isTurnTrigger,
  turnSource,
  isResponseBoundary,
} from "./turn-membership";

export type StreamToolSequence = "single" | "first" | "middle" | "last" | "none";

export interface TurnFooterHost {
  itemId: string;
  items: StreamItem[];
  timing?: TurnTiming;
  turnMetrics?: AgentMetric[];
  startIndex: number;
}

export interface StreamLayoutItem {
  item: StreamItem;
  aboveItem: StreamItem | null;
  belowItem: StreamItem | null;
  gapBelow: number;
  assistantSpacing: "default" | "compactTop" | "compactBottom" | "compactBoth";
  completedFooter: TurnFooterHost | null;
  toolSequence: StreamToolSequence;
  isFirstInUserGroup: boolean;
  isLastInUserGroup: boolean;
  isLastInToolSequence: boolean;
  frameOrder: StreamFrameChildOrder;
  phase: "streaming" | "complete";
}

export interface StreamLayout {
  history: StreamLayoutItem[];
  liveHead: StreamLayoutItem[];
  auxiliaryTurnFooter: TurnFooterHost | null;
}

export interface StreamLayoutInput {
  strategy: StreamStrategy;
  isTurnActive: boolean;
  history: StreamItem[];
  liveHead: StreamItem[];
  timingByItemId: Map<string, TurnTiming>;
}

interface LayoutSegmentInput {
  strategy: StreamStrategy;
  items: StreamItem[];
  timingByItemId: Map<string, TurnTiming>;
  auxiliaryTurnFooter: TurnFooterHost | null;
  hasAuxiliaryFooter: boolean;
  frameOrder: StreamFrameChildOrder;
  boundaryIndex: number | null;
  boundaryAboveItem: StreamItem | null;
  boundaryBelowItem: StreamItem | null;
  boundaryAboveItems: StreamItem[] | null;
  boundaryAboveIndex: number | null;
  phase: "streaming" | "complete";
}

interface TurnFooterSource {
  item: StreamItem;
  items: StreamItem[];
  index: number;
}

function createTurnFooterHost(input: {
  item: StreamItem;
  items: StreamItem[];
  index: number;
  timingByItemId: Map<string, TurnTiming>;
}): TurnFooterHost {
  const { turnMetrics } = turnSource(input.item);
  return {
    itemId: input.item.id,
    items: input.items,
    timing: input.timingByItemId.get(input.item.id),
    ...(turnMetrics ? { turnMetrics } : {}),
    startIndex: input.index,
  };
}

function findTurnFooterSource(input: {
  strategy: StreamStrategy;
  items: StreamItem[];
  startIndex: number;
  boundaryAboveItems?: StreamItem[] | null;
  boundaryAboveIndex?: number | null;
}): TurnFooterSource | null {
  let fallback: TurnFooterSource | null = null;
  let items = input.items;
  let index = input.startIndex;
  let canCrossBoundary = true;
  let laterItem: StreamItem | null = null;

  while (true) {
    for (
      ;
      index >= 0 && index < items.length;
      index = input.strategy.getNeighborIndex(index, "above")
    ) {
      const item = items[index];
      if (!item || (laterItem && !continuesResponse(item, laterItem))) {
        return fallback;
      }
      if (getAssistantReply(item)) {
        return { item, items, index };
      }
      if (!fallback && !isTurnTrigger(item)) fallback = { item, items, index };
      laterItem = item;
    }

    if (
      !canCrossBoundary ||
      !input.boundaryAboveItems ||
      input.boundaryAboveIndex === null ||
      input.boundaryAboveIndex === undefined
    ) {
      return fallback;
    }

    items = input.boundaryAboveItems;
    index = input.boundaryAboveIndex;
    canCrossBoundary = false;
  }
}

function resolveAuxiliaryTurnFooter(input: StreamLayoutInput): TurnFooterHost | null {
  if (input.isTurnActive) {
    return null;
  }

  const footerItems = input.liveHead.length > 0 ? input.liveHead : input.history;
  const latestIndex = input.strategy.getLatestItemIndex(footerItems);
  if (latestIndex === null) {
    return null;
  }

  const source = findTurnFooterSource({
    strategy: input.strategy,
    items: footerItems,
    startIndex: latestIndex,
    boundaryAboveItems: input.liveHead.length ? input.history : null,
    boundaryAboveIndex: input.strategy.getHistoryLiveBoundaryIndex(input.history),
  });
  if (!source) {
    return null;
  }

  return createTurnFooterHost({
    item: source.item,
    items: source.items,
    index: source.index,
    timingByItemId: input.timingByItemId,
  });
}

function resolveCompletedFooter(input: {
  strategy: StreamStrategy;
  items: StreamItem[];
  index: number;
  item: StreamItem;
  belowItem: StreamItem | null;
  timingByItemId: Map<string, TurnTiming>;
  auxiliaryTurnFooter: TurnFooterHost | null;
  boundaryAboveItems: StreamItem[] | null;
  boundaryAboveIndex: number | null;
}): TurnFooterHost | null {
  if (!isResponseBoundary(input.item, input.belowItem)) {
    return null;
  }

  const source = findTurnFooterSource({
    strategy: input.strategy,
    items: input.items,
    startIndex: input.index,
    boundaryAboveItems: input.boundaryAboveItems,
    boundaryAboveIndex: input.boundaryAboveIndex,
  });
  if (!source || input.auxiliaryTurnFooter?.itemId === source.item.id) {
    return null;
  }
  return createTurnFooterHost({
    item: source.item,
    items: source.items,
    index: source.index,
    timingByItemId: input.timingByItemId,
  });
}

function isToolSequenceItem(
  item: StreamItem | null,
): item is Extract<StreamItem, { kind: "tool_call" | "thought" | "todo_list" }> {
  return item?.kind === "tool_call" || item?.kind === "thought" || item?.kind === "todo_list";
}

function getToolSequence(input: {
  item: StreamItem;
  aboveItem: StreamItem | null;
  belowItem: StreamItem | null;
}): StreamToolSequence {
  if (!isToolSequenceItem(input.item)) {
    return "none";
  }

  const hasAbove =
    isToolSequenceItem(input.aboveItem) && continuesTurn(input.aboveItem, input.item);
  const hasBelow =
    isToolSequenceItem(input.belowItem) && continuesTurn(input.item, input.belowItem);
  if (hasAbove && hasBelow) {
    return "middle";
  }
  if (hasAbove) {
    return "last";
  }
  if (hasBelow) {
    return "first";
  }
  return "single";
}

function getSegmentNeighbor(input: {
  strategy: StreamStrategy;
  items: StreamItem[];
  index: number;
  relation: "above" | "below";
  boundaryIndex: number | null;
  boundaryItem: StreamItem | null;
}): StreamItem | null {
  const neighbor = input.strategy.getNeighborItem(input.items, input.index, input.relation);
  if (neighbor) {
    return neighbor;
  }
  if (input.index === input.boundaryIndex) {
    return input.boundaryItem;
  }
  return null;
}

// Last layout emitted for each stream item. A row only rerenders when its layout item identity
// changes, so an item whose render-relevant layout is unchanged must keep its previous object even
// when the surrounding array was rebuilt (a new row shifts every index in a newest-first list).
const previousLayoutItemByStreamItem = new WeakMap<StreamItem, StreamLayoutItem>();

function areTurnFooterHostsEqual(
  left: TurnFooterHost | null,
  right: TurnFooterHost | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.itemId === right.itemId &&
    left.timing === right.timing &&
    left.turnMetrics === right.turnMetrics &&
    left.startIndex === right.startIndex &&
    left.items === right.items
  );
}

function areLayoutItemsEquivalent(previous: StreamLayoutItem, next: StreamLayoutItem): boolean {
  return (
    previous.item === next.item &&
    previous.aboveItem === next.aboveItem &&
    previous.belowItem === next.belowItem &&
    previous.gapBelow === next.gapBelow &&
    previous.assistantSpacing === next.assistantSpacing &&
    areTurnFooterHostsEqual(previous.completedFooter, next.completedFooter) &&
    previous.toolSequence === next.toolSequence &&
    previous.isFirstInUserGroup === next.isFirstInUserGroup &&
    previous.isLastInUserGroup === next.isLastInUserGroup &&
    previous.isLastInToolSequence === next.isLastInToolSequence &&
    previous.frameOrder === next.frameOrder &&
    previous.phase === next.phase
  );
}

function shareLayoutItem(next: StreamLayoutItem): StreamLayoutItem {
  const previous = previousLayoutItemByStreamItem.get(next.item);
  if (previous && areLayoutItemsEquivalent(previous, next)) {
    return previous;
  }
  previousLayoutItemByStreamItem.set(next.item, next);
  return next;
}

function layoutSegment(input: LayoutSegmentInput): StreamLayoutItem[] {
  return input.items.map((item, index) => layoutSegmentItem(input, item, index));
}

function layoutSegmentItem(
  input: LayoutSegmentInput,
  item: StreamItem,
  index: number,
): StreamLayoutItem {
  const aboveItem = getSegmentNeighbor({
    strategy: input.strategy,
    items: input.items,
    index,
    relation: "above",
    boundaryIndex: input.boundaryIndex,
    boundaryItem: input.boundaryAboveItem,
  });
  const belowItem = getSegmentNeighbor({
    strategy: input.strategy,
    items: input.items,
    index,
    relation: "below",
    boundaryIndex: input.boundaryIndex,
    boundaryItem: input.boundaryBelowItem,
  });
  const completedFooter = resolveCompletedFooter({
    strategy: input.strategy,
    items: input.items,
    index,
    item,
    belowItem,
    timingByItemId: input.timingByItemId,
    auxiliaryTurnFooter: input.auxiliaryTurnFooter,
    boundaryAboveItems: input.boundaryAboveItems,
    boundaryAboveIndex: input.boundaryAboveIndex,
  });
  const assistantSpacing = getAssistantMessageSpacing({
    item,
    hasFooterBelow: completedFooter !== null || (input.hasAuxiliaryFooter && belowItem === null),
  });

  return shareLayoutItem({
    item,
    aboveItem,
    belowItem,
    gapBelow: completedFooter ? 0 : getGapBetweenStreamItems(item, belowItem),
    assistantSpacing,
    completedFooter,
    toolSequence: getToolSequence({ item, aboveItem, belowItem }),
    isFirstInUserGroup: item.kind === "user_message" && aboveItem?.kind !== "user_message",
    isLastInUserGroup: item.kind === "user_message" && belowItem?.kind !== "user_message",
    isLastInToolSequence:
      isToolSequenceItem(item) &&
      !(isToolSequenceItem(belowItem) && continuesTurn(item, belowItem)),
    frameOrder: input.frameOrder,
    phase: input.phase,
  });
}

// Keyed by history array identity; stores the hot-path last entry as raw scalars for zero-alloc
// cache hits across text-chunk flushes, with a collision-free string-keyed Map fallback.
interface HistoryLayoutCacheEntry {
  frameOrder: StreamLayoutInput["strategy"] extends { getFrameChildOrder: () => infer T }
    ? T
    : never;
  historyBoundaryIndex: number | null;
  hasLive: boolean;
  liveId: string | undefined;
  liveKind: StreamItem["kind"] | undefined;
  liveTurnId: string | undefined;
  liveEpoch: number | string | undefined;
  liveAnchorSeq: number | undefined;
  auxItemId: string | null;
  hasAuxiliaryFooter: boolean;
  result: StreamLayoutItem[];
  byKey: Map<string, StreamLayoutItem[]> | undefined;
}

const historyLayoutCache = new WeakMap<StreamItem[], HistoryLayoutCacheEntry>();

function encodeKeyPart(value: string | number | null | undefined): string {
  if (value === null) return "N";
  if (value === undefined) return "U";
  if (typeof value === "number") return `d${value};`;
  return `s${value.length}:${value}`;
}

// Fork depends on where the next turn starts. Its latest streaming seq can keep changing.
function buildHistoryCacheKey(
  frameOrder: HistoryLayoutCacheEntry["frameOrder"],
  historyBoundaryIndex: number | null,
  liveHeadBoundaryItem: StreamItem | null,
  auxItemId: string | null,
  hasAuxiliaryFooter: boolean,
): string {
  const livePart = liveHeadBoundaryItem
    ? `L${encodeKeyPart(liveHeadBoundaryItem.id)}${encodeKeyPart(liveHeadBoundaryItem.kind)}${encodeKeyPart(liveHeadBoundaryItem.turnId)}${encodeKeyPart(liveHeadBoundaryItem.timelineCursor?.epoch)}${encodeKeyPart(liveHeadBoundaryItem.timelineCursor?.anchorSeq)}`
    : "N";
  return `${encodeKeyPart(frameOrder)}${encodeKeyPart(historyBoundaryIndex)}${livePart}${encodeKeyPart(auxItemId)}${hasAuxiliaryFooter ? "1" : "0"}`;
}

function matchesHistoryCacheEntry(
  entry: HistoryLayoutCacheEntry,
  frameOrder: HistoryLayoutCacheEntry["frameOrder"],
  historyBoundaryIndex: number | null,
  liveHeadBoundaryItem: StreamItem | null,
  auxItemId: string | null,
  hasAuxiliaryFooter: boolean,
): boolean {
  const hasLive = liveHeadBoundaryItem !== null;
  const liveCursor = hasLive ? liveHeadBoundaryItem.timelineCursor : undefined;
  return (
    entry.frameOrder === frameOrder &&
    entry.historyBoundaryIndex === historyBoundaryIndex &&
    entry.hasLive === hasLive &&
    entry.liveId === (hasLive ? liveHeadBoundaryItem.id : undefined) &&
    entry.liveKind === (hasLive ? liveHeadBoundaryItem.kind : undefined) &&
    entry.liveTurnId === (hasLive ? liveHeadBoundaryItem.turnId : undefined) &&
    entry.liveEpoch === liveCursor?.epoch &&
    entry.liveAnchorSeq === liveCursor?.anchorSeq &&
    entry.auxItemId === auxItemId &&
    entry.hasAuxiliaryFooter === hasAuxiliaryFooter
  );
}

function entryToCacheKey(entry: HistoryLayoutCacheEntry): string {
  const prevLive = entry.hasLive
    ? `L${encodeKeyPart(entry.liveId)}${encodeKeyPart(entry.liveKind)}${encodeKeyPart(entry.liveTurnId)}${encodeKeyPart(entry.liveEpoch)}${encodeKeyPart(entry.liveAnchorSeq)}`
    : "N";
  return `${encodeKeyPart(entry.frameOrder)}${encodeKeyPart(entry.historyBoundaryIndex)}${prevLive}${encodeKeyPart(entry.auxItemId)}${entry.hasAuxiliaryFooter ? "1" : "0"}`;
}

function updateHistoryCacheEntry(
  entry: HistoryLayoutCacheEntry,
  frameOrder: HistoryLayoutCacheEntry["frameOrder"],
  historyBoundaryIndex: number | null,
  liveHeadBoundaryItem: StreamItem | null,
  auxItemId: string | null,
  hasAuxiliaryFooter: boolean,
  result: StreamLayoutItem[],
): void {
  const hasLive = liveHeadBoundaryItem !== null;
  const liveCursor = hasLive ? liveHeadBoundaryItem.timelineCursor : undefined;
  entry.frameOrder = frameOrder;
  entry.historyBoundaryIndex = historyBoundaryIndex;
  entry.hasLive = hasLive;
  entry.liveId = hasLive ? liveHeadBoundaryItem.id : undefined;
  entry.liveKind = hasLive ? liveHeadBoundaryItem.kind : undefined;
  entry.liveTurnId = hasLive ? liveHeadBoundaryItem.turnId : undefined;
  entry.liveEpoch = liveCursor?.epoch;
  entry.liveAnchorSeq = liveCursor?.anchorSeq;
  entry.auxItemId = auxItemId;
  entry.hasAuxiliaryFooter = hasAuxiliaryFooter;
  entry.result = result;
}

function layoutHistoryWithCache(
  input: StreamLayoutInput,
  auxiliaryTurnFooter: StreamLayout["auxiliaryTurnFooter"],
  hasAuxiliaryFooter: boolean,
  frameOrder: HistoryLayoutCacheEntry["frameOrder"],
  historyBoundaryIndex: number | null,
  liveHeadBoundaryItem: StreamItem | null,
): StreamLayoutItem[] {
  const auxItemId = auxiliaryTurnFooter?.itemId ?? null;
  const entry = historyLayoutCache.get(input.history);
  if (
    entry &&
    matchesHistoryCacheEntry(
      entry,
      frameOrder,
      historyBoundaryIndex,
      liveHeadBoundaryItem,
      auxItemId,
      hasAuxiliaryFooter,
    )
  ) {
    return entry.result;
  }

  const compute = () =>
    layoutSegment({
      strategy: input.strategy,
      items: input.history,
      timingByItemId: input.timingByItemId,
      auxiliaryTurnFooter,
      hasAuxiliaryFooter,
      frameOrder,
      boundaryIndex: historyBoundaryIndex,
      boundaryAboveItem: null,
      boundaryBelowItem: liveHeadBoundaryItem,
      boundaryAboveItems: null,
      boundaryAboveIndex: null,
      phase: "complete",
    });

  if (!entry) {
    const history = compute();
    const hasLive = liveHeadBoundaryItem !== null;
    const liveCursor = hasLive ? liveHeadBoundaryItem.timelineCursor : undefined;
    historyLayoutCache.set(input.history, {
      frameOrder,
      historyBoundaryIndex,
      hasLive,
      liveId: hasLive ? liveHeadBoundaryItem.id : undefined,
      liveKind: hasLive ? liveHeadBoundaryItem.kind : undefined,
      liveTurnId: hasLive ? liveHeadBoundaryItem.turnId : undefined,
      liveEpoch: liveCursor?.epoch,
      liveAnchorSeq: liveCursor?.anchorSeq,
      auxItemId,
      hasAuxiliaryFooter,
      result: history,
      byKey: undefined,
    });
    return history;
  }

  let byKey = entry.byKey;
  if (!byKey) {
    byKey = new Map();
    byKey.set(entryToCacheKey(entry), entry.result);
    entry.byKey = byKey;
  }
  const key = buildHistoryCacheKey(
    frameOrder,
    historyBoundaryIndex,
    liveHeadBoundaryItem,
    auxItemId,
    hasAuxiliaryFooter,
  );
  let history = byKey.get(key);
  if (!history) {
    history = compute();
    byKey.set(key, history);
  }
  updateHistoryCacheEntry(
    entry,
    frameOrder,
    historyBoundaryIndex,
    liveHeadBoundaryItem,
    auxItemId,
    hasAuxiliaryFooter,
    history,
  );
  return history;
}

export function layoutStream(input: StreamLayoutInput): StreamLayout {
  const auxiliaryTurnFooter = resolveAuxiliaryTurnFooter(input);
  const hasAuxiliaryFooter = input.isTurnActive || auxiliaryTurnFooter !== null;
  const historyBoundaryIndex = input.strategy.getHistoryLiveBoundaryIndex(input.history);
  const liveHeadBoundaryIndex = input.strategy.getLiveHeadHistoryBoundaryIndex(input.liveHead);
  const historyBoundaryItem =
    historyBoundaryIndex === null ? null : (input.history[historyBoundaryIndex] ?? null);
  const liveHeadBoundaryItem =
    liveHeadBoundaryIndex === null ? null : (input.liveHead[liveHeadBoundaryIndex] ?? null);
  const frameOrder = input.strategy.getFrameChildOrder();

  // The cache key encodes every input that can change history layout. The boundary turn ID
  // is membership, so changing it must not reuse a layout from the adjacent turn.
  const history =
    input.history.length > 0
      ? layoutHistoryWithCache(
          input,
          auxiliaryTurnFooter,
          hasAuxiliaryFooter,
          frameOrder,
          historyBoundaryIndex,
          liveHeadBoundaryItem,
        )
      : [];

  const liveHead = layoutSegment({
    strategy: input.strategy,
    items: input.liveHead,
    timingByItemId: input.timingByItemId,
    auxiliaryTurnFooter,
    hasAuxiliaryFooter,
    frameOrder,
    boundaryIndex: liveHeadBoundaryIndex,
    boundaryAboveItem: historyBoundaryItem,
    boundaryBelowItem: null,
    boundaryAboveItems: input.history,
    boundaryAboveIndex: historyBoundaryIndex,
    phase: input.isTurnActive ? "streaming" : "complete",
  });

  return {
    history,
    liveHead,
    auxiliaryTurnFooter,
  };
}
