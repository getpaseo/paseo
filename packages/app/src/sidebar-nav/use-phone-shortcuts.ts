import { useCallback, useMemo } from "react";
import { useAppSettings } from "@/hooks/use-settings";
import { useSidebarArrangement } from "./use-sidebar-arrangement";
import { editPhoneShortcuts, resolvePhoneShortcuts, type ShortcutCommand } from "./phone-shortcuts";

export function usePhoneShortcuts() {
  const { arrangement } = useSidebarArrangement("compact");
  const { settings, updateSettings, isLoading } = useAppSettings();
  const { iosSidebarShortcuts, sidebarFooterItems, iosSidebarHostStatus } = settings;
  const shortcuts = useMemo(
    () => resolvePhoneShortcuts(arrangement, { iosSidebarShortcuts, sidebarFooterItems }),
    [arrangement, iosSidebarShortcuts, sidebarFooterItems],
  );
  const edit = useCallback(
    (key: string, command: ShortcutCommand) => {
      void updateSettings((current) => editPhoneShortcuts(arrangement, current, key, command));
    },
    [arrangement, updateSettings],
  );
  const setHostStatus = useCallback(
    (show: boolean) => {
      void updateSettings({ iosSidebarHostStatus: show });
    },
    [updateSettings],
  );
  return {
    arrangement,
    shortcuts,
    edit,
    isLoading,
    showHostStatus: iosSidebarHostStatus,
    setHostStatus,
  };
}
