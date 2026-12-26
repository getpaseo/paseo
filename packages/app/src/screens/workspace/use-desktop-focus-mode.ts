import { useIsCompactFormFactor } from "@/constants/layout";
import { usePanelStore } from "@/stores/panel-store";

/** Focus mode as the workspace's chrome applies it: a compact layout ignores it. */
export function useDesktopFocusMode(): boolean {
  const isCompact = useIsCompactFormFactor();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  return isFocusModeEnabled && !isCompact;
}
