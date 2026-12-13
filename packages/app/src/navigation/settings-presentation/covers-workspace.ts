import { usePathname } from "expo-router";
import { useIsCompactFormFactor } from "@/constants/layout";

/**
 * Wide layouts show Settings over the workspace, which stays mounted beneath it
 * with its composers. Compact layouts push Settings like any other screen.
 */
export function useSettingsCoversWorkspace(): boolean {
  const pathname = usePathname();
  const isCompact = useIsCompactFormFactor();
  return !isCompact && (pathname === "/settings" || pathname.startsWith("/settings/"));
}
