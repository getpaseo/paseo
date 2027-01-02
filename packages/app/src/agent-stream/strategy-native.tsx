import { useSwitchDestination } from "@/mobile-panels/switch-cover";
import { watchdog } from "@/watchdog";
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Animated,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollView,
  type ScrollViewProps,
  type ViewStyle,
} from "react-native";
import {
  LegendList,
  type LegendListRef,
  type LegendListRenderItemProps,
  useSyncLayout,
} from "@legendapp/list/react-native";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useChatFindSelectedMessageId } from "@/agent-stream/chat-find";
import { useChatColumnRailPadding } from "@/chat-rail";
import { useNativeSplashHold } from "@/native-splash";
import { getStreamItemMessageId, type StreamItem } from "@/types/stream";
import { useStableEvent } from "@/hooks/use-stable-event";
import { afterPaintScheduler, type AfterPaintScheduler } from "@/utils/after-paint-scheduler";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { useCenterRegionLayout, type CenterRegionGeometry } from "@/shell-layout";
import { useFlickKeyboardDismiss } from "@/keyboard/flick-dismiss";
import { estimateRestingDockHeight } from "@/composer/dock/resting-height";
import { shouldAnimateNativeScrollToBottom } from "./native-scroll-animation";
import { useRevisedHistoryRows } from "./history-row-revision";
import { useBottomAnchorController } from "./bottom-anchor-controller";
import {
  createNativeDisclosureHold,
  disclosureAnchor,
  createEndHoldDistance,
  type EndHoldDistance,
} from "./native-disclosure-hold";
import {
  END_PIN_FOLLOWS_VIEWPORT_RESIZE,
  EndPinnedScrollView,
  getInitialEndPinMode,
  type EndPinMode,
  type InitialEndPinMode,
} from "./native-end-pin";
import { createNewRowEstimates } from "./new-row-estimates";
import { createInitialRowEstimates } from "./initial-row-estimate";
import {
  createInitialDrawDistanceExpansion,
  type DrawDistanceStage,
} from "./initial-draw-distance";
import type {
  DisclosureTriggerEdge,
  ScrollToMessageOptions,
  StreamRenderInput,
  StreamStrategy,
  StreamViewportHandle,
} from "./strategy";
import {
  createStreamStrategy,
  findRowCollapseTarget,
  isNearBottomForStreamRenderStrategy,
} from "./strategy";
import {
  canManuallyLoadOlderHistory,
  isHistoryStartVisible,
  isNativeHistoryVisible,
  type HistoryStartPaginationInput,
} from "./history-start-pagination";
import { HISTORY_START_SLOT_HEIGHT_PX, HistoryStartSlot } from "./history-start-slot";
import { useHistoryStartPagination } from "./use-history-start-pagination";
import { nativeHistoryStartGeometry } from "./native-history-start-geometry";
import {
  createNativeMessageJump,
  readNativeReadingRowId,
  nativeRowFromReadingLine,
  type NativeTimelineGeometry,
} from "./native-timeline-position";
import { useStreamTopClearance, useStreamTopOverlayInset } from "./top-overlay";
import {
  attachNativeScrollY,
  createTimelineScrollListeners,
  locateInScrollContent,
  TimelineStickyScrollContext,
  type NativeScrollHost,
} from "./timeline-scroll";
import {
  createHistoryStartSettleScheduler,
  type HistoryStartSettleScheduler,
} from "./history-start-settle-scheduler";

const HISTORY_START_SETTLE_FRAMES = 2;
// Start with a viewport-only buffer so LegendList mounts fewer Markdown rows before first paint,
// expand to a compact idle reserve after reveal, and promote to the full scroll reserve on drag.
const INITIAL_NATIVE_STREAM_DRAW_DISTANCE = 100;
const IDLE_NATIVE_STREAM_DRAW_DISTANCE = 500;
const NATIVE_STREAM_DRAW_DISTANCE = 2000;
const DRAW_DISTANCE_BY_STAGE: Record<DrawDistanceStage, number> = {
  initial: INITIAL_NATIVE_STREAM_DRAW_DISTANCE,
  idle: IDLE_NATIVE_STREAM_DRAW_DISTANCE,
  scroll: NATIVE_STREAM_DRAW_DISTANCE,
};
// Match the average rendered stream row height so doInitialAllocateContainers avoids allocating
// 2-3x too many containers before layout measurements arrive.
const ESTIMATED_NATIVE_STREAM_ITEM_SIZE = 220;
// Following resumes after a disclosure or a user scroll only from the end, so resuming never moves
// the rows the user is looking at. Web resumes within the same distance (strategy-web.tsx).
const AT_END_OFFSET_PX = 1;
// "handled" lets links, tool calls, and copy buttons act on the first tap while the keyboard is
// open. A tap that no child claims still closes it.
const HISTORY_KEYBOARD_PERSIST_TAPS = "handled";
// A disclosure settles after this many frames without an item size change.
const DISCLOSURE_QUIET_FRAMES = 2;
const BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR = Object.freeze({
  verificationDelayFrames: 2,
  verificationRetryMode: "recheck" as const,
});

type RowLayoutSyncRegistry = Map<string, () => void>;

// A disclosure toggle changes a row from the row's own state, so LegendList's container does not
// re-render and would learn the new height from onLayout a task later, a frame after the change
// painted. The row's measurement trigger, called next to the toggle, batches the measurement and
// the corrected positions into the toggle's own commit.
function RowLayoutSync(props: {
  rowId: string;
  registry: RowLayoutSyncRegistry;
  children: ReactNode;
}) {
  const { rowId, registry } = props;
  const syncLayout = useSyncLayout();
  useLayoutEffect(() => {
    registry.set(rowId, syncLayout);
    return () => {
      if (registry.get(rowId) === syncLayout) {
        registry.delete(rowId);
      }
    };
  }, [registry, rowId, syncLayout]);
  return props.children;
}

// RowLayoutSync registers mounted rows in child layout effects before this sibling runs.
function FirstCommitRows({ registry }: { registry: RowLayoutSyncRegistry }) {
  const destination = useSwitchDestination();
  useLayoutEffect(() => {
    if (destination) watchdog?.workspaceSwitch.rows(destination.id, registry.size);
  }, [destination, registry]);
  return null;
}

