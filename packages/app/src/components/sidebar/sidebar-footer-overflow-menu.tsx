import { Fragment, useCallback, useMemo, useRef, useState, type ReactElement } from "react";
import type { View } from "react-native";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import type { PluginSidebarNavItem } from "@/sidebar-nav";
import { useTranslation } from "react-i18next";
import Archive from "lucide-react-native/icons/archive";
import Blocks from "lucide-react-native/icons/blocks";
import CircleHelp from "lucide-react-native/icons/circle-question-mark";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Plus from "lucide-react-native/icons/plus";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import { withUnistyles } from "react-native-unistyles";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import type { SidebarFooterAction } from "@/components/sidebar-footer-layout";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSubTrigger,
  type MenuPageDefinition,
} from "@/components/ui/dropdown-menu";
import { Shortcut } from "@/components/ui/shortcut";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useShortcutKeys } from "@/keyboard";
import { useHosts } from "@/runtime/host-runtime";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { orderHostsLocalFirst } from "@/types/host-connection";
import { useOpenSidebarUsage } from "@/usage";
import { SidebarFooterMenuTrigger } from "./sidebar-footer-menu-trigger";
import { SidebarHelpMenuItems } from "./sidebar-help-menu";
import { lucideIcon } from "@/components/ui/icon";
import { builtinSidebarNavIcon } from "@/sidebar-nav";

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedUsageIcon = withUnistyles(lucideIcon(builtinSidebarNavIcon("usage")));
const ThemedServer = withUnistyles(Server);
const ThemedSchedulesIcon = withUnistyles(lucideIcon(builtinSidebarNavIcon("schedules")));
const ThemedArchive = withUnistyles(Archive);
const ThemedBlocks = withUnistyles(Blocks);
const ThemedCircleHelp = withUnistyles(CircleHelp);
const ThemedSettings = withUnistyles(Settings);
const ThemedPlus = withUnistyles(Plus);
const addProjectLeading = <ThemedFolderPlus size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const usageLeading = <ThemedUsageIcon size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const hostsLeading = <ThemedServer size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const schedulesLeading = <ThemedSchedulesIcon size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const archivedLeading = <ThemedArchive size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const pluginsLeading = <ThemedBlocks size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const helpLeading = <ThemedCircleHelp size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const settingsLeading = <ThemedSettings size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;
const addHostLeading = <ThemedPlus size={ICON_SIZE.sm} uniProps={mutedIconMapping} />;

const HOSTS_PAGE_ID = "hosts";
const HELP_PAGE_ID = "help";

export type SidebarFooterOverflowEntry =
  | { kind: "action"; action: SidebarFooterAction }
  | { kind: "plugin"; item: PluginSidebarNavItem<"footer"> };

export interface SidebarFooterOverflowMenuProps {
  /** Overflowed footer controls and plugin items, in exact footer row order. */
  entries: readonly SidebarFooterOverflowEntry[];
  onBeforePluginNavigate?: () => void;
  labels: {
    addProject: string;
    archived: string;
    hosts: string;
    plugins: string;
    schedules: string;
    settings: string;
    usage: string;
  };
  onAddProject: () => void;
  onArchived: () => void;
  onPlugins: () => void;
  onSchedules: () => void;
  onSettings: () => void;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}

/**
 * The caret at the end of a footer row too narrow for every action. It lists the actions that
 * lost their place, with the same test IDs they carry in the row; Hosts and Help, menus of their
 * own in the row, open as pages of this menu.
 */
