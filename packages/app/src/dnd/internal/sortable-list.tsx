import {
  memo,
  useCallback,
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
import { Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import type {
  DragEndResult,
  DragPayload,
  DropContext,
  ScrollAxis,
  SortableFeedback,
  SortableListProps,
  SortableListRenderItemInfo,
} from "../types";
import {
  Draggable,
  DragHandleKeyboardContext,
  DropDepthContext,
  measureViewNode,
  useDragRuntime,
  useDropTargetRegistration,
} from "./components";
import type { DragHandleKeyboardBinding } from "./driver/controllers";
import { PointerDragGroup, REQUIRES_TRANSFORM_HOST_EPOCH_RESET } from "./driver/pointer-driver";
import { useReorderOrderHold } from "./reorder-order-hold";
import type { DragSession } from "./session";
import {
  createSortableController,
  type DisplacementCell,
  type SortableController,
} from "./sortable-controller";
import { sortableListTargetId, sortableSourceId } from "./sortable-math";

const DISPLACE_TIMING = { duration: 150 };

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
  handleOnly: boolean;
  feedback: SortableFeedback;
  disabled: boolean;
  transformEpoch: number;
  itemStyle?: StyleProp<ViewStyle>;
  session: DragSession;
  controller: SortableController;
  renderItem: (info: SortableListRenderItemInfo<T>) => ReactElement;
  renderPreview?: (item: T) => ReactNode;
  onStartDrag: (itemKey: string, index: number) => void;
  onEndDrag: (result: DragEndResult<Extract<DragPayload, { kind: "sortable-item" }>>) => void;
  onRegisterRowNode: (itemKey: string, node: unknown) => void;
}

function SortableRowInner<T>({
  listId,
  itemKey,
  item,
  index,
  axis,
  handleOnly,
  feedback,
  disabled,
  transformEpoch,
  itemStyle,
  session,
  controller,
  renderItem,
  renderPreview,
  onStartDrag,
  onEndDrag,
  onRegisterRowNode,
}: SortableRowProps<T>): ReactElement {
  const sourceId = sortableSourceId(listId, itemKey);
  const offset = useSharedValue(0);

  useLayoutEffect(() => {
    controller.registerRowOffset(itemKey, offset);
    return () => {
      controller.unregisterRowOffset(itemKey, offset);
      controller.removeRowLayout(itemKey);
    };
  }, [controller, itemKey, offset]);

  const animatedStyle = useAnimatedStyle(
    () => ({
      transform:
        axis === "vertical" ? [{ translateY: offset.value }] : [{ translateX: offset.value }],
    }),
    [axis, offset],
  );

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

  const payload = useMemo<Extract<DragPayload, { kind: "sortable-item" }>>(
    () => ({ kind: "sortable-item", groupId: listId, itemId: itemKey, index }),
    [index, itemKey, listId],
  );

  const attachRowRef = useCallback(
    (node: unknown) => {
      onRegisterRowNode(itemKey, node);
    },
    [itemKey, onRegisterRowNode],
  );

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { x, y, width, height } = event.nativeEvent.layout;
      controller.reportRowLayout(itemKey, { x, y, width, height });
    },
    [controller, itemKey],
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
      onKeyDown: (event) => controller.handleKeyDown(itemKey, event),
      onBlur: () => controller.handleBlur(itemKey),
    }),
    [controller, disabled, itemKey],
  );

  let slotStyle: ViewStyle | undefined;
  if (isPointerDragging) {
    slotStyle = feedback === "indicator" ? styles.dimmedSlot : styles.hiddenSlot;
  }

  return (
    <Animated.View
      key={transformEpoch}
      ref={attachRowRef}
      collapsable={false}
      onLayout={handleLayout}
      style={[itemStyle, animatedStyle]}
    >
      <DragHandleKeyboardContext.Provider value={keyboardBinding}>
        <Draggable
          id={sourceId}
          payload={payload}
          axis={axis}
          handleOnly={handleOnly}
          disabled={disabled}
          renderPreview={renderRowPreview}
          onDragStart={handleDragStart}
          onDragEnd={onEndDrag}
          style={slotStyle}
        >
          {renderItem({ item, index, isDragging: isPointerDragging || isKeyboardLifted })}
        </Draggable>
      </DragHandleKeyboardContext.Provider>
    </Animated.View>
  );
}

const SortableRow = memo(SortableRowInner) as typeof SortableRowInner;