function distanceFromEnd(input: {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}): number {
  return Math.max(0, input.contentHeight - input.viewportHeight - input.offsetY);
}
const viewportStyle: ViewStyle = { flex: 1 };

function keyExtractor(item: { id: string }): string {
  return item.id;
}

function InitialDrawDistanceExpansion({
  schedule,
  collapse,
}: {
  schedule: () => () => void;
  collapse: () => void;
}) {
  const isSidebarActive = useIsMobilePanelActive("agent-list");
  useLayoutEffect(() => {
    if (isSidebarActive) {
      collapse();
      return;
    }
    return schedule();
  }, [schedule, collapse, isSidebarActive]);
  return null;
}

export function scheduleListPlacedCommit(
  initialEndPinMode: InitialEndPinMode,
  afterPaint: AfterPaintScheduler,
  onPlaced: () => void,
): (() => void) | null {
  if (initialEndPinMode === "synchronous") {
    // Synchronous initial end-pinning (GPUI) has no native anchor swap between `"initial"` and
    // `"following"`, so release `isListPlaced` (and `useNativeSplashHold`) without waiting on
    // `afterPaint`.
    onPlaced();
    return null;
  }
  return afterPaint.schedule(onPlaced);
}

export function resolveNativeReplacementIndex(
  previousAnchorKey: string | null | undefined,
  rowIndexById: ReadonlyMap<string, number>,
  readingRowReplacements: StreamRenderInput["readingRowReplacements"],
): number | undefined {
  if (!previousAnchorKey || rowIndexById.has(previousAnchorKey)) {
    return undefined;
  }
  const replacementId = readingRowReplacements?.get(previousAnchorKey);
  return replacementId !== undefined ? rowIndexById.get(replacementId) : undefined;
}

export function computeEstimatedNativeListSize(centerLayout: CenterRegionGeometry): {
  width: number;
  height: number;
} {
  // A floating header lies over the list. Otherwise the list starts below it, and headerHeight
  // already includes the top inset.
  const headerHeight = centerLayout.chrome.floatingHeader ? 0 : centerLayout.chrome.headerHeight;
  const dockHeight = estimateRestingDockHeight(centerLayout.insets.bottom);
  return {
    width: Math.max(0, centerLayout.width),
    height: Math.max(0, centerLayout.height - headerHeight - dockHeight),
  };
}

// Heights to start from on a revisit, kept for the life of the app. The cap bounds them, so a
// removed host needs no cleanup: its entries hold no message text and age out as chats are opened.
const initialRowEstimates = createInitialRowEstimates(512);

