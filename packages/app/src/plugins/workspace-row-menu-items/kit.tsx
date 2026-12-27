import type { WorkspaceRowMenuItemProps } from "@getpaseo/plugin/client/ui";
import type { PluginIcon } from "@getpaseo/plugin/client";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo } from "react";
import { Text } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  SidebarWorkspaceRowButton,
  type SidebarWorkspaceRowButtonIconProps,
} from "@/components/sidebar/sidebar-workspace-row-button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { MenuItem } from "@/components/ui/menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import { useToast } from "@/contexts/toast-api-context";
import type { Theme } from "@/styles/theme";
import { toErrorMessage } from "@/utils/error-messages";
import { parsePluginIcon, PluginIconView } from "../icons";
import type { PluginWorkspaceRowMenuItemContribution } from "../types";
import { runRowButtonAction, useRowButtonPending } from "./pending";

export interface WorkspaceRowMenuItemSlot {
  /** `button` draws the item beside the row's Archive button instead of as a menu row. */
  presentation: "menu" | "button";
  title: string;
  testID: string;
  /** A button calls this as it draws. Throws when the item has already drawn one. */
  claimButton: () => () => void;
  /** With `workspaceId`, what a button's pending press is kept under. */
  item: PluginWorkspaceRowMenuItemContribution;
  workspaceId: string;
}

/** What the host knows about the item a kit row renders in. */
export const WorkspaceRowMenuItemSlotContext = createContext<WorkspaceRowMenuItemSlot | null>(null);

const ThemedPluginIconView = withUnistyles(PluginIconView);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const iconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface ItemViewProps extends Pick<WorkspaceRowMenuItemProps, "disabled"> {
  icon: PluginIcon;
  label: string;
  slot: WorkspaceRowMenuItemSlot;
  /** Settles once `onSelect` has; a failure has been reported by then. */
  onSelect: () => Promise<void>;
}

/** A plugin's item on a workspace row, drawn like the menu's own rows or like the Archive button. */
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
  // The menu has closed and unmounted this row by the time a promise settles, and a button goes with
  // the hover, so a failure is reported through the app's toast rather than on the row.
  const handleSelect = useCallback(async () => {
    try {
      await onSelect();
    } catch (error) {
      toast.error(toErrorMessage(error));
    }
  }, [onSelect, toast]);
  const ItemView = slot.presentation === "button" ? RowButton : MenuRow;
  return (
    <ItemView
      icon={parsedIcon}
      label={label || slot.title}
      disabled={disabled}
      slot={slot}
      onSelect={handleSelect}
    />
  );
}

function MenuRow({ icon, label, disabled, slot, onSelect }: ItemViewProps) {
  const leading = useMemo(
    () => <ThemedPluginIconView icon={icon} size={14} uniProps={iconMapping} />,
    [icon],
  );
  return (
    <MenuItem testID={slot.testID} leading={leading} disabled={disabled} onSelect={onSelect}>
      {label}
    </MenuItem>
  );
}

interface KeyEvent {
  key?: string;
  repeat?: boolean;
  preventDefault?: () => void;
}

/**
 * On web the row around this button is a `<button>`, which the browser also clicks for an Enter or
 * Space pressed inside it, opening the workspace. Taking the key's default action stops that.
 * React Native Web still presses on Enter; it leaves Space to elements with a button role.
 */
function useRowButtonKeyProps(onPress: () => Promise<void>) {
  return useMemo(() => {
    if (!isWeb) return {};
    return {
      onKeyDown: (event: KeyEvent) => {
        const isSpace = event.key === " ";
        if (!isSpace && event.key !== "Enter") return;
        event.preventDefault?.();
        if (isSpace && !event.repeat) void onPress();
      },
    };
  }, [onPress]);
}

function RowButton({ icon, label, disabled = false, slot, onSelect }: ItemViewProps) {
  const { claimButton, item, workspaceId } = slot;
  useLayoutEffect(() => claimButton(), [claimButton]);
  const pending = useRowButtonPending(item, workspaceId);
  const handlePress = useCallback(async () => {
    if (!disabled) await runRowButtonAction(item, workspaceId, onSelect);
  }, [disabled, onSelect, item, workspaceId]);
  const keyProps = useRowButtonKeyProps(handlePress);
  const renderIcon = useCallback(
    (uniProps: SidebarWorkspaceRowButtonIconProps) =>
      pending ? (
        <ThemedLoadingSpinner size={14} uniProps={iconMapping} />
      ) : (
        <ThemedPluginIconView icon={icon} uniProps={uniProps} />
      ),
    [icon, pending],
  );
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <SidebarWorkspaceRowButton
          {...keyProps}
          icon={renderIcon}
          dimmed={disabled}
          aria-busy={pending}
          accessibilityLabel={label}
          onPress={handlePress}
          testID={slot.testID}
        />
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8}>
        <Text style={styles.tooltip}>{label}</Text>
      </TooltipContent>
    </Tooltip>
  );
}

const styles = StyleSheet.create((theme) => ({
  tooltip: { fontSize: theme.fontSize.sm, color: theme.colors.popoverForeground },
}));