export function SidebarFooterOverflowMenu({
  entries,
  onBeforePluginNavigate,
  labels,
  onAddProject,
  onArchived,
  onPlugins,
  onSchedules,
  onSettings,
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: SidebarFooterOverflowMenuProps): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const beforePluginNavigate = useCallback(() => {
    setOpen(false);
    onBeforePluginNavigate?.();
  }, [onBeforePluginNavigate]);
  const openUsage = useOpenSidebarUsage();
  const newAgentKeys = useShortcutKeys("paseo.project.open");
  const settingsKeys = useShortcutKeys("paseo.settings.toggle");
  const helpLabel = t("sidebar.help.trigger");
  const addProjectTrailing = useMemo(
    () => (newAgentKeys ? <Shortcut chord={newAgentKeys} /> : null),
    [newAgentKeys],
  );
  const settingsTrailing = useMemo(
    () => (settingsKeys ? <Shortcut chord={settingsKeys} /> : null),
    [settingsKeys],
  );

  const pages = useMemo((): MenuPageDefinition[] => {
    const result: MenuPageDefinition[] = [];
    if (entries.some((entry) => entry.kind === "action" && entry.action === "hosts")) {
      result.push({
        id: HOSTS_PAGE_ID,
        title: labels.hosts,
        content: (
          <HostsPage
            onAddHost={onAddHost}
            onManageHosts={onManageHosts}
            onOpenHostSettings={onOpenHostSettings}
          />
        ),
      });
    }
    if (entries.some((entry) => entry.kind === "action" && entry.action === "help")) {
      result.push({ id: HELP_PAGE_ID, title: helpLabel, content: <SidebarHelpMenuItems /> });
    }
    return result;
  }, [entries, helpLabel, labels.hosts, onAddHost, onManageHosts, onOpenHostSettings]);

  function renderAction(action: SidebarFooterAction): ReactElement {
    switch (action) {
      case "add-project":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-add-project"
            leading={addProjectLeading}
            trailing={addProjectTrailing}
            onSelect={onAddProject}
          >
            {labels.addProject}
          </DropdownMenuItem>
        );
      case "usage":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-usage-icon"
            leading={usageLeading}
            onSelect={openUsage}
          >
            {labels.usage}
          </DropdownMenuItem>
        );
      case "hosts":
        return (
          <DropdownMenuSubTrigger
            key={action}
            id={HOSTS_PAGE_ID}
            testID="sidebar-hosts-trigger"
            leading={hostsLeading}
          >
            {labels.hosts}
          </DropdownMenuSubTrigger>
        );
      case "schedules":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-schedules"
            leading={schedulesLeading}
            onSelect={onSchedules}
          >
            {labels.schedules}
          </DropdownMenuItem>
        );
      case "archived":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-archived"
            leading={archivedLeading}
            onSelect={onArchived}
          >
            {labels.archived}
          </DropdownMenuItem>
        );
      case "plugins":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-plugins"
            leading={pluginsLeading}
            onSelect={onPlugins}
          >
            {labels.plugins}
          </DropdownMenuItem>
        );
      case "help":
        return (
          <DropdownMenuSubTrigger
            key={action}
            id={HELP_PAGE_ID}
            testID="sidebar-help"
            leading={helpLeading}
          >
            {helpLabel}
          </DropdownMenuSubTrigger>
        );
      case "settings":
        return (
          <DropdownMenuItem
            key={action}
            testID="sidebar-settings"
            leading={settingsLeading}
            trailing={settingsTrailing}
            onSelect={onSettings}
          >
            {labels.settings}
          </DropdownMenuItem>
        );
    }
  }

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <SidebarFooterMenuTrigger
        buttonRef={triggerRef}
        icon="chevron-up"
        label={t("sidebar.actions.moreActions")}
        menuOpen={open}
        testID="sidebar-footer-overflow"
      />
      <DropdownMenuContent
        side="top"
        align="end"
        offset={8}
        width={240}
        pages={pages}
        scrollable
        testID="sidebar-footer-overflow-menu"
      >
        {entries.map((entry, index) => {
          const previous = entries[index - 1];
          const needsSeparator =
            previous !== undefined && (previous.kind === "plugin") !== (entry.kind === "plugin");
          return (
            <Fragment key={entry.kind === "plugin" ? entry.item.key : entry.action}>
              {needsSeparator ? <DropdownMenuSeparator /> : null}
              {entry.kind === "plugin" ? (
                <PluginSidebarItem
                  group={entry.item.group}
                  section="footer"
                  presentation="menu"
                  fallbackAnchorRef={triggerRef}
                  onBeforeNavigate={beforePluginNavigate}
                />
              ) : (
                renderAction(entry.action)
              )}
            </Fragment>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The host picker's choices as a menu page: each host opens its settings, then Add host and Manage
 * hosts, which the picker shows as a cog.
 */
function HostsPage({
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: {
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}): ReactElement {
  const { t } = useTranslation();
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const orderedHosts = useMemo(
    () => orderHostsLocalFirst(hosts, localServerId),
    [hosts, localServerId],
  );

  return (
    <>
      {orderedHosts.map((host) => (
        <HostRow
          key={host.serverId}
          serverId={host.serverId}
          label={host.label}
          onOpenHostSettings={onOpenHostSettings}
        />
      ))}
      {orderedHosts.length > 0 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem testID="sidebar-host-add" leading={addHostLeading} onSelect={onAddHost}>
        {t("settings.addHost")}
      </DropdownMenuItem>
      <DropdownMenuItem
        testID="sidebar-hosts-manage"
        leading={settingsLeading}
        onSelect={onManageHosts}
      >
        {t("settings.manageHosts")}
      </DropdownMenuItem>
    </>
  );
}

function HostRow({
  serverId,
  label,
  onOpenHostSettings,
}: {
  serverId: string;
  label: string;
  onOpenHostSettings: (serverId: string) => void;
}): ReactElement {
  const handleSelect = useCallback(
    () => onOpenHostSettings(serverId),
    [onOpenHostSettings, serverId],
  );
  const leading = useMemo(
    () => <HostStatusIcon serverId={serverId} size="sm" backdrop="surface1" />,
    [serverId],
  );
  return (
    <DropdownMenuItem
      testID={`sidebar-host-row-${serverId}`}
      leading={leading}
      onSelect={handleSelect}
    >
      {label}
    </DropdownMenuItem>
  );
}
