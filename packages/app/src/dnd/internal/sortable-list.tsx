import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  FlatList,
  Text,
  View,
  type CellRendererProps,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import type {
  DragAxis,
  DragEndResult,
  DragPayload,
  DragPayloadMap,
  DropContext,
  ScrollAxis,
  SortableFeedback,
  SortableItemLayout,
  SortableListCellInfo,
  SortableListProps,
  SortableListRenderItemInfo,
} from "../types";
import {
  DraggableHost,
  DragHandleKeyboardContext,
  DropDepthContext,
  matchesAccepts,
  measureViewNode,
  useDragRuntime,
  useDropTargetRegistration,
} from "./components";
import type { DragHandleKeyboardBinding } from "./driver/controllers";
import { PointerDragGroup, REQUIRES_TRANSFORM_HOST_EPOCH_RESET } from "./driver/pointer-driver";
import { useDragEscapeOverlay } from "./escape-overlay";
import { useReorderOrderHold } from "./reorder-order-hold";
import type { DragSession } from "./session";
import {
  createSortableController,
  type DisplacementCell,
  type SortableController,
} from "./sortable-controller";
import { isSortableSourceForList, sortableListTargetId, sortableSourceId } from "./sortable-math";

const DISPLACE_TIMING = { duration: 150 };
// Viewports of rows a virtualized SortableList keeps mounted around the outer scroll container's
// viewport: two above, two below. FlatList's default of 21 would render a long sidebar in full.
const VIRTUALIZED_WINDOW_SIZE = 5;

interface VirtualizedCellContextValue {
  controller: SortableController;
  getKey: (item: unknown, index: number) => string;
  onItemLayout?: (key: string, layout: SortableItemLayout) => void;
}

const VirtualizedCellContext = createContext<VirtualizedCellContextValue | null>(null);

function useSortableRowLayout(
  controller: SortableController | null,
  itemKey: string,
  options: {
    enabled: boolean;
    ownsCleanup: boolean;
    onItemLayout?: (key: string, layout: SortableItemLayout) => void;
  },
): ((event: LayoutChangeEvent) => void) | undefined {
  const { enabled, ownsCleanup, onItemLayout } = options;

  useLayoutEffect(() => {
    if (!controller || !ownsCleanup) return undefined;
    return () => {
      controller.removeRowLayout(itemKey);
    };
  }, [controller, itemKey, ownsCleanup]);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (!controller) return;
      const { x, y, width, height } = event.nativeEvent.layout;
      const box = { x, y, width, height };
      controller.reportRowLayout(itemKey, box);
      onItemLayout?.(itemKey, box);
    },
    [controller, itemKey, onItemLayout],
  );

  return enabled ? handleLayout : undefined;
}

function VirtualizedSortableCell<T>({
  item,
  index,
  style,
  onLayout,
  children,
}: CellRendererProps<T>): ReactElement {
  const ctx = useContext(VirtualizedCellContext);
  const itemKey = ctx ? ctx.getKey(item, index) : String(index);
  const reportRowLayout = useSortableRowLayout(ctx?.controller ?? null, itemKey, {
    enabled: Boolean(ctx),
    ownsCleanup: false,
    onItemLayout: ctx?.onItemLayout,
  });
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      onLayout?.(event);
      reportRowLayout?.(event);
    },
    [onLayout, reportRowLayout],
  );
  return (
    <View style={style} onLayout={handleLayout} collapsable={false}>
      {children}
    </View>
  );
}

function writeDisplacement(cell: DisplacementCell, value: number, animate: boolean): void {
  const shared = cell as SharedValue<number>;
  if (animate) {
    shared.value = withTiming(value, DISPLACE_TIMING);
  } else {
    cancelAnimation(shared);
    shared.value = value;
  }
}

const SortableDefaultPreview = memo(function SortableDefaultPreview({
  controller,
  children,
}: {
  controller: SortableController;
  children: ReactElement;
}): ReactElement {
  const anchor = useSyncExternalStore(
    controller.subscribePreviewAnchor,
    controller.getPreviewAnchor,
    controller.getPreviewAnchor,
  );
  const frameStyle = useMemo<ViewStyle>(
    () =>
      anchor
        ? {
            pointerEvents: "none",
            width: anchor.width,
            height: anchor.height,
            transform: [{ translateX: anchor.offsetX }, { translateY: anchor.offsetY }],
          }
        : styles.pendingPreview,
    [anchor],
  );
  return <View style={frameStyle}>{children}</View>;
});

