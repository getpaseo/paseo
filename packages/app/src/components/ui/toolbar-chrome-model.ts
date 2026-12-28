import { BAR_HEIGHT } from "@/constants/layout";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "./floating-control";

export type ToolbarStyle = "pill" | "bare-icon";

const WIDE_TOUCH_PILL_OVERHANG = (FLOATING_CONTROL_SIZE - BAR_HEIGHT.touch) / 2;

/** Single style gate: strictly driven by primary pointer so desktop stays on bare icons at any width. */
export function resolveToolbarStyle(touchPrimaryPointer: boolean): ToolbarStyle {
  return touchPrimaryPointer ? "pill" : "bare-icon";
}

/** Wide top-row clearance: 36pt on pointer, or 12pt below 48pt pills centered on 44pt touch rows. */
export function resolveWideTopRowClearance(topInset: number, style: ToolbarStyle): number {
  if (style === "bare-icon") {
    return topInset + BAR_HEIGHT.pointer;
  }
  return topInset + BAR_HEIGHT.touch / 2 + FLOATING_CONTROL_SIZE / 2 + FLOATING_GAP;
}

/**
 * Splits `resolveWideTopRowClearance(topInset, "pill")` around a 44pt row so 48pt pills center at
 * `topInset + 22`, never clip at `y < 0` when `topInset < 2`, and leave 12pt below the pills.
 */
export function resolveWideTouchTopRowPadding(topInset: number): {
  paddingTop: number;
  paddingBottom: number;
} {
  const topGuard = Math.max(0, WIDE_TOUCH_PILL_OVERHANG - topInset);
  return {
    paddingTop: topInset + topGuard,
    paddingBottom: WIDE_TOUCH_PILL_OVERHANG + FLOATING_GAP - topGuard,
  };
}
