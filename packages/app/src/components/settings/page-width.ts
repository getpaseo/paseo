import { SETTINGS_DESKTOP_SIDEBAR_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";

/** The width a Settings page has: the window, less the navigation beside it. */
export function useSettingsPageWidth(): number {
  const { width } = useViewportSnapshot();
  return useIsCompactFormFactor() ? width : width - SETTINGS_DESKTOP_SIDEBAR_WIDTH;
}
