import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import type { TurnTiming } from "@/timeline/turn-time";
import { getAssistantReply, type StreamItem } from "@/types/stream";
import {
  getAssistantMessageSpacing,
  getGapBetweenStreamItems,
  isToolSequenceItem,
} from "./spacing";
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

// Keyed by history array identity; inner key encodes the inputs that affect history layout.
// History layout is stable across text-chunk flushes because the liveHead boundary item's
// kind and id don't change when only its text grows.
const historyLayoutCache = new WeakMap<StreamItem[], Map<string, StreamLayoutItem[]>>();

// Fork depends on where the next turn starts. Its latest streaming seq can keep changing.
function liveBoundaryKey(item: StreamItem | null): string {
  if (!item) return "null";
  const cursor = item.timelineCursor;
  return JSON.stringify([item.id, item.kind, item.turnId, cursor?.epoch, cursor?.anchorSeq]);
}

// A cancelled compaction row is a positional tombstone kept for page reconciliation; it never shows.
const visibleStreamItemsCache = new WeakMap<StreamItem[], StreamItem[]>();
function withoutCancelledCompactions(items: StreamItem[]): StreamItem[] {
  if (!items.some((item) => item.kind === "compaction" && item.status === "cancelled")) {
    return items;
  }
  const cached = visibleStreamItemsCache.get(items);
  if (cached) return cached;
  const filtered = items.filter(
    (item) => !(item.kind === "compaction" && item.status === "cancelled"),
  );
  visibleStreamItemsCache.set(items, filtered);
  return filtered;
}

export function layoutStream(input: StreamLayoutInput): StreamLayout {
  const historyItems = withoutCancelledCompactions(input.history);
  const liveHeadItems = withoutCancelledCompactions(input.liveHead);
  const auxiliaryTurnFooter = resolveAuxiliaryTurnFooter(input);
  const hasAuxiliaryFooter = input.isTurnActive || auxiliaryTurnFooter !== null;
  const historyBoundaryIndex = input.strategy.getHistoryLiveBoundaryIndex(historyItems);
  const liveHeadBoundaryIndex = input.strategy.getLiveHeadHistoryBoundaryIndex(liveHeadItems);
  const historyBoundaryItem =
    historyBoundaryIndex === null ? null : (historyItems[historyBoundaryIndex] ?? null);
  const liveHeadBoundaryItem =
    liveHeadBoundaryIndex === null ? null : (liveHeadItems[liveHeadBoundaryIndex] ?? null);
  const frameOrder = input.strategy.getFrameChildOrder();

  let history: StreamLayoutItem[];
  if (historyItems.length > 0) {
    // The cache key encodes every input that can change history layout. The boundary turn ID
    // is membership, so changing it must not reuse a layout from the adjacent turn.
    const historyCacheKey = [
      frameOrder,
      historyBoundaryIndex ?? "null",
      liveBoundaryKey(liveHeadBoundaryItem),
      auxiliaryTurnFooter?.itemId ?? "null",
      hasAuxiliaryFooter ? "footer" : "no-footer",
    ].join(":");
    let byKey = historyLayoutCache.get(historyItems);
    if (!byKey) {
      byKey = new Map();
      historyLayoutCache.set(historyItems, byKey);
    }
    const cached = byKey.get(historyCacheKey);
    if (cached) {
      history = cached;
    } else {
      history = layoutSegment({
        strategy: input.strategy,
        items: historyItems,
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
      byKey.set(historyCacheKey, history);
    }
  } else {
    history = [];
  }

  const liveHead = layoutSegment({
    strategy: input.strategy,
    items: liveHeadItems,
    timingByItemId: input.timingByItemId,
    auxiliaryTurnFooter,
    hasAuxiliaryFooter,
    frameOrder,
    boundaryIndex: liveHeadBoundaryIndex,
    boundaryAboveItem: historyBoundaryItem,
    boundaryBelowItem: null,
    boundaryAboveItems: historyItems,
    boundaryAboveIndex: historyBoundaryIndex,
    phase: input.isTurnActive ? "streaming" : "complete",
  });

  return {
    history,
    liveHead,
    auxiliaryTurnFooter,
  };
}
