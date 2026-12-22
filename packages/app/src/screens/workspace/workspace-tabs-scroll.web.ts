import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type { ScrollView } from "react-native";
import { getRevealScrollDelta } from "@/components/ui/scroll-reveal";
import type { WorkspaceTabsScrollHandle } from "./workspace-tabs-scroll";
import {
  resolveWorkspaceTabsScrollElement,
  resolveWorkspaceTabsWheelScroll,
} from "./workspace-tabs-wheel-scroll-core";

/** Scroll the overflowing strip on tab selection or a vertical mouse wheel. */
export function useWorkspaceTabsScroll(
  enabled: boolean,
  activeTabKey: string | null,
  _itemKeys: readonly string[],
): WorkspaceTabsScrollHandle {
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

    // Only move the strip, even when it sits inside another scroll container.
    const left = strip.getBoundingClientRect().left + strip.clientLeft;
    const right = left + strip.clientWidth;
    const tabBounds = tab.getBoundingClientRect();
    const delta = getRevealScrollDelta({
      itemStart: tabBounds.left,
      itemEnd: tabBounds.right,
      viewportStart: left,
      viewportEnd: right,
    });
    if (delta !== null) {
      strip.scrollLeft += delta;
    }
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

  return useMemo(() => ({ ref: scrollRef }), []);
}
