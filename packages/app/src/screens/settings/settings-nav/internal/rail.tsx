import ArrowLeft from "lucide-react-native/icons/arrow-left";
import ArrowUpRight from "lucide-react-native/icons/arrow-up-right";
import Plus from "lucide-react-native/icons/plus";
import Server from "lucide-react-native/icons/server";
import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import {
  SidebarSectionAction,
  SidebarSectionBody,
  SidebarSectionHeader,
  SidebarSectionLabel,
} from "@/components/sidebar/sidebar-section-header";
import { SETTINGS_DESKTOP_SIDEBAR_WIDTH } from "@/constants/layout";
import { useEnableBuiltInDaemonOption } from "@/desktop/hooks/use-enable-built-in-daemon-option";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { useIsHostOffline } from "@/hosts/use-is-host-offline";
import { useSettingsRailHost, useSettingsScrollPosition } from "@/navigation/settings-presentation";
import type { Theme } from "@/styles/theme";
import type { HostProfile } from "@/types/host-connection";
import { WindowChromeSafeArea } from "@/utils/desktop-window";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";
import { useOrderedHosts } from "./ordered-hosts";
import { AppPageRow, HostPageRow } from "./page-rows";
import {
  CONNECTION_PAGE,
  HOST_PAGE_LABEL_KEYS,
  PLUGINS_PAGE,
  useAppPages,
  useDaemonPages,
} from "./pages";

function RedrawnRows({
  interfaceSize,
  onRescale,
  children,
}: {
  interfaceSize: number;
  onRescale: (ratio: number) => void;
  children: ReactNode;
}) {
  const { scale } = sidebarMetrics(interfaceSize);
  const drawnScale = useRef(scale);
  useLayoutEffect(() => {
    if (drawnScale.current === scale) return;
    onRescale(scale / drawnScale.current);
    drawnScale.current = scale;
  }, [onRescale, scale]);
  return <Fragment key={interfaceSize}>{children}</Fragment>;
}

/**
 * Web bakes sizes that follow the interface size into classes when a row renders. Settings is
 * where that size changes, so the rows on screen are drawn again at the new one.
 */
const RowsAtInterfaceSize = withUnistyles(RedrawnRows, (theme: Theme) => ({
  interfaceSize: theme.fontSize.base,
}));

/** The page the detail pane shows. An open item counts as its list's page. */
export type RailSelection =
  | { serverId: null; page: SettingsSectionSlug }
  | { serverId: string; page: HostSectionSlug };

interface SettingsRailProps {
  selection: RailSelection | null;
  onOpenAppPage: (page: SettingsSectionSlug) => void;
  onOpenHostPage: (serverId: string, page: HostSectionSlug) => void;
  /** Leaves for a page of a host the detail pane is not about. */
  onOpenHost: (serverId: string, pathname: string) => void;
  onOpenPlugins: () => void;
  onAddHost: () => void;
  onBackToWorkspace: () => void;
}

/**
 * The desktop Settings navigation: this app's pages, then each saved host as a ruled section
 * holding its pages. One host is open at a time.
 */
