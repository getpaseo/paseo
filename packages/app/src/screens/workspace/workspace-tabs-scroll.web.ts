import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { ScrollView } from "react-native";
import {
  resolveWorkspaceTabsScrollElement,
  resolveWorkspaceTabsWheelScroll,
} from "./workspace-tabs-wheel-scroll-core";

interface AxisSpan {
  start: number;
  end: number;
}

/** How far the strip must scroll along one axis for the tab to sit inside it. */
function resolveRevealDistance(strip: AxisSpan, tab: AxisSpan): number {
  if (tab.start < strip.start) {
    return tab.start - strip.start;
  }
  if (tab.end > strip.end) {
    return tab.end - strip.end;
  }
  return 0;
}

/**
 * Scroll the overflowing strip on tab selection or a vertical mouse wheel. A column of tabs
 * overflows downwards, where the browser already scrolls it with the wheel.
 */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
): RefObject<ScrollView | null> {
  const scrollRef = useRef<ScrollView>(null);

  useLayoutEffect(() => {
    if (!enabled || activeTabKey === null) {
      return;
    }
    const strip = resolveWorkspaceTabsScrollElement(scrollRef.current);
    if (!(strip instanceof HTMLElement)) {
      return;
    }
    const tab = strip.querySelector('[aria-selected="true"]');
    if (!tab) {
      return;
    }

    // Only move the strip, even when it sits inside another scroll container. A row overflows
    // sideways and a column downwards, so the other axis has nothing to reveal.
    const stripBounds = strip.getBoundingClientRect();
    const left = stripBounds.left + strip.clientLeft;
    const top = stripBounds.top + strip.clientTop;
    const tabBounds = tab.getBoundingClientRect();
    strip.scrollLeft += resolveRevealDistance(
      { start: left, end: left + strip.clientWidth },
      { start: tabBounds.left, end: tabBounds.right },
    );
    strip.scrollTop += resolveRevealDistance(
      { start: top, end: top + strip.clientHeight },
      { start: tabBounds.top, end: tabBounds.bottom },
    );
  }, [enabled, activeTabKey]);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const node = resolveWorkspaceTabsScrollElement(scrollRef.current);
    if (!node) {
      return;
    }
    const handleWheel = (event: unknown) => {
      const wheelEvent = event as WheelEvent;
      const result = resolveWorkspaceTabsWheelScroll({
        scrollLeft: node.scrollLeft,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        deltaX: wheelEvent.deltaX,
        deltaY: wheelEvent.deltaY,
        deltaMode: wheelEvent.deltaMode,
        shiftKey: wheelEvent.shiftKey,
        ctrlKey: wheelEvent.ctrlKey,
      });
      if (!result.handled) {
        return;
      }
      node.scrollLeft = result.scrollLeft;
      wheelEvent.preventDefault();
    };

    node.addEventListener("wheel", handleWheel, { passive: false });
    return () => node.removeEventListener("wheel", handleWheel);
  }, [enabled]);

  return scrollRef;
}
