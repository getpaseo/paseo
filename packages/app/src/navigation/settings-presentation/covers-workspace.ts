import { useIsCompactFormFactor } from "@/constants/layout";
import { useIsSettingsRoute } from "@/navigation/route-location";

/**
 * Wide layouts show Settings over the workspace, which stays mounted beneath it
 * with its composers. Compact layouts push Settings like any other screen.
 */
export function useSettingsCoversWorkspace(): boolean {
  const isSettingsRoute = useIsSettingsRoute();
  const isCompact = useIsCompactFormFactor();
  return !isCompact && isSettingsRoute;
}
