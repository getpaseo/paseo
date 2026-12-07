import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useWindowDimensions, type View } from "react-native";
import { useWindowLayout } from "./context";
import { resolveTabletopFold, resolveTabletopSplit, type TabletopSplit } from "./model";

/**
 * Where the tabletop fold splits a stationary surface. Attach `ref` and `onLayout` to a view
 * that does not move with the keyboard; the split follows its window frame and the fold.
 */
export function useTabletopSplit(enabled = true): {
  ref: React.RefObject<View | null>;
  onLayout: () => void;
  split: TabletopSplit | null;
} {
  const geometry = useWindowLayout();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const fold = useMemo(
    () => (enabled ? resolveTabletopFold({ geometry, windowWidth, windowHeight }) : null),
    [enabled, geometry, windowWidth, windowHeight],
  );
  const ref = useRef<View>(null);
  const [frame, setFrame] = useState<{ top: number; height: number } | null>(null);
  const onLayout = useCallback(() => {
    ref.current?.measureInWindow((_x, y, _width, height) => {
      setFrame((previous) =>
        previous && previous.top === y && previous.height === height
          ? previous
          : { top: y, height },
      );
    });
  }, []);
  // A fold can open or close without the surface laying out again.
  useEffect(() => {
    if (fold) onLayout();
  }, [fold, onLayout]);
  const split = useMemo(
    () =>
      frame
        ? resolveTabletopSplit({ fold, surfaceTop: frame.top, surfaceHeight: frame.height })
        : null,
    [fold, frame],
  );
  return { ref, onLayout, split };
}
