import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { MenuHeader } from "@/components/headers/menu-header";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import { SearchField } from "@/components/ui/search-field";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { useIsCompactFormFactor } from "@/constants/layout";
import { BrowseTab } from "./browse-tab";
import { HostFailedAlert, HostsUnavailable } from "./host-states";
import { InstallPluginSheet } from "./install-sheet";
import { listingInstallChoice, type InstallTarget } from "./install-target";
import { InstalledTab } from "./installed-tab";
import { PluginGalleryMenu } from "./menus";
import {
  directoryHost,
  hostsHaveSettled,
  manageableHosts,
  pluginsAcrossHosts,
  readyHosts,
  type PluginHost,
} from "./plugin-hosts";
import { PluginHostFilter } from "./plugin-host-filter";
import { PluginsOffAlert } from "./plugins-off-alert";
import { usePluginDirectory, usePrefetchPluginListing } from "./queries";
import { choosePluginHost } from "./scope-store";
import { usePluginGallery, type PluginGallery } from "./use-plugin-gallery";

type GalleryTab = "installed" | "browse";

/**
 * Plugins: what is installed on the shown hosts and the directory to add more, behind one switch.
 * Opens on Installed when something is installed, otherwise on Browse.
 */
export function PluginsScreen() {
  const { t } = useTranslation();
  const gallery = usePluginGallery();
  useEffect(() => {
    preloadMarkdownParser();
  }, []);
  const menu = useMemo(() => gallery && <PluginGalleryMenu gallery={gallery} />, [gallery]);
  return (
    <View style={styles.container}>
      <MenuHeader title={t("sidebar.plugins.title")} rightContent={menu} />
      {gallery ? <PluginsScreenBody gallery={gallery} /> : null}
    </View>
  );
}

function useGalleryTabs(installedCount: number | null) {
  const { t } = useTranslation();
  return useMemo(
    () => [
      {
        value: "installed" as const,
        label:
          installedCount === null
            ? t("settings.plugins.gallery.tabs.installed")
            : t("settings.plugins.gallery.tabs.installedCount", { count: installedCount }),
        testID: "plugin-tab-installed",
      },
      {
        value: "browse" as const,
        label: t("settings.plugins.gallery.tabs.browse"),
        testID: "plugin-tab-browse",
      },
    ],
    [installedCount, t],
  );
}

/** Which tab shows. The directory is for installing, so it needs a shown host to install on. */
function useGalleryTab(shown: readonly PluginHost[], installedCount: number) {
  const [chosenTab, setChosenTab] = useState<GalleryTab | null>(null);
  const ready = readyHosts(shown).length > 0;
  const canBrowse = manageableHosts(shown).length > 0;
  // The opening tab is chosen once, so installing the first plugin does not move the user off Browse.
  if (chosenTab === null && ready && hostsHaveSettled(shown))
    setChosenTab(installedCount === 0 && canBrowse ? "browse" : "installed");
  const tab: GalleryTab = (canBrowse ? chosenTab : null) ?? "installed";
  return { tab, setTab: setChosenTab, canBrowse, opened: ready && chosenTab !== null };
}

/** What the shown hosts need from the user, above the tab. */
function HostAlerts({ gallery, installedTab }: { gallery: PluginGallery; installedTab: boolean }) {
  const { scope, shown } = gallery;
  const failed = scope.kind === "all" ? shown.filter((host) => host.state === "failed") : [];
  return (
    <>
      {installedTab
        ? shown.map((host) => <PluginsOffAlert key={host.serverId} host={host} />)
        : null}
      {failed.map((host) => (
        <View key={host.serverId} style={styles.alert}>
          <HostFailedAlert host={host} named />
        </View>
      ))}
    </>
  );
}