const SortableInsertionIndicator = memo(function SortableInsertionIndicator({
  controller,
  axis,
  renderInsertionIndicator,
  testID,
}: {
  controller: SortableController;
  axis: ScrollAxis;
  renderInsertionIndicator?: (index: number) => ReactElement | null;
  testID?: string;
}): ReactElement | null {
  const indicator = useSyncExternalStore(
    controller.subscribeIndicator,
    controller.getIndicatorState,
    controller.getIndicatorState,
  );
  if (!indicator) return null;
  const content = renderInsertionIndicator ? (
    renderInsertionIndicator(indicator.index)
  ) : (
    <View style={axis === "vertical" ? styles.verticalBar : styles.horizontalBar} />
  );
  if (content === null) return null;
  const positionStyle: ViewStyle =
    axis === "vertical"
      ? { top: indicator.offset, left: 0, right: 0 }
      : { left: indicator.offset, top: 0, bottom: 0 };
  return (
    <View
      style={[styles.indicatorHost, positionStyle]}
      testID={testID ? `${testID}-insertion-indicator` : "sortable-insertion-indicator"}
    >
      {content}
    </View>
  );
});

const SortableLiveRegion = memo(function SortableLiveRegion({
  controller,
  testID,
}: {
  controller: SortableController;
  testID?: string;
}): ReactElement {
  const announcement = useSyncExternalStore(
    controller.subscribeKeyboard,
    controller.getAnnouncement,
    controller.getAnnouncement,
  );
  return (
    <Text
      aria-live="polite"
      style={styles.liveRegion}
      testID={testID ? `${testID}-live-region` : undefined}
    >
      {announcement}
    </Text>
  );
});

interface SortableRowProps<T> {
  listId: string;
  itemKey: string;
  item: T;
  index: number;
  axis: ScrollAxis;
  dragAxis: DragAxis;
  handleOnly: boolean;
  feedback: SortableFeedback;
  disabled: boolean;
  virtualized: boolean;
  externalCell: boolean;
  transformEpoch: number;
  itemStyle?: StyleProp<ViewStyle>;
  session: DragSession;
  controller: SortableController;
  getItemPayload?: (item: T, index: number) => DragPayload;
  onItemLayout?: (key: string, layout: SortableItemLayout) => void;
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  renderPreview?: (item: T) => ReactNode;
  onStartDrag: (itemKey: string, index: number) => void;
  onEndDrag: (result: DragEndResult<DragPayload>) => void;
  onRegisterRowNode: (itemKey: string, node: unknown) => void;
}

function SortableTransformHost({
  itemKey,
  axis,
  itemStyle,
  controller,
  reportLayout,
  onItemLayout,
  onRegisterRowNode,
  children,
}: {
  itemKey: string;
  axis: ScrollAxis;
  itemStyle?: StyleProp<ViewStyle>;
  controller: SortableController;
  reportLayout: boolean;
  onItemLayout?: (key: string, layout: SortableItemLayout) => void;
  onRegisterRowNode?: (itemKey: string, node: unknown) => void;
  children: ReactNode;
}): ReactElement {
  // Owned per transformEpoch so bumping the epoch on Fabric swaps out the displaced host for a
  // brand-new Animated.View born at translate = 0 in the same atomic commit as the reordered list.
  const offset = useSharedValue(0);

  useLayoutEffect(() => {
    controller.registerRowOffset(itemKey, offset);
    return () => {
      controller.unregisterRowOffset(itemKey, offset);
    };
  }, [controller, itemKey, offset]);

  const animatedStyle = useAnimatedStyle(
    () => ({
      transform:
        axis === "vertical" ? [{ translateY: offset.value }] : [{ translateX: offset.value }],
    }),
    [axis, offset],
  );

  const attachRowRef = useCallback(
    (node: unknown) => {
      onRegisterRowNode?.(itemKey, node);
    },
    [itemKey, onRegisterRowNode],
  );

  const handleLayout = useSortableRowLayout(controller, itemKey, {
    enabled: reportLayout,
    ownsCleanup: reportLayout,
    onItemLayout,
  });

  return (
    <Animated.View
      ref={onRegisterRowNode ? attachRowRef : undefined}
      collapsable={false}
      onLayout={handleLayout}
      style={[itemStyle, animatedStyle]}
    >
      {children}
    </Animated.View>
  );
}

