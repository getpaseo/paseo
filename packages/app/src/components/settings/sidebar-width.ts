import { SETTINGS_DESKTOP_DETAIL_MIN_WIDTH } from "@/constants/layout";
import { MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store/state";
export function settingsSidebarWidth(preferred: number, available: number) {
  "worklet";
  return Math.min(
    MAX_SIDEBAR_WIDTH,
    Math.max(MIN_SIDEBAR_WIDTH, preferred),
    Math.max(0, available - SETTINGS_DESKTOP_DETAIL_MIN_WIDTH),
  );
}
