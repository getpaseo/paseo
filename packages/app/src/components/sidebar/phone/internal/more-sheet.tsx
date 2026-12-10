import { router } from "expo-router";
import Archive from "lucide-react-native/icons/archive";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Server from "lucide-react-native/icons/server";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { View, type Insets, type StyleProp, type ViewStyle } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { SidebarHelpMenuItems } from "@/components/sidebar/sidebar-help-menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  iconButtonChromeHitSlop,
  type IconButtonChromeState,
} from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import { COMMAND_CENTER_ARCHIVED_SUBLIST_ID } from "@/command-center/sublist";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  shownSidebarItems,
  type PluginSidebarNavItem,
  type SidebarPlace,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { UsageMoreMenuItem, useOpenSidebarUsage, useUsageInSidebar } from "@/usage";
import { buildSchedulesRoute } from "@/utils/host-routes";

/** What the More sheet's rows do. The sidebar owns these. */
export interface PhoneMoreActions {
  closeSidebar: () => void;
  onAddProject: () => void;
  /** The capsule's Settings button runs this; the sheet has no Settings row. */
  onSettings: () => void;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}

const ThemedEllipsis = withUnistyles(Ellipsis);
const archivedLeading = <DensityIcon icon={Archive} size="sm" color="foregroundMuted" />;
const schedulesLeading = (
  <DensityIcon icon={builtinSidebarNavIcon("schedules")} size="sm" color="foregroundMuted" />
);
const usageLeading = (
  <DensityIcon icon={builtinSidebarNavIcon("usage")} size="sm" color="foregroundMuted" />
);
const addProjectLeading = <DensityIcon icon={FolderPlus} size="sm" color="foregroundMuted" />;
const hostsLeading = <DensityIcon icon={Server} size="sm" color="foregroundMuted" />;
const helpLeading = <DensityIcon icon={CircleHelp} size="sm" color="foregroundMuted" />;

const HELP_PAGE_ID = "help";

/**
 * The More button and the sheet it opens: live Usage summary (or plain Usage row when summary is
 * off) at the top, followed by Archived and Schedules, the footer plugin items its place shows,
 * then what the desktop footer's icon line holds. Hosts closes the sheet and opens the footer's
 * host picker, with each host's connection and latency.
 */
export function PhoneMoreSheet({
  place,
  actions,
  triggerStyle,
  triggerHitSlop = iconButtonChromeHitSlop("floating"),
  glyphSize,
}: {
  place: SidebarPlace<PluginSidebarNavItem>;
  actions: PhoneMoreActions;
  triggerStyle: (state: IconButtonChromeState) => StyleProp<ViewStyle>;
  triggerHitSlop?: Insets;
  glyphSize: number;
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [hostsOpen, setHostsOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const openUsage = useOpenSidebarUsage();
  const { inSidebar: usageInList } = useUsageInSidebar();
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const { closeSidebar, onAddProject, onAddHost, onManageHosts, onOpenHostSettings } = actions;
  const helpLabel = t("sidebar.help.trigger");
  const hostsLabel = t("sidebar.actions.hosts");

  const openArchived = useCallback(() => {
    setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_ARCHIVED_SUBLIST_ID });
  }, [setCommandCenterOpen]);
  const openSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);
  const openHosts = useCallback(() => setHostsOpen(true), []);
  const beforePluginNavigate = useCallback(() => {
    setOpen(false);
    closeSidebar();
  }, [closeSidebar]);

  const pages = useMemo(
    (): MenuPageDefinition[] => [
      { id: HELP_PAGE_ID, title: helpLabel, content: <SidebarHelpMenuItems /> },
    ],
    [helpLabel],
  );

  const pluginItems = shownSidebarItems(place);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen} compactMode="sheet">
      <DropdownMenuTrigger
        ref={triggerRef}
        style={triggerStyle}
        hitSlop={triggerHitSlop}
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.actions.more")}
        testID="sidebar-more"
      >
        <ThemedEllipsis size={glyphSize} uniProps={foregroundIconColorMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        sheetTitle={t("sidebar.actions.more")}
        pages={pages}
        scrollable
        testID="sidebar-more-sheet"
      >
        {usageInList ? (
          <UsageMoreMenuItem onSelect={openUsage} />
        ) : (
          <DropdownMenuItem testID="sidebar-usage-icon" leading={usageLeading} onSelect={openUsage}>
            {t(builtinSidebarNavLabelKey("usage"))}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          testID="sidebar-more-archived"
          leading={archivedLeading}
          onSelect={openArchived}
        >
          {t("sidebar.archived.title")}
        </DropdownMenuItem>
        <DropdownMenuItem
          testID="sidebar-schedules"
          leading={schedulesLeading}
          onSelect={openSchedules}
        >
          {t(builtinSidebarNavLabelKey("schedules"))}
        </DropdownMenuItem>
        {pluginItems.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            {pluginItems.map((item) => (
              <PluginSidebarItem
                key={item.key}
                group={item.group}
                section="footer"
                presentation="menu"
                fallbackAnchorRef={triggerRef}
                onBeforeNavigate={beforePluginNavigate}
              />
            ))}
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          testID="sidebar-add-project"
          leading={addProjectLeading}
          onSelect={onAddProject}
        >
          {t("sidebar.actions.addProject")}
        </DropdownMenuItem>
        <DropdownMenuItem
          testID="sidebar-hosts-trigger"
          leading={hostsLeading}
          onSelect={openHosts}
        >
          {hostsLabel}
        </DropdownMenuItem>
        <DropdownMenuSubTrigger id={HELP_PAGE_ID} testID="sidebar-help" leading={helpLeading}>
          {helpLabel}
        </DropdownMenuSubTrigger>
      </DropdownMenuContent>
      {/* Outside the sheet, so it opens as the sheet closes. */}
      <SidebarHostPicker
        label={hostsLabel}
        open={hostsOpen}
        onOpenChange={setHostsOpen}
        anchorRef={triggerRef}
        onAddHost={onAddHost}
        onManageHosts={onManageHosts}
        onOpenHostSettings={onOpenHostSettings}
      />
    </DropdownMenu>
  );
}
