import React, { useCallback, useImperativeHandle, useLayoutEffect, type RefObject } from "react";
import { OverlayScrollbar, useOverlayScrollbarMetrics } from "./overlay-scrollbar";

export interface DomOverlayScrollbarHandle {
  sync: () => void;
}

export const DomOverlayScrollbar = React.forwardRef<
  DomOverlayScrollbarHandle,
  {
    scrollContainerRef: RefObject<HTMLElement | null>;
    onUserScrollUp: () => void;
    observeContent?: boolean;
  }
>(function DomOverlayScrollbar({ scrollContainerRef, onUserScrollUp, observeContent = true }, ref) {
  const [metrics, reportMetrics] = useOverlayScrollbarMetrics();
  const syncMetrics = useCallback(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;
    reportMetrics({
      offset: Math.max(0, scrollContainer.scrollTop),
      viewportSize: Math.max(0, scrollContainer.clientHeight),
      contentSize: Math.max(0, scrollContainer.scrollHeight),
    });
  }, [scrollContainerRef, reportMetrics]);

  useImperativeHandle(ref, () => ({ sync: syncMetrics }), [syncMetrics]);

  useLayoutEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;
    syncMetrics();
    scrollContainer.addEventListener("scroll", syncMetrics, { passive: true });
    const observer = new ResizeObserver(syncMetrics);
    observer.observe(scrollContainer);
    if (observeContent) {
      const content = scrollContainer.firstElementChild;
      if (content) observer.observe(content);
    }
    return () => {
      scrollContainer.removeEventListener("scroll", syncMetrics);
      observer.disconnect();
    };
  }, [scrollContainerRef, syncMetrics, observeContent]);

  const scrollToOffset = useCallback(
    (offset: number) => {
      const scrollContainer = scrollContainerRef.current;
      if (scrollContainer) scrollContainer.scrollTop = offset;
    },
    [scrollContainerRef],
  );

  return (
    <OverlayScrollbar
      metrics={metrics}
      onScrollToOffset={scrollToOffset}
      onUserScrollUp={onUserScrollUp}
    />
  );
});