function PluginsScreenBody({ gallery }: { gallery: PluginGallery }) {
  const { t, i18n } = useTranslation();
  const compact = useIsCompactFormFactor();
  const insets = useSafeAreaInsets();
  const { hosts, scope, shown } = gallery;
  const readerId = directoryHost(hosts, scope)?.serverId ?? "";
  const directory = usePluginDirectory(readerId);
  const prepareOpen = usePrefetchPluginListing(readerId);
  const [query, setQuery] = useState("");
  const [installTarget, setInstallTarget] = useState<InstallTarget | null>(null);

  const installed = useMemo(() => pluginsAcrossHosts(shown), [shown]);
  const { tab, setTab, canBrowse, opened } = useGalleryTab(shown, installed.length);
  const tabs = useGalleryTabs(opened ? installed.length : null);

  const listings = useMemo(
    () => new Map((directory.query.data?.plugins ?? []).map((listing) => [listing.id, listing])),
    [directory.query.data],
  );
  const installedDirectory = useMemo(
    () => ({ serverId: readerId, listings }),
    [listings, readerId],
  );
  const browse = useCallback(() => setTab("browse"), [setTab]);
  const installListing = useCallback(
    (listing: PluginListing, targets?: readonly PluginHost[]) =>
      setInstallTarget({
        kind: "plugins",
        plugins: [listingInstallChoice({ serverId: readerId, listing }, i18n.language)],
        serverIds: targets?.map((host) => host.serverId),
      }),
    [i18n.language, readerId],
  );
  const closeInstall = useCallback(() => setInstallTarget(null), []);

  let content = <HostsUnavailable gallery={gallery} />;
  if (opened) {
    content =
      tab === "installed" ? (
        <InstalledTab
          gallery={gallery}
          directory={installedDirectory}
          query={query}
          onBrowse={canBrowse ? browse : undefined}
          onInstall={setInstallTarget}
          onPrepareOpen={prepareOpen}
        />
      ) : (
        <BrowseTab
          gallery={gallery}
          directory={directory}
          query={query}
          onInstall={installListing}
          onPrepareOpen={prepareOpen}
        />
      );
  }

  const gutter = compact ? styles.gutterCompact : styles.gutterWide;
  const contentStyle = useMemo(
    () => [styles.scrollContent, gutter, { paddingBottom: insets.bottom + BODY_BOTTOM }],
    [gutter, insets.bottom],
  );
  return (
    <View style={styles.body}>
      <View style={[styles.toolbar, gutter]}>
        <View style={styles.toolbarControls}>
          {hosts.length > 1 ? (
            <PluginHostFilter
              hosts={hosts}
              selected={scope.kind === "host" ? scope.host.serverId : null}
              onSelect={choosePluginHost}
            />
          ) : null}
          {canBrowse ? (
            <SegmentedControl
              options={tabs}
              value={tab}
              onValueChange={setTab}
              testID="plugin-tabs"
            />
          ) : null}
        </View>
        <View style={compact ? styles.searchCompact : styles.search}>
          <SearchField
            fullWidth
            value={query}
            onChangeText={setQuery}
            placeholder={
              tab === "installed"
                ? t("settings.plugins.gallery.search.installed")
                : t("settings.plugins.gallery.search.browse")
            }
            clearAccessibilityLabel={t("settings.plugins.gallery.search.clear")}
            testID="plugin-search"
          />
        </View>
      </View>
      <ScrollView
        // Each tab is its own list, so it starts at its top.
        key={tab}
        style={styles.scroll}
        contentContainerStyle={contentStyle}
        keyboardShouldPersistTaps="handled"
        testID="plugins-scroll"
      >
        <HostAlerts gallery={gallery} installedTab={tab === "installed"} />
        {content}
      </ScrollView>
      {installTarget ? (
        <InstallPluginSheet gallery={gallery} target={installTarget} onClose={closeInstall} />
      ) : null}
    </View>
  );
}

const BODY_BOTTOM = 24;

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, backgroundColor: theme.colors.surface0 },
  body: { flex: 1, minHeight: 0 },
  gutterCompact: { paddingHorizontal: theme.spacing[3] },
  gutterWide: { paddingHorizontal: theme.spacing[6] },
  toolbar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingTop: theme.spacing[4],
    // Rows scroll out of sight before they reach the controls.
    paddingBottom: theme.spacing[3],
  },
  toolbarControls: {
    flexShrink: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  // Ends the row, and takes a row of its own when the filters leave it too little room.
  // The field grows along its parent, so its parent is a row. In a column it grows taller.
  search: {
    flexDirection: "row",
    flexGrow: 1,
    flexBasis: 240,
    maxWidth: 420,
    marginLeft: "auto",
  },
  searchCompact: { flexDirection: "row", width: "100%" },
  scroll: { flex: 1, minHeight: 0 },
  scrollContent: { flexGrow: 1, paddingTop: theme.spacing[3] },
  alert: { marginBottom: theme.spacing[6] },
}));
