import { router } from "expo-router";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { NestedSettingsCards, SettingsCard, SettingsCardHeader } from "@/components/settings";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { usePluginInstallations } from "@/plugins/registry";
import { PluginSettingsContent } from "@/plugins/settings";
import { settingsStyles } from "@/styles/settings";
import type { PluginAcrossHosts, PluginHost, PluginSubject } from "./plugin-hosts";

/** An installed plugin's page can open on one of its settings screens. */
export type PluginPageSubject =
  | (Extract<PluginSubject, { kind: "installed" }> & { screenId?: string })
  | Extract<PluginSubject, { kind: "listing" }>;

interface HostSettings {
  host: PluginHost;
  screenId: string;
}

export interface PluginPageSettings {
  pluginId: string;
  /** The hosts whose plugin has settings, each with the screen it shows. Never empty. */
  hosts: readonly HostSettings[];
  selectScreen(serverId: string, screenId: string): void;
}

/**
 * The settings a plugin's page shows. The route holds the screen of the host it names, so a link
 * opens on it. Another host's screen is only remembered while the page is open.
 */
export function usePluginPageSettings(
  hosts: readonly PluginHost[],
  subject: PluginPageSubject,
  entry: PluginAcrossHosts | undefined,
): PluginPageSettings | undefined {
  const pluginId = subject.kind === "installed" ? subject.pluginId : (entry?.id ?? "");
  const installations = usePluginInstallations(pluginId);
  const [chosen, setChosen] = useState<Readonly<Record<string, string>>>({});
  const routeHost = subject.kind === "installed" ? subject.serverId : undefined;
  const routeScreen = subject.kind === "installed" ? subject.screenId : undefined;
  const selectScreen = useCallback(
    (serverId: string, screenId: string) => {
      // Tabs swap the screen in place, so Back still returns to the Plugins page.
      if (serverId === routeHost) router.setParams({ screenId });
      else setChosen((current) => ({ ...current, [serverId]: screenId }));
    },
    [routeHost],
  );
  const reachable = hosts.length > 1 ? hosts.filter((host) => host.state !== "offline") : hosts;
  const withSettings = reachable.flatMap((host): HostSettings[] => {
    const { serverId } = host;
    // Built-in plugins run in the app without being in the host's list.
    const installation = installations.find((item) => item.serverId === serverId);
    const installed =
      installation !== undefined || entry?.copies.some((copy) => copy.host.serverId === serverId);
    const requested = serverId === routeHost ? routeScreen : chosen[serverId];
    const screenId = requested ?? installation?.settingsScreens[0]?.id;
    return installed && screenId ? [{ host, screenId }] : [];
  });
  return withSettings.length > 0 ? { pluginId, hosts: withSettings, selectScreen } : undefined;
}

function HostSettingsContent({
  settings: { pluginId, selectScreen },
  serverId,
  screenId,
}: {
  settings: PluginPageSettings;
  serverId: string;
  screenId: string;
}) {
  const select = useCallback(
    (next: string) => selectScreen(serverId, next),
    [selectScreen, serverId],
  );
  return (
    <PluginSettingsContent
      serverId={serverId}
      pluginId={pluginId}
      screenId={screenId}
      onSelectScreen={select}
    />
  );
}

/** A plugin's settings, one card per host. With one configured host, just its settings. */
export function PluginPageSettingsCards({
  settings,
  named,
  titled = false,
}: {
  settings: PluginPageSettings;
  /** Whether to say which host each card is for. */
  named: boolean;
  /** Whether the cards say they are settings, where no tab does. */
  titled?: boolean;
}) {
  const { t } = useTranslation();
  if (!named)
    return settings.hosts.map(({ host, screenId }) => (
      <HostSettingsContent
        key={host.serverId}
        settings={settings}
        serverId={host.serverId}
        screenId={screenId}
      />
    ));
  return (
    <View style={styles.cards}>
      {settings.hosts.map(({ host, screenId }) => (
        <SettingsCard key={host.serverId} testID={`plugin-settings-${host.serverId}`}>
          <View>
            <SettingsCardHeader>
              {titled ? (
                <Text style={settingsStyles.sectionHeaderTitle}>
                  {t("settings.plugins.gallery.page.tabs.settings")}
                </Text>
              ) : null}
              <View style={styles.host}>
                <HostStatusIcon serverId={host.serverId} backdrop="surface1" />
                <Text style={[settingsStyles.sectionHeaderTitle, styles.name]} numberOfLines={1}>
                  {host.label}
                </Text>
              </View>
            </SettingsCardHeader>
            <NestedSettingsCards>
              <HostSettingsContent
                settings={settings}
                serverId={host.serverId}
                screenId={screenId}
              />
            </NestedSettingsCards>
          </View>
        </SettingsCard>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  cards: { gap: theme.spacing[4] },
  host: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  name: { flexShrink: 1 },
}));
