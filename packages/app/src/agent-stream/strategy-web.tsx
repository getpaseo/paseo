import React, {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  defaultRangeExtractor,
  observeElementOffset,
  measureElement as measureVirtualElement,
  useVirtualizer,
  type Range as VirtualRange,
  type Virtualizer,
} from "@tanstack/react-virtual";
import { flushSync } from "react-dom";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useStableEvent } from "@/hooks/use-stable-event";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { WEB_SCROLLBAR_SIZE_PX } from "@/styles/web-scrollbar";
import {
  DomOverlayScrollbar,
  type DomOverlayScrollbarHandle,
} from "@/components/ui/overlay-scrollbar/dom-overlay-scrollbar";
import { estimateStreamItemHeight } from "./web-virtualization";
import { createReadingAnchor } from "./reading-anchor";
import { useStreamTopClearance } from "./top-overlay";
import type {
  DisclosureTriggerEdge,
  StreamRenderInput,
  StreamStrategy,
  StreamViewportHandle,
} from "./strategy";
import { useRevisedHistoryRows } from "./history-row-revision";
import { createStreamStrategy, findRowCollapseTarget } from "./strategy";
import {
  canManuallyLoadOlderHistory,
  type HistoryStartPaginationInput,
} from "./history-start-pagination";
import { HISTORY_START_SLOT_HEIGHT_PX, HistoryStartSlot } from "./history-start-slot";
import { useHistoryStartPagination } from "./use-history-start-pagination";
import {
  createHistoryStartSettleScheduler,
  type HistoryStartSettleScheduler,
} from "./history-start-settle-scheduler";
import { useChatFindSelectedMessageId } from "@/agent-stream/chat-find";
import { useChatColumnRailCssPadding } from "@/chat-rail";
import { CHAT_COLUMN_BASE_GUTTER } from "@/chat-rail/gutters";
import { useScrollToMessage } from "./use-scroll-to-message.web";

interface CreateWebStreamStrategyInput {
  isMobileBreakpoint: boolean;
}

type ScrollBehaviorLike = "auto" | "smooth";

const WEB_BOTTOM_SETTLE_TIMEOUT_MS = 200;
const USER_SCROLL_DELTA_EPSILON = 1;
const BOTTOM_OVERSCROLL_TOLERANCE_PX = 2;
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 64;
const AUTO_SCROLL_RESUME_THRESHOLD_PX = 1;
const HISTORY_START_SETTLE_FRAMES = 2;
const HISTORY_START_SETTLE_MAX_PASSES = 24;
const CONTENT_PADDING_TOP_PX = 16;
const CONTENT_PADDING_BOTTOM_PX = 16;
const UPWARD_INPUT_EVIDENCE_TIMEOUT_MS = 100;
const VIRTUALIZER_SCROLL_MARGIN_PX = HISTORY_START_SLOT_HEIGHT_PX + CONTENT_PADDING_TOP_PX;
const MAX_SYNC_LAYOUT_PASSES = 16;

const streamRowsHostStyle: CSSProperties = { position: "relative", width: "100%" };

// Rows and the live auxiliary (turn footer, pending permissions) center their content with
// `alignSelf`, which only applies inside a flex container.
const streamRowStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  width: "100%",
};

function isScrollContainerNearBottom(
  scrollContainer: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
  thresholdPx = AUTO_SCROLL_BOTTOM_THRESHOLD_PX,
): boolean {
  const threshold = Number.isFinite(thresholdPx)
    ? Math.max(0, thresholdPx)
    : AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
  const { scrollTop, clientHeight, scrollHeight } = scrollContainer;
  if (![scrollTop, clientHeight, scrollHeight].every(Number.isFinite)) {
    return true;
  }
  const distanceFromBottom = scrollHeight - clientHeight - scrollTop;
  return distanceFromBottom <= threshold;
}

function isScrollContainerAtBottom(
  scrollContainer: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
): boolean {
  return isScrollContainerNearBottom(scrollContainer, AUTO_SCROLL_RESUME_THRESHOLD_PX);
}

function isScrollContainerMeasurable(
  scrollContainer: Pick<HTMLElement, "clientHeight" | "scrollHeight">,
): boolean {
  return scrollContainer.clientHeight > 0 && scrollContainer.scrollHeight > 0;
}

