import type { ReactNode } from "react";
import type { View } from "react-native";
import type { AnimatedRef, DerivedValue } from "react-native-reanimated";
import { SPACING } from "@/styles/theme";

const OFFSET_FROM_ANCHOR = SPACING[3];

/** Width of a menu aligned to a point instead of spanning its anchor. */
const ALIGNED_WIDTH = 440;

/** From the menu's left edge to the start of a row's content: the border and the row's padding. */
const ROW_CONTENT_INSET = 1 + SPACING[3];

/** The anchor's resting rect, relative to the portal host the popover renders in. */
export interface AnchorAtRest {
  x: number;
  y: number;
  width: number;
  height: number;
  hostHeight: number;
  /** From the anchor's left edge to where the rows' content lines up. Undefined spans the anchor. */
  alignAt: number | undefined;
}

export interface PopoverFrameProps {
  anchorRef: AnimatedRef<View>;
  /** Taken asynchronously; the frame follows the anchor's live size between measurements. */
  anchorAtRest: AnchorAtRest;
  /** Reads the window x the rows' content lines up with, each time the anchor is measured. */
  measureAlignX: (() => number | null) | undefined;
  reservedLift: DerivedValue<number>;
  children: ReactNode;
}

/** Where `alignX`, a window x, falls from the left edge of an anchor at window x `anchorX`. */
export function alignWithin(
  anchorX: number,
  alignX: number | null | undefined,
): number | undefined {
  if (alignX === null || alignX === undefined) return undefined;
  return alignX - anchorX;
}

/**
 * Places the popover along the anchor. Aligned to a point, it keeps a fixed width, starts its rows'
 * content at that point, and slides back to stay inside the anchor.
 */
export function placeAlongAnchor(input: {
  anchorX: number;
  anchorWidth: number;
  alignAt: number | undefined;
}): { left: number; width: number } {
  "worklet";
  if (input.alignAt === undefined) return { left: input.anchorX, width: input.anchorWidth };
  const width = Math.min(ALIGNED_WIDTH, input.anchorWidth);
  const wanted = input.anchorX + input.alignAt - ROW_CONTENT_INSET;
  const left = Math.min(Math.max(wanted, input.anchorX), input.anchorX + input.anchorWidth - width);
  return { left, width };
}

/** Places the popover above an anchor whose top edge is `anchorTop` within the host. */
export function placeAboveAnchor(input: {
  anchorTop: number;
  hostHeight: number;
  reservedLift: number;
  topInset: number;
}): { bottom: number; maxHeight: number } {
  "worklet";
  return {
    bottom: input.hostHeight - input.anchorTop + OFFSET_FROM_ANCHOR,
    maxHeight: Math.max(
      0,
      input.anchorTop - input.reservedLift - input.topInset - OFFSET_FROM_ANCHOR * 2,
    ),
  };
}
