import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Platform,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Button } from "@/components/ui/button";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected, useHosts } from "@/runtime/host-runtime";
import type { Theme } from "@/styles/theme";
import { PluginIconView } from "../icons";
import { useInstalledPlugin } from "../registry";
import type { InstalledPlugin } from "../types";
import { PluginInstallationProvider } from "../installation-provider";
import { SurfaceErrorBoundary } from "../surface-error-boundary";
import { toPluginTheme } from "../theme";
import { resolveTabRevealOffset } from "./tab-reveal";

interface PluginSettingsProps {
  serverId: string;
  pluginId: string;
  screenId: string;
  /** A tab was chosen. The caller keeps which screen shows. */
  onSelectScreen(screenId: string): void;
}

function renderNoIcon() {
  return null;
}

/** A plugin-supplied icon component may throw; its tab then shows the label alone. */
function SettingsTabIcon({
  plugin,
  icon,
  size,
  color,
}: {
  plugin: InstalledPlugin;
  icon: InstalledPlugin["settingsScreens"][number]["icon"];
  size: number;
  color: string;
}) {
  return (
    <SurfaceErrorBoundary installation={plugin} Surface={icon} renderError={renderNoIcon}>
      <PluginIconView icon={icon} size={size} color={color} />
    </SurfaceErrorBoundary>
  );
}

/**
 * One tab per registered settings screen. A plugin with a single screen shows no tabs.
 * Render inside the installation's provider: tab icons may be plugin components.
 */
function SettingsTabs({
  plugin,
  screenId,
  onSelect,
}: {
  plugin: InstalledPlugin;
  screenId: string;
  onSelect(screenId: string): void;
}) {
  const options = useMemo<SegmentedControlOption<string>[]>(
    () =>
      plugin.settingsScreens.map((screen) => ({
        value: screen.id,
        label: plugin.i18n.resolve(screen.title, plugin.locale),
        icon: ({ color, size }) => (
          <SettingsTabIcon plugin={plugin} icon={screen.icon} size={size} color={color} />
        ),
        testID: `plugin-settings-tab-${screen.id}`,
      })),
    [plugin],
  );
  const reveal = useSelectedTabReveal(screenId);
  if (options.length < 2) return null;
  return (
    <ScrollView
      ref={reveal.scrollRef}
      horizontal
      showsHorizontalScrollIndicator={false}
      style={styles.tabs}
      onLayout={reveal.onStripLayout}
      onScroll={reveal.onScroll}
      scrollEventThrottle={16}
      testID="plugin-settings-tabs"
    >
      <SegmentedControl
        options={options}
        value={screenId}
        onValueChange={onSelect}
        onOptionLayout={reveal.onTabLayout}
      />
    </ScrollView>
  );
}

/**
 * Keeps the selected tab in view. A screen opened with `openSettings(id)` can be past the strip's
 * edge on narrow windows, and the strip mounts scrolled to its start.
 */
function useSelectedTabReveal(screenId: string) {
  const scrollRef = useRef<ScrollView>(null);
  const tabs = useRef(new Map<string, { x: number; width: number }>());
  const viewWidth = useRef(0);
  const offset = useRef(0);
  const revealed = useRef(false);
  const revealSelected = useCallback(() => {
    const tab = tabs.current.get(screenId);
    if (!tab || viewWidth.current <= 0) return;
    const next = resolveTabRevealOffset({
      tabX: tab.x,
      tabWidth: tab.width,
      viewWidth: viewWidth.current,
      offset: offset.current,
    });
    if (next !== null) {
      // The first reveal lands as the strip appears, so it jumps; later selections glide.
      scrollRef.current?.scrollTo({ x: next, animated: revealed.current });
      offset.current = next;
    }
    revealed.current = true;
  }, [screenId]);
  useEffect(revealSelected, [revealSelected]);
  const onTabLayout = useCallback(
    (id: string, event: LayoutChangeEvent) => {
      const { x, width } = event.nativeEvent.layout;
      tabs.current.set(id, { x, width });
      if (id === screenId) revealSelected();
    },
    [revealSelected, screenId],
  );
  const onStripLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewWidth.current = event.nativeEvent.layout.width;
      revealSelected();
    },
    [revealSelected],
  );
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    offset.current = event.nativeEvent.contentOffset.x;
  }, []);
  return { scrollRef, onTabLayout, onStripLayout, onScroll };
}

function SettingsContent({
  serverId,
  pluginId,
  screenId,
  onSelectScreen,
  theme,
}: PluginSettingsProps & { theme: PluginHostProps["theme"] }) {
  const { t } = useTranslation();
  const plugin = useInstalledPlugin(serverId, pluginId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "pluginSettings");
  const compact = useIsCompactFormFactor();
  const hosts = useHosts();
  const [attempt, setAttempt] = useState(0);
  const screen = plugin?.settingsScreens.find((item) => item.id === screenId);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const renderError = useCallback(
    (error: string) => (
      <View>
        <Text style={styles.message}>{error}</Text>
        <Button variant="outline" onPress={retry}>
          {t("common.actions.retry")}
        </Button>
      </View>
    ),
    [retry, t],
  );
  const host = useMemo(
    () => ({
      id: serverId,
      label: hosts.find((candidate) => candidate.serverId === serverId)?.label ?? serverId,
    }),
    [hosts, serverId],
  );
  const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : "web";
  const layout = useMemo<PluginHostProps["layout"]>(
    () => ({ compact, platform }),
    [compact, platform],
  );
  // COMPAT(pluginSettings): added in v0.8, remove after 2027-03-05.
  if (!plugin || !screen) {
    if (!connected)
      return <Text style={styles.message}>{t("settings.plugins.screens.offline")}</Text>;
    if (!supported)
      return <Text style={styles.message}>{t("settings.plugins.screens.update")}</Text>;
    return <Text style={styles.message}>{t("settings.plugins.screens.unavailable")}</Text>;
  }
  if (!supported) return <Text style={styles.message}>{t("settings.plugins.screens.update")}</Text>;
  const Component = screen.Component;
  return (
    <PluginInstallationProvider plugin={plugin}>
      <View>
        <SettingsTabs plugin={plugin} screenId={screen.id} onSelect={onSelectScreen} />
        <SurfaceErrorBoundary
          installation={plugin}
          Surface={Component}
          resetKey={attempt}
          renderError={renderError}
        >
          <Component theme={theme} layout={layout} host={host} />
        </SurfaceErrorBoundary>
      </View>
    </PluginInstallationProvider>
  );
}
const ThemedSettingsContent = withUnistyles(SettingsContent);
// Settings routes carry no screen params.
const themeMapping = (theme: Theme) => ({ theme: toPluginTheme(theme) });

/** One of the plugin's settings screens, with tabs to the others. Renders inside its plugin page. */
export function PluginSettingsContent(props: PluginSettingsProps) {
  return <ThemedSettingsContent {...props} uniProps={themeMapping} />;
}
const styles = StyleSheet.create((theme) => ({
  message: { color: theme.colors.foregroundMuted },
  tabs: { flexGrow: 0, marginBottom: theme.spacing[4] },
}));