interface SortableExternalCellProps<T> {
  item: T;
  itemKey: string;
  index: number;
  controller: SortableController;
  onItemLayout?: (key: string, layout: SortableItemLayout) => void;
  onRegisterRowNode: (itemKey: string, node: unknown) => void;
  renderCell: (info: SortableListCellInfo<T>) => ReactElement;
  children: ReactElement;
}

function SortableExternalCellInner<T>({
  item,
  itemKey,
  index,
  controller,
  onItemLayout,
  onRegisterRowNode,
  renderCell,
  children,
}: SortableExternalCellProps<T>): ReactElement {
  const attachSlotRef = useCallback(
    (node: unknown) => {
      onRegisterRowNode(itemKey, node);
    },
    [itemKey, onRegisterRowNode],
  );

  const handleLayout = useSortableRowLayout(controller, itemKey, {
    enabled: true,
    ownsCleanup: true,
    onItemLayout,
  });

  return (
    <View ref={attachSlotRef} collapsable={false} onLayout={handleLayout}>
      {renderCell({ item, index, children })}
    </View>
  );
}

const SortableExternalCell = memo(SortableExternalCellInner) as typeof SortableExternalCellInner;

function SortableRowInner<T>({
  listId,
  itemKey,
  item,
  index,
  axis,
  dragAxis,
  handleOnly,
  feedback,
  disabled,
  virtualized,
  externalCell,
  transformEpoch,
  itemStyle,
  session,
  controller,
  getItemPayload,
  onItemLayout,
  renderItem,
  renderPreview,
  onStartDrag,
  onEndDrag,
  onRegisterRowNode,
}: SortableRowProps<T>): ReactElement {
  const sourceId = sortableSourceId(listId, itemKey);
  const hasExternalLayout = virtualized || externalCell;

  const getPointerDragging = useCallback(
    () => session.isDraggingSource(sourceId),
    [session, sourceId],
  );
  const isPointerDragging = useSyncExternalStore(
    session.subscribeState,
    getPointerDragging,
    getPointerDragging,
  );

  const getKeyboardLifted = useCallback(
    () => controller.isKeyboardLifted(itemKey),
    [controller, itemKey],
  );
  const isKeyboardLifted = useSyncExternalStore(
    controller.subscribeKeyboard,
    getKeyboardLifted,
    getKeyboardLifted,
  );

  const payload = useMemo<DragPayload>(
    () =>
      getItemPayload
        ? getItemPayload(item, index)
        : { kind: "sortable-item", groupId: listId, itemId: itemKey, index },
    [getItemPayload, index, item, itemKey, listId],
  );

  const handleDragStart = useCallback(() => {
    onStartDrag(itemKey, index);
  }, [index, itemKey, onStartDrag]);

  const renderRowPreview = useCallback((): ReactNode => {
    if (renderPreview) {
      return renderPreview(item);
    }
    return (
      <SortableDefaultPreview controller={controller}>
        {renderItem({ item, index, isDragging: true })}
      </SortableDefaultPreview>
    );
  }, [controller, index, item, renderItem, renderPreview]);

  const keyboardBinding = useMemo<DragHandleKeyboardBinding>(
    () => ({
      focusable: !disabled,
      isLifted: () => controller.isKeyboardLifted(itemKey),
      isActive: isKeyboardLifted,
      onKeyDown: (event) => controller.handleKeyDown(itemKey, event),
      onBlur: () => controller.handleBlur(itemKey),
    }),
    [controller, disabled, isKeyboardLifted, itemKey],
  );

  let slotStyle: ViewStyle | undefined;
  if (isPointerDragging) {
    slotStyle = feedback === "indicator" ? styles.dimmedSlot : styles.hiddenSlot;
  }
  const draggableStyle = useMemo(
    () => (axis === "horizontal" ? [styles.horizontalRowContent, slotStyle] : slotStyle),
    [axis, slotStyle],
  );

  return (
    <SortableTransformHost
      key={transformEpoch}
      itemKey={itemKey}
      axis={axis}
      itemStyle={itemStyle}
      controller={controller}
      reportLayout={!hasExternalLayout}
      onItemLayout={onItemLayout}
      onRegisterRowNode={externalCell ? undefined : onRegisterRowNode}
    >
      <DragHandleKeyboardContext.Provider value={keyboardBinding}>
        <DraggableHost
          id={sourceId}
          payload={payload}
          axis={dragAxis}
          handleOnly={handleOnly}
          disabled={disabled}
          preserveActiveOnUnmount={hasExternalLayout}
          renderPreview={renderRowPreview}
          onDragStart={handleDragStart}
          onDragEnd={onEndDrag}
          style={draggableStyle}
        >
          {renderItem({ item, index, isDragging: isPointerDragging || isKeyboardLifted })}
        </DraggableHost>
      </DragHandleKeyboardContext.Provider>
    </SortableTransformHost>
  );
}

