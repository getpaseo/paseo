import type { WorkspaceRowMenuItemProps } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useMemo } from "react";
import { withUnistyles } from "react-native-unistyles";
import { MenuItem } from "@/components/ui/menu";
import { useToast } from "@/contexts/toast-api-context";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { parsePluginIcon, PluginIconView } from "../icons";

interface WorkspaceRowMenuItemSlot {
  title: string;
  testID: string;
}

/** What the host knows about the item a kit row renders in. */
export const WorkspaceRowMenuItemSlotContext = createContext<WorkspaceRowMenuItemSlot | null>(null);

const ThemedPluginIconView = withUnistyles(PluginIconView);
const iconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/** A plugin's row in a workspace's menu, drawn like the menu's own. */
export function WorkspaceRowMenuItem({
  icon,
  label,
  disabled,
  onSelect,
}: WorkspaceRowMenuItemProps) {
  const slot = useContext(WorkspaceRowMenuItemSlotContext);
  if (!slot) throw new Error("WorkspaceRowMenuItem renders only in a workspace row menu item");
  const toast = useToast();
  // Parsed at render, not registration, so an invalid icon throws to the item's boundary.
  const parsedIcon = useMemo(() => parsePluginIcon("Workspace row menu item", icon), [icon]);
  const leading = useMemo(
    () => <ThemedPluginIconView icon={parsedIcon} size={14} uniProps={iconMapping} />,
    [parsedIcon],
  );
  // The menu has closed and unmounted this row by the time a promise settles, so a failure is
  // reported through the app's toast rather than on the row.
  const handleSelect = useCallback(async () => {
    try {
      await onSelect();
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  }, [onSelect, toast]);
  return (
    <MenuItem testID={slot.testID} leading={leading} disabled={disabled} onSelect={handleSelect}>
      {label || slot.title}
    </MenuItem>
  );
}
