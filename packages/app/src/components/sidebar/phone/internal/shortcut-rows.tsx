import { router } from "expo-router";
import { Fragment, useCallback, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { Icon, lucideIcon } from "@/components/ui/icon";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import type { PhoneShortcut } from "@/sidebar-nav/phone-shortcuts";
import { phoneActions, shortcutLabel } from "@/sidebar-nav/shortcut-labels";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { UsageSidebarItem } from "@/usage";
import { buildPluginsRoute, buildSchedulesRoute } from "@/utils/host-routes";
import type { PhoneMoreActions } from "./more-sheet";

const menuIcons = Object.fromEntries(
  Object.entries(phoneActions).map(
    ([key, { icon }]) => [key, <Icon key={key} name={icon} size="sm" tone="muted" />] as const,
  ),
);

function group(row: PhoneShortcut) {
  if (row.kind === "plugin") return "plugin";
  switch (row.key) {
    case "settings":
    case "hosts":
      return "app";
    case "archived":
    case "schedules":
    case "plugins":
      return "workspace";
    default:
      return row.key;
  }
}

interface Props {
  rows: readonly PhoneShortcut[];
  actions: PhoneMoreActions;
}
interface Menu {
  anchor: RefObject<View | null>;
  beforeNavigate: () => void;
  openHosts: () => void;
  openUsage: () => void;
}

/** One action definition and one handler for both placements. */
export function ShortcutRows({ rows, actions, menu }: Props & { menu?: Menu }) {
  const { t } = useTranslation();
  const openCommandCenter = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const { closeSidebar } = actions;
  const anchor = useRef<View | null>(null);
  const hostAnchor = useRef<View | null>(null);
  const [hostsOpen, setHostsOpen] = useState(false);
  const openHosts = useCallback(() => setHostsOpen(true), []);
  const openArchived = useCallback(
    () => openCommandCenter(true, { tab: "archived" }),
    [openCommandCenter],
  );
  const openSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);
  const openPlugins = useCallback(() => {
    closeSidebar();
    router.push(buildPluginsRoute());
  }, [closeSidebar]);
  const handlers = {
    hosts: menu?.openHosts ?? openHosts,
    settings: actions.onSettings,
    archived: openArchived,
    schedules: openSchedules,
    plugins: openPlugins,
    "add-project": actions.onAddProject,
  };
  function renderRow(row: PhoneShortcut) {
    if (row.kind === "plugin") {
      return (
        <PluginSidebarItem
          group={row.item.group}
          section={row.section}
          presentation={menu ? "menu" : "inline"}
          fallbackAnchorRef={menu?.anchor ?? anchor}
          onBeforeNavigate={menu?.beforeNavigate ?? closeSidebar}
        />
      );
    }
    const { key } = row;
    const { icon, testID } = phoneActions[key];
    const label = shortcutLabel(t, row);
    if (menu)
      return (
        <DropdownMenuItem
          testID={testID}
          leading={menuIcons[key]}
          onSelect={key === "usage" ? menu.openUsage : handlers[key]}
        >
          {label}
        </DropdownMenuItem>
      );
    if (key === "usage") return <UsageSidebarItem />;
    const button = (
      <SidebarHeaderRow
        variant="inline"
        icon={lucideIcon(icon)}
        label={label}
        onPress={handlers[key]}
        testID={testID}
        rowRef={key === "hosts" ? hostAnchor : undefined}
      />
    );
    if (key !== "hosts") return button;
    return (
      <SidebarHostPicker
        label={label}
        open={hostsOpen}
        onOpenChange={setHostsOpen}
        anchorRef={hostAnchor}
        onAddHost={actions.onAddHost}
        onManageHosts={actions.onManageHosts}
        onOpenHostSettings={actions.onOpenHostSettings}
      >
        {button}
      </SidebarHostPicker>
    );
  }
  if (!rows.length) return null;
  const content = rows.map((row, index) => (
    <Fragment key={row.key}>
      {menu && index > 0 && group(rows[index - 1]!) !== group(row) ? (
        <DropdownMenuSeparator />
      ) : null}
      {renderRow(row)}
    </Fragment>
  ));
  if (menu) return content;
  return (
    <View style={styles.rows} ref={anchor} collapsable={false} testID="sidebar-main-shortcuts">
      {content}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  rows: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
    paddingBottom: sidebarMetrics(theme.fontSize.base).itemGap,
    rowGap: sidebarMetrics(theme.fontSize.base).itemGap,
  },
}));
