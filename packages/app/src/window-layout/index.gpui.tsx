import { useMemo, type ReactNode } from "react";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";
import { WindowInsetsContext } from "./context";

export { useWindowLayout } from "./context";
export { WindowLayoutActions, WindowLayoutActionsHost } from "./actions";
export { WindowLayoutSurface, WindowLayoutDivisionGap } from "./surface";
export { useTopBand } from "./context";
export { WindowSafeArea, useWindowSafeAreaInsets } from "./window-safe-area";
export {
  resolveDesktopDivisionLayout,
  resolveWorkspaceActionPlacement,
  resolveWorkspaceBarActions,
} from "./model";
export { useTabletopSplit } from "./tabletop";
export type {
  DesktopDivisionLayout,
  TabletopSplit,
  TopBand,
  WindowLayout,
  WindowLayoutRect,
} from "./model";

export function WindowLayoutProvider({ children }: { children: ReactNode }) {
  const systemInsets = useSafeAreaInsets();
  const insets = useMemo(
    () => (systemInsets.top === 0 ? systemInsets : { ...systemInsets, top: 0 }),
    [systemInsets],
  );
  return (
    <WindowInsetsContext.Provider value={insets}>
      <SafeAreaInsetsContext.Provider value={insets}>{children}</SafeAreaInsetsContext.Provider>
    </WindowInsetsContext.Provider>
  );
}
