import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useQueryClient } from "@tanstack/react-query";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { pluginListQueryKey } from "@/plugins/plugin-list";
import { hostIsLoading, readyHosts, type PluginHost } from "./plugin-hosts";
import { choosePluginHost } from "./scope-store";
import type { PluginGallery } from "./use-plugin-gallery";
import { PluginRowsSkeleton } from "./skeletons";

/** A host whose plugins cannot be managed until it is back. */
export function HostOfflineAlert({ host, children }: { host: PluginHost; children?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <Alert
      size="md"
      variant="warning"
      title={t("settings.plugins.gallery.hosts.isOffline", { host: host.label })}
      description={t("settings.plugins.states.offlineDescription")}
      testID="plugin-host-offline"
    >
      {children}
    </Alert>
  );
}

function ShowHostButton({ host }: { host: PluginHost }) {
  const { t } = useTranslation();
  const show = useCallback(() => choosePluginHost(host.serverId), [host.serverId]);
  return (
    <Button variant="outline" onPress={show}>
      {t("settings.plugins.gallery.hosts.showHost", { host: host.label })}
    </Button>
  );
}

function showAllHosts() {
  choosePluginHost(null);
}

export function HostFailedAlert({ host, named }: { host: PluginHost; named: boolean }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const retry = useCallback(
    () => void queryClient.refetchQueries({ queryKey: pluginListQueryKey(host.serverId) }),
    [host.serverId, queryClient],
  );
  const title = t("settings.plugins.states.errorTitle");
  return (
    <Alert
      size="sm"
      variant="error"
      title={named ? `${host.label}: ${title}` : title}
      description={host.error}
    >
      <Button variant="outline" onPress={retry}>
        {t("settings.plugins.states.retry")}
      </Button>
    </Alert>
  );
}

function HostOutdatedAlert({ host, named }: { host: PluginHost; named: boolean }) {
  const { t } = useTranslation();
  const title = t("settings.plugins.states.updateTitle");
  return <Alert size="md" variant="warning" title={named ? `${host.label}: ${title}` : title} />;
}

/** Hosts that failed already have their own alert. */
function NoHostsReady({ hosts }: { hosts: readonly PluginHost[] }) {
  const { t } = useTranslation();
  if (hosts.every((host) => host.state === "offline"))
    return (
      <Alert
        size="md"
        variant="warning"
        title={t("settings.plugins.gallery.hosts.allOffline")}
        description={t("settings.plugins.gallery.hosts.allOfflineDescription")}
      />
    );
  return hosts
    .filter((host) => host.state === "unsupported")
    .map((host) => <HostOutdatedAlert key={host.serverId} host={host} named />);
}

/** What stands in for the plugins while no shown host has any to give. */
export function HostsUnavailable({ gallery }: { gallery: PluginGallery }) {
  const { t } = useTranslation();
  const { hosts, scope, shown } = gallery;
  if (shown.some(hostIsLoading)) return <PluginRowsSkeleton testID="plugin-list-loading" />;
  if (scope.kind === "all") return <NoHostsReady hosts={shown} />;
  const { host } = scope;
  if (host.state === "offline") {
    const [ready] = readyHosts(hosts);
    return (
      <HostOfflineAlert host={host}>
        {hosts.length > 1 ? (
          <>
            <Button variant="outline" onPress={showAllHosts} testID="plugin-show-all-hosts">
              {t("settings.plugins.gallery.hosts.showAll")}
            </Button>
            {ready ? <ShowHostButton host={ready} /> : null}
          </>
        ) : null}
      </HostOfflineAlert>
    );
  }
  if (host.state === "unsupported") return <HostOutdatedAlert host={host} named={false} />;
  return <HostFailedAlert host={host} named={false} />;
}

/** Which hosts a list leaves out, since it only covers the ones that are connected. */
export function OfflineHosts({ hosts }: { hosts: readonly PluginHost[] }) {
  const { t } = useTranslation();
  const offline = hosts.filter((host) => host.state === "offline");
  const [first] = offline;
  if (!first) return null;
  return (
    <View style={styles.offline} testID="plugin-hosts-offline">
      {offline.length === 1 ? <HostStatusIcon serverId={first.serverId} /> : null}
      <Text style={styles.offlineText} numberOfLines={1}>
        {offline.length === 1
          ? t("settings.plugins.gallery.hosts.isOffline", { host: first.label })
          : t("settings.plugins.gallery.hosts.manyOffline", { count: offline.length })}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  offline: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: theme.spacing[1.5] },
  offlineText: { flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
