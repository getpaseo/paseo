import { useImperativeHandle, useRef, type Ref, type RefObject } from "react";
import type { ScrollView, View } from "react-native";
import { getRevealScrollDelta } from "./scroll-reveal";

export interface SheetReveal {
  /** Whether `target`, somewhere in the sheet's body, is in view. When it is not, scrolls to it. */
  reveal: (target: View) => Promise<boolean>;
}

/** What stays above a revealed target, so it does not touch the edge. Less where it would not fit. */
const MARGIN = 12;

function measureVertical(view: View): Promise<{ top: number; height: number }> {
  return new Promise((resolve) => {
    view.measureInWindow((_x, top, _width, height) => resolve({ top, height }));
  });
}

/** Lets `ref` reveal what is in a scrolling body. Put the returned refs on its frame and content. */
export function useSheetReveal(
  ref: Ref<SheetReveal> | undefined,
  scrollRef: RefObject<ScrollView | null>,
) {
  const viewportRef = useRef<View>(null);
  const contentRef = useRef<View>(null);
  useImperativeHandle(
    ref,
    () => ({
      async reveal(target) {
        // A body that does not scroll shows everything.
        if (!scrollRef.current || !viewportRef.current || !contentRef.current) return true;
        const [viewport, content, item] = await Promise.all(
          [viewportRef.current, contentRef.current, target].map(measureVertical),
        );
        const delta = getRevealScrollDelta({
          // Edges are rounded separately. A target taller than the body only has to show its start.
          itemStart: Math.round(item.top),
          itemEnd: Math.round(item.top + Math.min(item.height, viewport.height)) - 1,
          viewportStart: Math.round(viewport.top) - 1,
          viewportEnd: Math.round(viewport.top + viewport.height),
        });
        if (delta === null) return true;
        const margin = Math.min(MARGIN, Math.max(0, viewport.height - item.height));
        const y = Math.max(0, item.top - content.top - margin);
        scrollRef.current?.scrollTo({ y, animated: true });
        return false;
      },
    }),
    [scrollRef],
  );
  return { viewportRef, contentRef };
}