const SortableRow = memo(SortableRowInner) as typeof SortableRowInner;

export function SortableList<T, K extends keyof DragPayloadMap = keyof DragPayloadMap>({
  data,
  keyExtractor,
  renderItem,
  onReorder,
  axis = "vertical",
  dragAxis,
  handleOnly = false,
  feedback = "displace",
  disabled = false,
  simultaneousGestureRef,
  retainedGestureHost = false,
  gestureHostPresented,
  virtualized = false,
  renderCell,
  getItemPayload,
  externalDrop,
  onItemLayout,
  footer,
  renderPreview,
  renderInsertionIndicator,
  style,
  itemStyle,
  testID,
}: SortableListProps<T, K>): ReactElement {
  const effectiveDragAxis = dragAxis ?? axis;
  const { session, overlayX, overlayY } = useDragRuntime();
  const listId = useId();
  const containerRef = useRef<View>(null);
  const rowNodesRef = useRef(new Map<string, unknown>());

  const { items, keys, transformEpochs, commit } = useReorderOrderHold({
    data,
    keyExtractor,
    requiresEpochReset: REQUIRES_TRANSFORM_HOST_EPOCH_RESET,
  });

  const [commitSeq, setCommitSeq] = useState(0);

  const onReorderRef = useRef(onReorder);
  useLayoutEffect(() => {
    onReorderRef.current = onReorder;
  }, [onReorder]);

  const externalDropRef = useRef(externalDrop);
  useLayoutEffect(() => {
    externalDropRef.current = externalDrop;
  }, [externalDrop]);

  const handleCommitReorder = useCallback(
    (movedKey: string, fromIndex: number, toIndex: number, dragStartKeys: readonly string[]) => {
      const result = commit({ dragStartKeys, movedKey, fromIndex, toIndex });
      if (!result.committed) return false;
      setCommitSeq((seq) => seq + 1);
      onReorderRef.current(result.nextData, result.movedKey, result.fromIndex, result.toIndex);
      return true;
    },
    [commit],
  );

  const handleExternalDrop = useCallback((payload: DragPayload, insertionIndex: number) => {
    const config = externalDropRef.current;
    if (!config || !matchesAccepts(config.accepts, payload)) return;
    config.onDrop(payload, insertionIndex);
  }, []);

  const [controller] = useState(() =>
    createSortableController({
      listId,
      session,
      axis,
      feedback,
      keys,
      disabled,
      writeDisplacement,
      onCommitReorder: handleCommitReorder,
      onExternalDrop: handleExternalDrop,
    }),
  );

  useLayoutEffect(() => {
    controller.syncProps({
      axis,
      feedback,
      keys,
      disabled,
      onCommitReorder: handleCommitReorder,
      onExternalDrop: handleExternalDrop,
    });
  }, [axis, controller, disabled, feedback, handleCommitReorder, handleExternalDrop, keys]);

  useLayoutEffect(() => {
    if (commitSeq > 0) {
      controller.resetDisplacements();
    }
  }, [commitSeq, controller]);

  useEffect(() => () => controller.dispose(), [controller]);

  const isKeyboardLifting = useSyncExternalStore(
    controller.subscribeKeyboard,
    controller.hasActiveKeyboardLift,
    controller.hasActiveKeyboardLift,
  );
  const cancelKeyboardLiftOnEscape = useCallback(() => {
    if (!controller.hasActiveKeyboardLift()) return false;
    controller.cancelKeyboardLift();
    return true;
  }, [controller]);
  useDragEscapeOverlay({
    name: "paseo.dnd-keyboard-reorder",
    active: isKeyboardLifting,
    onEscape: cancelKeyboardLiftOnEscape,
  });

  const registerRowNode = useCallback((itemKey: string, node: unknown) => {
    if (node) {
      rowNodesRef.current.set(itemKey, node);
    } else {
      rowNodesRef.current.delete(itemKey);
    }
  }, []);

  const measureListAndRows = useCallback(
    (seq: number) => {
      measureViewNode(containerRef.current, (rect) => {
        controller.applyMeasuredListRect(seq, rect);
      });
      for (const [rowKey, rowNode] of rowNodesRef.current) {
        measureViewNode(rowNode, (rect) => {
          controller.applyMeasuredRowRect(seq, rowKey, rect);
        });
      }
    },
    [controller],
  );

  const handleStartDrag = useCallback(
    (itemKey: string, index: number) => {
      const dragSeq = controller.beginDrag(itemKey, index);
      measureListAndRows(dragSeq);
    },
    [controller, measureListAndRows],
  );

  const handleEndDrag = useCallback(
    (result: DragEndResult<DragPayload>) => {
      controller.handleDragEnd(result.dropped);
    },
    [controller],
  );

  const accepts = useCallback(
    (payload: DragPayload): payload is DragPayload => {
      if (isSortableSourceForList(session.getActiveDrag()?.sourceId, listId)) {
        return true;
      }
      const config = externalDropRef.current;
      return config ? matchesAccepts(config.accepts, payload) : false;
    },
    [listId, session],
  );

  const handleTargetEnter = useCallback(
    (ctx: DropContext) => {
      if (!controller.isOwnDragActive()) {
        const hoverSeq = controller.beginExternalHover();
        measureListAndRows(hoverSeq);
      }
      controller.updateFromDropContext(ctx);
    },
    [controller, measureListAndRows],
  );

  const handleTargetMove = useCallback(
    (ctx: DropContext) => {
      controller.updateFromDropContext(ctx);
    },
    [controller],
  );

  const handleTargetLeave = useCallback(() => {
    controller.handleLeave();
  }, [controller]);

  const handleTargetDrop = useCallback(
    (ctx: DropContext) => {
      controller.handleDrop(ctx);
    },
    [controller],
  );

  const targetId = sortableListTargetId(listId);
  const handleContainerLayout = useCallback(() => {
    session.remeasureTarget(targetId);
    const seq = controller.resetMeasurementsForResize();
    if (seq !== null) {
      measureListAndRows(seq);
    }
  }, [controller, measureListAndRows, session, targetId]);

  const { depth } = useDropTargetRegistration({
    id: targetId,
    accepts,
    disabled,
    viewRef: containerRef,
    onEnter: handleTargetEnter,
    onMove: handleTargetMove,
    onLeave: handleTargetLeave,
    onDrop: handleTargetDrop,
  });

  const useVirtualizedList = virtualized && axis === "vertical";
  const hasExternalCell = !useVirtualizedList && Boolean(renderCell);
  const resolvedKeyExtractor = useCallback(
    (item: T, index: number) => keys[index] ?? keyExtractor(item, index),
    [keyExtractor, keys],
  );
  const virtualizedCellCtx = useMemo<VirtualizedCellContextValue>(
    () => ({
      controller,
      getKey: (item, index) => resolvedKeyExtractor(item as T, index),
      onItemLayout,
    }),
    [controller, onItemLayout, resolvedKeyExtractor],
  );
  const renderSortableRow = useCallback(
    (item: T, index: number): ReactElement => {
      const itemKey = resolvedKeyExtractor(item, index);
      const row = (
        <SortableRow
          key={useVirtualizedList || hasExternalCell ? undefined : itemKey}
          listId={listId}
          itemKey={itemKey}
          item={item}
          index={index}
          axis={axis}
          dragAxis={effectiveDragAxis}
          handleOnly={handleOnly}
          feedback={feedback}
          disabled={disabled}
          virtualized={useVirtualizedList}
          externalCell={hasExternalCell}
          transformEpoch={transformEpochs[itemKey] ?? 0}
          itemStyle={itemStyle}
          session={session}
          controller={controller}
          getItemPayload={getItemPayload}
          onItemLayout={onItemLayout}
          renderItem={renderItem}
          renderPreview={renderPreview}
          onStartDrag={handleStartDrag}
          onEndDrag={handleEndDrag}
          onRegisterRowNode={registerRowNode}
        />
      );
      if (renderCell && !useVirtualizedList) {
        return (
          <SortableExternalCell
            key={itemKey}
            item={item}
            itemKey={itemKey}
            index={index}
            controller={controller}
            onItemLayout={onItemLayout}
            onRegisterRowNode={registerRowNode}
            renderCell={renderCell}
          >
            {row}
          </SortableExternalCell>
        );
      }
      return row;
    },
    [
      axis,
      controller,
      disabled,
      effectiveDragAxis,
      feedback,
      getItemPayload,
      handleEndDrag,
      handleOnly,
      handleStartDrag,
      hasExternalCell,
      itemStyle,
      listId,
      onItemLayout,
      registerRowNode,
      renderCell,
      renderItem,
      renderPreview,
      resolvedKeyExtractor,
      session,
      transformEpochs,
      useVirtualizedList,
    ],
  );
  const renderVirtualizedItem = useCallback(
    ({ item, index }: ListRenderItemInfo<T>) => renderSortableRow(item, index),
    [renderSortableRow],
  );
  const renderVirtualizedFooter = useCallback(() => footer ?? null, [footer]);

  const containerStyle = useMemo(
    () => [axis === "horizontal" ? styles.horizontalContainer : styles.container, style],
    [axis, style],
  );

  return (
    <PointerDragGroup
      axis={effectiveDragAxis}
      disabled={disabled}
      simultaneousGestureRef={simultaneousGestureRef}
      retainedGestureHost={retainedGestureHost}
      gestureHostPresented={gestureHostPresented}
      overlayX={overlayX}
      overlayY={overlayY}
    >
      <View
        ref={containerRef}
        collapsable={false}
        onLayout={handleContainerLayout}
        style={containerStyle}
        testID={testID}
      >
        <DropDepthContext.Provider value={depth + 1}>
          {useVirtualizedList ? (
            <VirtualizedCellContext.Provider value={virtualizedCellCtx}>
              <FlatList
                data={items}
                keyExtractor={resolvedKeyExtractor}
                renderItem={renderVirtualizedItem}
                CellRendererComponent={VirtualizedSortableCell}
                extraData={renderSortableRow}
                scrollEnabled={false}
                windowSize={VIRTUALIZED_WINDOW_SIZE}
                removeClippedSubviews={false}
                keyboardShouldPersistTaps="handled"
                ListFooterComponent={footer ? renderVirtualizedFooter : null}
              />
            </VirtualizedCellContext.Provider>
          ) : (
            <>
              {items.map(renderSortableRow)}
              {footer}
            </>
          )}
          {feedback === "indicator" ? (
            <SortableInsertionIndicator
              controller={controller}
              axis={axis}
              renderInsertionIndicator={renderInsertionIndicator}
              testID={testID}
            />
          ) : null}
          <SortableLiveRegion controller={controller} testID={testID} />
        </DropDepthContext.Provider>
      </View>
    </PointerDragGroup>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    position: "relative",
  },
  horizontalContainer: {
    position: "relative",
    flexDirection: "row",
  },
  horizontalRowContent: {
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
  },
  hiddenSlot: {
    opacity: 0,
  },
  dimmedSlot: {
    opacity: 0.3,
  },
  pendingPreview: {
    opacity: 0,
    pointerEvents: "none",
  },
  indicatorHost: {
    position: "absolute",
    zIndex: 10,
    pointerEvents: "none",
  },
  verticalBar: {
    height: 2,
    borderRadius: 1,
    backgroundColor: theme.colors.accent,
  },
  horizontalBar: {
    width: 2,
    height: "100%",
    borderRadius: 1,
    backgroundColor: theme.colors.accent,
  },
  liveRegion: {
    position: "absolute",
    width: 1,
    height: 1,
    overflow: "hidden",
    opacity: 0,
    pointerEvents: "none",
  },
}));
