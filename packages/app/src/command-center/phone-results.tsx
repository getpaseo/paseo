import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { useCallback, useMemo, type ReactElement } from "react";
import { Platform, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import type { CommandCenterResultsFrame } from "./fullscreen";
import type { CommandCenterListMetrics } from "./list-metrics";
import type { CommandCenterListRow } from "./results";

/** What the interaction needs to move the list: offsets measured from the near end. */
export interface CommandCenterListScroller {
  scrollToOffset(params: { offset: number; animated?: boolean }): unknown;
}

// The list reads from the field up, so it is drawn flipped, the way React Native's inverted
// FlatList draws it, and each row is flipped back. Offsets and data order then start at the
// field, which is what the interaction measures from. Android flips both axes, as FlatList does.
const FLIPPED: ViewStyle =
  Platform.OS === "android" ? { transform: [{ scale: -1 }] } : { transform: [{ scaleY: -1 }] };
const LIST_STYLE: ViewStyle = { flex: 1, ...FLIPPED };
const RECYCLE_ROWS = false;

function rowType(row: CommandCenterListRow): string {
  return row.kind === "section" ? "section" : row.result.kind;
}

function rowSize(row: CommandCenterListRow): number {
  return row.height;
}

function rowKey(row: CommandCenterListRow): string {
  return row.key;
}

/**
 * The phone's results: a LegendList that keeps only the rows near the viewport mounted. Rows have
 * fixed heights, so none is measured before it paints.
 */
export function CommandCenterPhoneResults({
  listRef,
  rows,
  listMetrics,
  renderRow,
  empty,
  footer = null,
  frame,
  onViewportLength,
  onTouchStart,
  onEndReached,
}: {
  listRef(list: CommandCenterListScroller | null): void;
  rows: readonly CommandCenterListRow[];
  listMetrics: CommandCenterListMetrics;
  renderRow(row: CommandCenterListRow): ReactElement;
  empty: ReactElement | null;
  footer?: ReactElement | null;
  frame: CommandCenterResultsFrame;
  /** The length of list the floating bar leaves in view, measured from the bar up. */
  onViewportLength(length: number): void;
  onTouchStart(): void;
  onEndReached: (() => void) | undefined;
}) {
  const renderItem = useCallback(
    ({ item }: LegendListRenderItemProps<CommandCenterListRow>) => (
      <View style={FLIPPED}>{renderRow(item)}</View>
    ),
    [renderRow],
  );
  const extraData = useMemo(() => ({ renderRow, listMetrics }), [renderRow, listMetrics]);
  const flippedEmpty = useMemo(
    () => (empty ? <View style={FLIPPED}>{empty}</View> : null),
    [empty],
  );
  const listFooter = useMemo(
    () => (
      <>
        {footer ? <View style={FLIPPED}>{footer}</View> : null}
        {frame.list.ListFooterComponent}
      </>
    ),
    [footer, frame.list.ListFooterComponent],
  );
  // The near end sits under the floating bar, so rows there are out of view.
  const { nearEndClearance } = frame;
  const onLayout = useCallback(
    (event: LayoutChangeEvent) =>
      onViewportLength(Math.max(0, event.nativeEvent.layout.height - nearEndClearance)),
    [nearEndClearance, onViewportLength],
  );
  const contentStyle = useMemo(
    () => ({ paddingTop: frame.nearEndClearance }),
    [frame.nearEndClearance],
  );
  return (
    <LegendList<CommandCenterListRow>
      ref={listRef}
      data={rows}
      renderItem={renderItem}
      // LegendList also invalidates its fixed sizes when extraData changes.
      extraData={extraData}
      keyExtractor={rowKey}
      getItemType={rowType}
      getFixedItemSize={rowSize}
      recycleItems={RECYCLE_ROWS}
      ListEmptyComponent={flippedEmpty}
      ListFooterComponent={listFooter}
      style={LIST_STYLE}
      contentContainerStyle={contentStyle}
      testID="command-center-results"
      keyboardShouldPersistTaps="always"
      showsVerticalScrollIndicator={false}
      onLayout={onLayout}
      onEndReached={onEndReached}
      onEndReachedThreshold={0.5}
      onTouchStart={onTouchStart}
      scrollEventThrottle={16}
      keyboardDismissMode={frame.list.keyboardDismissMode}
      onScroll={frame.list.onScroll}
      onScrollBeginDrag={frame.list.onScrollBeginDrag}
      onScrollEndDrag={frame.list.onScrollEndDrag}
    />
  );
}