export function SettingsRail({
  selection,
  onOpenAppPage,
  onOpenHostPage,
  onOpenHost,
  onOpenPlugins,
  onAddHost,
  onBackToWorkspace,
}: SettingsRailProps) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const insetStyle = useMemo(() => [styles.column, { paddingTop: insets.top }], [insets.top]);
  const hosts = useOrderedHosts();
  const appPages = useAppPages();
  const railHost = useSettingsRailHost();
  const enableBuiltInDaemon = useEnableBuiltInDaemonOption();
  const selectedKey = selection ? `${selection.serverId ?? "app"}:${selection.page}` : null;
  const { scroll, revealRow, rescale } = useSettingsScrollPosition("sidebar", true, selectedKey);

  const openHost = useCallback(
    (serverId: string, isOffline: boolean) => {
      // The page being shown already belongs to this host; opening it only shows its rows again.
      if (selection?.serverId === serverId) railHost.open(serverId);
      else onOpenHost(serverId, railHost.entryRoute(serverId, isOffline));
    },
    [onOpenHost, railHost, selection?.serverId],
  );

  return (
    <View
      accessibilityLabel={t("settings.title")}
      role="navigation"
      style={styles.container}
      testID="settings-sidebar"
    >
      <View style={insetStyle}>
        <TitlebarDragSurface>
          <WindowChromeSafeArea placement="below" />
          <SidebarHeaderRow
            icon={ArrowLeft}
            label={t("settings.backToWorkspace")}
            onPress={onBackToWorkspace}
            testID="settings-back-to-workspace"
          />
        </TitlebarDragSurface>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.list}
          showsVerticalScrollIndicator={false}
          testID="settings-sidebar-scroll-body"
          {...scroll}
        >
          <RowsAtInterfaceSize onRescale={rescale}>
            <SidebarSectionLabel title={t("settings.groups.app")} />
            <SidebarSectionBody first="headerRow" last="headerRow">
              {appPages.map((page) => {
                const selected = selection?.serverId === null && selection.page === page.id;
                return (
                  <AppPageRow
                    key={page.id}
                    page={page}
                    onOpen={onOpenAppPage}
                    selected={selected}
                    frame="rail"
                    ref={selected ? revealRow : undefined}
                  />
                );
              })}
            </SidebarSectionBody>
            {hosts.map((host) => (
              <RailHostSection
                key={host.serverId}
                host={host}
                isOpen={railHost.openServerId === host.serverId}
                selectedPage={selection?.serverId === host.serverId ? selection.page : null}
                onOpen={openHost}
                onClose={railHost.close}
                onOpenPage={onOpenHostPage}
                selectedRowRef={revealRow}
              />
            ))}
            <SidebarSectionAction
              title={t("settings.addHost")}
              icon={Plus}
              onPress={onAddHost}
              testID="settings-add-host"
            />
            {enableBuiltInDaemon.visible ? (
              <SidebarSectionAction
                title={t("settings.enableBuiltInDaemon")}
                icon={Server}
                onPress={enableBuiltInDaemon.onPress}
                testID="settings-enable-built-in-daemon"
              />
            ) : null}
            <SidebarSectionAction
              title={t(HOST_PAGE_LABEL_KEYS.plugins)}
              icon={PLUGINS_PAGE.icon}
              trailingIcon={ArrowUpRight}
              onPress={onOpenPlugins}
              testID="settings-plugins"
            />
          </RowsAtInterfaceSize>
        </ScrollView>
      </View>
    </View>
  );
}

function RailHostSection({
  host,
  isOpen,
  selectedPage,
  onOpen,
  onClose,
  onOpenPage,
  selectedRowRef,
}: {
  host: HostProfile;
  isOpen: boolean;
  /** The page of this host the detail pane shows, or null while it shows something else. */
  selectedPage: HostSectionSlug | null;
  onOpen: (serverId: string, isOffline: boolean) => void;
  onClose: () => void;
  onOpenPage: (serverId: string, page: HostSectionSlug) => void;
  selectedRowRef: Ref<View>;
}) {
  const { serverId, label } = host;
  const isOffline = useIsHostOffline(serverId);
  const handleToggle = useCallback(() => {
    if (isOpen) onClose();
    else onOpen(serverId, isOffline);
  }, [isOffline, isOpen, onClose, onOpen, serverId]);
  const icon = useMemo(
    () => <HostStatusIcon serverId={serverId} size="md" density backdrop="surfaceSidebar" />,
    [serverId],
  );
  return (
    <>
      <SidebarSectionHeader
        title={label}
        leading={icon}
        titleSize="base"
        chevron="trailing"
        collapsed={!isOpen}
        current={isOpen || selectedPage !== null}
        onToggle={handleToggle}
        testID={`settings-host-${serverId}`}
      />
      {isOpen ? (
        <RailHostPages
          serverId={serverId}
          isOffline={isOffline}
          selectedPage={selectedPage}
          onOpenPage={onOpenPage}
          selectedRowRef={selectedRowRef}
        />
      ) : null}
    </>
  );
}

function RailHostPages({
  serverId,
  isOffline,
  selectedPage,
  onOpenPage,
  selectedRowRef,
}: {
  serverId: string;
  isOffline: boolean;
  selectedPage: HostSectionSlug | null;
  onOpenPage: (serverId: string, page: HostSectionSlug) => void;
  selectedRowRef: Ref<View>;
}) {
  const daemonPages = useDaemonPages(serverId);
  const handleOpen = useCallback(
    (page: HostSectionSlug) => onOpenPage(serverId, page),
    [onOpenPage, serverId],
  );
  return (
    <SidebarSectionBody first="headerRow" last="headerRow">
      {[CONNECTION_PAGE, ...daemonPages].map((page) => {
        const selected = selectedPage === page.id;
        return (
          <HostPageRow
            key={page.id}
            page={page}
            onOpen={handleOpen}
            selected={selected}
            isOffline={isOffline}
            frame="rail"
            ref={selected ? selectedRowRef : undefined}
          />
        );
      })}
    </SidebarSectionBody>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    width: SETTINGS_DESKTOP_SIDEBAR_WIDTH,
    flexShrink: 1,
    borderRightWidth: theme.borderWidth[1],
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSidebar,
  },
  column: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  list: {
    paddingHorizontal: theme.spacing[2],
  },
}));
