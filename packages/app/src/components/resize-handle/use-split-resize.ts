import { useCallback } from "react";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { ResizeDrag } from "./handle";
import { computeResizeHandleSizes } from "./split-sizes";
import { useAxisResizeDrag, type ResizeAxis } from "./use-axis-resize-drag";

export interface SplitResizeInput {
  axis: ResizeAxis;
  enabled?: boolean;
  /** Index of the divider between `sizes[index]` and `sizes[index + 1]`. */
  index: number;
  /**
   * Starting split ratios. Pass a plain array when settled in React state, or a SharedValue when
   * the drag's starting position comes from live measured layout.
   */
  sizes: number[] | SharedValue<number[]>;
  /** Container size along `axis`, read synchronously on the UI thread when a drag starts. */
  containerSize: SharedValue<number>;
  /**
   * Optional web-only synchronous container measurement run right before a drag starts (avoids
   * needing a web ResizeObserver on split groups). Never called on native/GPUI.
   */
  measureContainerSize?: () => number;
  /** Minimum fraction for each adjacent pane. Defaults to `MIN_SPLIT_SIZE`. */
  minSize?: number;
  /**
   * Worklet invoked on every move with the clamped `nextSizes` (runs on the UI thread on
   * native/GPUI with zero JS round-trips). Write directly to your animated SharedValue here.
   */
  onPreview: (nextSizes: number[]) => void;
  /** Called once on the JS thread when a drag finishes with the final clamped `nextSizes`. */
  onResize: (nextSizes: number[]) => void;
  /** Optional JS callback invoked when a drag that already previewed is cancelled. */
  onCancel?: () => void;
}

export interface SplitResize {
  axis: ResizeAxis;
  enabled: boolean;
  drag: ResizeDrag;
  /** The handle is held, whether or not the pointer has crossed the activation threshold. */
  pressed: boolean;
}

interface SettledSplitDrag {
  sizes: number[];
  startIndex: number;
  currentLength: number;
}

function readSplitSizes(sizes: number[] | SharedValue<number[]>): number[] {
  "worklet";
  return Array.isArray(sizes) ? sizes : sizes.value;
}

/**
 * Dragging a divider between two adjacent split panes. Clamped ratio math runs on the UI thread
 * in a Reanimated worklet on GPUI/native (zero JS round-trips during move) and commits once on
 * release.
 */
export function useSplitResize({
  axis,
  enabled = true,
  index,
  sizes,
  containerSize,
  measureContainerSize,
  minSize,
  onPreview,
  onResize,
  onCancel,
}: SplitResizeInput): SplitResize {
  const startContainerSize = useSharedValue(0);
  const startSizes = useSharedValue<number[]>([]);
  const startIndex = useSharedValue(-1);
  const pendingSizes = useSharedValue<number[] | null>(null);

  const onBeforeWebStart = measureContainerSize
    ? () => {
        containerSize.value = measureContainerSize();
      }
    : undefined;

  const onDragStart = useCallback(() => {
    "worklet";
    const measured = containerSize.value;
    if (measured <= 0) {
      startContainerSize.value = 0;
      startIndex.value = -1;
      pendingSizes.value = null;
      return false;
    }
    const currentSizes = readSplitSizes(sizes);
    startContainerSize.value = measured;
    startSizes.value = currentSizes.slice();
    startIndex.value = index;
    pendingSizes.value = null;
    return true;
  }, [containerSize, index, pendingSizes, sizes, startContainerSize, startIndex, startSizes]);

  const onDragMove = useCallback(
    (deltaPx: number) => {
      "worklet";
      const measured = startContainerSize.value;
      if (measured <= 0) {
        return;
      }
      // Drop moves if sibling panes were added or removed under an active drag.
      if (startIndex.value !== index || readSplitSizes(sizes).length !== startSizes.value.length) {
        return;
      }
      const nextSizes = computeResizeHandleSizes({
        sizes: startSizes.value,
        index,
        deltaRatio: deltaPx / measured,
        minSize,
      });
      pendingSizes.value = nextSizes;
      onPreview(nextSizes);
    },
    [index, minSize, onPreview, pendingSizes, sizes, startContainerSize, startIndex, startSizes],
  );

  const onDragEnd = useCallback((): SettledSplitDrag | undefined => {
    "worklet";
    const settled = pendingSizes.value;
    pendingSizes.value = null;
    if (settled === null) {
      return undefined;
    }
    return {
      sizes: settled,
      startIndex: startIndex.value,
      currentLength: readSplitSizes(sizes).length,
    };
  }, [pendingSizes, sizes, startIndex]);

  const commit = useStableEvent((settled: SettledSplitDrag, success: boolean) => {
    // When `sizes` is a plain React array, check its live JS length so closing a trailing pane
    // between UI-thread release and `scheduleOnRN` commit still drops stale ratios without doing
    // a JS-thread SharedValue read.
    const currentLength = Array.isArray(sizes) ? sizes.length : settled.currentLength;
    const topologyUnchanged =
      settled.startIndex === index && settled.sizes.length === currentLength;
    if (success && topologyUnchanged) {
      onResize(settled.sizes);
    } else {
      onCancel?.();
    }
  });

  const axisDrag = useAxisResizeDrag({
    axis,
    enabled,
    webPointer: true,
    onDragStart,
    onDragMove,
    onDragEnd,
    onCommit: commit,
    onBeforeWebStart,
  });

  return {
    axis,
    enabled,
    drag: axisDrag.drag,
    pressed: axisDrag.pressed,
  };
}
