import { useMemo } from "react";
import type { ViewStyle } from "react-native";
import { SYNCED_LOADER_DOT_COUNT } from "./state";

const GRID_COLUMNS = 2;

export interface SyncedLoaderProps {
  size?: number;
  color: string;
}

export interface SyncedLoaderLayout {
  container: ViewStyle;
  grid: ViewStyle;
  /** One entry per dot, in the order the opacity states list them. */
  dots: ViewStyle[];
}

/** Where the loader's six dots sit and what they look like. The platform files own how they blink. */
export function useSyncedLoaderLayout({ size = 10, color }: SyncedLoaderProps): SyncedLoaderLayout {
  return useMemo(() => {
    // The 2x3 grid fills `size` exactly on its long axis: the dot is whatever is left after
    // the two gaps, not a floored integer. Flooring cost the grid up to a third of a dot per
    // row — at size 10 it drew 8pt of ink in a 10pt box and read as a small mark in a large
    // slot. Fractional dots are fine here; these are sub-pixel radii on a moving glyph.
    const gap = Math.max(1, Math.round(size * 0.12));
    const dotSize = Math.max(2, (size - gap * 2) / 3);

    return {
      container: { width: size, height: size, alignItems: "center", justifyContent: "center" },
      grid: { width: dotSize * 2 + gap, height: dotSize * 3 + gap * 2 },
      dots: Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (_, dot) => ({
        position: "absolute",
        left: (dot % GRID_COLUMNS) * (dotSize + gap),
        top: Math.floor(dot / GRID_COLUMNS) * (dotSize + gap),
        width: dotSize,
        height: dotSize,
        borderRadius: dotSize / 2,
        backgroundColor: color,
      })),
    };
  }, [color, size]);
}
