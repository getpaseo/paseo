import { findRevealIndex, type ExplorerListRow } from "./list-rows";
import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import type { FlatList, LayoutChangeEvent } from "react-native";
import type { WorkspaceRef } from "@/workspace/ref";
import { selectRevealedExplorerPath, useExplorerRevealStore } from "./reveal-request";

const CENTERED = 0.5;

/**
 * Scrolls a tree to the entry a reveal asked for, once the tree is on screen and holds the row.
 * Returns the layout and scroll-failure handlers the tree's list must use.
 */
export function useScrollToRevealedEntry({
  workspace,
  listRef,
  rows,
  onLayout,
}: {
  workspace: WorkspaceRef;
  listRef: RefObject<FlatList<ExplorerListRow> | null>;
  rows: readonly ExplorerListRow[];
  onLayout: (event: LayoutChangeEvent) => void;
}) {
  const requestedPath = useExplorerRevealStore((state) =>
    selectRevealedExplorerPath(state, workspace),
  );
  const index = useMemo(() => findRevealIndex(rows, requestedPath), [requestedPath, rows]);
  // A tree behind another tab has no height, and scrolling it does nothing.
  const [height, setHeight] = useState(0);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      setHeight(event.nativeEvent.layout.height);
      onLayout(event);
    },
    [onLayout],
  );

  const scrollTo = useCallback(
    (rowIndex: number) =>
      listRef.current?.scrollToIndex({ index: rowIndex, viewPosition: CENTERED, animated: false }),
    [listRef],
  );

  useEffect(() => {
    if (index < 0 || height === 0) return;
    const frame = requestAnimationFrame(() => {
      scrollTo(index);
      useExplorerRevealStore.getState().consume(workspace);
    });
    return () => cancelAnimationFrame(frame);
  }, [height, index, scrollTo, workspace]);

  // The list has not measured that far yet: jump near the row so it renders, then try again.
  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      listRef.current?.scrollToOffset({
        offset: info.index * info.averageItemLength,
        animated: false,
      });
      requestAnimationFrame(() => scrollTo(info.index));
    },
    [listRef, scrollTo],
  );

  return { onLayout: handleLayout, onScrollToIndexFailed };
}
