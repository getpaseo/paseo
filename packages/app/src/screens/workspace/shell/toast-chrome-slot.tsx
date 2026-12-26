import { memo, useMemo } from "react";
import { useRegisterAppShellToastChrome } from "@/components/toast-host";
import { BAR_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import {
  useCenterChromeLayout,
  useLeadingRegionLayout,
  useTrailingRegionLayout,
} from "@/shell-layout/provider";

/** Keeps app-wide toasts clear of the focused workspace's header and docked sidebars. */
export const WorkspaceToastChromeSlot = memo(function WorkspaceToastChromeSlot({
  active,
  focusMode,
}: {
  active: boolean;
  focusMode: boolean;
}) {
  const isMobile = useIsCompactFormFactor();
  const centerChrome = useCenterChromeLayout();
  const leading = useLeadingRegionLayout();
  const trailing = useTrailingRegionLayout();
  const desktopWithTabs = active && !isMobile && centerChrome.showsTabRail;
  const chrome = useMemo(
    () => ({
      topExtra: desktopWithTabs && !focusMode ? BAR_HEIGHT.pointer + 2 : 0,
      left: desktopWithTabs && leading.visible && leading.placement === "dock" ? leading.width : 0,
      right:
        desktopWithTabs && trailing.visible && trailing.placement === "dock" ? trailing.width : 0,
    }),
    [
      desktopWithTabs,
      focusMode,
      leading.placement,
      leading.visible,
      leading.width,
      trailing.placement,
      trailing.visible,
      trailing.width,
    ],
  );
  useRegisterAppShellToastChrome(desktopWithTabs, chrome);
  return null;
});
