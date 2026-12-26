import type { ReactNode } from "react";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

export { useWindowLayout } from "./context";
export {
  filterPresentVerticalBarGroups,
  VerticalBarSlot,
  VerticalBarSlotHost,
  useVerticalBarInwardDirection,
  useVerticalBarOverflow,
  useVerticalBarUse,
  type VerticalBarSlotProps,
} from "./vertical-bar-slot";
export {
  fitVerticalBarGroups,
  measureStackedBarHeight,
  measureVerticalBarGroupHeight,
  resolveAvailableBarHeight,
  resolveBarUse,
  resolveVerticalBarColumn,
  type AvailableBarHeightInput,
  type VerticalBarColumn,
  type VerticalBarFitResult,
  type VerticalBarGroupChrome,
  type VerticalBarGroupSpec,
  type VerticalBarOverflowTrigger,
  type VerticalBarRegion,
  type VerticalBarTriggerItem,
  type VerticalBarTriggerOverflow,
  type VerticalBarUse,
  type VerticalBarUseInput,
} from "./vertical-bar-model";
export { WindowLayoutSurface, WindowLayoutDivisionGap } from "./surface";
export { useTopBand } from "./context";
export { WindowSafeArea, useWindowSafeAreaInsets } from "./window-safe-area";
export { resolveDesktopDivisionLayout } from "./model";
export type { DesktopDivisionLayout, TopBand, WindowLayout, WindowLayoutRect } from "./model";

export function WindowLayoutProvider({ children }: { children: ReactNode }) {
  return <ViewportProvider>{children}</ViewportProvider>;
}
