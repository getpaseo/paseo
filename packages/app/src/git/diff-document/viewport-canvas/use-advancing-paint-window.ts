import { useCallback, useEffect } from "react";
import { useAnimatedReaction, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { advancePaintWindow, type PaintWindow } from "./paint-window";

/**
 * Keeps a painted window ahead of the viewport. A new window grows one step per frame. A full one
 * changes only when the viewport nears its edge, so scrolling inside it costs no React work.
 */
export function useAdvancingPaintWindow({
  window,
  onAdvance,
  drawnTop,
  readDrawnTop,
  viewportHeight,
  documentHeight,
}: {
  window: PaintWindow;
  onAdvance: (next: PaintWindow) => void;
  drawnTop: SharedValue<number>;
  readDrawnTop: () => number;
  viewportHeight: number;
  documentHeight: number;
}): void {
  const advance = useCallback(() => {
    if (viewportHeight <= 0) return;
    onAdvance(advancePaintWindow(window, { top: readDrawnTop(), viewportHeight, documentHeight }));
  }, [documentHeight, onAdvance, readDrawnTop, viewportHeight, window]);

  useEffect(() => {
    const frame = requestAnimationFrame(advance);
    return () => cancelAnimationFrame(frame);
  }, [advance]);

  useAnimatedReaction(
    () => {
      const view = { top: drawnTop.value, viewportHeight, documentHeight };
      return window.full && advancePaintWindow(window, view) !== window;
    },
    (isNearEdge, wasNearEdge) => {
      if (isNearEdge && !wasNearEdge) scheduleOnRN(advance);
    },
    [advance, documentHeight, drawnTop, viewportHeight, window],
  );
}