export function SortableList<T>({
  data,
  keyExtractor,
  renderItem,
  onReorder,
  axis = "vertical",
  handleOnly = false,
  feedback = "displace",
  disabled = false,
  simultaneousGestureRef,
  renderPreview,
  renderInsertionIndicator,
  style,
  itemStyle,
  testID,
}: SortableListProps<T>): ReactElement {
  const { session } = useDragRuntime();
  const listId = useId();
  const containerRef = useRef<View>(null);
  const rowNodesRef = useRef(new Map<string, unknown>());

  const { items, keys, transformEpochs, commit } = useReorderOrderHold({
    data,
    keyExtractor,
    requiresEpochReset: REQUIRES_TRANSFORM_HOST_EPOCH_RESET,
  });

  const onReorderRef = useRef(onReorder);
  useLayoutEffect(() => {
    onReorderRef.current = onReorder;
  }, [onReorder]);

  const handleCommitReorder = useCallback(
    (movedKey: string, fromIndex: number, toIndex: number, dragStartKeys: readonly string[]) => {
      const result = commit({ dragStartKeys, movedKey, fromIndex, toIndex });
      if (result.committed) {
        onReorderRef.current(result.nextData, result.movedKey, result.fromIndex, result.toIndex);
      }
    },
    [commit],
  );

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
    }),
  );

  useLayoutEffect(() => {
    controller.syncProps({
      axis,
      feedback,
      keys,
      disabled,
      onCommitReorder: handleCommitReorder,
    });
  }, [axis, controller, disabled, feedback, handleCommitReorder, keys]);

  useEffect(() => () => controller.dispose(), [controller]);

  const registerRowNode = useCallback((itemKey: string, node: unknown) => {
    if (node) {
      rowNodesRef.current.set(itemKey, node);
    } else {
      rowNodesRef.current.delete(itemKey);
    }
  }, []);

  const handleStartDrag = useCallback(
    (itemKey: string, index: number) => {
      const dragSeq = controller.beginDrag(itemKey, index);
      measureViewNode(containerRef.current, (rect) => {
        controller.applyMeasuredListRect(dragSeq, rect);
      });
      for (const [rowKey, rowNode] of rowNodesRef.current) {
        measureViewNode(rowNode, (rect) => {
          controller.applyMeasuredRowRect(dragSeq, rowKey, rect);
        });
      }
    },
    [controller],
  );

  const handleEndDrag = useCallback(
    (result: DragEndResult<Extract<DragPayload, { kind: "sortable-item" }>>) => {
      controller.handleDragEnd(result.dropped);
    },
    [controller],
  );

  const accepts = useCallback(
    (payload: DragPayload): payload is Extract<DragPayload, { kind: "sortable-item" }> =>
      payload.kind === "sortable-item" && payload.groupId === listId,
    [listId],
  );

  const handleTargetEnterOrMove = useCallback(
    (ctx: DropContext<Extract<DragPayload, { kind: "sortable-item" }>>) => {
      controller.updateFromDropContext(ctx);
    },
    [controller],
  );

  const handleTargetLeave = useCallback(() => {
    controller.handleLeave();
  }, [controller]);

  const handleTargetDrop = useCallback(
    (ctx: DropContext<Extract<DragPayload, { kind: "sortable-item" }>>) => {
      controller.handleDrop(ctx);
    },
    [controller],
  );

  const targetId = sortableListTargetId(listId);
  const { depth } = useDropTargetRegistration({
    id: targetId,
    accepts,
    disabled,
    viewRef: containerRef,
    onEnter: handleTargetEnterOrMove,
    onMove: handleTargetEnterOrMove,
    onLeave: handleTargetLeave,
    onDrop: handleTargetDrop,
  });

  const containerStyle = useMemo(
    () => [axis === "horizontal" ? styles.horizontalContainer : styles.container, style],
    [axis, style],
  );

  return (
    <PointerDragGroup
      axis={axis}
      disabled={disabled}
      simultaneousGestureRef={simultaneousGestureRef}
    >
      <View ref={containerRef} collapsable={false} style={containerStyle} testID={testID}>
        <DropDepthContext.Provider value={depth + 1}>
          {items.map((item, index) => {
            const itemKey = keys[index] ?? keyExtractor(item, index);
            return (
              <SortableRow
                key={itemKey}
                listId={listId}
                itemKey={itemKey}
                item={item}
                index={index}
                axis={axis}
                handleOnly={handleOnly}
                feedback={feedback}
                disabled={disabled}
                transformEpoch={transformEpochs[itemKey] ?? 0}
                itemStyle={itemStyle}
                session={session}
                controller={controller}
                renderItem={renderItem}
                renderPreview={renderPreview}
                onStartDrag={handleStartDrag}
                onEndDrag={handleEndDrag}
                onRegisterRowNode={registerRowNode}
              />
            );
          })}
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
