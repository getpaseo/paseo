import type { ReactNode } from "react";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

export { useWindowLayout } from "./context";
export {
  CenterVerticalBarSlot,
  useVerticalBarOverflowItems,
  useVerticalBarUse,
  VerticalBarSlot,
  VerticalBarSlotHost,
} from "./vertical-bar-slot";
export type {
  VerticalBarGroup,
  VerticalBarSlotProps,
  VerticalBarTrigger,
} from "./vertical-bar-slot";
export {
  fitVerticalBarGroups,
  measureStackedBarHeight,
  measureVerticalBarGroupHeight,
  resolveAvailableBarHeight,
  resolveBarUse,
  resolveVerticalBarColumnFrame,
  resolveVerticalBarUse,
} from "./vertical-bar-model";
export type {
  VerticalBarColumnFrame,
  VerticalBarGroupChrome,
  VerticalBarGroupLayout,
  VerticalBarOverflowPolicy,
  VerticalBarRegion,
  VerticalBarTriggerLayout,
  VerticalBarUse,
} from "./vertical-bar-model";
export { WindowLayoutSurface, WindowLayoutDivisionGap } from "./surface";
export { useTopBand } from "./context";
export { WindowSafeArea, useWindowSafeAreaInsets } from "./window-safe-area";
export { hasUsableVerticalBar, resolveDesktopDivisionLayout } from "./model";
export type { DesktopDivisionLayout, TopBand, WindowLayout, WindowLayoutRect } from "./model";

export function WindowLayoutProvider({ children }: { children: ReactNode }) {
  return <ViewportProvider>{children}</ViewportProvider>;
}