function hasLayoutBox(element: HTMLElement, bounds?: DOMRect): boolean {
  if (element.getClientRects().length > 0) {
    return true;
  }
  const rect = bounds ?? element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

function getUnclampedScrollTop(
  scrollContainer: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
  lastKnownScrollTop: number,
): number {
  if (!isScrollContainerMeasurable(scrollContainer)) {
    return scrollContainer.scrollTop;
  }
  const maxScrollTop = Math.max(0, scrollContainer.scrollHeight - scrollContainer.clientHeight);
  const isBrowserClamped =
    maxScrollTop < lastKnownScrollTop - 0.5 &&
    Math.abs(scrollContainer.scrollTop - maxScrollTop) <= 1;
  return isBrowserClamped ? lastKnownScrollTop : scrollContainer.scrollTop;
}

interface MountedRowOffset {
  topWithoutVirtual: number;
  height: number;
  mountedIndex: number;
}

interface MountedRowSnapshot {
  firstRowId: string | null;
  offsets: Map<string, MountedRowOffset>;
}

function findNonVirtualizedRowIndex(
  segments: Pick<StreamRenderInput["segments"], "historyMounted" | "liveHead">,
  rowId: string,
): number {
  const mountedIndex = segments.historyMounted.findIndex((row) => row.id === rowId);
  if (mountedIndex >= 0) {
    return mountedIndex;
  }
  const liveHeadIndex = segments.liveHead.findIndex((row) => row.id === rowId);
  return liveHeadIndex >= 0 ? segments.historyMounted.length + liveHeadIndex : -1;
}

interface CommittedLayoutMetrics {
  hasCommittedFlowHeight: boolean;
  virtualSpacerHeight: number;
  nonVirtualFlowHeight: number;
  nonVirtualRowCount: number;
  nonVirtualOverheadHeight: number;
}

interface ProjectRangeOffsetInput {
  container: HTMLElement;
  virtualizer: Virtualizer<HTMLElement, Element>;
  followOutput: boolean;
  isJumpSettling: boolean;
  lastClampedBaselineScrollTop: number;
  committedLayoutMetrics: CommittedLayoutMetrics;
  anchorId: string | null;
  anchorIndex: number;
  segments: Pick<StreamRenderInput["segments"], "historyMounted" | "liveHead">;
  measuredRowHeights: ReadonlyMap<string, { width: number; height: number }>;
  contentWidth: number;
  mountedSnapshot: MountedRowSnapshot;
  readingAnchor: ReturnType<typeof createReadingAnchor>;
  readingRowReplacements: StreamRenderInput["readingRowReplacements"];
}

function estimateNonVirtualRowsHeight(input: {
  segments: Pick<StreamRenderInput["segments"], "historyMounted" | "liveHead">;
  measuredRowHeights: ReadonlyMap<string, { width: number; height: number }>;
  contentWidth: number;
}): number {
  let height = 0;
  for (const row of input.segments.historyMounted) {
    const measured = input.measuredRowHeights.get(row.id);
    height +=
      measured && measured.width === input.contentWidth
        ? measured.height
        : estimateStreamItemHeight({ item: row, contentMaxWidth: input.contentWidth });
  }
  for (const row of input.segments.liveHead) {
    const measured = input.measuredRowHeights.get(row.id);
    height +=
      measured && measured.width === input.contentWidth
        ? measured.height
        : estimateStreamItemHeight({ item: row, contentMaxWidth: input.contentWidth });
  }
  return height;
}

function projectRangeOffset(input: ProjectRangeOffsetInput): number {
  const { container, virtualizer } = input;
  if (input.isJumpSettling) {
    return container.scrollTop;
  }
  const baseScrollTop = getUnclampedScrollTop(container, input.lastClampedBaselineScrollTop);
  if (input.followOutput && isScrollContainerMeasurable(container)) {
    const { committedLayoutMetrics } = input;
    if (!committedLayoutMetrics.hasCommittedFlowHeight) {
      return baseScrollTop;
    }
    const currentNonVirtualRowCount =
      input.segments.historyMounted.length + input.segments.liveHead.length;
    const projectedNonVirtualFlowHeight =
      currentNonVirtualRowCount < committedLayoutMetrics.nonVirtualRowCount
        ? estimateNonVirtualRowsHeight({
            segments: input.segments,
            measuredRowHeights: input.measuredRowHeights,
            contentWidth: input.contentWidth,
          }) + committedLayoutMetrics.nonVirtualOverheadHeight
        : committedLayoutMetrics.nonVirtualFlowHeight;
    const projectedFlowHeight = projectedNonVirtualFlowHeight + virtualizer.getTotalSize();
    return Math.max(0, projectedFlowHeight - container.clientHeight);
  }
  if (input.anchorIndex >= 0) {
    const measurement = virtualizer.measurementsCache[input.anchorIndex];
    if (!measurement) {
      return baseScrollTop;
    }
    return input.readingAnchor.project(
      baseScrollTop,
      {
        id: String(measurement.key),
        top: measurement.start,
        height: measurement.size,
      },
      input.readingRowReplacements,
    );
  }
  if (!input.anchorId) {
    return baseScrollTop;
  }
  const mountedAnchor = input.mountedSnapshot.offsets.get(input.anchorId);
  if (!mountedAnchor) {
    return baseScrollTop;
  }
  const currentMountedIndex = findNonVirtualizedRowIndex(input.segments, input.anchorId);
  const currentFirstMountedId =
    input.segments.historyMounted[0]?.id ?? input.segments.liveHead[0]?.id ?? null;
  if (
    currentMountedIndex !== mountedAnchor.mountedIndex ||
    currentFirstMountedId !== input.mountedSnapshot.firstRowId
  ) {
    return baseScrollTop;
  }
  return input.readingAnchor.project(
    baseScrollTop,
    {
      id: input.anchorId,
      top: mountedAnchor.topWithoutVirtual + virtualizer.getTotalSize(),
      height: mountedAnchor.height,
    },
    input.readingRowReplacements,
  );
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  const editableRoot = target.closest("input, textarea, [contenteditable]");
  if (!editableRoot) {
    return false;
  }
  const tagName = editableRoot.tagName.toLowerCase();
  if (tagName === "input" || tagName === "textarea") {
    return true;
  }
  return editableRoot.getAttribute("contenteditable")?.toLowerCase() !== "false";
}

function isUpwardViewportScrollKey(event: KeyboardEvent): boolean {
  if (isEditableEventTarget(event.target)) {
    return false;
  }
  return (
    event.key === "ArrowUp" ||
    event.key === "PageUp" ||
    event.key === "Home" ||
    (event.key === " " && event.shiftKey)
  );
}

function canNestedScrollerConsumeUpwardInput(
  target: EventTarget | null,
  scrollContainer: HTMLElement,
): boolean {
  let element = target instanceof Element ? target : null;
  while (element && element !== scrollContainer) {
    if (element instanceof HTMLElement) {
      const overflowY = window.getComputedStyle(element).overflowY;
      const canScroll = overflowY === "auto" || overflowY === "scroll";
      if (canScroll && element.scrollHeight > element.clientHeight && element.scrollTop > 0) {
        return true;
      }
    }
    element = element.parentElement;
  }
  return false;
}

function isVerticalScrollbarGutterPress(
  event: PointerEvent,
  scrollContainer: HTMLElement,
): boolean {
  if (event.target !== scrollContainer) {
    return false;
  }
  if (scrollContainer.scrollHeight <= scrollContainer.clientHeight) {
    return false;
  }
  const scrollbarWidth = Math.max(
    scrollContainer.offsetWidth - scrollContainer.clientWidth,
    WEB_SCROLLBAR_SIZE_PX,
  );
  const bounds = scrollContainer.getBoundingClientRect();
  return window.getComputedStyle(scrollContainer).direction === "rtl"
    ? event.clientX <= bounds.left + scrollbarWidth
    : event.clientX >= bounds.right - scrollbarWidth;
}

function scrollElementToBottom(
  scrollContainer: HTMLElement,
  behavior: ScrollBehaviorLike = "auto",
): void {
  scrollContainer.scrollTo({
    top: scrollContainer.scrollHeight,
    behavior,
  });
}

function syncNearBottom(
  scrollContainer: HTMLElement | null,
  onNearBottomChange: (value: boolean) => void,
): boolean {
  if (!scrollContainer) {
    onNearBottomChange(true);
    return true;
  }
  const nextValue = isScrollContainerNearBottom(scrollContainer);
  onNearBottomChange(nextValue);
  return nextValue;
}

interface ActiveFollowOutputLayout {
  scrollContainer: HTMLElement | null;
  viewportWidth: number;
  viewportHeight: number;
  activationKey: string;
  isActivationReady: boolean;
  renderLiveAuxiliary: StreamRenderInput["renderers"]["renderLiveAuxiliary"];
  pluginFooters: StreamRenderInput["pluginFooters"];
  bottomOverlayInset: number;
  historyMounted: StreamRenderInput["segments"]["historyMounted"];
  historyVirtualized: StreamRenderInput["segments"]["historyVirtualized"];
  liveHead: StreamRenderInput["segments"]["liveHead"];
  virtualTotalSize: number;
}

function activeFollowOutputLayoutsEqual(
  previous: ActiveFollowOutputLayout,
  next: ActiveFollowOutputLayout,
): boolean {
  return (
    previous.scrollContainer === next.scrollContainer &&
    previous.viewportWidth === next.viewportWidth &&
    previous.viewportHeight === next.viewportHeight &&
    previous.activationKey === next.activationKey &&
    previous.isActivationReady === next.isActivationReady &&
    previous.renderLiveAuxiliary === next.renderLiveAuxiliary &&
    previous.bottomOverlayInset === next.bottomOverlayInset &&
    previous.pluginFooters === next.pluginFooters &&
    previous.historyMounted === next.historyMounted &&
    previous.historyVirtualized === next.historyVirtualized &&
    previous.liveHead === next.liveHead &&
    previous.virtualTotalSize === next.virtualTotalSize
  );
}

interface ObservedViewportGeometry {
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
}

function getObservedViewportGeometry(scrollContainer: HTMLElement): ObservedViewportGeometry {
  return {
    clientWidth: scrollContainer.clientWidth,
    clientHeight: scrollContainer.clientHeight,
    scrollWidth: scrollContainer.scrollWidth,
    scrollHeight: scrollContainer.scrollHeight,
  };
}

function observedViewportGeometriesEqual(
  previous: ObservedViewportGeometry,
  next: ObservedViewportGeometry,
): boolean {
  return (
    previous.clientWidth === next.clientWidth &&
    previous.clientHeight === next.clientHeight &&
    previous.scrollWidth === next.scrollWidth &&
    previous.scrollHeight === next.scrollHeight
  );
}

function getScrollContainerDistanceFromBottom(
  scrollContainer: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
): number {
  return scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop;
}

function isScrollContainerOverscrolledPastBottom(
  scrollContainer: Pick<HTMLElement, "scrollTop" | "clientHeight" | "scrollHeight">,
): boolean {
  return getScrollContainerDistanceFromBottom(scrollContainer) < -BOTTOM_OVERSCROLL_TOLERANCE_PX;
}

type WebScrollFollowAction = "resume" | "stop" | "rearm-history-start" | "none";

interface WebScrollMovementOutcome {
  action: WebScrollFollowAction;
  shouldUpdateReadingAnchor: boolean;
}

function nextUpwardScrollDistance(
  previous: number,
  scrollDelta: number,
  distanceFromBottom: number,
  hasUpwardInputEvidence: boolean,
): number {
  if (!hasUpwardInputEvidence) {
    return 0;
  }
  if (scrollDelta < 0) {
    return distanceFromBottom > 0 ? previous - scrollDelta : previous;
  }
  return Math.max(0, previous - scrollDelta);
}

function createWebScrollMovementTracker() {
  let upwardDistance = 0;
  let downwardDistance = 0;

  return {
    reset() {
      upwardDistance = 0;
      downwardDistance = 0;
    },
    clearUpward() {
      upwardDistance = 0;
    },
    onScroll(input: {
      scrollDelta: number;
      distanceFromBottom: number;
      isAtBottom: boolean;
      hasUpwardInputEvidence: boolean;
      followOutput: boolean;
      isJumpSettling: boolean;
    }): WebScrollMovementOutcome {
      const {
        scrollDelta,
        distanceFromBottom,
        isAtBottom,
        hasUpwardInputEvidence,
        followOutput,
        isJumpSettling,
      } = input;

      // Slow scrolling moves a pixel or less per event, so accumulate movement across events.
      // Ignore clamping at the exact end (row shrink or rubber-band bounce-back).
      upwardDistance = nextUpwardScrollDistance(
        upwardDistance,
        scrollDelta,
        distanceFromBottom,
        hasUpwardInputEvidence,
      );
      const userScrolledUp = upwardDistance > USER_SCROLL_DELTA_EPSILON;
      if (userScrolledUp) {
        upwardDistance = 0;
      }

      // The way back to the end can be as slow; a positive move landing at the exact end
      // also resumes following (for example, returning the single pixel left after detaching).
      const canTrackDownward = !followOutput && !isJumpSettling;
      downwardDistance = canTrackDownward && scrollDelta >= 0 ? downwardDistance + scrollDelta : 0;
      const returnedDown =
        canTrackDownward &&
        scrollDelta > 0 &&
        (downwardDistance > USER_SCROLL_DELTA_EPSILON || distanceFromBottom <= 0);

      let action: WebScrollFollowAction = "none";
      let nextFollowOutput = followOutput;
      if (isAtBottom && returnedDown) {
        downwardDistance = 0;
        action = "resume";
        nextFollowOutput = true;
      } else if (followOutput && userScrolledUp) {
        downwardDistance = 0;
        action = "stop";
        nextFollowOutput = false;
      } else if (userScrolledUp) {
        action = "rearm-history-start";
      }

      const movedPastThreshold =
        Math.abs(scrollDelta) > USER_SCROLL_DELTA_EPSILON || userScrolledUp || returnedDown;
      return {
        action,
        shouldUpdateReadingAnchor: !nextFollowOutput && !isJumpSettling && movedPastThreshold,
      };
    },
  };
}

// Position updates do not change a row's content. Keep renderer work separate
// from virtual measurements while retaining the same component across lanes.
const StreamRowContent = React.memo(function StreamRowContent({
  item,
  index,
  items,
  render,
}: {
  revision?: StreamRenderInput["liveHeadRowRevision"];
  item: StreamItem;
  index: number;
  items: StreamItem[];
  render: StreamRenderInput["renderers"]["renderHistoryVirtualizedRow"];
}) {
  return render(item, index, items);
});

/** Sits in the measured footer, so following output keeps the tail clear of bottom overlays. */
function BottomOverlaySpacer({ height }: { height: number }) {
  const style = useMemo(() => ({ height, flexShrink: 0 }), [height]);
  return height > 0 ? <div style={style} /> : null;
}

function WebStreamViewport(props: StreamRenderInput & { isMobileBreakpoint: boolean }) {
  const {
    segments: inputSegments,
    historyRowRevision,
    liveHeadRowRevision,
    boundary,
    renderers,
    listEmptyComponent,
    pluginFooters,
    viewportRef,
    routeBottomAnchorRequest,
    isAuthoritativeHistoryReady,
    isInitialHistoryLoading,
    revealInitialHistory,
    onInitialHistoryVisibilityChange,
    onNearBottomChange,
    onReadingPositionChange,
    onNearHistoryStart,
    isLoadingOlderHistory,
    hasOlderHistory,
    isLocalHistoryReveal,
    canAutoLoadOlderHistory,
    olderHistoryProgressKey,
    scrollEnabled,
    contentMaxWidth,
    bottomOverlayInset = 0,
    isMobileBreakpoint,
  } = props;
  const historyVirtualized = useRevisedHistoryRows(
    inputSegments.historyVirtualized,
    historyRowRevision,
  );
  const historyMounted = useRevisedHistoryRows(inputSegments.historyMounted, historyRowRevision);
  const segments = useMemo(
    () => ({ ...inputSegments, historyVirtualized, historyMounted }),
    [historyMounted, historyVirtualized, inputSegments],
  );
  const isActive = useRetainedPanelActive();
  const rowsHostRef = useRef<HTMLDivElement | null>(null);
  const virtualSpacerRef = useRef<HTMLDivElement | null>(null);
  const auxiliaryRef = useRef<HTMLDivElement | null>(null);
  const overlayScrollbarRef = useRef<DomOverlayScrollbarHandle | null>(null);
  const isActiveRef = useRef(isActive);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const layoutObserverRef = useRef<ResizeObserver | null>(null);
  const layoutNodesRef = useRef<Set<HTMLElement>>(new Set());
  const handleScrollContainerRef = useCallback((node: HTMLElement | null) => {
    scrollContainerRef.current = node;
  }, []);
  const handleContentRef = useCallback((node: HTMLElement | null) => {
    contentRef.current = node;
  }, []);
  const [followOutput, setFollowOutputr] = useState(true);
  const [rangeProjectionEpoch, setRangeProjectionEpoch] = useState(0);
  const followOutputRef = useRef(followOutput);
  const setFollowOutput = (value: boolean) => {
    followOutputRef.current = value;
    setFollowOutputr(value);
    return value;
  };
  const lastKnownScrollTopRef = useRef(0);
  const lastClampedBaselineScrollTopRef = useRef(0);
  const pendingReadingResumeRef = useRef(false);
  const segmentsRef = useRef(segments);
  segmentsRef.current = segments;
  const isJumpSettlingRef = useRef<() => boolean>(() => false);
  const mouseScrollGestureRef = useRef<
    | { kind: "scrollbar"; pointerId: number }
    | {
        kind: "autoscroll";
        pointerId: number;
        lastClientY: number;
        hasUpwardEvidence: boolean;
        evidenceExpiryFrame: number | null;
      }
    | null
  >(null);
  const upwardInputEvidenceUntilRef = useRef(0);
  const scrollMovement = useMemo(() => createWebScrollMovementTracker(), []);
  const lastTouchClientYRef = useRef<number | null>(null);
  const pendingAutoScrollFrameRef = useRef<number | null>(null);
  const pendingAutoScrollTimeoutRef = useRef<number | null>(null);
  const deferredLayoutFrameRef = useRef<number | null>(null);
  const lastProjectedRangeOffsetRef = useRef<number | null>(null);
  const syncLayoutPassesRef = useRef(0);
  const syncLayoutResetScheduledRef = useRef(false);
  const historyStartReadyRef = useRef(false);
  const topClearance = useStreamTopClearance();
  const topClearanceRef = useRef(topClearance);
  topClearanceRef.current = topClearance;
  const readingAnchor = useMemo(() => createReadingAnchor(() => topClearanceRef.current), []);
  const measuredRowHeights = useRef(new Map<string, { width: number; height: number }>());
  const mountedRowSnapshotRef = useRef<MountedRowSnapshot>({
    firstRowId: null,
    offsets: new Map(),
  });
  const committedLayoutMetricsRef = useRef<CommittedLayoutMetrics>({
    hasCommittedFlowHeight: false,
    virtualSpacerHeight: 0,
    nonVirtualFlowHeight: 0,
    nonVirtualRowCount: 0,
    nonVirtualOverheadHeight: 0,
  });
  const historyStartSettleSchedulerRef = useRef<HistoryStartSettleScheduler | null>(null);
  const lastActiveFollowOutputLayoutRef = useRef<ActiveFollowOutputLayout | null>(null);
  const lastObservedViewportGeometryRef = useRef<ObservedViewportGeometry | null>(null);
  const wasFollowOutputLayoutActiveRef = useRef(false);
  const resumedUnchangedLayoutRef = useRef(false);
  const pendingResumeGeometryCheckRef = useRef(false);
  // Set by holdRow; the next reading reconcile sees the disclosure's layout.
  const disclosurePendingRef = useRef(false);
  const shouldUseVirtualizer = segments.historyVirtualized.length > 0;
  const {
    renderHistoryVirtualizedRow,
    renderHistoryMountedRow,
    renderLiveHeadRow,
    renderLiveAuxiliary,
  } = renderers;

  isActiveRef.current = isActive;
  followOutputRef.current = followOutput;

  const hasRouteBottomAnchorRequest = routeBottomAnchorRequest !== null;
  const activationKey = routeBottomAnchorRequest?.requestKey ?? props.agentId;
  const isActivationReady = !hasRouteBottomAnchorRequest || isAuthoritativeHistoryReady;

  // Chat find counts and highlights occurrences from the DOM, so every block row of
  // the message it selected has to be mounted even when the scroll window is nowhere
  // near it. Without this a hit in a far paragraph is invisible to the count and Next
  // walks off to the following message.
  const chatFindMessageId = useChatFindSelectedMessageId();
  const chatFindRowIndexes = useMemo(() => {
    if (!chatFindMessageId) return null;
    const indexes = segments.historyVirtualized.flatMap((item, index) =>
      getStreamItemMessageId(item) === chatFindMessageId ? [index] : [],
    );
    return indexes.length > 0 ? indexes : null;
  }, [chatFindMessageId, segments.historyVirtualized]);
  const readContentWidth = useStableEvent(() => {
    const available = rowsHostRef.current?.getBoundingClientRect().width;
    return available ? Math.min(available, contentMaxWidth ?? available) : contentMaxWidth;
  });
  const rowVirtualizerRef = useRef<Virtualizer<HTMLElement, Element> | null>(null);
  const rangeExtractor = useCallback(
    (range: VirtualRange): number[] => {
      // Busts TanStack's getVirtualIndexes memo when a post-commit check detects a stale projection.
      void rangeProjectionEpoch;
      const anchorId = readingAnchor.getRowId(props.readingRowReplacements);
      const anchorIndex = anchorId
        ? segments.historyVirtualized.findIndex((row) => row.id === anchorId)
        : -1;
      const container = scrollContainerRef.current;
      // TanStack has computed the new measurements before calling the extractor.
      // Select against the pending anchor correction, before mounting any rows at
      // the stale pre-prepend offset. The DOM correction still belongs to commit.
      const virtualizer = rowVirtualizerRef.current!;
      const virtualizerOffset = virtualizer.scrollOffset ?? 0;
      const correctedOffset = container
        ? projectRangeOffset({
            container,
            virtualizer,
            followOutput: followOutputRef.current,
            isJumpSettling: isJumpSettlingRef.current(),
            lastClampedBaselineScrollTop: lastClampedBaselineScrollTopRef.current,
            committedLayoutMetrics: committedLayoutMetricsRef.current,
            anchorId,
            anchorIndex,
            segments: segmentsRef.current,
            measuredRowHeights: measuredRowHeights.current,
            contentWidth: readContentWidth() ?? 0,
            mountedSnapshot: mountedRowSnapshotRef.current,
            readingAnchor,
            readingRowReplacements: props.readingRowReplacements,
          })
        : undefined;
      let visibleRange = range;
      let projectedRangeOffset: number | null = null;
      if (
        container &&
        correctedOffset !== undefined &&
        Math.abs(correctedOffset - virtualizerOffset) > 0.5
      ) {
        const projectedOffset = Math.max(0, correctedOffset);
        const first = virtualizer.getVirtualItemForOffset(projectedOffset);
        const last = virtualizer.getVirtualItemForOffset(projectedOffset + container.clientHeight);
        if (first && last) {
          visibleRange = { ...range, startIndex: first.index, endIndex: last.index };
          projectedRangeOffset = projectedOffset;
        }
      }
      lastProjectedRangeOffsetRef.current = projectedRangeOffset;
      return [
        ...new Set([
          ...defaultRangeExtractor(visibleRange),
          ...(chatFindRowIndexes ?? []),
          ...(anchorIndex < 0 ? [] : [anchorIndex]),
        ]),
      ].sort((left, right) => left - right);
    },
    [
      chatFindRowIndexes,
      rangeProjectionEpoch,
      readContentWidth,
      readingAnchor,
      segments.historyVirtualized,
      props.readingRowReplacements,
    ],
  );
  const virtualOffsetListener = useRef<((offset: number, scrolling: boolean) => void) | null>(null);
  const observeVirtualOffset = useCallback<typeof observeElementOffset>((instance, onOffset) => {
    virtualOffsetListener.current = onOffset;
    const unsubscribe = observeElementOffset(instance, onOffset);
    return () => {
      virtualOffsetListener.current = null;
      unsubscribe?.();
    };
  }, []);
  const railPadding = useChatColumnRailCssPadding();
  // The scroll viewport keeps its width when the reading column changes.
  // Track the effective column width for cached measurements and estimates.
  const contentWidth = readContentWidth();
  const rowVirtualizer = useVirtualizer({
    count: segments.historyVirtualized.length,
    enabled: shouldUseVirtualizer,
    // History can become virtualized after the reader has already scrolled the mounted rows.
    initialOffset: () => scrollContainerRef.current?.scrollTop ?? 0,
    initialRect: {
      width: scrollContainerRef.current?.clientWidth ?? 0,
      height: scrollContainerRef.current?.clientHeight ?? 0,
    },
    getScrollElement: () => scrollContainerRef.current,
    getItemKey: (index: number) => segments.historyVirtualized[index]?.id ?? index,
    estimateSize: (index: number) => {
      const row = segments.historyVirtualized[index];
      const measured = row && measuredRowHeights.current.get(row.id);
      if (measured && measured.width === contentWidth) return measured.height;
      return row
        ? estimateStreamItemHeight({ item: row, contentMaxWidth: contentWidth ?? 0 })
        : 120;
    },
    observeElementOffset: observeVirtualOffset,
    rangeExtractor,
    scrollMargin: VIRTUALIZER_SCROLL_MARGIN_PX,
    overscan: 8,
  });
  rowVirtualizerRef.current = rowVirtualizer;
  useLayoutEffect(() => {
    // Discard offscreen sizes measured with the previous text wrapping.
    rowVirtualizer.measure();
  }, [contentMaxWidth, railPadding, rowVirtualizer]);
  // Scroll correction belongs to the viewport's committed layout. The virtualizer
  // otherwise writes scrollTop before React applies its new row positions.
  rowVirtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualTotalSize = rowVirtualizer.getTotalSize();
  const getHistoryStartPaginationInput = useStableEvent((): HistoryStartPaginationInput | null => {
    const scrollContainer = scrollContainerRef.current;
    if (!isActiveRef.current || !scrollContainer || !isScrollContainerMeasurable(scrollContainer)) {
      return null;
    }
    const bottomAnchorSettled =
      !followOutputRef.current || isScrollContainerNearBottom(scrollContainer);
    const isUnderfilled =
      (rowsHostRef.current?.getBoundingClientRect().height ?? 0) +
        (auxiliaryRef.current?.getBoundingClientRect().height ?? 0) <
      scrollContainer.clientHeight;
    return {
      distanceFromHistoryStart: scrollContainer.scrollTop,
      isUnderfilled,
      hasOlderHistory,
      isLoadingOlderHistory,
      isLocalHistoryReveal,
      canAutoLoadOlder: canAutoLoadOlderHistory,
      // An explicit jump owns the landing position. Revealing another local
      // page here changes the virtual index before the target has mounted.
      // Reveal an already-filled viewport during initial layout before paint;
      // still wait for rAF before auto-fetching older pages on underfilled views.
      isReady:
        (historyStartReadyRef.current || !isUnderfilled) &&
        isAuthoritativeHistoryReady &&
        bottomAnchorSettled &&
        !isJumpSettling(),
      progressKey: olderHistoryProgressKey,
    };
  });
  const { state: historyStartPaginationState, controller: historyStartPagination } =
    useHistoryStartPagination({
      initiallyVisible: !isInitialHistoryLoading,
      read: getHistoryStartPaginationInput,
      load: async () => onNearHistoryStart(),
      scheduleSettle: () => scheduleHistoryStartPrependSettle(),
    });
  const evaluateHistoryStart = useStableEvent(() => historyStartPagination.update());
  const disposeHistoryStart = useStableEvent(() => historyStartPagination.dispose());
  const isHistoryStartSettling = useStableEvent(
    () => historyStartPagination.state.status === "settling",
  );
  const finishInitialFill = useStableEvent(() => historyStartPagination.reveal());
  const reportInitialHistoryVisibility = useStableEvent((visible: boolean) => {
    onInitialHistoryVisibilityChange?.(visible);
  });
  useLayoutEffect(() => {
    reportInitialHistoryVisibility(historyStartPaginationState.visible);
  }, [props.agentId, historyStartPaginationState.visible, reportInitialHistoryVisibility]);
  const rearmHistoryStartFromUserIntent = useStableEvent(() => historyStartPagination.rearm());
  const loadEarlierHistoryStart = useStableEvent(() => historyStartPagination.loadManual());
  const scheduleHistoryStartPrependSettle = useStableEvent(() => {
    let scheduler = historyStartSettleSchedulerRef.current;
    if (!scheduler) {
      scheduler = createHistoryStartSettleScheduler({
        settleFrames: HISTORY_START_SETTLE_FRAMES,
        maxPasses: HISTORY_START_SETTLE_MAX_PASSES,
        requestFrame: (callback) => window.requestAnimationFrame(callback),
        cancelFrame: (frame) => window.cancelAnimationFrame(frame),
        isSettling: () => isHistoryStartSettling(),
        isLoading: () => getHistoryStartPaginationInput()?.isLoadingOlderHistory === true,
        onSettle: () => historyStartPagination.settle(),
      });
      historyStartSettleSchedulerRef.current = scheduler;
    }
    scheduler.schedule();
  });

  const measureVirtualizedRows = useStableEvent(() => {
    const container = scrollContainerRef.current;
    if (
      !container ||
      (!hasLayoutBox(container) && container.offsetWidth === 0 && container.offsetHeight === 0)
    ) {
      return false;
    }
    let resized = false;
    for (const element of contentRef.current?.querySelectorAll<HTMLElement>(
      "[data-history-row-id][data-index]",
    ) ?? []) {
      const index = Number(element.dataset.index);
      const measurement = rowVirtualizer.measurementsCache[index];
      if (!measurement) continue;
      const height = measureVirtualElement(element, undefined, rowVirtualizer);
      if (measurement.size === height) continue;
      rowVirtualizer.resizeItem(index, height);
      resized = true;
    }
    return resized;
  });

  // Measure the committed DOM rather than queued observer entries: flushSync can
  // also commit an image's pending intrinsic dimensions, invalidating those entries.
  const virtualRowObserver = useMemo(
    () =>
      new ResizeObserver(() => {
        if (!isActiveRef.current) return;
        flushSync(() => {
          measureVirtualizedRows();
        });
      }),
    [measureVirtualizedRows],
  );
  const observeLayoutElement = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    layoutNodesRef.current.add(node);
    layoutObserverRef.current?.observe(node);
    return () => {
      layoutNodesRef.current.delete(node);
      layoutObserverRef.current?.unobserve(node);
    };
  }, []);
  const measureVirtualizedRowElement = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      virtualRowObserver.observe(node, { box: "border-box" });
      const layoutCleanup = observeLayoutElement(node);
      return () => {
        virtualRowObserver.unobserve(node);
        if (typeof layoutCleanup === "function") layoutCleanup();
      };
    },
    [virtualRowObserver, observeLayoutElement],
  );
  useEffect(() => () => virtualRowObserver.disconnect(), [virtualRowObserver]);

  const cancelDeferredLayoutPass = useCallback(() => {
    const pendingFrame = deferredLayoutFrameRef.current;
    if (pendingFrame !== null) {
      deferredLayoutFrameRef.current = null;
      window.cancelAnimationFrame(pendingFrame);
    }
  }, []);

  useEffect(
    () => () => {
      cancelDeferredLayoutPass();
      syncLayoutPassesRef.current = 0;
    },
    [cancelDeferredLayoutPass],
  );

  const cancelPendingStickToBottom = useCallback(() => {
    const pendingFrame = pendingAutoScrollFrameRef.current;
    if (pendingFrame !== null) {
      pendingAutoScrollFrameRef.current = null;
      window.cancelAnimationFrame(pendingFrame);
    }
    const pendingTimeout = pendingAutoScrollTimeoutRef.current;
    if (pendingTimeout !== null) {
      pendingAutoScrollTimeoutRef.current = null;
      window.clearTimeout(pendingTimeout);
    }
  }, []);

  const clearMouseScrollGesture = useCallback(() => {
    const gesture = mouseScrollGestureRef.current;
    const evidenceExpiryFrame = gesture?.kind === "autoscroll" ? gesture.evidenceExpiryFrame : null;
    if (evidenceExpiryFrame !== null && evidenceExpiryFrame !== undefined) {
      window.cancelAnimationFrame(evidenceExpiryFrame);
    }
    mouseScrollGestureRef.current = null;
  }, []);

  const clearUpwardInputEvidence = useCallback(() => {
    upwardInputEvidenceUntilRef.current = 0;
    scrollMovement.clearUpward();
  }, [scrollMovement]);

  const markUpwardInputEvidence = useCallback(() => {
    upwardInputEvidenceUntilRef.current =
      window.performance.now() + UPWARD_INPUT_EVIDENCE_TIMEOUT_MS;
  }, []);

  const hasUpwardInputEvidence = useCallback(() => {
    const mouseGesture = mouseScrollGestureRef.current;
    return (
      mouseGesture?.kind === "scrollbar" ||
      (mouseGesture?.kind === "autoscroll" && mouseGesture.hasUpwardEvidence) ||
      window.performance.now() < upwardInputEvidenceUntilRef.current
    );
  }, []);

  useLayoutEffect(() => {
    if (isActive) {
      return;
    }
    cancelPendingStickToBottom();
    cancelDeferredLayoutPass();
    lastProjectedRangeOffsetRef.current = null;
    syncLayoutPassesRef.current = 0;
    historyStartSettleSchedulerRef.current?.cancel();
    clearMouseScrollGesture();
    clearUpwardInputEvidence();
    scrollMovement.reset();
    lastTouchClientYRef.current = null;
  }, [
    cancelDeferredLayoutPass,
    cancelPendingStickToBottom,
    clearMouseScrollGesture,
    clearUpwardInputEvidence,
    isActive,
    scrollMovement,
  ]);

  const scrollMessagesToBottom = useCallback(
    (behavior: ScrollBehaviorLike = "auto") => {
      const scrollContainer = scrollContainerRef.current;
      if (
        !isActiveRef.current ||
        !scrollContainer ||
        !isScrollContainerMeasurable(scrollContainer)
      ) {
        return;
      }
      if (isScrollContainerOverscrolledPastBottom(scrollContainer)) {
        return;
      }
      scrollElementToBottom(scrollContainer, behavior);
      if (!hasUpwardInputEvidence()) {
        scrollMovement.clearUpward();
      }
      lastKnownScrollTopRef.current = scrollContainer.scrollTop;
      lastClampedBaselineScrollTopRef.current = scrollContainer.scrollTop;
      syncNearBottom(scrollContainer, onNearBottomChange);
      evaluateHistoryStart();
    },
    [evaluateHistoryStart, hasUpwardInputEvidence, onNearBottomChange, scrollMovement],
  );

  const scheduleStickToBottom = useCallback(() => {
    if (!isActiveRef.current) {
      return;
    }
    const scrollContainer = scrollContainerRef.current;
    if (scrollContainer && isScrollContainerOverscrolledPastBottom(scrollContainer)) {
      return;
    }
    if (pendingAutoScrollFrameRef.current !== null) {
      return;
    }
    pendingAutoScrollFrameRef.current = window.requestAnimationFrame(() => {
      pendingAutoScrollFrameRef.current = null;
      if (!isActiveRef.current || !followOutputRef.current) {
        return;
      }
      scrollMessagesToBottom("auto");
    });
  }, [scrollMessagesToBottom]);

  const forceStickToBottom = useCallback(() => {
    cancelPendingStickToBottom();
    scrollMessagesToBottom("auto");
    scheduleStickToBottom();
  }, [cancelPendingStickToBottom, scheduleStickToBottom, scrollMessagesToBottom]);

  // Rows are laid out in DOM order, virtualized block first, so the first row whose bottom
  // clears the reading line is the one the reader is looking at.
  const reportReadingPosition = useStableEvent(() => {
    if (!isActiveRef.current) {
      return;
    }
    if (!onReadingPositionChange) {
      return;
    }
    const scrollContainer = scrollContainerRef.current;
    const contentNode = contentRef.current;
    if (!scrollContainer || !contentNode) {
      onReadingPositionChange(null);
      return;
    }
    if (!hasLayoutBox(scrollContainer)) {
      return;
    }
    onReadingPositionChange(readingAnchor.getReadingRowId(scrollContainer.scrollTop));
  });
  // A bar floating over the content comes and goes without a scroll to report the new reading line.
  useEffect(() => {
    reportReadingPosition();
  }, [topClearance, reportReadingPosition]);

  const updateScrollMetrics = useCallback(() => {
    if (!isActiveRef.current) {
      return;
    }
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) {
      onNearBottomChange(true);
      return;
    }
    syncNearBottom(scrollContainer, onNearBottomChange);
    reportReadingPosition();
    overlayScrollbarRef.current?.sync();
  }, [onNearBottomChange, reportReadingPosition, overlayScrollbarRef]);

  const { isJumpSettling, scrollToMessage } = useScrollToMessage({
    active: isActive,
    scrollContainerRef,
    rowVirtualizer,
    historyVirtualized: segments.historyVirtualized,
    cancelPendingStickToBottom,
    setFollowOutput,
    onNearBottomChange,
  });
  isJumpSettlingRef.current = isJumpSettling;

  // Row tops in content coordinates, which survive scrolling.
  const measureRows = useStableEvent(() => {
    const container = scrollContainerRef.current;
    const content = contentRef.current;
    if (!container || !content) return null;
    const containerBounds = container.getBoundingClientRect();
    if (!hasLayoutBox(container, containerBounds)) {
      return null;
    }
    const viewportTop = containerBounds.top;
    const scrollTop = container.scrollTop;
    const width = readContentWidth() ?? 0;
    const virtualSpacerHeight = virtualSpacerRef.current?.getBoundingClientRect().height ?? 0;
    const rowsHostHeight = rowsHostRef.current?.getBoundingClientRect().height ?? 0;
    const auxiliaryHeight = auxiliaryRef.current?.getBoundingClientRect().height ?? 0;
    const shouldTrackMountedOffsets = !followOutputRef.current;
    const mountedOffsets = mountedRowSnapshotRef.current.offsets;
    mountedOffsets.clear();
    let firstRowId: string | null = null;
    let mountedIndex = 0;
    let mountedRowHeightSum = 0;
    const rows: { id: string; top: number; height: number }[] = [];
    const hiddenIds = new Set<string>();
    for (const element of content.querySelectorAll<HTMLElement>("[data-history-row-id]")) {
      const id = element.dataset.historyRowId!;
      const isMountedRow = !element.hasAttribute("data-index");
      const rowMountedIndex = mountedIndex;
      if (isMountedRow) {
        if (shouldTrackMountedOffsets && firstRowId === null) {
          firstRowId = id;
        }
        mountedIndex += 1;
      }
      const bounds = element.getBoundingClientRect();
      if (!hasLayoutBox(element, bounds)) {
        hiddenIds.add(id);
        // Clear any stale positive cached height so unmounted virtualized estimates do not retain it.
        measuredRowHeights.current.set(id, { width, height: 0 });
        continue;
      }
      if (isMountedRow) {
        mountedRowHeightSum += bounds.height;
      }
      const top = bounds.top - viewportTop + scrollTop;
      measuredRowHeights.current.set(id, { width, height: bounds.height });
      if (isMountedRow && shouldTrackMountedOffsets) {
        mountedOffsets.set(id, {
          topWithoutVirtual: top - virtualSpacerHeight,
          height: bounds.height,
          mountedIndex: rowMountedIndex,
        });
      }
      rows.push({ id, top, height: bounds.height });
    }
    mountedRowSnapshotRef.current.firstRowId = firstRowId;
    const nonVirtualFlowHeight =
      VIRTUALIZER_SCROLL_MARGIN_PX +
      Math.max(0, rowsHostHeight - virtualSpacerHeight) +
      auxiliaryHeight +
      CONTENT_PADDING_BOTTOM_PX;
    committedLayoutMetricsRef.current = {
      hasCommittedFlowHeight: true,
      virtualSpacerHeight,
      nonVirtualFlowHeight,
      nonVirtualRowCount: mountedIndex,
      nonVirtualOverheadHeight: Math.max(0, nonVirtualFlowHeight - mountedRowHeightSum),
    };
    return { rows, hiddenIds: hiddenIds as ReadonlySet<string> };
  });

  const scheduleDeferredLayoutPass = useStableEvent(() => {
    if (deferredLayoutFrameRef.current !== null || !isActiveRef.current) {
      return;
    }
    deferredLayoutFrameRef.current = window.requestAnimationFrame(() => {
      deferredLayoutFrameRef.current = null;
      syncLayoutPassesRef.current = 0;
      if (!isActiveRef.current) {
        return;
      }
      if (measureVirtualizedRows()) {
        return;
      }
      reconcileReadingPosition();
      if (followOutputRef.current && scrollContainerRef.current) {
        reconcileProjectedRange(scrollContainerRef.current);
      }
    });
  });

  const reconcileProjectedRange = useStableEvent((container: HTMLElement): boolean => {
    const projectedOffset = lastProjectedRangeOffsetRef.current;
    if (projectedOffset === null) {
      return false;
    }
    if (Math.abs(container.scrollTop - projectedOffset) <= 0.5) {
      lastProjectedRangeOffsetRef.current = null;
      return false;
    }
    if (syncLayoutPassesRef.current >= MAX_SYNC_LAYOUT_PASSES) {
      scheduleDeferredLayoutPass();
      return true;
    }
    lastProjectedRangeOffsetRef.current = null;
    setRangeProjectionEpoch((value) => value + 1);
    return true;
  });

  const reconcileReadingPosition = useStableEvent(() => {
    const container = scrollContainerRef.current;
    if (!isActiveRef.current || !container) return;
    const measured = measureRows();
    if (!measured) return;
    const { rows, hiddenIds } = measured;
    const shouldAnchor = !followOutputRef.current && !isJumpSettling();
    if (!shouldAnchor) readingAnchor.reset();
    const anchorScrollTop = shouldAnchor
      ? getUnclampedScrollTop(container, lastClampedBaselineScrollTopRef.current)
      : container.scrollTop;
    // A hidden panel may briefly shrink and clamp scrollTop, then grow again
    // before it is measurable. The final offset no longer looks clamped.
    const resumeReading = shouldAnchor && pendingReadingResumeRef.current;
    pendingReadingResumeRef.current = false;
    const correctedTop = readingAnchor.reconcile(
      resumeReading ? lastClampedBaselineScrollTopRef.current : anchorScrollTop,
      rows,
      false,
      props.readingRowReplacements,
      hiddenIds,
    );
    if (!shouldAnchor) {
      readingAnchor.reset();
      return;
    }
    if (Math.abs(correctedTop - container.scrollTop) > 0.5) {
      container.scrollTop = correctedTop;
      lastKnownScrollTopRef.current = container.scrollTop;
    }
    lastClampedBaselineScrollTopRef.current = container.scrollTop;
    const virtualizerOffset = rowVirtualizer.scrollOffset ?? 0;
    if (virtualOffsetListener.current && Math.abs(container.scrollTop - virtualizerOffset) > 0.5) {
      if (syncLayoutPassesRef.current >= MAX_SYNC_LAYOUT_PASSES) {
        scheduleDeferredLayoutPass();
        return;
      }
      // The DOM scroll event arrives later. Fill the corrected virtual range in
      // this layout so the reader does not get a frame containing only the pin.
      virtualOffsetListener.current(container.scrollTop, false);
    }
    if (reconcileProjectedRange(container)) {
      return;
    }
    // A disclosure that closes back to the end of the list rejoins the output.
    if (disclosurePendingRef.current) {
      disclosurePendingRef.current = false;
      if (isScrollContainerAtBottom(container)) setFollowOutput(true);
    }
  });

  // Apply row positions and their scroll correction in the same paint, including
  // the ordinary-to-virtualized handoff and measurements of newly mounted rows.
  useLayoutEffect(() => {
    if (!isActive) {
      pendingReadingResumeRef.current = true;
      cancelDeferredLayoutPass();
      lastProjectedRangeOffsetRef.current = null;
      syncLayoutPassesRef.current = 0;
      return;
    }
    if (syncLayoutPassesRef.current >= MAX_SYNC_LAYOUT_PASSES) {
      scheduleDeferredLayoutPass();
      return;
    }
    syncLayoutPassesRef.current += 1;
    if (!syncLayoutResetScheduledRef.current) {
      syncLayoutResetScheduledRef.current = true;
      queueMicrotask(() => {
        syncLayoutResetScheduledRef.current = false;
        syncLayoutPassesRef.current = 0;
      });
    }
    // Commit positions for every resized row before accepting reading geometry.
    // Child layout can change during this commit, ahead of ResizeObserver delivery.
    if (measureVirtualizedRows()) return;
    cancelDeferredLayoutPass();
    reconcileReadingPosition();
  }, [
    cancelDeferredLayoutPass,
    contentWidth,
    isActive,
    segments,
    virtualRows,
    measureVirtualizedRows,
    reconcileReadingPosition,
    scheduleDeferredLayoutPass,
  ]);

  const stopFollowingOutputFromUserIntent = useStableEvent(() => {
    finishInitialFill();
    cancelPendingStickToBottom();
    scrollMovement.reset();
    if (followOutputRef.current) {
      setFollowOutput(false);
    }
    rearmHistoryStartFromUserIntent();
  });

  useEffect(() => {
    if (revealInitialHistory) finishInitialFill();
  }, [finishInitialFill, revealInitialHistory]);

  const handleDomScroll = useCallback(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!isActiveRef.current || !scrollContainer || !isScrollContainerMeasurable(scrollContainer)) {
      return;
    }

    const currentScrollTop = scrollContainer.scrollTop;
    const { action, shouldUpdateReadingAnchor } = scrollMovement.onScroll({
      scrollDelta: currentScrollTop - lastKnownScrollTopRef.current,
      distanceFromBottom: getScrollContainerDistanceFromBottom(scrollContainer),
      isAtBottom: isScrollContainerAtBottom(scrollContainer),
      hasUpwardInputEvidence: hasUpwardInputEvidence(),
      followOutput: followOutputRef.current,
      isJumpSettling: isJumpSettling(),
    });

    if (action === "resume") {
      setFollowOutput(true);
    } else if (action === "stop") {
      stopFollowingOutputFromUserIntent();
    } else if (action === "rearm-history-start") {
      // Wheel listeners can run before or after the browser applies the scroll, so the
      // upward scroll itself re-arms loading when it reaches the start.
      rearmHistoryStartFromUserIntent();
    }

    lastKnownScrollTopRef.current = currentScrollTop;
    lastClampedBaselineScrollTopRef.current = currentScrollTop;
    if (shouldUpdateReadingAnchor) {
      readingAnchor.scroll(currentScrollTop);
    }
    updateScrollMetrics();
    evaluateHistoryStart();
  }, [
    evaluateHistoryStart,
    hasUpwardInputEvidence,
    isJumpSettling,
    readingAnchor,
    rearmHistoryStartFromUserIntent,
    scrollMovement,
    stopFollowingOutputFromUserIntent,
    updateScrollMetrics,
  ]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      historyStartReadyRef.current = true;
      evaluateHistoryStart();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      historyStartReadyRef.current = false;
      disposeHistoryStart();
      historyStartSettleSchedulerRef.current?.cancel();
      historyStartSettleSchedulerRef.current = null;
    };
  }, [disposeHistoryStart, evaluateHistoryStart]);

  useLayoutEffect(() => {
    if (!isActiveRef.current || !isActivationReady) {
      return;
    }
    if (hasRouteBottomAnchorRequest && !followOutputRef.current) {
      return;
    }
    setFollowOutput(true);
    forceStickToBottom();
    const timeout = window.setTimeout(() => {
      if (!followOutputRef.current) {
        return;
      }
      const scrollContainer = scrollContainerRef.current;
      if (!scrollContainer) {
        return;
      }
      if (isScrollContainerNearBottom(scrollContainer)) {
        return;
      }
      scheduleStickToBottom();
    }, WEB_BOTTOM_SETTLE_TIMEOUT_MS);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [
    activationKey,
    forceStickToBottom,
    hasRouteBottomAnchorRequest,
    isActivationReady,
    scheduleStickToBottom,
  ]);

  // Following output is a layout invariant: rows, footer, and bottom offset must
  // reach the browser in the same paint.
  useLayoutEffect(() => {
    const layout: ActiveFollowOutputLayout = {
      scrollContainer: scrollContainerRef.current,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      activationKey,
      isActivationReady,
      renderLiveAuxiliary,
      pluginFooters,
      bottomOverlayInset,
      historyMounted: segments.historyMounted,
      historyVirtualized: segments.historyVirtualized,
      liveHead: segments.liveHead,
      virtualTotalSize,
    };
    const resumedUnchangedLayout = Boolean(
      isActive &&
      !wasFollowOutputLayoutActiveRef.current &&
      lastActiveFollowOutputLayoutRef.current &&
      activeFollowOutputLayoutsEqual(lastActiveFollowOutputLayoutRef.current, layout),
    );
    resumedUnchangedLayoutRef.current = resumedUnchangedLayout;
    pendingResumeGeometryCheckRef.current = resumedUnchangedLayout;
    wasFollowOutputLayoutActiveRef.current = isActive;
    if (!isActive) {
      return;
    }
    lastActiveFollowOutputLayoutRef.current = layout;
    if (!followOutputRef.current || resumedUnchangedLayout) return;
    cancelPendingStickToBottom();
    scrollMessagesToBottom("auto");
    if (scrollContainerRef.current) {
      reconcileProjectedRange(scrollContainerRef.current);
    }
  }, [
    activationKey,
    bottomOverlayInset,
    cancelPendingStickToBottom,
    isActive,
    isActivationReady,
    reconcileProjectedRange,
    pluginFooters,
    renderLiveAuxiliary,
    scrollMessagesToBottom,
    segments.historyMounted,
    segments.historyVirtualized,
    segments.liveHead,
    virtualTotalSize,
  ]);

  useEffect(() => {
    if (!isActive) {
      return;
    }
    const resumedUnchangedLayout = resumedUnchangedLayoutRef.current;
    resumedUnchangedLayoutRef.current = false;
    if (!resumedUnchangedLayout) {
      updateScrollMetrics();
    }
    evaluateHistoryStart();
    if (isHistoryStartSettling()) {
      scheduleHistoryStartPrependSettle();
    }
  }, [
    evaluateHistoryStart,
    hasOlderHistory,
    isLocalHistoryReveal,
    canAutoLoadOlderHistory,
    isActive,
    isAuthoritativeHistoryReady,
    isLoadingOlderHistory,
    olderHistoryProgressKey,
    scheduleHistoryStartPrependSettle,
    isHistoryStartSettling,
    segments.historyMounted.length,
    segments.historyVirtualized.length,
    segments.liveHead.length,
    updateScrollMetrics,
    virtualTotalSize,
  ]);

  useLayoutEffect(() => {
    if (!isActive) {
      return;
    }
    const scrollContainer = scrollContainerRef.current;
    const auxiliaryNode = auxiliaryRef.current;
    const contentNode = contentRef.current;
    if (!scrollContainer || typeof ResizeObserver === "undefined") {
      return;
    }

    if (!pendingResumeGeometryCheckRef.current) {
      updateScrollMetrics();
      evaluateHistoryStart();
    }
    const observer = new ResizeObserver(() => {
      flushSync(() => {
        measureVirtualizedRows();
      });
      const nextGeometry = getObservedViewportGeometry(scrollContainer);
      if (pendingResumeGeometryCheckRef.current) {
        pendingResumeGeometryCheckRef.current = false;
        reportReadingPosition();
        const previousGeometry = lastObservedViewportGeometryRef.current;
        lastObservedViewportGeometryRef.current = nextGeometry;
        // Matching the pre-hide geometry only proves nothing moved while hidden. A sibling
        // in the same frozen subtree (the composer editor) can still resize during the
        // reveal commit, after the activation scroll measured the viewport.
        const needsBottomCorrection =
          followOutputRef.current && !isScrollContainerAtBottom(scrollContainer);
        if (
          previousGeometry &&
          observedViewportGeometriesEqual(previousGeometry, nextGeometry) &&
          !needsBottomCorrection
        ) {
          return;
        }
      } else {
        lastObservedViewportGeometryRef.current = nextGeometry;
      }
      if (deferredLayoutFrameRef.current === null) {
        reconcileReadingPosition();
      }
      if (isHistoryStartSettling()) {
        scheduleHistoryStartPrependSettle();
      }
      updateScrollMetrics();
      evaluateHistoryStart();
      if (!followOutputRef.current) {
        return;
      }
      // ResizeObserver runs before paint. Following in the next frame exposes
      // the newly grown row at the old offset for one painted frame.
      forceStickToBottom();
    });
    layoutObserverRef.current = observer;
    observer.observe(scrollContainer);
    if (auxiliaryNode) {
      observer.observe(auxiliaryNode);
    }
    for (const node of layoutNodesRef.current) {
      observer.observe(node);
    }
    // Paced reveal commits inside a message without rerendering this viewport.
    // Observe those commits too, so the next frame sees the grown content at the
    // bottom instead of waiting for the resize notification after animation frames.
    const contentChanges = new MutationObserver(() => {
      if (isActiveRef.current && followOutputRef.current) forceStickToBottom();
    });
    if (contentNode)
      contentChanges.observe(contentNode, { childList: true, characterData: true, subtree: true });
    return () => {
      layoutObserverRef.current = null;
      observer.disconnect();
      contentChanges.disconnect();
    };
  }, [
    reconcileReadingPosition,
    evaluateHistoryStart,
    isActive,
    reportReadingPosition,
    scheduleHistoryStartPrependSettle,
    isHistoryStartSettling,
    forceStickToBottom,
    updateScrollMetrics,
    measureVirtualizedRows,
  ]);

  useLayoutEffect(() => {
    if (!isActive) {
      return;
    }
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) {
      return;
    }

    const markUpwardViewportInput = () => {
      markUpwardInputEvidence();
      if (scrollContainer.scrollTop <= USER_SCROLL_DELTA_EPSILON) {
        rearmHistoryStartFromUserIntent();
      }
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) {
        return;
      }
      // At the end a movement down scrolls nothing, so it has to end the sum of the movement up itself.
      if (event.deltaY > 0) {
        scrollMovement.clearUpward();
        return;
      }
      if (event.deltaY < 0 && !canNestedScrollerConsumeUpwardInput(event.target, scrollContainer)) {
        markUpwardViewportInput();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isUpwardViewportScrollKey(event)) {
        return;
      }
      if (canNestedScrollerConsumeUpwardInput(event.target, scrollContainer)) {
        return;
      }
      markUpwardViewportInput();
    };
    const handlePointerDown = (event: PointerEvent) => {
      clearMouseScrollGesture();
      if (
        event.pointerType !== "mouse" ||
        !event.isPrimary ||
        (event.button !== 0 && event.button !== 1) ||
        isEditableEventTarget(event.target)
      ) {
        return;
      }
      if (event.button === 0) {
        if (isVerticalScrollbarGutterPress(event, scrollContainer)) {
          mouseScrollGestureRef.current = { kind: "scrollbar", pointerId: event.pointerId };
        }
        return;
      }
      mouseScrollGestureRef.current = {
        kind: "autoscroll",
        pointerId: event.pointerId,
        lastClientY: event.clientY,
        hasUpwardEvidence: false,
        evidenceExpiryFrame: null,
      };
    };
    const handlePointerMove = (event: PointerEvent) => {
      const gesture = mouseScrollGestureRef.current;
      if (!gesture || gesture.kind !== "autoscroll" || gesture.pointerId !== event.pointerId) {
        return;
      }
      if (event.clientY < gesture.lastClientY - USER_SCROLL_DELTA_EPSILON) {
        gesture.hasUpwardEvidence = true;
        if (gesture.evidenceExpiryFrame !== null) {
          window.cancelAnimationFrame(gesture.evidenceExpiryFrame);
        }
        gesture.evidenceExpiryFrame = window.requestAnimationFrame(() => {
          if (mouseScrollGestureRef.current === gesture) {
            mouseScrollGestureRef.current = null;
          }
        });
      }
      gesture.lastClientY = event.clientY;
    };
    const handlePointerEnd = (event: PointerEvent) => {
      const gesture = mouseScrollGestureRef.current;
      if (gesture?.pointerId === event.pointerId && gesture.kind === "scrollbar") {
        clearMouseScrollGesture();
      }
    };
    const handlePointerCancel = (event: PointerEvent) => {
      if (mouseScrollGestureRef.current?.pointerId === event.pointerId) {
        clearMouseScrollGesture();
      }
    };
    const handleTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) {
        return;
      }
      lastTouchClientYRef.current = touch.clientY;
    };
    const handleTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) {
        return;
      }
      const previousTouchY = lastTouchClientYRef.current;
      if (previousTouchY === null) {
        lastTouchClientYRef.current = touch.clientY;
        return;
      }
      if (touch.clientY < previousTouchY) {
        scrollMovement.clearUpward();
        lastTouchClientYRef.current = touch.clientY;
        return;
      }
      if (touch.clientY > previousTouchY + USER_SCROLL_DELTA_EPSILON) {
        if (!canNestedScrollerConsumeUpwardInput(event.target, scrollContainer)) {
          markUpwardViewportInput();
        }
        lastTouchClientYRef.current = touch.clientY;
      }
    };
    const handleTouchEnd = () => {
      lastTouchClientYRef.current = null;
    };

    // Read user movement before the virtualizer's bubbling listener flushes a
    // layout correction. Scroll events reuse the last committed row geometry.
    scrollContainer.addEventListener("scroll", handleDomScroll, { passive: true, capture: true });
    scrollContainer.addEventListener("wheel", handleWheel, { passive: true });
    scrollContainer.addEventListener("keydown", handleKeyDown, { passive: true });
    scrollContainer.addEventListener("pointerdown", handlePointerDown, { passive: true });
    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("pointerup", handlePointerEnd, { passive: true });
    window.addEventListener("pointercancel", handlePointerCancel, { passive: true });
    window.addEventListener("blur", clearMouseScrollGesture);
    scrollContainer.addEventListener("touchstart", handleTouchStart, { passive: true });
    scrollContainer.addEventListener("touchmove", handleTouchMove, { passive: true });
    scrollContainer.addEventListener("touchend", handleTouchEnd, { passive: true });
    scrollContainer.addEventListener("touchcancel", handleTouchEnd, { passive: true });

    return () => {
      scrollContainer.removeEventListener("scroll", handleDomScroll, true);
      scrollContainer.removeEventListener("wheel", handleWheel);
      scrollContainer.removeEventListener("keydown", handleKeyDown);
      scrollContainer.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("blur", clearMouseScrollGesture);
      scrollContainer.removeEventListener("touchstart", handleTouchStart);
      scrollContainer.removeEventListener("touchmove", handleTouchMove);
      scrollContainer.removeEventListener("touchend", handleTouchEnd);
      scrollContainer.removeEventListener("touchcancel", handleTouchEnd);
      clearUpwardInputEvidence();
    };
  }, [
    clearMouseScrollGesture,
    clearUpwardInputEvidence,
    handleDomScroll,
    isActive,
    markUpwardInputEvidence,
    rearmHistoryStartFromUserIntent,
    scrollMovement,
  ]);

  const focusViewport = useStableEvent(() =>
    scrollContainerRef.current?.focus({ preventScroll: true }),
  );
  const scrollViewportToBottom = useStableEvent(() => {
    clearUpwardInputEvidence();
    scrollMovement.reset();
    setFollowOutput(true);
    cancelPendingStickToBottom();
    forceStickToBottom();
  });
  const prepareViewportForChange = useStableEvent(() => {
    if (!followOutputRef.current) {
      return;
    }
    scheduleStickToBottom();
  });
  const holdViewportRow = useStableEvent(
    (rowId: string, apply: () => void, triggerEdge: DisclosureTriggerEdge) => {
      cancelPendingStickToBottom();
      setFollowOutput(false);
      const row = measureRows()?.rows.find((candidate) => candidate.id === rowId);
      const scrollTop = scrollContainerRef.current?.scrollTop;
      if (scrollTop !== undefined) {
        lastClampedBaselineScrollTopRef.current = scrollTop;
      }
      if (row && scrollTop !== undefined) readingAnchor.pin(row, triggerEdge, scrollTop);
      disclosurePendingRef.current = true;
      apply();
    },
  );
  const collapseViewportRow = useStableEvent((rowId: string, apply: () => void) => {
    const container = scrollContainerRef.current;
    const row = container?.querySelector<HTMLElement>(
      `[data-history-row-id="${CSS.escape(rowId)}"]`,
    );
    const messageId = row?.dataset.messageId;
    if (container && row && messageId) {
      const line = container.getBoundingClientRect().top + topClearanceRef.current;
      const { top, bottom } = row.getBoundingClientRect();
      const target = findRowCollapseTarget({
        rowId,
        following: followOutputRef.current,
        row: { top: top - line, bottom: bottom - line },
      });
      if (target) scrollToMessage(messageId, { region: () => target });
    }
    apply();
  });
  const scrollViewportToMessage = useStableEvent(scrollToMessage);
  const cancelStickToBottomOnUnmount = useStableEvent(cancelPendingStickToBottom);
  const viewportHandle = useMemo<StreamViewportHandle>(
    () => ({
      focus: focusViewport,
      scrollToBottom: scrollViewportToBottom,
      prepareForViewportChange: prepareViewportForChange,
      holdRow: holdViewportRow,
      collapseRow: collapseViewportRow,
      scrollToMessage: scrollViewportToMessage,
    }),
    [
      collapseViewportRow,
      focusViewport,
      holdViewportRow,
      prepareViewportForChange,
      scrollViewportToBottom,
      scrollViewportToMessage,
    ],
  );
  // Keep one stable handle in viewportRef while mounted so layout-effect cleanups never null it
  // out before child DisclosureRow layout effects run.
  useLayoutEffect(() => {
    viewportRef.current = viewportHandle;
    return () => {
      if (viewportRef.current === viewportHandle) {
        viewportRef.current = null;
      }
      cancelStickToBottomOnUnmount();
    };
  }, [cancelStickToBottomOnUnmount, viewportHandle, viewportRef]);

  const contentContainerStyle = useMemo((): CSSProperties => {
    const gutter = isMobileBreakpoint ? 8 : CHAT_COLUMN_BASE_GUTTER;
    return {
      display: "flex",
      flexDirection: "column",
      minHeight: "100%",
      paddingTop: CONTENT_PADDING_TOP_PX,
      paddingBottom: CONTENT_PADDING_BOTTOM_PX,
      paddingLeft: gutter,
      paddingRight: gutter,
      ...railPadding,
      boxSizing: "border-box",
    };
  }, [isMobileBreakpoint, railPadding]);
  const scrollContainerStyle = useMemo((): CSSProperties => {
    const overlayScrollbarEnabled = scrollEnabled && !isMobileBreakpoint;
    return {
      width: "100%",
      height: "100%",
      overflowX: "hidden",
      overflowY: scrollEnabled ? "auto" : "hidden",
      overscrollBehaviorY: "contain",
      // The browser still anchors delayed image growth while following output.
      // Detached reading has one owner: reconcileReadingPosition.
      overflowAnchor: followOutput ? "auto" : "none",
      scrollbarWidth: overlayScrollbarEnabled ? "none" : undefined,
      opacity: historyStartPaginationState.visible ? 1 : 0,
    };
  }, [followOutput, historyStartPaginationState.visible, isMobileBreakpoint, scrollEnabled]);
  const viewportStyle = useMemo(
    (): CSSProperties => ({
      position: "relative",
      flex: 1,
      minWidth: 0,
      minHeight: 0,
    }),
    [],
  );
  const virtualRowsContainerStyle = useMemo(
    (): CSSProperties => ({
      height: virtualTotalSize,
      flexShrink: 0,
    }),
    [virtualTotalSize],
  );
  const renderVirtualRowStyle = useCallback(
    (start: number): CSSProperties => ({
      position: "absolute",
      top: 0,
      left: 0,
      display: "flex",
      flexDirection: "column",
      width: "100%",
      transform: `translateY(${start - VIRTUALIZER_SCROLL_MARGIN_PX}px)`,
    }),
    [],
  );
  const mountedHistoryRows = useMemo(() => {
    return segments.historyMounted.map((item, index) => (
      <div
        key={item.id}
        data-history-row-id={item.id}
        data-message-id={getStreamItemMessageId(item)}
        data-plugin-row={item.kind === "plugin" ? "true" : undefined}
        ref={observeLayoutElement}
        style={streamRowStyle}
      >
        <StreamRowContent
          item={item}
          index={index}
          items={segments.historyMounted}
          render={renderHistoryMountedRow}
        />
      </div>
    ));
  }, [observeLayoutElement, renderHistoryMountedRow, segments.historyMounted]);
  const liveHeadRows = useMemo(() => {
    return segments.liveHead.map((item, index) => (
      <div
        key={item.id}
        data-history-row-id={item.id}
        data-message-id={getStreamItemMessageId(item)}
        data-plugin-row={item.kind === "plugin" ? "true" : undefined}
        ref={observeLayoutElement}
        style={streamRowStyle}
      >
        <StreamRowContent
          item={item}
          index={index}
          items={segments.liveHead}
          revision={liveHeadRowRevision}
          render={renderLiveHeadRow}
        />
      </div>
    ));
  }, [observeLayoutElement, liveHeadRowRevision, renderLiveHeadRow, segments.liveHead]);
  const mountedRows = useMemo(
    () => [...mountedHistoryRows, ...liveHeadRows],
    [liveHeadRows, mountedHistoryRows],
  );
  const liveAuxiliary = useMemo(() => {
    return renderLiveAuxiliary();
  }, [renderLiveAuxiliary]);
  const canLoadEarlier = canManuallyLoadOlderHistory({
    isAuthoritativeHistoryReady,
    progressKey: olderHistoryProgressKey,
  });
  const historyStartSlot = useMemo(
    () => (
      <HistoryStartSlot
        paginationState={historyStartPaginationState}
        hasOlderHistory={hasOlderHistory}
        canLoadEarlier={canLoadEarlier}
        onLoadEarlier={loadEarlierHistoryStart}
      />
    ),
    [historyStartPaginationState, hasOlderHistory, canLoadEarlier, loadEarlierHistoryStart],
  );
  const shouldRenderEmpty =
    !boundary.hasMountedHistory &&
    !boundary.hasVirtualizedHistory &&
    !boundary.hasLiveHead &&
    !liveAuxiliary &&
    bottomOverlayInset === 0;

  return (
    <div style={viewportStyle}>
      <div
        ref={handleScrollContainerRef}
        // Let clicks focus the feed for browser keyboard scrolling without adding a Tab stop.
        tabIndex={-1}
        data-testid="agent-chat-scroll"
        data-overlay-scrollbar={scrollEnabled && !isMobileBreakpoint ? "true" : undefined}
        id={`agent-chat-scroll-${shouldUseVirtualizer ? "web-dom-virtualized" : "web-dom-scroll"}`}
        style={scrollContainerStyle}
      >
        <div ref={handleContentRef} style={contentContainerStyle}>
          {historyStartSlot}
          <div ref={rowsHostRef} style={streamRowsHostStyle}>
            <div ref={virtualSpacerRef} style={virtualRowsContainerStyle} />
            {[
              ...virtualRows.map((virtualRow) => {
                const item = segments.historyVirtualized[virtualRow.index];
                if (!item) return null;
                return (
                  <div
                    key={virtualRow.key}
                    data-index={virtualRow.index}
                    data-history-row-id={item.id}
                    data-message-id={getStreamItemMessageId(item)}
                    data-plugin-row={item.kind === "plugin" ? "true" : undefined}
                    ref={measureVirtualizedRowElement}
                    style={renderVirtualRowStyle(virtualRow.start)}
                  >
                    <StreamRowContent
                      item={item}
                      index={virtualRow.index}
                      items={segments.historyVirtualized}
                      render={renderHistoryVirtualizedRow}
                    />
                  </div>
                );
              }),
              ...mountedRows,
            ]}
          </div>
          {shouldRenderEmpty ? listEmptyComponent : null}
          <div ref={auxiliaryRef} style={streamRowStyle}>
            {pluginFooters}
            {liveAuxiliary}
            <BottomOverlaySpacer height={bottomOverlayInset} />
          </div>
        </div>
      </div>
      {scrollEnabled && !isMobileBreakpoint ? (
        <DomOverlayScrollbar
          ref={overlayScrollbarRef}
          scrollContainerRef={scrollContainerRef}
          onUserScrollUp={stopFollowingOutputFromUserIntent}
          observeContent={false}
        />
      ) : null}
    </div>
  );
}

