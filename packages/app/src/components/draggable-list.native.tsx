import { RefreshControl, View, type GestureResponderEvent } from "react-native";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import * as Haptics from "expo-haptics";
import DraggableFlatList, {
  NestableDraggableFlatList,
  type RenderItemParams,
} from "react-native-draggable-flatlist";
import type { GestureType } from "react-native-gesture-handler";
import { withUnistyles } from "react-native-unistyles";
import { useRetainedPanelActive } from "./retained-panel";
import { useContentDrag } from "@/components/ui/content-drag";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import { createDragHold } from "./drag-reorder/drag-hold";
import { movedItemKey } from "./drag-reorder/native-drop";
import type {
  DraggableListHandleProps,
  DraggableListProps,
  DraggableRenderItemInfo,
} from "./draggable-list.types";

export type { DraggableListHandleProps, DraggableListProps, DraggableRenderItemInfo };

// The list's gesture detector is the only reader, so showing or hiding a retained host reattaches
// its handlers without rendering the list or its rows. See the draggable-flatlist patch.
const DragHostActiveContext = createContext(true);

function DragHost({ retained, children }: { retained: boolean; children: ReactNode }) {
  const active = useRetainedPanelActive({ subscribe: retained });
  return <DragHostActiveContext value={active}>{children}</DragHostActiveContext>;
}

/** The row's `drag()`, for its handle. */
const RowDragContext = createContext<(() => void) | null>(null);

// The list only accepts drag() once its pan gesture has begun for this touch, and that begin
// reaches JS after the touch does. Same hold and slop as the sidebar rows' drag arm.
const HANDLE_HOLD_MS = 180;
const HANDLE_HOLD_SLOP_PX = 4;

function touchPoint(event: GestureResponderEvent) {
  return { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY };
}

/**
 * On native the handle has no accessibility role or label: a screen reader cannot hold and drag,
 * and announcing a control whose activation does nothing misleads. The label is for web, where
 * the keyboard reorders through it.
 */
export function DraggableListHandle({ testID, style, children }: DraggableListHandleProps) {
  const drag = useContext(RowDragContext);
  const hold = useMemo(
    () =>
      drag
        ? createDragHold({
            delayMs: HANDLE_HOLD_MS,
            slopPx: HANDLE_HOLD_SLOP_PX,
            onArm: () => {
              if (supportsTouchHaptics) void Haptics.selectionAsync().catch(() => {});
              drag();
            },
          })
        : null,
    [drag],
  );
  useEffect(() => () => hold?.cancel(), [hold]);
  const startHold = useCallback(
    (event: GestureResponderEvent) => hold?.begin(touchPoint(event)),
    [hold],
  );
  const moveHold = useCallback(
    (event: GestureResponderEvent) => hold?.move(touchPoint(event)),
    [hold],
  );
  const cancelHold = useCallback(() => hold?.cancel(), [hold]);
  return (
    <View
      onTouchStart={startHold}
      onTouchMove={moveHold}
      onTouchEnd={cancelHold}
      onTouchCancel={cancelHold}
      style={style}
      testID={testID}
    >
      {children}
    </View>
  );
}

const SCROLL_ENABLED_FLEX_STYLE = { flex: 1 };
// Viewports of rows a nestable list keeps rendered around the container's viewport: two above,
// two below. FlatList's default of 21 would still render a long sidebar in full.
const NESTED_WINDOW_SIZE = 5;

const ThemedRefreshControl = withUnistyles(RefreshControl, (theme) => ({
  tintColor: theme.colors.foregroundMuted,
  colors: [theme.colors.foregroundMuted],
}));

// A drop remounts every row between the drag's start and end slots (see the draggable-flatlist
// patch), so state held inside a rendered row resets when a drop moves it. Keep state that must
// survive a reorder in the list's owner, keyed by row.

