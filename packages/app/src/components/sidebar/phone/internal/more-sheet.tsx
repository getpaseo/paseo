import { router } from "expo-router";
import Archive from "lucide-react-native/icons/archive";
import CalendarClock from "lucide-react-native/icons/calendar-clock";
import CircleGauge from "lucide-react-native/icons/circle-gauge";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import Ellipsis from "lucide-react-native/icons/ellipsis";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import { useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarHostsMenuPage } from "@/components/sidebar/sidebar-footer-overflow-menu";
import { SidebarHelpMenuItems } from "@/components/sidebar/sidebar-help-menu";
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
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import type { PhonePlacement } from "@/sidebar-nav/phone-placement";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { useOpenSidebarUsage } from "@/usage";
import { buildSchedulesRoute } from "@/utils/host-routes";

/** What the More sheet's rows do. The sidebar owns these. */
export interface PhoneMoreActions {
  closeSidebar: () => void;
  onAddProject: () => void;
  onSettings: () => void;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedEllipsis = withUnistyles(Ellipsis);
const ThemedArchive = withUnistyles(Archive);
const ThemedCalendarClock = withUnistyles(CalendarClock);
const ThemedCircleGauge = withUnistyles(CircleGauge);
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedServer = withUnistyles(Server);
const ThemedCircleHelp = withUnistyles(CircleHelp);
const ThemedSettings = withUnistyles(Settings);
const archivedLeading = <ThemedArchive size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const schedulesLeading = <ThemedCalendarClock size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const usageLeading = <ThemedCircleGauge size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const addProjectLeading = <ThemedFolderPlus size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const hostsLeading = <ThemedServer size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const helpLeading = <ThemedCircleHelp size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const settingsLeading = <ThemedSettings size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;

const HOSTS_PAGE_ID = "hosts";
const HELP_PAGE_ID = "help";

/**
 * The More button and the sheet it opens: Archived and Schedules, the plugin footer items, then
 * what the desktop footer's icon line holds.
 */
export function PhoneMoreSheet({
  placement,
  actions,
  triggerStyle,
}: {
  placement: PhonePlacement;
  actions: PhoneMoreActions;
  triggerStyle: (state: { pressed: boolean }) => StyleProp<ViewStyle>;
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const openUsage = useOpenSidebarUsage();
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const { closeSidebar, onAddProject, onSettings, onAddHost, onManageHosts, onOpenHostSettings } =
    actions;
  const helpLabel = t("sidebar.help.trigger");
  const hostsLabel = t("sidebar.actions.hosts");

  const openArchived = useCallback(() => {
    setCommandCenterOpen(true, { sublistId: COMMAND_CENTER_ARCHIVED_SUBLIST_ID });
  }, [setCommandCenterOpen]);
  const openSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);
  const beforePluginNavigate = useCallback(() => {
    setOpen(false);
    closeSidebar();
  }, [closeSidebar]);

  const pages = useMemo(
    (): MenuPageDefinition[] => [
      {
        id: HOSTS_PAGE_ID,
        title: hostsLabel,
        content: (
          <SidebarHostsMenuPage
            onAddHost={onAddHost}
            onManageHosts={onManageHosts}
            onOpenHostSettings={onOpenHostSettings}
          />
        ),
      },
      { id: HELP_PAGE_ID, title: helpLabel, content: <SidebarHelpMenuItems /> },
    ],
    [helpLabel, hostsLabel, onAddHost, onManageHosts, onOpenHostSettings],
  );

  const pluginItems = placement.more.flatMap((entry) =>
    entry.kind === "plugin" ? [entry.item] : [],
  );

  return (
    <DropdownMenu open={open} onOpenChange={setOpen} compactMode="sheet">
      <DropdownMenuTrigger
        ref={triggerRef}
        style={triggerStyle}
        accessibilityRole="button"
        accessibilityLabel={t("sidebar.actions.more")}
        testID="sidebar-more"
      >
        <ThemedEllipsis size={ICON_SIZE.lg} uniProps={mutedIconMapping} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        sheetTitle={t("sidebar.actions.more")}
        pages={pages}
        scrollable
        testID="sidebar-more-sheet"
      >
        {placement.more.map((entry) => {
          switch (entry.kind) {
            case "archived":
              return (
                <DropdownMenuItem
                  key="archived"
                  testID="sidebar-more-archived"
                  leading={archivedLeading}
                  onSelect={openArchived}
                >
                  {t("sidebar.archived.title")}
                </DropdownMenuItem>
              );
            case "schedules":
              return (
                <DropdownMenuItem
                  key="schedules"
                  testID="sidebar-schedules"
                  leading={schedulesLeading}
                  onSelect={openSchedules}
                >
                  {t(builtinSidebarNavLabelKey("schedules"))}
                </DropdownMenuItem>
              );
            case "plugin":
              return null;
          }
          return null;
        })}
        {pluginItems.length > 0 ? (
          <>
            <DropdownMenuSeparator />
            <View style={styles.pluginRows}>
              {pluginItems.map((item) => (
                <PluginSidebarItem
                  key={item.key}
                  group={item.group}
                  section="footer"
                  fallbackAnchorRef={triggerRef}
                  onBeforeNavigate={beforePluginNavigate}
                />
              ))}
            </View>
          </>
        ) : null}
        <DropdownMenuSeparator />
        {placement.usage ? null : (
          <DropdownMenuItem testID="sidebar-usage-icon" leading={usageLeading} onSelect={openUsage}>
            {t(builtinSidebarNavLabelKey("usage"))}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          testID="sidebar-add-project"
          leading={addProjectLeading}
          onSelect={onAddProject}
        >
          {t("sidebar.actions.addProject")}
        </DropdownMenuItem>
        <DropdownMenuSubTrigger
          id={HOSTS_PAGE_ID}
          testID="sidebar-hosts-trigger"
          leading={hostsLeading}
        >
          {hostsLabel}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubTrigger id={HELP_PAGE_ID} testID="sidebar-help" leading={helpLeading}>
          {helpLabel}
        </DropdownMenuSubTrigger>
        <DropdownMenuItem testID="sidebar-settings" leading={settingsLeading} onSelect={onSettings}>
          {t("sidebar.actions.settings")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const styles = StyleSheet.create((theme) => ({
  pluginRows: {
    paddingHorizontal: theme.spacing[2],
    gap: 2,
  },
}));
