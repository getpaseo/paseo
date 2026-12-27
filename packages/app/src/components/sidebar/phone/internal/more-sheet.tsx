import { router } from "expo-router";
import Archive from "lucide-react-native/icons/archive";
import Blocks from "lucide-react-native/icons/blocks";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { View, type Insets, type StyleProp, type ViewStyle } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { SidebarHelpMenuItems } from "@/components/sidebar/sidebar-help-menu";
import { DensityIcon } from "@/components/ui/density-icon";
import {
  useIconButtonChromeHitSlop,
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
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  shownSidebarItems,
  type PluginSidebarNavItem,
  type SidebarPlace,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useOpenSidebarUsage, useUsageInSidebar } from "@/usage";
import { buildPluginsRoute, buildSchedulesRoute } from "@/utils/host-routes";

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
const pluginsLeading = <DensityIcon icon={Blocks} size="sm" color="foregroundMuted" />;
const usageLeading = (
  <DensityIcon icon={builtinSidebarNavIcon("usage")} size="sm" color="foregroundMuted" />
);
const addProjectLeading = <DensityIcon icon={FolderPlus} size="sm" color="foregroundMuted" />;
const helpLeading = <DensityIcon icon={CircleHelp} size="sm" color="foregroundMuted" />;

const HELP_PAGE_ID = "help";

/**
 * The More button and the sheet it opens: plain Usage row at the top when Usage is not shown in
 * the sidebar, followed by Archived, Schedules and Plugins, the footer plugin items its place shows, then
 * Add project and Help.
 */
export function PhoneMoreSheet({
  place,
  actions,
  triggerStyle,
  triggerHitSlop,
  glyphSize,
}: {
  place: SidebarPlace<PluginSidebarNavItem<"footer">>;
  actions: PhoneMoreActions;
  triggerStyle: (state: IconButtonChromeState) => StyleProp<ViewStyle>;
  triggerHitSlop?: Insets;
  glyphSize: number;
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const defaultHitSlop = useIconButtonChromeHitSlop("floating");
  const resolvedHitSlop = triggerHitSlop ?? defaultHitSlop;
  const openUsage = useOpenSidebarUsage();
  const { inSidebar: usageInSidebar } = useUsageInSidebar();
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const { closeSidebar, onAddProject } = actions;
  const helpLabel = t("sidebar.help.trigger");

  const openArchived = useCallback(() => {
    setCommandCenterOpen(true, { tab: "archived" });
  }, [setCommandCenterOpen]);
  const openSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);
  const openPlugins = useCallback(() => {
    closeSidebar();
    router.push(buildPluginsRoute());
  }, [closeSidebar]);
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
        hitSlop={resolvedHitSlop}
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
        {usageInSidebar ? null : (
          <>
            <DropdownMenuItem
              testID="sidebar-usage-icon"
              leading={usageLeading}
              onSelect={openUsage}
            >
              {t(builtinSidebarNavLabelKey("usage"))}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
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
        <DropdownMenuItem testID="sidebar-plugins" leading={pluginsLeading} onSelect={openPlugins}>
          {t("sidebar.plugins.title")}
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
        <DropdownMenuSubTrigger id={HELP_PAGE_ID} testID="sidebar-help" leading={helpLeading}>
          {helpLabel}
        </DropdownMenuSubTrigger>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