export function DraggableList<T>({
  data,
  keyExtractor,
  renderItem,
  onDragEnd,
  style,
  containerStyle,
  contentContainerStyle,
  testID,
  ListFooterComponent,
  ListHeaderComponent,
  ListEmptyComponent,
  showsVerticalScrollIndicator = true,
  scrollEnabled = true,
  useDragHandle: _useDragHandle = false,
  refreshing,
  onRefresh,
  extraData,
  simultaneousGestureRef,
  retainedGestureHost = false,
  waitFor,
  onDragBegin: onDragBeginProp,
  nestable = false,
}: DraggableListProps<T>) {
  const [isDragging, setIsDragging] = useState(false);
  // Inside a sheet the sheet would otherwise take the vertical move from an armed row.
  const contentDrag = useContentDrag();
  const { attach: attachContentDrag } = contentDrag;
  const dragGestureRef = useRef<GestureType | undefined>(undefined);
  // Passive effects run after the list's gesture detector has attached and filled the ref.
  useEffect(() => attachContentDrag?.(dragGestureRef), [attachContentDrag]);
  // Given this ref, the list's pan fails on a move unless a row is armed. A list that does not
  // scroll itself needs that too: activating on movement, the pan takes a quick flick before the
  // page's scroll view does.
  const panWaitsForRow = Boolean(attachContentDrag) || !scrollEnabled;

  // Pass the ref directly to DraggableFlatList - it handles gesture
  // coordination internally for nestable lists.
  const simultaneousHandlers = useMemo(
    () => (simultaneousGestureRef ? [simultaneousGestureRef] : undefined),
    [simultaneousGestureRef],
  );

  const handleRenderItem = useCallback(
    ({ item, drag, isActive, getIndex }: RenderItemParams<T>) => {
      const index = getIndex() ?? 0;
      const info: DraggableRenderItemInfo<T> = {
        item,
        index,
        drag,
        isActive,
      };
      return <RowDragContext.Provider value={drag}>{renderItem(info)}</RowDragContext.Provider>;
    },
    [renderItem],
  );

  const handleDragEnd = useCallback(
    (drop: { data: T[]; from: number; to: number }) => {
      setIsDragging(false);
      contentDrag.setActive(false);
      const moved = movedItemKey(drop, keyExtractor);
      if (moved !== null) onDragEnd(drop.data, moved);
    },
    [contentDrag, keyExtractor, onDragEnd],
  );

  const handleDragBegin = useCallback(() => {
    setIsDragging(true);
    contentDrag.setActive(true);
    onDragBeginProp?.();
  }, [contentDrag, onDragBeginProp]);

  const handleRelease = useCallback(() => {
    setIsDragging(false);
    contentDrag.setActive(false);
  }, [contentDrag]);

  const showRefreshControl = Boolean(onRefresh) && (!isDragging || Boolean(refreshing));
  const resolvedContainerStyle =
    containerStyle ?? (scrollEnabled ? SCROLL_ENABLED_FLEX_STYLE : undefined);
  const shouldShowRefreshControl = showRefreshControl && !nestable;
  const ListComponent: typeof DraggableFlatList = (
    nestable ? (NestableDraggableFlatList as unknown) : DraggableFlatList
  ) as typeof DraggableFlatList;

  const refreshControl = useMemo(
    () =>
      shouldShowRefreshControl ? (
        <ThemedRefreshControl refreshing={refreshing ?? false} onRefresh={onRefresh} />
      ) : undefined,
    [shouldShowRefreshControl, refreshing, onRefresh],
  );

  return (
    <DragHost retained={retainedGestureHost}>
      <ListComponent
        testID={testID}
        data={data}
        keyExtractor={keyExtractor}
        renderItem={handleRenderItem}
        onDragEnd={handleDragEnd}
        style={style}
        containerStyle={resolvedContainerStyle}
        contentContainerStyle={contentContainerStyle}
        ListFooterComponent={ListFooterComponent}
        ListHeaderComponent={ListHeaderComponent}
        ListEmptyComponent={ListEmptyComponent}
        showsVerticalScrollIndicator={showsVerticalScrollIndicator}
        scrollEnabled={scrollEnabled}
        keyboardShouldPersistTaps="handled"
        // A list that doesn't scroll shows every row, so it renders them all in its first commit.
        // FlatList's default first render is 10 rows; a list remounted by a drop would paint 10
        // rows, then grow on a later commit. A nestable list is the exception: its
        // NestableScrollContainer is a VirtualizedList, so it renders only the rows near that
        // container's viewport, and a hidden sidebar does not render rows nobody can see.
        initialNumToRender={scrollEnabled || nestable ? undefined : data.length}
        windowSize={nestable ? NESTED_WINDOW_SIZE : undefined}
        extraData={extraData}
        simultaneousHandlers={simultaneousHandlers}
        dragGestureHostContext={DragHostActiveContext}
        dragGestureRef={panWaitsForRow ? dragGestureRef : undefined}
        // Higher activation distance reduces accidental drag capture while nested
        // lists are inside a scroll container.
        activationDistance={20}
        onDragBegin={handleDragBegin}
        onRelease={handleRelease}
        // @ts-ignore - waitFor is supported by RNGH FlatList but missing from DraggableFlatList types
        waitFor={waitFor}
        refreshControl={refreshControl}
      />
    </DragHost>
  );
}
