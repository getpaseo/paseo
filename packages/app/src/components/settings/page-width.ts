import { useIsCompactFormFactor } from "@/constants/layout";
import { useCenterRegionLayout } from "@/shell-layout";
import { usePanelStore } from "@/stores/panel-store";
import { settingsSidebarWidth } from "./sidebar-width";

/** The width a Settings page has: the window, less the navigation beside it. */
export function useSettingsPageWidth(): number {
  const { width } = useCenterRegionLayout();
  const preferred = usePanelStore((s) => s.sidebarWidth);
  return useIsCompactFormFactor() ? width : width - settingsSidebarWidth(preferred, width);
}
