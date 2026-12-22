import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import type { ScrollView } from "react-native";
import type { SortableInlineItemBounds } from "@/components/sortable-inline-list.types";
import type { HorizontalViewportRange } from "@/components/ui/horizontal-scroll-boundary";
import { getRevealScrollDelta } from "@/components/ui/scroll-reveal";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";

const SETTLE_EPSILON = 1;

export interface WorkspaceTabsScrollController {
  sync(input: { enabled: boolean; activeTabKey: string | null; itemKeys: readonly string[] }): void;
  setViewport(range: HorizontalViewportRange): void;
  setItemBounds(key: string, bounds: SortableInlineItemBounds): void;
}

/** Owns tab bounds, observed viewport, and pending scroll target for GPUI overflow reveal. */
export function createWorkspaceTabsScrollController(
  scrollTo: (x: number) => boolean,
): WorkspaceTabsScrollController {
  let enabled = false;
  let activeTabKey: string | null = null;
  let observedViewport: HorizontalViewportRange = { x: 0, width: 0 };
  let pendingTarget: { key: string; x: number } | null = null;
  const itemBounds = new Map<string, SortableInlineItemBounds>();

  function reveal(options: { force?: boolean } = {}): void {
    if (options.force) {
      pendingTarget = null;
    }
    if (!enabled || activeTabKey === null) {
      return;
    }
    const tab = itemBounds.get(activeTabKey);
    if (!tab || tab.width <= 0) {
      return;
    }
    const delta = getRevealScrollDelta({
      itemStart: tab.x,
      itemEnd: tab.x + tab.width,
      viewportStart: observedViewport.x,
      viewportEnd: observedViewport.x + observedViewport.width,
    });
    if (delta === null) {
      pendingTarget = null;
      return;
    }
    const nextX = Math.max(0, observedViewport.x + delta);
    if (
      pendingTarget &&
      pendingTarget.key === activeTabKey &&
      Math.abs(pendingTarget.x - nextX) < SETTLE_EPSILON
    ) {
      return;
    }
    if (scrollTo(nextX)) {
      pendingTarget = { key: activeTabKey, x: nextX };
    }
  }

  return {
    sync(input) {
      const liveKeys = new Set(input.itemKeys);
      for (const storedKey of itemBounds.keys()) {
        if (!liveKeys.has(storedKey)) {
          itemBounds.delete(storedKey);
        }
      }
      const tabChanged = activeTabKey !== input.activeTabKey;
      enabled = input.enabled;
      activeTabKey = input.activeTabKey;
      if (!enabled) {
        observedViewport = { x: 0, width: 0 };
        pendingTarget = null;
        return;
      }
      reveal({ force: tabChanged });
    },

    setViewport(range) {
      const widthChanged = Math.abs(range.width - observedViewport.width) >= SETTLE_EPSILON;
      observedViewport = range;
      if (widthChanged) {
        reveal({ force: true });
        return;
      }
      if (pendingTarget && Math.abs(range.x - pendingTarget.x) < SETTLE_EPSILON) {
        pendingTarget = null;
      }
    },

    setItemBounds(key, bounds) {
      const previous = itemBounds.get(key);
      itemBounds.set(key, bounds);
      if (key === activeTabKey) {
        const boundsChanged =
          !previous || previous.x !== bounds.x || previous.width !== bounds.width;
        reveal({ force: boundsChanged });
      }
    },
  };
}

/**
 * Scroll the overflowing tab strip to keep the active tab in view on GPUI.
 * Uses the boundary's single measured viewport range and `ScrollView.scrollTo`
 * since GPUI has no DOM `querySelector` or `measureLayout`.
 */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
  itemKeys: readonly string[],
): WorkspaceTabsScrollHandle {
  const ref = useRef<ScrollView>(null);
  const controllerRef = useRef<WorkspaceTabsScrollController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createWorkspaceTabsScrollController((x) => {
      const scroller = ref.current;
      if (!scroller) {
        return false;
      }
      scroller.scrollTo({ x, animated: true });
      return true;
    });
  }
  const controller = controllerRef.current;

  useLayoutEffect(() => {
    controller.sync({ enabled, activeTabKey, itemKeys });
  }, [activeTabKey, controller, enabled, itemKeys]);

  const onViewportChange = useCallback(
    (range: HorizontalViewportRange) => {
      controller.setViewport(range);
    },
    [controller],
  );

  const onItemLayout = useCallback(
    (key: string, bounds: SortableInlineItemBounds) => {
      controller.setItemBounds(key, bounds);
    },
    [controller],
  );

  return useMemo(() => ({ ref, onViewportChange, onItemLayout }), [onItemLayout, onViewportChange]);
}
