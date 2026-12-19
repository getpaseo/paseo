import { useCallback, type RefObject } from "react";
import {
  FlatList,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { OverlayScrollbar, useOverlayScrollbarMetrics } from "./overlay-scrollbar";
import type { OverlayFlatListScrollbar } from "./use-overlay-flat-list-scrollbar";

export function useOverlayFlatListScrollbar<ItemT>(
  listRef: RefObject<FlatList<ItemT> | null>,
  options: { enabled: boolean },
): OverlayFlatListScrollbar {
  const [metrics, reportMetrics] = useOverlayScrollbarMetrics();

  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) =>
      reportMetrics({
        offset: Math.max(0, event.nativeEvent.contentOffset.y),
        viewportSize: Math.max(0, event.nativeEvent.layoutMeasurement.height),
        contentSize: Math.max(0, event.nativeEvent.contentSize.height),
      }),
    [reportMetrics],
  );
  const onLayout = useCallback(
    (event: LayoutChangeEvent) =>
      reportMetrics({ viewportSize: Math.max(0, event.nativeEvent.layout.height) }),
    [reportMetrics],
  );
  const onContentSizeChange = useCallback(
    (_width: number, height: number) => reportMetrics({ contentSize: Math.max(0, height) }),
    [reportMetrics],
  );
  const scrollToOffset = useCallback(
    (offset: number) => listRef.current?.scrollToOffset({ offset, animated: false }),
    [listRef],
  );

  return {
    enabled: options.enabled,
    onContentSizeChange,
    onLayout,
    onScroll,
    overlay: options.enabled ? (
      <OverlayScrollbar metrics={metrics} onScrollToOffset={scrollToOffset} />
    ) : null,
  };
}
