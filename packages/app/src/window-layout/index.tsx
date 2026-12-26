import type { ReactNode } from "react";
import { ViewportProvider } from "@/shell-layout/viewport-provider";

export { useWindowLayout } from "./context";
export { WindowLayoutActions, WindowLayoutActionsHost } from "./actions";
export { WindowLayoutSurface, WindowLayoutDivisionGap } from "./surface";
export { useTopBand } from "./context";
export { WindowSafeArea, useWindowSafeAreaInsets } from "./window-safe-area";
export {
  hasUsableVerticalBar,
  resolveDesktopDivisionLayout,
  resolveSafeAreaTop,
  resolveWorkspaceActionPlacement,
  resolveWorkspaceBarActions,
} from "./model";
export type { DesktopDivisionLayout, TopBand, WindowLayout, WindowLayoutRect } from "./model";

export function WindowLayoutProvider({ children }: { children: ReactNode }) {
  return <ViewportProvider>{children}</ViewportProvider>;
}
