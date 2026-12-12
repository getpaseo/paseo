import { router, useLocalSearchParams } from "expo-router";
import { useFocusEffect, useIsFocused } from "expo-router/react-navigation";
import type { PluginIcon, PluginScreenParams, PluginScreenProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import X from "lucide-react-native/icons/x";
import { useCallback, useMemo, useRef, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { MarkdownOccurrenceContext } from "@/components/markdown/occurrence-context";
import { HeaderIconBadge } from "@/components/headers/header-icon-badge";
import { HeaderToggleButton } from "@/components/headers/header-toggle-button";
import { CompactHeader } from "@/components/headers/compact-header";
import { ScreenHeader } from "@/components/headers/screen-header";
import { ScreenTitle } from "@/components/headers/screen-title";
import { SidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { HostFilter } from "@/components/hosts/host-filter";
import type { HostPickerHost } from "@/components/hosts/host-picker";
import { BottomSafeAreaInset } from "@/components/ui/bottom-safe-area-inset";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostRuntimeConnectionStatus, useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { usePluginHostNavigation } from "./host-navigation";
import { usePluginOpenScreen } from "./navigation";
import { PluginIconView } from "./icons";
import { toPluginTheme } from "./theme";
import { pluginExecutionApprovals, usePluginExecutionDecision } from "./execution-approval";
import { useInstalledPlugin, usePluginCatalogStatus, usePluginInstallations } from "./registry";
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
/** A few frames: long enough for the commit that removed a measuring view to finish. */
const PLUGIN_SURFACE_RETRY_DELAY_MS = 120;

function useFocusResetGeneration(): number {
  const [generation, setGeneration] = useState(0);
  const hasFocused = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (hasFocused.current) setGeneration((current) => current + 1);
      hasFocused.current = true;
      return undefined;
    }, []),
  );
  return generation;
}
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const pluginThemeMapping = (theme: Theme) => ({
  theme: toPluginTheme(theme),
});
const ThemedX = withUnistyles(X);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const SURFACE_ERRORS = {
  offline: "Plugin host is offline.",
  error: "Could not load plugins. Reconnect to try again.",
  unavailable: "This plugin surface is unavailable.",
} as const;

function PluginSurfacePlaceholder({
  status,
  blocked,
  onAllow,
}: {
  status: PluginSurfacePlaceholderStatus;
  blocked: boolean;
  onAllow(): void;
}) {
  const { t } = useTranslation();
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
    return (
      <View style={styles.blockedState}>
        <Text style={styles.blockedText}>
          {t("settings.plugins.clientExecution.surfaceBlocked")}
        </Text>
        <Button variant="outline" onPress={onAllow}>
          {t("settings.plugins.clientExecution.allowAction")}
        </Button>
      </View>
    );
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

export function PluginSurfaceScreenView({
  serverId,
  pluginId,
  identity,
  params,
  focused,
  resetKey,
  onClose,
}: {
  /** Whether this screen is the one the user is on; its shortcuts apply only then. */
  focused: boolean;
  serverId: string;
  pluginId: string;
  identity: PluginSurfaceContributionIdentity | null;
  params: PluginScreenParams;
  resetKey?: unknown;
  onClose: () => void;
}) {
  const plugin = useInstalledPlugin(serverId, pluginId);
  const installations = usePluginInstallations(pluginId);
  const hosts = useHosts();
  const connectionStatus = useHostRuntimeConnectionStatus(serverId);
  const catalogStatus = usePluginCatalogStatus(serverId);
  const clientDecision = usePluginExecutionDecision(serverId, pluginId);
  const placeholderStatus = resolvePluginSurfacePlaceholder({ connectionStatus, catalogStatus });
  const allowPlugin = useCallback(() => {
    if (serverId && pluginId) {
      pluginExecutionApprovals.setDecision(serverId, pluginId, "approved");
    }
  }, [pluginId, serverId]);
  const compact = useIsCompactFormFactor();
  const { sidebarItem, surface } = useMemo(
    () => resolvePluginSurfaceContribution(plugin, identity),
    [identity, plugin],
  );
  const hostLabel = hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
  // The hosts this contribution is installed on; the filter shows when there is a choice.
  const filterHosts = useMemo(() => {
    if (!identity) return [];
    const serverIds = getPluginSurfaceContributionServerIds(installations, pluginId, identity);
    return hosts.filter((candidate) => serverIds.includes(candidate.serverId));
  }, [hosts, identity, installations, pluginId]);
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
        <SidebarMenuToggle />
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
        <HeaderToggleButton
          accessibilityLabel="Close plugin"
          onPress={onClose}
          testID="plugin-surface-close"
          tooltipKeys={EMPTY_SHORTCUT_KEYS}
          tooltipLabel="Close"
          tooltipSide="bottom"
        >
          <ThemedX size={18} uniProps={mutedColorMapping} />
        </HeaderToggleButton>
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
            resetKey={resetKey}
            retryDelayMs={PLUGIN_SURFACE_RETRY_DELAY_MS}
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
            onAllow={allowPlugin}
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
  // A plugin read can throw on a layout callback that arrives for a view the same commit removed
  // (Android delivers a null payload), which leaves the boundary showing "Plugin failed" until the
  // surface identity changes. Returning to the screen is the user's retry, so bump the reset key.
  const focusGeneration = useFocusResetGeneration();
  const focused = useIsFocused();

  return (
    <PluginSurfaceScreenView
      serverId={serverId}
      pluginId={pluginId}
      identity={identity}
      params={params}
      focused={focused}
      resetKey={focusGeneration}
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
  blockedState: {
    padding: theme.spacing[6],
    alignItems: "flex-start",
    gap: theme.spacing[3],
  },
  blockedText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
