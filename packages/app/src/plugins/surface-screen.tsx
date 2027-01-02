import { router, useLocalSearchParams } from "expo-router";
import { useIsFocused } from "expo-router/react-navigation";
import type { PluginIcon, PluginScreenParams, PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { useCallback, useMemo, useSyncExternalStore, type ComponentType } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { HeaderIconBadge } from "@/components/headers/header-icon-badge";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { CompactHeader } from "@/components/headers/compact-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { ScreenTitle } from "@/components/headers/screen-title";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { ToolbarPill } from "@/components/ui/toolbar-chrome";
import { HostFilter } from "@/components/hosts/host-filter";
import type { HostPickerHost } from "@/components/hosts/host-picker";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { Icon } from "@/components/ui/icon";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostRuntimeConnectionStatus, useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { usePluginHostNavigation } from "./host-navigation";
import { usePluginOpenScreen } from "./navigation";
import { PluginIconView } from "./icons";
import { toPluginTheme } from "./theme";
import { BlockedPluginState } from "./blocked-plugin-state";
import { pluginExecutionApprovals, usePluginExecutionDecision } from "./execution-approval";
import { pluginRegistry, useInstalledPlugin, usePluginCatalogStatus } from "./registry";
import { buildPluginSurfaceRoute, pluginScreenParamsFromRoute } from "./routes";
import {
  legacySidebarItemHostKey,
  pluginScreensHostKey,
  rememberPluginContributionHost,
} from "./contribution-host";
import { SurfaceErrorBoundary } from "./surface-error-boundary";
import { PluginSurfaceScope } from "./shortcuts";
import { PluginInstallationProvider } from "./installation-provider";
import {
  getPluginSurfaceContributionServerIds,
  resolvePluginScreenTitle,
  resolvePluginSurfaceContribution,
  resolvePluginSurfacePlaceholder,
  type PluginSurfaceContributionIdentity,
  type PluginSurfacePlaceholderStatus,
} from "./surface-contribution";
import { resolvePluginPlatform } from "./platform";

const EMPTY_SHORTCUT_KEYS: ShortcutKey[] = [];
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const pluginThemeMapping = (theme: Theme) => ({
  theme: toPluginTheme(theme),
});
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const SURFACE_ERRORS = {
  offline: "Plugin host is offline.",
  error: "Could not load plugins. Reconnect to try again.",
  unavailable: "This plugin surface is unavailable.",
} as const;

function PluginSurfacePlaceholder({
  status,
  blocked,
  serverId,
  pluginId,
}: {
  status: PluginSurfacePlaceholderStatus;
  blocked: boolean;
  serverId: string;
  pluginId: string;
}) {
  if (status === "loading") {
    return (
      <View
        testID="plugin-surface-loading"
        accessibilityRole="progressbar"
        accessibilityLabel="Loading plugin"
        style={styles.loading}
      >
        <ThemedLoadingSpinner size="large" uniProps={mutedColorMapping} />
      </View>
    );
  }
  if (blocked && status === "unavailable") {
    return <BlockedPluginState serverId={serverId} pluginId={pluginId} />;
  }
  return <Text style={styles.errorText}>{SURFACE_ERRORS[status]}</Text>;
}

function routeParam(value: string | string[] | undefined): string {
  return typeof value === "string" ? value : "";
}

function PluginHeaderIcon({ icon, color = "" }: { icon: PluginIcon; color?: string }) {
  return <PluginIconView icon={icon} size={16} color={color} />;
}

const ThemedPluginHeaderIcon = withUnistyles(PluginHeaderIcon);

function SurfaceRenderer({
  Surface,
  plugin,
  surfaceKey,
  layout,
  host,
  params,
  theme,
  focused,
}: {
  focused: boolean;
  Surface: ComponentType<PluginScreenProps>;
  plugin: NonNullable<ReturnType<typeof useInstalledPlugin>>;
  surfaceKey: string;
  layout: PluginScreenProps["layout"];
  host: PluginScreenProps["host"];
  params: PluginScreenParams;
  theme: PluginTheme;
}) {
  const navigation = usePluginHostNavigation(host.id);
  const openScreen = usePluginOpenScreen(plugin);
  const occurrenceContext = useMemo(
    () => ({
      occurrenceKey: `plugin-surface:${host.id}:${plugin.id}:${surfaceKey}`,
      ephemeral: true,
    }),
    [host.id, plugin.id, surfaceKey],
  );
  return (
    <PluginInstallationProvider plugin={plugin}>
      <MarkdownOccurrenceContext.Provider value={occurrenceContext}>
        <PluginSurfaceScope active={focused}>
          <Surface
            theme={theme}
            host={host}
            layout={layout}
            navigation={navigation}
            params={params}
            openScreen={openScreen}
          />
        </PluginSurfaceScope>
      </MarkdownOccurrenceContext.Provider>
    </PluginInstallationProvider>
  );
}

const ThemedSurfaceRenderer = withUnistyles(SurfaceRenderer);

function PluginHostFilter({
  serverId,
  pluginId,
  identity,
  params,
  hosts,
}: {
  serverId: string;
  pluginId: string;
  identity: PluginSurfaceContributionIdentity;
  params: PluginScreenParams;
  hosts: HostPickerHost[];
}) {
  const selectHost = useCallback(
    (nextServerId: string) => {
      // A legacy row remembers its own host; a screen's host carries to all the plugin's items.
      rememberPluginContributionHost(
        identity.kind === "sidebar"
          ? legacySidebarItemHostKey(pluginId, identity.id)
          : pluginScreensHostKey(pluginId),
        nextServerId,
      );
      router.replace(buildPluginSurfaceRoute(nextServerId, pluginId, identity, params));
    },
    [identity, params, pluginId],
  );
  return (
    <HostFilter
      hosts={hosts}
      selectedHost={serverId}
      onSelectHost={selectHost}
      includeAllHost={false}
      triggerTestID="plugin-host-filter-trigger"
    />
  );
}

function subscribeSurfaceHostEligibility(listener: () => void): () => void {
  const unsubscribeRegistry = pluginRegistry.subscribe(listener);
  const unsubscribeApprovals = pluginExecutionApprovals.subscribe(listener);
  return () => {
    unsubscribeRegistry();
    unsubscribeApprovals();
  };
}

function usePluginSurfaceContributionServerIds(
  pluginId: string,
  identity: PluginSurfaceContributionIdentity | null,
): readonly string[] {
  const readKey = useCallback(
    () =>
      identity
        ? getPluginSurfaceContributionServerIds({
            installations: pluginRegistry.getSnapshot(),
            pluginId,
            identity,
            runnableClientServerIds: pluginRegistry.getRunnableClientPluginServerIds(pluginId),
            getExecutionDecision: (serverId, id) =>
              pluginExecutionApprovals.getEffectiveDecision(serverId, id),
          }).join("\0")
        : "",
    [identity, pluginId],
  );
  const key = useSyncExternalStore(subscribeSurfaceHostEligibility, readKey, readKey);
  return useMemo(() => (key ? key.split("\0") : []), [key]);
}

export function PluginSurfaceScreenView({
  serverId,
  pluginId,
  identity,
  params,
  focused,
  onClose,
}: {
  /** Whether this screen is the one the user is on; its shortcuts apply only then. */
  focused: boolean;
  serverId: string;
  pluginId: string;
  identity: PluginSurfaceContributionIdentity | null;
  params: PluginScreenParams;
  onClose: () => void;
}) {
  const plugin = useInstalledPlugin(serverId, pluginId);
  const contributionServerIds = usePluginSurfaceContributionServerIds(pluginId, identity);
  const hosts = useHosts();
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const catalogStatus = usePluginCatalogStatus(serverId);
  const clientDecision = usePluginExecutionDecision(serverId, pluginId);
  const placeholderStatus = resolvePluginSurfacePlaceholder({ connectionStatus, catalogStatus });
  const compact = useIsCompactFormFactor();
  const { sidebarItem, surface } = useMemo(
    () => resolvePluginSurfaceContribution(plugin, identity),
    [identity, plugin],
  );
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  // The hosts eligible for this screen; the filter shows when there is a choice.
  const filterHosts = useMemo(
    () => hosts.filter((candidate) => contributionServerIds.includes(candidate.serverId)),
    [contributionServerIds, hosts],
  );
  const title = useMemo(() => {
    if (surface && plugin)
      return resolvePluginScreenTitle(surface, sidebarItem, params, (text) =>
        plugin.i18n.resolve(text, plugin.locale),
      );
    if (sidebarItem && plugin) return plugin.i18n.resolve(sidebarItem.title, plugin.locale);
    return pluginId || "Plugin";
  }, [params, plugin, pluginId, sidebarItem, surface]);
  const icon = sidebarItem?.icon ?? null;
  const layout = useMemo(() => ({ compact, platform: resolvePluginPlatform() }), [compact]);
  const host = useMemo(() => ({ id: serverId, label: hostLabel }), [hostLabel, serverId]);
  const headerLeft = useMemo(
    () => (
      <>
        <SidebarMenuToggle pill />
        {icon ? (
          <HeaderIconBadge>
            <ThemedPluginHeaderIcon icon={icon} uniProps={mutedColorMapping} />
          </HeaderIconBadge>
        ) : null}
        <ScreenTitle testID="plugin-surface-title">{title}</ScreenTitle>
      </>
    ),
    [icon, title],
  );
  const hostFilter = useMemo(
    () =>
      identity && filterHosts.length > 1 ? (
        <PluginHostFilter
          serverId={serverId}
          pluginId={pluginId}
          identity={identity}
          params={params}
          hosts={filterHosts}
        />
      ) : null,
    [filterHosts, identity, params, pluginId, serverId],
  );
  const headerRight = useMemo(
    () => (
      <>
        {hostFilter}
        <ToolbarPill floating={false}>
          <HeaderToggleButton
            accessibilityLabel="Close plugin"
            onPress={onClose}
            testID="plugin-surface-close"
            tooltipKeys={EMPTY_SHORTCUT_KEYS}
            tooltipLabel="Close"
            tooltipSide="bottom"
          >
            <Icon name="close" bareSize={18} />
          </HeaderToggleButton>
        </ToolbarPill>
      </>
    ),
    [hostFilter, onClose],
  );

  return (
    <View style={styles.screen}>
      {compact ? (
        <CompactHeader
          navigation="back"
          onBack={onClose}
          title={title}
          titleTestID="plugin-surface-title"
          actions={hostFilter}
        />
      ) : (
        <ScreenHeader left={headerLeft} right={headerRight} />
      )}
      <BottomSafeAreaInset style={styles.body} testID="plugin-surface-body">
        {plugin && surface ? (
          <SurfaceErrorBoundary
            key={`${serverId}/${pluginId}/${identity?.kind}/${identity?.id ?? ""}`}
            installation={plugin}
            Surface={surface.Component}
          >
            <ThemedSurfaceRenderer
              Surface={surface.Component}
              plugin={plugin}
              surfaceKey={identity ? `${identity.kind}:${identity.id}` : "unknown"}
              host={host}
              layout={layout}
              params={params}
              focused={focused}
              uniProps={pluginThemeMapping}
            />
          </SurfaceErrorBoundary>
        ) : (
          <PluginSurfacePlaceholder
            status={placeholderStatus}
            blocked={clientDecision === "declined"}
            serverId={serverId}
            pluginId={pluginId}
          />
        )}
      </BottomSafeAreaInset>
    </View>
  );
}

export function PluginSurfaceScreen() {
  const routeParams = useLocalSearchParams<{
    serverId?: string | string[];
    pluginId?: string | string[];
    contributionKind?: string | string[];
    contributionId?: string | string[];
  }>();
  const serverId = routeParam(routeParams.serverId);
  const pluginId = routeParam(routeParams.pluginId);
  const contributionKind = routeParam(routeParams.contributionKind);
  const contributionId = routeParam(routeParams.contributionId);
  const paramsKey = JSON.stringify(pluginScreenParamsFromRoute(routeParams));
  // Keyed by content: the route hands back a new object on every render.
  const params = useMemo<PluginScreenParams>(() => JSON.parse(paramsKey), [paramsKey]);
  const identity = useMemo<PluginSurfaceContributionIdentity | null>(() => {
    if (contributionKind !== "sidebar" && contributionKind !== "surface") return null;
    return { kind: contributionKind, id: contributionId };
  }, [contributionId, contributionKind]);
  const close = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(`/h/${encodeURIComponent(serverId)}`);
  }, [serverId]);
  const focused = useIsFocused();

  return (
    <PluginSurfaceScreenView
      serverId={serverId}
      pluginId={pluginId}
      identity={identity}
      params={params}
      focused={focused}
      onClose={close}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  body: {
    flex: 1,
    minHeight: 0,
  },
  loading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  errorText: {
    color: theme.colors.statusDanger,
    padding: theme.spacing[4],
  },
}));
