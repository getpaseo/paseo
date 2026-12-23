import { router } from "expo-router";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PageLayout } from "@/components/page-layout";
import { SettingsBackLink } from "@/components/settings";
import { useIsCompactFormFactor } from "@/constants/layout";
import { buildPluginsRoute } from "@/utils/host-routes";
import { PluginHostFilter } from "./plugin-host-filter";
import type { PluginHost } from "./plugin-hosts";
import { PluginPage, type PluginPageSubject } from "./plugin-page";
import { PluginCatalogFeed } from "./queries";
import { buildPluginPageRoute } from "./routes";
import { choosePluginHost } from "./scope-store";
import { PluginPageSkeleton } from "./skeletons";
import { usePluginGallery, type PluginGallery } from "./use-plugin-gallery";

function backToPlugins() {
  router.dismissTo(buildPluginsRoute());
}

/** One plugin's page. An installed plugin's follows the host in its route, a listing's the filter. */
export function PluginScreen({ subject }: { subject: PluginPageSubject }) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const gallery = usePluginGallery(subject.kind === "installed" ? subject.serverId : undefined);
  const filter =
    gallery && gallery.hosts.length > 1 ? (
      <SubjectHostFilter gallery={gallery} subject={subject} hang={compact ? true : "end"} />
    ) : null;
  return (
    <PageLayout width="wide" onBack={backToPlugins} testID="plugin-page">
      {gallery?.hosts.map((host) => (
        <PluginCatalogFeed key={host.serverId} serverId={host.serverId} />
      ))}
      {compact ? (
        filter && <View style={styles.compactFilter}>{filter}</View>
      ) : (
        <View style={styles.top}>
          <SettingsBackLink
            label={t("settings.plugins.screens.backToPlugins")}
            onPress={backToPlugins}
          />
          {filter}
        </View>
      )}
      {gallery ? (
        // Tabs and settings belong to the host they were opened on.
        <PluginPage
          key={gallery.scope.kind === "host" ? gallery.scope.host.serverId : "all"}
          gallery={gallery}
          subject={subject}
          onBack={backToPlugins}
        />
      ) : (
        <PluginPageSkeleton />
      )}
    </PageLayout>
  );
}

/** The hosts this plugin can be looked at on. */
function useSubjectHosts(
  { hosts, plugins }: PluginGallery,
  subject: PluginPageSubject,
): readonly PluginHost[] {
  return useMemo(() => {
    if (subject.kind === "listing") return hosts;
    const copies = plugins.find((entry) => entry.id === subject.pluginId)?.copies ?? [];
    return hosts.filter(
      (host) =>
        host.serverId === subject.serverId ||
        copies.some((copy) => copy.host.serverId === host.serverId),
    );
  }, [hosts, plugins, subject]);
}

function SubjectHostFilter({
  gallery,
  subject,
  hang,
}: {
  gallery: PluginGallery;
  subject: PluginPageSubject;
  hang: true | "end";
}) {
  const hosts = useSubjectHosts(gallery, subject);
  const { scope } = gallery;
  const select = useCallback(
    (serverId: string | null) => {
      if (subject.kind === "listing") choosePluginHost(serverId);
      else if (serverId && serverId !== subject.serverId)
        router.replace(buildPluginPageRoute(serverId, subject.pluginId));
    },
    [subject],
  );
  return (
    <PluginHostFilter
      hosts={hosts}
      selected={scope.kind === "host" ? scope.host.serverId : null}
      includeAllHost={subject.kind === "listing"}
      hang={hang}
      onSelect={select}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  top: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: theme.spacing[4],
  },
  compactFilter: { marginBottom: theme.spacing[3] },
}));