export function createWebStreamStrategy(input: CreateWebStreamStrategyInput): StreamStrategy {
  return createStreamStrategy({
    render: (renderInput) => (
      <WebStreamViewport {...renderInput} isMobileBreakpoint={input.isMobileBreakpoint} />
    ),
    orderTailReverse: false,
    orderHeadReverse: false,
    assistantTurnTraversalStep: -1,
    edgeSlot: "footer",
    historyLiveBoundaryEdge: "last",
    liveHeadHistoryBoundaryEdge: "first",
    frameChildOrder: "content-then-footer",
    bottomAnchorTransportBehavior: {
      verificationDelayFrames: 0,
      verificationRetryMode: "rescroll",
    },
    disableParentScrollOnInlineDetailsExpansion: false,
    anchorBottomOnContentSizeChange: true,
    animateManualScrollToBottom: false,
    useVirtualizedList: false,
    isNearBottom: (inputMetrics) => {
      const distanceFromBottom = Math.max(
        0,
        inputMetrics.contentHeight - (inputMetrics.offsetY + inputMetrics.viewportHeight),
      );
      return distanceFromBottom <= inputMetrics.threshold;
    },
    getBottomOffset: (metrics) => Math.max(0, metrics.contentHeight - metrics.viewportHeight),
  });
}
