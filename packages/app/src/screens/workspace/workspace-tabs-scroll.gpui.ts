import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { LayoutChangeEvent, ScrollView } from "react-native";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";

interface ItemFrame {
  x: number;
  width: number;
}

function resolveActiveTabScrollOffset(input: {
  tabX: number;
  tabWidth: number;
  viewportWidth: number;
  scrollOffsetX: number;
}): number | null {
  const { tabX, tabWidth, viewportWidth, scrollOffsetX } = input;
  if (tabWidth <= 0 || viewportWidth <= 0) {
    return null;
  }
  const tabRight = tabX + tabWidth;
  if (tabX < scrollOffsetX) {
    return Math.max(0, tabX);
  }
  if (tabRight > scrollOffsetX + viewportWidth) {
    return Math.max(0, tabRight - viewportWidth);
  }
  return null;
}

/**
 * Scroll the overflowing tab strip to keep the active tab in view on GPUI.
 * Uses measured layout bounds and `ScrollView.scrollTo` since GPUI has no DOM
 * `querySelector` or `measureLayout`.
 */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
): WorkspaceTabsScrollHandle {
  const ref = useRef<ScrollView>(null);
  const enabledRef = useRef(enabled);
  const activeTabKeyRef = useRef(activeTabKey);
  const viewportWidthRef = useRef(0);
  const scrollOffsetXRef = useRef(0);
  const itemBoundsRef = useRef(new Map<string, ItemFrame>());

  const scrollActiveTabIntoView = useCallback(() => {
    const key = activeTabKeyRef.current;
    if (!enabledRef.current || key === null) {
      return;
    }
    const tab = itemBoundsRef.current.get(key);
    if (!tab) {
      return;
    }
    const scroller = ref.current;
    if (!scroller) {
      return;
    }
    const nextX = resolveActiveTabScrollOffset({
      tabX: tab.x,
      tabWidth: tab.width,
      viewportWidth: viewportWidthRef.current,
      scrollOffsetX: scrollOffsetXRef.current,
    });
    if (nextX === null) {
      return;
    }
    scrollOffsetXRef.current = nextX;
    scroller.scrollTo({ x: nextX, animated: true });
  }, []);

  useLayoutEffect(() => {
    enabledRef.current = enabled;
    activeTabKeyRef.current = activeTabKey;
    if (!enabled) {
      scrollOffsetXRef.current = 0;
      viewportWidthRef.current = 0;
      return;
    }
    scrollActiveTabIntoView();
  }, [activeTabKey, enabled, scrollActiveTabIntoView]);

  const onViewportLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportWidthRef.current = event.nativeEvent.layout.width;
      scrollActiveTabIntoView();
    },
    [scrollActiveTabIntoView],
  );

  const onScrollOffsetX = useCallback((x: number) => {
    scrollOffsetXRef.current = x;
  }, []);

  const onItemLayout = useCallback(
    (key: string, event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      itemBoundsRef.current.set(key, { x, width });
      if (key === activeTabKeyRef.current) {
        scrollActiveTabIntoView();
      }
    },
    [scrollActiveTabIntoView],
  );

  return useMemo(
    () => ({ ref, onViewportLayout, onScrollOffsetX, onItemLayout }),
    [onItemLayout, onScrollOffsetX, onViewportLayout],
  );
}
