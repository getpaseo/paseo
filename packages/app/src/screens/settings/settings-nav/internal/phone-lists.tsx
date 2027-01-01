import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import Plus from "lucide-react-native/icons/plus";
import Server from "lucide-react-native/icons/server";
import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { useEnableBuiltInDaemonOption } from "@/desktop/hooks/use-enable-built-in-daemon-option";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { useIsHostOffline } from "@/hosts/use-is-host-offline";
import type { HostProfile } from "@/types/host-connection";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";
import { NavRow } from "./nav-row";
import { useOrderedHosts } from "./ordered-hosts";
import { AppPageRow, HostPageRow } from "./page-rows";
import {
  CONNECTION_PAGE,
  HOST_PAGE_LABEL_KEYS,
  PLUGINS_PAGE,
  useAppPages,
  useDaemonPages,
} from "./pages";

/** The first Settings screen on a phone: this app's pages, the saved hosts, then Plugins. */
export function SettingsRootList({
  onOpenAppPage,
  onOpenHost,
  onOpenPlugins,
  onAddHost,
}: {
  onOpenAppPage: (page: SettingsSectionSlug) => void;
  onOpenHost: (serverId: string) => void;
  onOpenPlugins: () => void;
  onAddHost: () => void;
}) {
  const { t } = useTranslation();
  const hosts = useOrderedHosts();
  const appPages = useAppPages();
  const enableBuiltInDaemon = useEnableBuiltInDaemonOption();
  return (
    <TileLists testID="settings-sidebar" label={t("settings.title")}>
      <TileGroup label={t("settings.groups.app")}>
        {appPages.map((page) => (
          <AppPageRow key={page.id} page={page} onOpen={onOpenAppPage} frame="tile" />
        ))}
      </TileGroup>
      <TileGroup label={t("settings.sections.hosts")}>
        {hosts.map((host) => (
          <HostRow key={host.serverId} host={host} onOpen={onOpenHost} />
        ))}
        <NavRow
          label={t("settings.addHost")}
          icon={Plus}
          onPress={onAddHost}
          frame="tile"
          testID="settings-add-host"
        />
        {enableBuiltInDaemon.visible ? (
          <NavRow
            label={t("settings.enableBuiltInDaemon")}
            icon={Server}
            onPress={enableBuiltInDaemon.onPress}
            frame="tile"
            testID="settings-enable-built-in-daemon"
          />
        ) : null}
      </TileGroup>
      <TileGroup>
        <NavRow
          label={t(HOST_PAGE_LABEL_KEYS.plugins)}
          icon={PLUGINS_PAGE.icon}
          trailingIcon={ArrowUpRight}
          onPress={onOpenPlugins}
          frame="tile"
          testID="settings-plugins"
        />
      </TileGroup>
    </TileLists>
  );
}

/** One host's screen on a phone: what this app keeps about it, then the pages it answers for. */
export function HostPagesList({
  serverId,
  onOpenPage,
}: {
  serverId: string;
  onOpenPage: (serverId: string, page: HostSectionSlug) => void;
}) {
  const { t } = useTranslation();
  const isOffline = useIsHostOffline(serverId);
  const daemonPages = useDaemonPages(serverId);
  const handleOpen = useCallback(
    (page: HostSectionSlug) => onOpenPage(serverId, page),
    [onOpenPage, serverId],
  );
  return (
    <TileLists testID="settings-host-pages" label={t("settings.title")}>
      <TileGroup label={t("settings.groups.onThisDevice")}>
        <HostPageRow
          page={CONNECTION_PAGE}
          onOpen={handleOpen}
          isOffline={isOffline}
          frame="tile"
        />
      </TileGroup>
      <TileGroup label={t("settings.groups.onThisHost")}>
        {daemonPages.map((page) => (
          <HostPageRow
            key={page.id}
            page={page}
            onOpen={handleOpen}
            isOffline={isOffline}
            frame="tile"
          />
        ))}
      </TileGroup>
    </TileLists>
  );
}

function HostRow({ host, onOpen }: { host: HostProfile; onOpen: (serverId: string) => void }) {
  const { serverId, label } = host;
  const handlePress = useCallback(() => onOpen(serverId), [onOpen, serverId]);
  const icon = useMemo(
    () => <HostStatusIcon serverId={serverId} size="md" density backdrop="surface1" />,
    [serverId],
  );
  return (
    <NavRow
      label={label}
      leading={icon}
      onPress={handlePress}
      frame="tile"
      testID={`settings-host-${serverId}`}
    />
  );
}

function TileLists({
  label,
  testID,
  children,
}: {
  label: string;
  testID: string;
  children: ReactNode;
}) {
  return (
    <View accessibilityLabel={label} role="navigation" style={styles.lists} testID={testID}>
      {children}
    </View>
  );
}

function TileGroup({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <View style={styles.group}>
      {label ? <Text style={styles.groupLabel}>{label}</Text> : null}
      <View style={styles.island}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  lists: {
    padding: theme.spacing[2],
  },
  // Margin rather than padding: empty space at the end of a group must not intersect the top of
  // the scrollport alone and capture the browser's scroll anchoring.
  group: {
    marginVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    gap: theme.spacing[1],
  },
  groupLabel: {
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[1],
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
  },
  island: {
    gap: theme.spacing[0.5],
    borderRadius: theme.borderRadius["2xl"],
    overflow: "hidden",
  },
}));
