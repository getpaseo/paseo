import { INDICATOR_STEP_MS, getIndicatorSteps } from "@/components/indicator-motion/steps";
import type { RenderQualifier } from "@/components/row-qualifier";
import type { StyleProp, TextStyle, ViewStyle } from "react-native";

/** Where a piece of text sits on the label row, as the row's layout reported it. */
export interface LabelSpan {
  x: number;
  width: number;
}

export interface LabelRowSize {
  width: number;
  height: number;
}

/** The row's measured geometry. A measurement that has not arrived yet is zero. */
export interface LabelMeasurements {
  rowSize: LabelRowSize;
  labelSpan: LabelSpan;
  secondarySpan: LabelSpan;
}

export interface LabelShimmerProps {
  label: string;
  secondaryLabel?: string;
  /** The row's own text styles: the highlight is set in the same type, at the same place. */
  labelStyle: StyleProp<TextStyle>;
  secondaryLabelStyle: StyleProp<TextStyle>;
  /** What the row shows between the labels, drawn again in the highlight's paint. */
  renderQualifier?: RenderQualifier;
  qualifierStyle: StyleProp<ViewStyle>;
  qualifierTextStyle: StyleProp<TextStyle>;
  measurements: LabelMeasurements;
}

/** One pass of the highlight: a band `peakWidth` wide whose left edge travels `fromX` to `toX`. */
export interface ShimmerSweep {
  peakWidth: number;
  fromX: number;
  toX: number;
}

/** One pass of the highlight, in time: `steps` positions over `durationMs`. */
export interface ShimmerCycle {
  durationMs: number;
  steps: number;
}

/**
 * Longer labels take longer to cross, within limits, so the highlight's speed reads the same.
 *
 * The highlight moves on the indicators' step grid, so a pass is a whole number of steps: the one
 * closest to the smooth pass, which changes its length by at most half a step.
 */
export function getShimmerCycle(label: string, secondaryLabel: string | undefined): ShimmerCycle {
  const characters = label.trim().length + (secondaryLabel?.trim().length ?? 0);
  const shortLabelAdjustment = characters <= 12 ? 0.25 : 0;
  const seconds = Math.max(1, Math.min(2.3, 1.25 + characters * 0.008 - shortLabelAdjustment));
  const steps = getIndicatorSteps(seconds * 1000);
  return { durationMs: steps * INDICATOR_STEP_MS, steps };
}

/** Sweeps the text itself: in from just left of the label, out at the end of the last text. */
export function getTextSweep(input: {
  labelSpan: LabelSpan;
  secondarySpan: LabelSpan | null;
}): ShimmerSweep {
  const startX = input.labelSpan.x;
  const endX = input.secondarySpan
    ? input.secondarySpan.x + input.secondarySpan.width
    : input.labelSpan.x + input.labelSpan.width;
  const peakWidth = Math.max(42, Math.min(120, Math.max(1, endX - startX) * 0.22));
  return { peakWidth, fromX: startX - peakWidth, toX: endX };
}

/** Sweeps the whole row: in from just left of it, out just right of it. */
export function getRowSweep(rowWidth: number): ShimmerSweep {
  const peakWidth = Math.max(32, Math.min(120, rowWidth * 0.28));
  return { peakWidth, fromX: -peakWidth, toX: rowWidth + peakWidth };
}