function NativeStreamViewport(
  props: StreamRenderInput & {
    strategy: StreamStrategy;
    afterPaint: AfterPaintScheduler;
    resolveEndPinMode: () => InitialEndPinMode;
  },
) {
  const {
    contentMaxWidth,
    readingRowReplacements,
    agentId,
    segments,
    historyRowRevision,
    liveHeadRowRevision,
    renderers,
    listEmptyComponent,
    pluginFooters,
    viewportRef,
    routeBottomAnchorRequest,
    isAuthoritativeHistoryReady,
    isInitialHistoryLoading,
    revealInitialHistory,
    suppressInitialHide,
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
    listStyle,
    baseListContentContainerStyle,
    bottomOverlayInset = 0,
    bottomControlCover = 0,
    strategy,
    afterPaint,
    resolveEndPinMode,
  } = props;
  const isActive = useRetainedPanelActive();
  const centerLayout = useCenterRegionLayout();
  const estimatedListSize = useMemo(
    () => computeEstimatedNativeListSize(centerLayout),
    [centerLayout],
  );
  const [drawDistance, setDrawDistance] = useState(INITIAL_NATIVE_STREAM_DRAW_DISTANCE);
  const drawDistanceRef = useRef(drawDistance);
  drawDistanceRef.current = drawDistance;
  const [drawDistanceExpansion] = useState(() =>
    createInitialDrawDistanceExpansion(
      {
        requestFrame: (callback) => requestAnimationFrame(callback),
        cancelFrame: (id) => cancelAnimationFrame(id),
      },
      (stage) => setDrawDistance(DRAW_DISTANCE_BY_STAGE[stage]),
    ),
  );
  const { renderHistoryMountedRow, renderLiveHeadRow, renderLiveAuxiliary } = renderers;
  const listRef = useRef<LegendListRef>(null);
  // LegendList places the rows once, behind a hidden reveal, when the list mounts. The ref records
  // that at once. The state follows once the revealed frame is on screen, which keeps the end pin
  // swap and the draw distance expansion off that frame.
  const [isListPlaced, setIsListPlaced] = useState(false);
  const isListPlacedRef = useRef(false);
  const cancelPlacedCommitRef = useRef<(() => void) | null>(null);
  // Cancelled on unmount only: a tab retarget keeps this list, and it reports ready just once.
  useEffect(() => () => cancelPlacedCommitRef.current?.(), []);
  const streamViewportMetricsRef = useRef({
    containerKey: "native-virtualized",
    contentHeight: 0,
    viewportWidth: 0,
    viewportHeight: 0,
    offsetY: 0,
    viewportMeasuredForKey: null as string | null,
    contentMeasuredForKey: null as string | null,
  });
  const isUserScrollActiveRef = useRef(false);
  // Older messages sit at the content start.
  const scrollKeyboardDismiss = useFlickKeyboardDismiss({ farEnd: "start" });
  const userScrollEndFrameIdRef = useRef<number | null>(null);
  const isReleasedAtEndRef = useRef(false);
  const programmaticScrollEventBudgetRef = useRef(0);
  const historyStartReadyRef = useRef(false);
  const historyStartSettleSchedulerRef = useRef<HistoryStartSettleScheduler | null>(null);

  const historyItems = useMemo(() => {
    if (segments.historyVirtualized.length === 0) {
      return segments.historyMounted;
    }
    return [...segments.historyVirtualized, ...segments.historyMounted];
  }, [segments.historyMounted, segments.historyVirtualized]);
  const historyRows = useRevisedHistoryRows(historyItems, historyRowRevision);
  // Live rows are the tail of the list, so a row that finishes keeps its id, container and measured
  // size when it moves into history. A fresh identity per live-head change re-renders every live
  // row, which is how they pick up neighbour and expansion changes (`liveHeadRowRevision`).
  const liveRows = useMemo(() => {
    void liveHeadRowRevision;
    return segments.liveHead.map((item) => ({ ...item }));
  }, [segments.liveHead, liveHeadRowRevision]);
  const liveRowIds = useMemo(() => new Set(liveRows.map((item) => item.id)), [liveRows]);
  const [newRowEstimates] = useState(() => createNewRowEstimates<StreamItem>());
  const rows = useMemo(() => {
    const nextRows = [...historyRows, ...liveRows];
    newRowEstimates.noteRows(nextRows);
    return nextRows;
  }, [newRowEstimates, historyRows, liveRows]);
  const rowIndexById = useMemo(() => new Map(rows.map((item, index) => [item.id, index])), [rows]);
  const lastReadingAnchorRef = useRef<{ key: string; offset: number } | null>(null);
  const isEndPinnedRef = useRef(false);
  const columnWidth = Math.min(estimatedListSize.width, contentMaxWidth ?? estimatedListSize.width);
  const getEstimatedItemSize = useStableEvent(
    (item: StreamItem) =>
      newRowEstimates.estimate(item) ?? initialRowEstimates.estimate(agentId, columnWidth, item),
  );
  const getHistoryStartPaginationInput = useStableEvent((): HistoryStartPaginationInput => {
    const metrics = streamViewportMetricsRef.current;
    const hasMeasuredViewport =
      metrics.viewportMeasuredForKey === metrics.containerKey &&
      metrics.contentMeasuredForKey === metrics.containerKey;
    const geometry = nativeHistoryStartGeometry({
      contentHeight: metrics.contentHeight,
      viewportHeight: metrics.viewportHeight,
      offsetY: metrics.offsetY,
      topOverlayInset,
    });
    return {
      ...geometry,
      hasOlderHistory,
      isLoadingOlderHistory,
      isLocalHistoryReveal,
      canAutoLoadOlder: canAutoLoadOlderHistory,
      // Reveal an already-filled measured viewport immediately; keep waiting on
      // rAF before auto-fetching older pages on underfilled views.
      isReady:
        isActive &&
        isAuthoritativeHistoryReady &&
        (historyStartReadyRef.current || !geometry.isUnderfilled) &&
        hasMeasuredViewport,
      progressKey: olderHistoryProgressKey,
    };
  });
  const { state: historyStartPaginationState, controller: historyStartPagination } =
    useHistoryStartPagination({
      initiallyVisible: !isInitialHistoryLoading,
      read: getHistoryStartPaginationInput,
      load: async () => onNearHistoryStart(),
      scheduleSettle: () => scheduleHistoryStartSettle(),
    });
  const evaluateHistoryStart = useStableEvent(() => historyStartPagination.update());
  const disposeHistoryStart = useStableEvent(() => historyStartPagination.dispose());
  const isHistoryStartSettling = useStableEvent(
    () => historyStartPagination.state.status === "settling",
  );
  const finishInitialFill = useStableEvent(() => historyStartPagination.reveal());
  const lastReportedVisibilityRef = useRef<{ agentId: string; visible: boolean } | null>(null);
  const reportInitialHistoryVisibility = useStableEvent((visible: boolean) => {
    const previous = lastReportedVisibilityRef.current;
    if (previous && previous.agentId === agentId && previous.visible === visible) {
      return;
    }
    lastReportedVisibilityRef.current = { agentId, visible };
    onInitialHistoryVisibilityChange?.(visible);
  });
  const historyStartVisible = isHistoryStartVisible(
    historyStartPaginationState.visible,
    Boolean(revealInitialHistory),
  );
  useLayoutEffect(() => {
    reportInitialHistoryVisibility(
      isNativeHistoryVisible(
        isListPlacedRef.current,
        historyStartPaginationState.visible,
        Boolean(revealInitialHistory),
      ),
    );
  }, [
    agentId,
    isListPlaced,
    historyStartPaginationState.visible,
    revealInitialHistory,
    reportInitialHistoryVisibility,
  ]);
  const loadEarlierHistoryStart = useStableEvent(() => historyStartPagination.loadManual());
  const scheduleHistoryStartSettle = useStableEvent(() => {
    let scheduler = historyStartSettleSchedulerRef.current;
    if (!scheduler) {
      scheduler = createHistoryStartSettleScheduler({
        settleFrames: HISTORY_START_SETTLE_FRAMES,
        requestFrame: requestAnimationFrame,
        cancelFrame: cancelAnimationFrame,
        isSettling: () => isHistoryStartSettling(),
        isLoading: () => getHistoryStartPaginationInput().isLoadingOlderHistory,
        onSettle: () => historyStartPagination.settle(),
      });
      historyStartSettleSchedulerRef.current = scheduler;
    }
    scheduler.schedule();
  });

  const clearPendingUserScrollEnd = useCallback(() => {
    if (userScrollEndFrameIdRef.current !== null) {
      cancelAnimationFrame(userScrollEndFrameIdRef.current);
      userScrollEndFrameIdRef.current = null;
    }
  }, []);

  const getBottomAnchorTransportBehavior = useCallback(() => BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR, []);

  const getRows = useStableEvent(() => rows);
  const getPositionGeometry = useStableEvent(
    (): NativeTimelineGeometry => ({
      headerHeight: HISTORY_START_SLOT_HEIGHT_PX,
      topPadding: topOverlayInset,
      topClearance,
      bottomOverlayInset,
      bottomControlCover,
    }),
  );
  const [messageJump] = useState(() =>
    createNativeMessageJump({
      getList: () => listRef.current,
      getRows,
      getGeometry: getPositionGeometry,
      requestFrame: (callback) => requestAnimationFrame(callback),
      cancelFrame: (frameId) => cancelAnimationFrame(frameId),
    }),
  );
  useEffect(() => () => messageJump.cancel(), [agentId, messageJump]);

  const scrollToBottom = useCallback(
    (animated: boolean) => {
      programmaticScrollEventBudgetRef.current = 3;
      const metrics = streamViewportMetricsRef.current;
      // The native scroll view finds its end from the content it has mounted, and the end pin holds
      // it from there. LegendList's own scrollToEnd keeps re-aiming at the end its JS sizes predict
      // until it lands, which runs ahead of the mount and scrolls the end out of view.
      const list = listRef.current;
      messageJump.cancel();
      list?.cancelScroll();
      // The scroll component is `EndPinnedScrollView`, a ScrollView.
      (list?.getNativeScrollRef() as ScrollView | undefined)?.scrollToEnd({
        animated:
          animated &&
          shouldAnimateNativeScrollToBottom({
            distanceFromEnd: distanceFromEnd(metrics),
            viewportHeight: metrics.viewportHeight,
            drawDistance: drawDistanceRef.current,
          }),
      });
      const endOffsetY = Math.max(0, metrics.contentHeight - metrics.viewportHeight);
      streamViewportMetricsRef.current = { ...metrics, offsetY: endOffsetY };
      onNearBottomChange(true);
    },
    [messageJump, onNearBottomChange],
  );

  const bottomAnchorController = useBottomAnchorController({
    agentId,
    routeRequest: routeBottomAnchorRequest,
    isAuthoritativeHistoryReady,
    renderStrategy: "legend-stream",
    getTransportBehavior: getBottomAnchorTransportBehavior,
    getMeasurementState: () => streamViewportMetricsRef.current,
    isNearBottom: () => {
      const metrics = streamViewportMetricsRef.current;
      return isNearBottomForStreamRenderStrategy({
        strategy,
        offsetY: metrics.offsetY,
        threshold: 32,
        contentHeight: metrics.contentHeight,
        viewportHeight: metrics.viewportHeight,
      });
    },
    scrollToBottom,
    endPinFollowsViewportResize: END_PIN_FOLLOWS_VIEWPORT_RESIZE,
  });

  const [rowLayoutSyncRegistry] = useState<RowLayoutSyncRegistry>(() => new Map());
  const isAtEnd = useStableEvent(
    () => distanceFromEnd(streamViewportMetricsRef.current) <= AT_END_OFFSET_PX,
  );
  // A hold on the content end mounts the end pin while detached (`holdRow`). The release reads the
  // tracked distance instead of the offset: the content size reaches JS before the pin's scroll does.
  const [endHold, setEndHold] = useState<{ rowId: string; distance: EndHoldDistance } | null>(null);
  const releaseDisclosure = useStableEvent(() => {
    setEndHold(null);
    bottomAnchorController.releaseDisclosure({
      isAtEnd: endHold ? endHold.distance.current() <= AT_END_OFFSET_PX : isAtEnd(),
    });
  });
  const [disclosureHold] = useState(() =>
    createNativeDisclosureHold({
      quietFrames: DISCLOSURE_QUIET_FRAMES,
      requestFrame: requestAnimationFrame,
      cancelFrame: cancelAnimationFrame,
      onRelease: releaseDisclosure,
    }),
  );
  const cancelDisclosureHold = useStableEvent(() => {
    disclosureHold.cancel();
    setEndHold(null);
  });
  useEffect(() => () => cancelDisclosureHold(), [cancelDisclosureHold]);
  // The hold detaches the controller in the same event as `apply`, so the toggle's commit already
  // has end following off and LegendList anchoring on the held row, or on the row below it for a
  // trigger on the row's bottom edge. The row's measurement trigger makes that same commit carry
  // the row's new height. While following, a bottom trigger keeps following: the end pin holds the
  // content end, and with it the bottom of the row, in the frame the new height mounts.
  // The last row's bottom is the content end, which LegendList cannot anchor. The end pin can, from
  // any offset, but only once it is mounted: a pin that mounts with the new height anchors nothing.
  // So the toggle lands a frame after the pin's commit, whose mount runs before the frame's timers.
  const latestDisclosureAnchor = useStableEvent(
    (rowId: string, triggerEdge: DisclosureTriggerEdge) =>
      disclosureAnchor(rows, rowId, triggerEdge),
  );
  const holdRow = useStableEvent(
    (rowId: string, apply: () => void, triggerEdge: DisclosureTriggerEdge) => {
      const applyAndMeasure = () => {
        apply();
        rowLayoutSyncRegistry.get(rowId)?.();
      };
      if (triggerEdge === "bottom" && bottomAnchorController.mode === "sticky-bottom") {
        applyAndMeasure();
        return;
      }
      const anchor = disclosureAnchor(rows, rowId, triggerEdge);
      messageJump.cancel();
      bottomAnchorController.holdForDisclosure();
      if (anchor.kind === "row" || !isListPlacedRef.current) {
        setEndHold(null);
        disclosureHold.hold(anchor);
        applyAndMeasure();
        return;
      }
      setEndHold({
        rowId,
        distance: createEndHoldDistance(distanceFromEnd(streamViewportMetricsRef.current)),
      });
      disclosureHold.holdNextFrame(
        () => latestDisclosureAnchor(rowId, triggerEdge),
        (latestAnchor) => {
          if (latestAnchor.kind === "row") setEndHold(null);
          applyAndMeasure();
        },
      );
    },
  );
  const handleItemSizeChanged = useStableEvent(
    (info: { size: number; previous: number; itemKey: string; itemData: StreamItem }) => {
      // Later measurements include transient disclosure and expansion state.
      if (!isListPlacedRef.current) {
        initialRowEstimates.noteMeasured(agentId, columnWidth, info.itemData, info.size);
      }
      newRowEstimates.noteMeasured(info.itemData, info.size);
      disclosureHold.noteItemSizeChanged();
      stickyScrollListeners.notify();
    },
  );
  const shouldRestorePosition = useStableEvent((item: StreamItem) => {
    const anchorRowId = disclosureHold.anchorRowId();
    return anchorRowId === null || item.id === anchorRowId;
  });
  // One owner keeps the scroll offset at any moment:
  // - Before the list has placed its rows for the agent: when end-pinned, `EndPinnedScrollView`
  //   pins the native offset to the end on layout (`paseo-initial-end-pin`) and LegendList settles
  //   synchronously once sizes and `onContentSizeChange` match (`nativeInitialEndPin`). The content
  //   does not count as measured yet (`handleContentSizeChange`).
  // - Following the end: the end pin. Rows added, rows resized and footer changes never scroll from
  //   JS; the pin holds the end in the frame the change mounts. The controller scrolls only for a
  //   viewport resize (the composer growing or shrinking), which the pin cannot see, and for an
  //   explicit jump, and both go to the native end (`scrollToBottom`). The keyboard does not resize
  //   the viewport: it translates the list with the composer. LegendList's end keeping stays off: it
  //   scrolls to the end its JS sizes predict, which runs ahead of the native mount, so it lands
  //   short of the real end and the controller reads that as the user scrolling away.
  // - A disclosure hold: the held row. The hold detaches the controller, which removes the pin, and
  //   LegendList keeps only the held row in place, or the row below it when the trigger sits on the
  //   held row's bottom edge. A bottom-edge hold while following leaves the end pin in charge, and
  //   one on the last row mounts the pin for the hold: the row's bottom is the content end.
  // - A user scroll: the finger. The controller detaches for the gesture, so streamed lines grow below
  //   the rows the user is dragging, and resumes following if the gesture ends at the end.
  // - Detached: the visible rows. LegendList keeps the first visible row in place, so history loading
  //   above or rows growing below leave what the user is reading where it is.
  const isFollowingEnd = bottomAnchorController.mode === "sticky-bottom";
  // An end hold pins the end only while its row's bottom is the end. A reply landing below the row
  // drops the pin in the commit that mounts the reply, so the reply grows below the held row.
  const isEndHeld =
    endHold !== null && disclosureAnchor(rows, endHold.rowId, "bottom").kind === "end";
  const isEndPinned = isFollowingEnd || isEndHeld;
  isEndPinnedRef.current = isEndPinned;
  const initialEndPinMode = resolveEndPinMode();
  const usesInitialEndPin = initialEndPinMode !== "none";
  let endPinMode: EndPinMode = "off";
  if (isEndPinned) {
    if (isListPlaced) {
      endPinMode = "following";
    } else if (usesInitialEndPin) {
      endPinMode = "initial";
    }
  }
  const pinsEnd = endPinMode === "following";
  const initialPinsEnd = endPinMode === "initial";
  const maintainVisibleContentPosition = useMemo(
    () => (isEndPinned ? false : { data: true, size: true, shouldRestorePosition }),
    [isEndPinned, shouldRestorePosition],
  );
  // A new identity re-renders LegendList's scroll component, which is how the pin follows the mode.
  const renderScrollComponent = useCallback(
    (scrollProps: ScrollViewProps) => (
      <EndPinnedScrollView {...scrollProps} endPinMode={endPinMode} />
    ),
    [endPinMode],
  );
  const topOverlayInset = useStreamTopOverlayInset();
  const topClearance = useStreamTopClearance();
  const railPadding = useChatColumnRailPadding();
  // No keyboard inset: one committed after the keyboard settles moves every row when the end pin is
  // not holding the offset (docs/chat-timeline.md).
  const listContentContainerStyle = useMemo(
    () => [
      baseListContentContainerStyle,
      { paddingTop: topOverlayInset, paddingBottom: bottomOverlayInset },
      railPadding,
    ],
    [baseListContentContainerStyle, bottomOverlayInset, railPadding, topOverlayInset],
  );
  const [stickyScrollY] = useState(() => new Animated.Value(0));
  const [stickyScrollListeners] = useState(createTimelineScrollListeners);
  const attachedScrollRef = useRef<NativeScrollHost | null>(null);
  const scrollAttachmentRef = useRef<{ detach(): void } | null>(null);
  const syncScrollAttachment = useStableEvent(() => {
    const next = (listRef.current?.getNativeScrollRef() as NativeScrollHost | null) ?? null;
    if (next === attachedScrollRef.current) return;
    scrollAttachmentRef.current?.detach();
    scrollAttachmentRef.current = null;
    attachedScrollRef.current = next;
    if (next) {
      scrollAttachmentRef.current = attachNativeScrollY(Animated, next, stickyScrollY);
      stickyScrollListeners.notify();
    }
  });
  useEffect(() => {
    syncScrollAttachment();
    return () => {
      scrollAttachmentRef.current?.detach();
      scrollAttachmentRef.current = null;
      attachedScrollRef.current = null;
    };
  }, [syncScrollAttachment]);
  useEffect(() => {
    // Switching pinsEnd replaces renderScrollComponent, which can swap the underlying scroll ref.
    syncScrollAttachment();
  }, [pinsEnd, syncScrollAttachment]);
  useEffect(() => {
    stickyScrollListeners.notify();
  }, [stickyScrollListeners, topOverlayInset]);
  const timelineStickyScroll = useMemo(
    () => ({
      scrollY: stickyScrollY,
      topInset: topOverlayInset,
      locate: (node: View, done: (top: number) => void) => {
        const scrollView =
          (listRef.current?.getNativeScrollRef() as NativeScrollHost | null) ??
          attachedScrollRef.current;
        locateInScrollContent(scrollView, node, done);
      },
      subscribe: stickyScrollListeners.subscribe,
    }),
    [stickyScrollListeners, stickyScrollY, topOverlayInset],
  );

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      historyStartReadyRef.current = true;
      evaluateHistoryStart();
    });
    return () => {
      cancelAnimationFrame(frame);
      clearPendingUserScrollEnd();
      disposeHistoryStart();
      historyStartSettleSchedulerRef.current?.cancel();
      historyStartSettleSchedulerRef.current = null;
    };
  }, [clearPendingUserScrollEnd, disposeHistoryStart, evaluateHistoryStart]);

  // The reader's gesture is over: lifted, its momentum spent, or taken over by a jump.
  const finishUserScroll = useStableEvent((endedAtEnd: boolean) => {
    clearPendingUserScrollEnd();
    isUserScrollActiveRef.current = false;
    isReleasedAtEndRef.current = false;
    bottomAnchorController.endUserScroll({ isAtEnd: endedAtEnd });
    drawDistanceExpansion.endScroll();
  });

  const scrollToMessage = useStableEvent((messageId: string, options?: ScrollToMessageOptions) => {
    if (!messageJump.start(messageId, options)) return;
    // The jump owns the offset now: no disclosure holds a row and nothing follows the end.
    cancelDisclosureHold();
    bottomAnchorController.detachByUser();
    // A gesture still ending would report the end afterwards and follow the output again.
    if (isUserScrollActiveRef.current) finishUserScroll(false);
  });
  const collapseRow = useStableEvent((rowId: string, apply: () => void) => {
    const list = listRef.current;
    const row = rows.find((candidate) => candidate.id === rowId);
    if (list && row) {
      const target = findRowCollapseTarget({
        rowId,
        following: bottomAnchorController.mode === "sticky-bottom",
        row: nativeRowFromReadingLine({ list, rows, geometry: getPositionGeometry(), rowId }),
      });
      if (target) scrollToMessage(getStreamItemMessageId(row), { region: () => target });
    }
    apply();
    rowLayoutSyncRegistry.get(rowId)?.();
  });
  // Every row of the message chat find landed on stays mounted, so it can be counted and
  // highlighted wherever the list is scrolled.
  const chatFindMessageId = useChatFindSelectedMessageId();
  const alwaysRender = useMemo(() => {
    if (chatFindMessageId === null) return undefined;
    const selected = rows.filter((row) => getStreamItemMessageId(row) === chatFindMessageId);
    return { keys: selected.map((row) => row.id) };
  }, [chatFindMessageId, rows]);

  useEffect(() => {
    const handle: StreamViewportHandle = {
      scrollToBottom: (reason = "jump-to-bottom") => {
        messageJump.cancel();
        bottomAnchorController.requestLocalAnchor({
          agentId,
          reason,
        });
      },
      prepareForViewportChange: () => {
        bottomAnchorController.prepareForStickyViewportChange();
      },
      holdRow,
      collapseRow,
      scrollToMessage,
    };
    viewportRef.current = handle;
    return () => {
      if (viewportRef.current === handle) {
        viewportRef.current = null;
      }
    };
  }, [
    agentId,
    bottomAnchorController,
    collapseRow,
    holdRow,
    messageJump,
    scrollToMessage,
    viewportRef,
  ]);

  // The scroll-to-bottom button shows whenever following would not resume on its own. A detached
  // list resumes only from the end, so the button shows anywhere short of it. While following, the
  // offset can trail content growth for a frame, so the controller's wider threshold keeps the
  // button from flashing.
  const publishNearBottom = useStableEvent(() => {
    // Before initial placement finishes, offsetY is still 0 while contentHeight is full; reporting
    // that transient state flashes the scroll-to-bottom button for a frame on reveal.
    if (!isListPlacedRef.current) return;
    const metrics = streamViewportMetricsRef.current;
    onNearBottomChange(
      bottomAnchorController.mode === "detached"
        ? distanceFromEnd(metrics) <= AT_END_OFFSET_PX
        : isNearBottomForStreamRenderStrategy({
            strategy,
            offsetY: metrics.offsetY,
            threshold: 32,
            contentHeight: metrics.contentHeight,
            viewportHeight: metrics.viewportHeight,
          }),
    );
  });

  const publishReadingPosition = useStableEvent(() => {
    const list = listRef.current;
    // Until the list has placed its rows, its offset is not where the reader is.
    if (!onReadingPositionChange || !isActive || !isListPlacedRef.current || !list) return;
    onReadingPositionChange(
      readNativeReadingRowId({ list, rows, geometry: getPositionGeometry() }),
    );
  });
  // A bar floating over the content comes and goes without a scroll to report the new reading line.
  useEffect(() => {
    publishReadingPosition();
  }, [isActive, rows, topClearance, publishReadingPosition]);

  // Following starts and stops without a scroll, for example when a disclosure hold begins short of
  // the end, and the button follows it.
  useEffect(() => {
    publishNearBottom();
  }, [isFollowingEnd, publishNearBottom]);

  const isScrollEventNearBottom = useStableEvent(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      return isNearBottomForStreamRenderStrategy({
        strategy,
        offsetY: contentOffset.y,
        threshold: 32,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      });
    },
  );

  const isScrollEventAtEnd = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    return (
      distanceFromEnd({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }) <= AT_END_OFFSET_PX
    );
  });

  useLayoutEffect(() => {
    if (isEndPinned || !isListPlacedRef.current || disclosureHold.anchorRowId() !== null) {
      lastReadingAnchorRef.current =
        isEndPinned || !isListPlacedRef.current
          ? null
          : (listRef.current?.anchorVisibleContent({ hold: false }) ?? null);
      return;
    }
    const previousAnchor = lastReadingAnchorRef.current;
    const targetIndex = resolveNativeReplacementIndex(
      previousAnchor?.key,
      rowIndexById,
      readingRowReplacements,
    );
    if (targetIndex !== undefined) {
      void listRef.current?.scrollToIndex({
        index: targetIndex,
        animated: false,
        viewPosition: 0,
      });
    }
    lastReadingAnchorRef.current = listRef.current?.anchorVisibleContent({ hold: false }) ?? null;
  }, [disclosureHold, isEndPinned, readingRowReplacements, rowIndexById, rows]);

  const handleScroll = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    const previousOffsetY = streamViewportMetricsRef.current.offsetY;
    syncScrollAttachment();
    scrollKeyboardDismiss.onScroll(event);

    streamViewportMetricsRef.current = {
      contentHeight: Math.max(0, contentSize.height),
      viewportWidth: Math.max(0, layoutMeasurement.width),
      viewportHeight: Math.max(0, layoutMeasurement.height),
      containerKey: "native-virtualized",
      offsetY: contentOffset.y,
      viewportMeasuredForKey: "native-virtualized",
      contentMeasuredForKey: "native-virtualized",
    };

    const nearBottom = isScrollEventNearBottom(event);
    publishNearBottom();
    publishReadingPosition();
    if (!isEndPinnedRef.current && isListPlacedRef.current) {
      lastReadingAnchorRef.current = listRef.current?.anchorVisibleContent({ hold: false }) ?? null;
    }

    evaluateHistoryStart();

    // Ignore placement-time scroll events (e.g. initial end-pin clamping an overestimate) so they
    // cannot detach end-following before the list settles. Real user drags detach in
    // `handleScrollBeginDrag`.
    if (!isListPlacedRef.current) {
      return;
    }

    if (
      !isUserScrollActiveRef.current &&
      programmaticScrollEventBudgetRef.current > 0 &&
      distanceFromEnd({
        offsetY: contentOffset.y,
        contentHeight: contentSize.height,
        viewportHeight: layoutMeasurement.height,
      }) <= 8
    ) {
      programmaticScrollEventBudgetRef.current -= 1;
    } else {
      programmaticScrollEventBudgetRef.current = 0;
      bottomAnchorController.handleScrollNearBottomChange({
        nextIsNearBottom: nearBottom,
        scrollDelta: contentOffset.y - previousOffsetY,
      });
    }
  });

  const handleScrollBeginDrag = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    finishInitialFill();
    clearPendingUserScrollEnd();
    // A jump still landing would pull the list back from under the finger or wheel.
    messageJump.cancel();
    isUserScrollActiveRef.current = true;
    scrollKeyboardDismiss.onScrollBeginDrag(event);
    // The gesture takes the viewport from a disclosure hold. Size changes from a streaming row can
    // keep the hold's quiet frames from ever passing, and a held row that scrolls away would leave
    // no row LegendList may anchor a history page on. The gesture's end decides following.
    cancelDisclosureHold();
    bottomAnchorController.beginUserScroll();
    historyStartPagination.rearm();
    // Promote the compact idle buffer to the full fling reserve on the first drag frame.
    drawDistanceExpansion.beginScroll();
  });

  useEffect(() => {
    if (revealInitialHistory) finishInitialFill();
  }, [finishInitialFill, revealInitialHistory]);

  // A gesture ends at the end when the finger lifts at or past it, or when its momentum stops there.
  // A release past the end bounces back to it on iOS, and lines that land during the bounce scroll
  // in as they do while following. Momentum stopping short of the end, or output that arrived below
  // the viewport before the decision, leaves the list detached.
  // Drag end is deferred a frame so momentum can take ownership.
  const handleScrollEndDrag = useStableEvent((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollKeyboardDismiss.onScrollEndDrag(event);
    isReleasedAtEndRef.current = isScrollEventAtEnd(event);

    clearPendingUserScrollEnd();
    userScrollEndFrameIdRef.current = requestAnimationFrame(() => {
      userScrollEndFrameIdRef.current = null;
      finishUserScroll(isReleasedAtEndRef.current || isAtEnd());
    });
  });

  const handleMomentumScrollBegin = useStableEvent(() => {
    clearPendingUserScrollEnd();
    // Momentum carries the scroll from here, so a jump still landing gives way to it.
    messageJump.cancel();
  });

  const handleMomentumScrollEnd = useStableEvent(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Android can emit momentum-end after a programmatic anchor correction.
      // Only momentum that still owns the user gesture may settle scroll intent.
      if (!isUserScrollActiveRef.current) {
        return;
      }
      finishUserScroll(isReleasedAtEndRef.current || isScrollEventAtEnd(event));
    },
  );

  const handleListLayout = useStableEvent((event: LayoutChangeEvent) => {
    const previousViewportWidth = streamViewportMetricsRef.current.viewportWidth;
    const previousViewportHeight = streamViewportMetricsRef.current.viewportHeight;
    const viewportWidth = Math.max(0, event.nativeEvent.layout.width);
    const viewportHeight = Math.max(0, event.nativeEvent.layout.height);
    streamViewportMetricsRef.current = {
      ...streamViewportMetricsRef.current,
      containerKey: "native-virtualized",
      viewportWidth,
      viewportHeight,
      viewportMeasuredForKey: "native-virtualized",
    };
    bottomAnchorController.handleViewportMetricsChange({
      previousViewportWidth,
      viewportWidth,
      previousViewportHeight,
      viewportHeight,
    });
    evaluateHistoryStart();
  });

  const handleContentSizeChange = useStableEvent((_width: number, height: number) => {
    const nextContentHeight = Math.max(0, height);
    streamViewportMetricsRef.current = {
      ...streamViewportMetricsRef.current,
      containerKey: "native-virtualized",
      contentHeight: nextContentHeight,
      contentMeasuredForKey: isListPlacedRef.current ? "native-virtualized" : null,
    };
    syncScrollAttachment();
    stickyScrollListeners.notify();
    endHold?.distance.noteContentSize(streamViewportMetricsRef.current);
    bottomAnchorController.handleContentSizeChange();
    // Content growing below a detached viewport moves the end away without a scroll event.
    if (
      bottomAnchorController.mode === "detached" &&
      streamViewportMetricsRef.current.viewportHeight > 0
    ) {
      publishNearBottom();
    }
    publishReadingPosition();
    evaluateHistoryStart();
    if (isHistoryStartSettling()) {
      scheduleHistoryStartSettle();
    }
  });

  const handleListPlaced = useStableEvent(() => {
    isListPlacedRef.current = true;
    cancelPlacedCommitRef.current?.();
    cancelPlacedCommitRef.current = scheduleListPlacedCommit(initialEndPinMode, afterPaint, () =>
      setIsListPlaced(true),
    );
    const metrics = streamViewportMetricsRef.current;
    // LegendList records the authoritative settled offset before firing `onReady`; read it
    // directly when native initial end-pinning settles without an `onScroll` event.
    const settledScroll = usesInitialEndPin ? listRef.current?.getState().scroll : undefined;
    const nextOffsetY =
      settledScroll !== undefined &&
      Number.isFinite(settledScroll) &&
      !isUserScrollActiveRef.current
        ? settledScroll
        : metrics.offsetY;
    streamViewportMetricsRef.current = {
      ...metrics,
      offsetY: nextOffsetY,
      contentMeasuredForKey: "native-virtualized",
    };
    syncScrollAttachment();
    stickyScrollListeners.notify();
    bottomAnchorController.handleContentSizeChange();
    evaluateHistoryStart();
    // Report readiness immediately when the list finishes placing rows so compact switches lift
    // their cover without waiting on extra layout-effect commits.
    if (
      isNativeHistoryVisible(
        true,
        historyStartPagination.state.visible,
        Boolean(revealInitialHistory),
      )
    ) {
      reportInitialHistoryVisibility(true);
    }
    publishReadingPosition();
  });

  useEffect(() => {
    evaluateHistoryStart();
    if (isHistoryStartSettling()) {
      scheduleHistoryStartSettle();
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
    scheduleHistoryStartSettle,
    isHistoryStartSettling,
  ]);

  // LegendList re-renders a mounted row only when its item or `extraData` changes, not when
  // renderItem does. Item identity carries content and display changes (`useRevisedHistoryRows`);
  // `extraData` carries the history renderer, whose identity changes with the history layout (a
  // reply gaining its completed footer when the next prompt arrives) and keeps its row's item.
  // StreamRow's memo limits that pass to the rows whose layout item changed.
  const renderItem = useStableEvent(
    ({ item, index }: LegendListRenderItemProps<StreamItem>): ReactElement => (
      <RowLayoutSync rowId={item.id} registry={rowLayoutSyncRegistry}>
        {liveRowIds.has(item.id)
          ? renderLiveHeadRow(item, index - historyRows.length, segments.liveHead)
          : renderHistoryMountedRow(item, index, historyItems)}
      </RowLayoutSync>
    ),
  );

  const liveAuxiliaryContent = useMemo(() => {
    const liveAuxiliary = renderLiveAuxiliary();
    if (!pluginFooters && !liveAuxiliary) {
      return undefined;
    }
    return (
      <View>
        {pluginFooters}
        {liveAuxiliary}
      </View>
    );
  }, [pluginFooters, renderLiveAuxiliary]);

  const canLoadEarlier = canManuallyLoadOlderHistory({
    isAuthoritativeHistoryReady,
    progressKey: olderHistoryProgressKey,
  });
  const historyStartContent = useMemo(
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

  // The launch splash stays up until the visible conversation has placed its rows. A hidden first
  // fill means the cache had no history, so it waits on the host and shows its own loading state.
  useNativeSplashHold(isActive && !isListPlaced);
  const canManageDrawDistance = isActive && isListPlaced && historyStartVisible;
  return (
    <TimelineStickyScrollContext.Provider value={timelineStickyScroll}>
      <View style={viewportStyle}>
        <LegendList<StreamItem>
          ref={listRef}
          data={rows}
          renderItem={renderItem}
          extraData={renderHistoryMountedRow}
          keyExtractor={keyExtractor}
          testID="agent-chat-scroll"
          nativeID="agent-chat-scroll-native-virtualized"
          ListHeaderComponent={historyStartContent}
          ListEmptyComponent={(listEmptyComponent ?? undefined) as ReactElement | undefined}
          ListFooterComponent={liveAuxiliaryContent}
          contentContainerStyle={listContentContainerStyle}
          automaticallyAdjustContentInsets={false}
          automaticallyAdjustsScrollIndicatorInsets={false}
          contentInsetAdjustmentBehavior="never"
          style={[listStyle, { opacity: historyStartVisible ? 1 : 0 }]}
          onLayout={handleListLayout}
          onScroll={handleScroll}
          onScrollBeginDrag={handleScrollBeginDrag}
          onScrollEndDrag={handleScrollEndDrag}
          onMomentumScrollBegin={handleMomentumScrollBegin}
          onMomentumScrollEnd={handleMomentumScrollEnd}
          scrollEventThrottle={16}
          keyboardDismissMode={scrollKeyboardDismiss.keyboardDismissMode}
          keyboardShouldPersistTaps={HISTORY_KEYBOARD_PERSIST_TAPS}
          onContentSizeChange={handleContentSizeChange}
          onItemSizeChanged={handleItemSizeChanged}
          onReady={handleListPlaced}
          alwaysRender={alwaysRender}
          maintainVisibleContentPosition={maintainVisibleContentPosition}
          // EndPinnedScrollView pins the native scroll offset on the UI thread; project LegendList's
          // virtual window to the new end in the same commit so bottom rows mount before teleport.
          projectWindowToEnd={pinsEnd}
          nativeInitialEndPin={initialPinsEnd}
          renderScrollComponent={renderScrollComponent}
          // Keep per-item mounts: rows are heterogeneous (without getItemType) and hold local
          // useState/useRef (PlanCard, TodoListCard, MarkdownRenderer, LabelShimmer); LegendList
          // still reuses off-screen container slots (`normalCandidates`) while keying by itemKey.
          recycleItems={false}
          alignItemsAtEnd
          initialScrollAtEnd
          estimatedListSize={estimatedListSize}
          suppressInitialHide={suppressInitialHide}
          estimatedItemSize={ESTIMATED_NATIVE_STREAM_ITEM_SIZE}
          drawDistance={drawDistance}
          getEstimatedItemSize={getEstimatedItemSize}
          scrollEnabled={scrollEnabled}
          showsVerticalScrollIndicator
        />
        {watchdog ? <FirstCommitRows registry={rowLayoutSyncRegistry} /> : null}
        {canManageDrawDistance ? (
          <InitialDrawDistanceExpansion
            schedule={drawDistanceExpansion.schedule}
            collapse={drawDistanceExpansion.collapse}
          />
        ) : null}
      </View>
    </TimelineStickyScrollContext.Provider>
  );
}

export function createNativeStreamStrategy({
  afterPaint = afterPaintScheduler,
  resolveEndPinMode = getInitialEndPinMode,
}: {
  afterPaint?: AfterPaintScheduler;
  resolveEndPinMode?: () => InitialEndPinMode;
} = {}): StreamStrategy {
  const strategy = createStreamStrategy({
    render: (renderInput) => (
      <NativeStreamViewport
        {...renderInput}
        strategy={strategy}
        afterPaint={afterPaint}
        resolveEndPinMode={resolveEndPinMode}
      />
    ),
    orderTailReverse: false,
    orderHeadReverse: false,
    assistantTurnTraversalStep: -1,
    edgeSlot: "footer",
    historyLiveBoundaryEdge: "last",
    liveHeadHistoryBoundaryEdge: "first",
    frameChildOrder: "content-then-footer",
    bottomAnchorTransportBehavior: BOTTOM_ANCHOR_TRANSPORT_BEHAVIOR,
    disableParentScrollOnInlineDetailsExpansion: false,
    anchorBottomOnContentSizeChange: false,
    animateManualScrollToBottom: true,
    useVirtualizedList: true,
    isNearBottom: (input) => distanceFromEnd(input) <= input.threshold,
    getBottomOffset: (metrics) => Math.max(0, metrics.contentHeight - metrics.viewportHeight),
  });
  return strategy;
}
