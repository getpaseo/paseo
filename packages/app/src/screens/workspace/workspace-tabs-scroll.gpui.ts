import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { LayoutChangeEvent, ScrollView } from "react-native";
import type { HorizontalViewportRange } from "@/components/ui/horizontal-scroll-boundary";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";
import { resolveWorkspaceTabRevealScrollDelta } from "./workspace-tabs-wheel-scroll-core";

interface ItemFrame {
  x: number;
  width: number;
}

const SETTLE_EPSILON = 1;

/**
 * Scroll the overflowing tab strip to keep the active tab in view on GPUI.
 * Uses the boundary's single measured viewport range and `ScrollView.scrollTo`
 * since GPUI has no DOM `querySelector` or `measureLayout`.
 */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
  itemKeys?: readonly string[],
): WorkspaceTabsScrollHandle {
  const ref = useRef<ScrollView>(null);
  const enabledRef = useRef(enabled);
  const activeTabKeyRef = useRef(activeTabKey);
  const observedViewportRef = useRef<HorizontalViewportRange>({ x: 0, width: 0 });
  const pendingTargetRef = useRef<{ key: string; x: number } | null>(null);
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
    const observed = observedViewportRef.current;
    const delta = resolveWorkspaceTabRevealScrollDelta({
      tabLeft: tab.x,
      tabRight: tab.x + tab.width,
      viewportLeft: observed.x,
      viewportRight: observed.x + observed.width,
    });
    if (delta === null) {
      pendingTargetRef.current = null;
      return;
    }
    const nextX = Math.max(0, observed.x + delta);
    const pending = pendingTargetRef.current;
    if (pending && pending.key === key && Math.abs(pending.x - nextX) < SETTLE_EPSILON) {
      return;
    }
    pendingTargetRef.current = { key, x: nextX };
    scroller.scrollTo({ x: nextX, animated: true });
  }, []);

  useLayoutEffect(() => {
    if (itemKeys) {
      const liveKeys = new Set(itemKeys);
      for (const storedKey of itemBoundsRef.current.keys()) {
        if (!liveKeys.has(storedKey)) {
          itemBoundsRef.current.delete(storedKey);
        }
      }
    }
    enabledRef.current = enabled;
    const tabChanged = activeTabKeyRef.current !== activeTabKey;
    activeTabKeyRef.current = activeTabKey;
    if (!enabled) {
      observedViewportRef.current = { x: 0, width: 0 };
      pendingTargetRef.current = null;
      return;
    }
    if (tabChanged) {
      pendingTargetRef.current = null;
    }
    scrollActiveTabIntoView();
  }, [activeTabKey, enabled, itemKeys, scrollActiveTabIntoView]);

  const onViewportChange = useCallback(
    (range: HorizontalViewportRange) => {
      const previousWidth = observedViewportRef.current.width;
      observedViewportRef.current = range;
      if (Math.abs(range.width - previousWidth) >= SETTLE_EPSILON) {
        pendingTargetRef.current = null;
        scrollActiveTabIntoView();
        return;
      }
      const pending = pendingTargetRef.current;
      if (pending && Math.abs(range.x - pending.x) < SETTLE_EPSILON) {
        pendingTargetRef.current = null;
      }
    },
    [scrollActiveTabIntoView],
  );

  const onItemLayout = useCallback(
    (key: string, event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      const previous = itemBoundsRef.current.get(key);
      itemBoundsRef.current.set(key, { x, width });
      if (key === activeTabKeyRef.current) {
        if (!previous || previous.x !== x || previous.width !== width) {
          pendingTargetRef.current = null;
        }
        scrollActiveTabIntoView();
      }
    },
    [scrollActiveTabIntoView],
  );

  return useMemo(() => ({ ref, onViewportChange, onItemLayout }), [onItemLayout, onViewportChange]);
}
