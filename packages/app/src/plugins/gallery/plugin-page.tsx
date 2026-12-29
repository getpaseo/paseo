import { router } from "expo-router";
import Download from "lucide-react-native/icons/download";
import { Fragment, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  Image,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import {
  pluginAuthorCount,
  pluginRevisions,
  selectRelatedPlugins,
  type PluginListing,
  type PluginListingDetail,
} from "@getpaseo/protocol/plugin-registry";
import { AttachmentLightbox, type ImageLightboxSource } from "@/components/attachment-lightbox";
import { ImageStepButton } from "@/components/image-step-button";
import { useMarkdownParserReady } from "@/components/markdown/parser-ready";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { PAGE_LAYOUT_WIDE_MAX_WIDTH } from "@/components/page-layout";
import { SettingsCard, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { pluginExecutionApprovals, usePluginExecutionDecision } from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import { usePluginCatalogStatus } from "@/plugins/registry";
import { useHostFeature } from "@/runtime/host-features";
import { usePanelStore } from "@/stores/panel-store";
import { SPACING } from "@/styles/theme";
import type { PluginDirectory } from "./directory";
import { usePluginActivity, type PluginActivity } from "./host-copy";
import { HostOfflineAlert } from "./host-states";
import { PluginHostsCard } from "./hosts-card";
import { ListingInstallControl } from "./install-control";
import { InstallPluginSheet } from "./install-sheet";
import { installedPluginChoice, listingInstallChoice, type InstallTarget } from "./install-target";
import {
  categoryLabel,
  formatInstallCount,
  listingAuthor,
  listingAuthorAvatar,
  listingImages,
  listingOverview,
  listingText,
} from "./listing";
import { PluginActionsMenu } from "./menus";
import type { PluginChange } from "./operations";
import {
  PluginPageSettingsCards,
  usePluginPageSettings,
  type PluginPageSettings,
  type PluginPageSubject,
} from "./page-settings";
import {
  describeHostFailures,
  findPlugin,
  hostIsLoading,
  hostsHaveSettled,
  type HostCopy,
  type PluginAcrossHosts,
  type PluginHost,
} from "./plugin-hosts";
import { AuthorAvatar, PluginTile } from "./plugin-row";
import { PluginScorecardTab, ScorecardGlanceCard } from "./plugin-scorecard";
import { AuthorCard, DetailsCard } from "./plugin-sidebar";
import { PluginUpdatesTab } from "./plugin-updates";
import { PluginsOffAlert } from "./plugins-off-alert";
import { useMergedPluginDirectory, usePluginListing } from "./queries";
import { RelatedPluginsSection } from "./related-plugins";
import { buildPluginListingRoute } from "./routes";
import { OverviewSkeleton, OverviewSkeletonBody, PluginPageSkeleton } from "./skeletons";
import type { PluginGallery } from "./use-plugin-gallery";
import { toErrorMessage } from "@/utils/error-messages";

const ThemedDownload = withUnistyles(Download);
const PLUGIN_PAGE_STACKED_WIDTH = 700;

/** Matches PageLayout width="wide" beside the sidebar so the first frame picks the final layout. */
function usePluginPageWidth(): number {
  const compact = useIsCompactFormFactor();
  const { width: windowWidth } = useWindowDimensions();
  const sidebarWidth = usePanelStore((state) =>
    state.desktop.agentListOpen ? state.sidebarWidth : 0,
  );
  const paneWidth = compact ? windowWidth : windowWidth - sidebarWidth;
  return Math.min(PAGE_LAYOUT_WIDE_MAX_WIDTH, paneWidth) - SPACING[4] * 2;
}

type PluginPageTab = "settings" | "overview" | "scorecard" | "updates" | "details";

/** Where the plugin is installed, and its listing. */
function useResolvedPlugin(gallery: PluginGallery, subject: PluginPageSubject) {
  const { hosts } = gallery;
  const entry = useMemo(() => findPlugin(gallery, subject), [gallery, subject]);
  // The route may name a host that was removed.
  const routeHost = hosts.find((host) => host.serverId === subject.serverId);
  // Two directories can list different plugins by one ID, so the host in the route answers first.
  const directory = useMergedPluginDirectory(
    routeHost ? [routeHost, ...hosts.filter((host) => host !== routeHost)] : hosts,
  );
  const listingId = subject.kind === "listing" ? subject.listingId : entry?.listingId;
  const source = listingId ? directory.readerOf(listingId) : undefined;
  const reader = source?.serverId;
  const detail = usePluginListing(reader ?? "", listingId);
  const listing = detail.data ?? source?.listing;
  const detailLoading = detail.isLoading || (!reader && directory.pending);
  const hostLoading =
    subject.kind === "installed" && routeHost ? hostIsLoading(routeHost) : !hostsHaveSettled(hosts);
  return {
    routeHost,
    entry,
    reader,
    listingId,
    listing,
    detail: detail.data,
    detailLoading,
    detailError: detail.error,
    directory,
    reviewPolicyUrl: source?.registry?.reviewPolicyUrl,
    loading: (hostLoading && !entry) || (subject.kind === "listing" && detailLoading && !listing),
  };
}

function UpdateButton({
  gallery,
  copy,
  activity,
}: {
  gallery: PluginGallery;
  copy: HostCopy;
  activity: PluginActivity;
}) {
  const { t } = useTranslation();
  const { commands } = gallery;
  const update = useCallback(() => commands.update([copy]), [commands, copy]);
  if (!copy.update) return null;
  const updating = activity.run.progress?.kind === "update";
  let label = t("settings.plugins.gallery.actions.update");
  if (updating) label = t("settings.plugins.gallery.actions.updating");
  else if (activity.updateError) label = t("settings.plugins.gallery.actions.retry");
  return (
    <Button variant="outline" onPress={update} loading={updating} testID="plugin-update">
      {label}
    </Button>
  );
}

function InstalledControls({
  gallery,
  copy,
  activity,
  listing,
  onRemoved,
}: {
  gallery: PluginGallery;
  copy: HostCopy;
  activity: PluginActivity;
  listing?: PluginListing;
  onRemoved(): void;
}) {
  const { t } = useTranslation();
  const { commands } = gallery;
  const { host, plugin } = copy;
  const name = pluginDisplayName(plugin);
  const pendingAction = activity.run.progress?.kind;
  const change = useCallback(
    (action: PluginChange) => commands.change(action, [copy]),
    [commands, copy],
  );
  const toggle = useCallback(
    (enabled: boolean) => change(enabled ? "enable" : "disable"),
    [change],
  );
  const remove = useCallback(async () => {
    if (await commands.remove([copy])) onRemoved();
  }, [commands, copy, onRemoved]);
  return (
    <View style={styles.controls}>
      <UpdateButton gallery={gallery} copy={copy} activity={activity} />
      <Switch
        value={plugin.enabled}
        onValueChange={toggle}
        disabled={pendingAction !== undefined || host.state !== "ready" || !host.canManage}
        accessibilityLabel={`${name}: ${t(
          plugin.enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable",
        )}`}
      />
      <PluginActionsMenu
        serverId={host.serverId}
        plugin={plugin}
        canManage={host.canManage}
        listing={listing}
        repositoryUrl={listing?.repository.url}
        pendingAction={pendingAction}
        onChange={change}
        onRemove={remove}
      />
    </View>
  );
}

const MEDIA_HEIGHT = 180;
const MEDIA_ASPECT_RATIO = 16 / 10;
const MEDIA_STEP = MEDIA_HEIGHT * MEDIA_ASPECT_RATIO + SPACING[3];

function MediaImage({ url, onOpen }: { url: string; onOpen(url: string): void }) {
  const { t } = useTranslation();
  const source = useMemo(() => ({ uri: url }), [url]);
  const open = useCallback(() => onOpen(url), [onOpen, url]);
  return (
    <PressHighlight
      accessibilityRole="button"
      accessibilityLabel={t("settings.plugins.gallery.details.openImage")}
      onPress={open}
      style={styles.media}
    >
      <Image source={source} style={styles.mediaImage} resizeMode="cover" />
    </PressHighlight>
  );
}

/** The listing's screenshots in a row, with an arrow on each side that has more to show. */
function MediaStrip({ urls }: { urls: string[] }) {
  const [openUrl, setOpenUrl] = useState<string | null>(null);
  const image = useMemo<ImageLightboxSource | null>(
    () => (openUrl === null ? null : { type: "uri", uri: openUrl }),
    [openUrl],
  );
  const close = useCallback(() => setOpenUrl(null), []);
  const stepImage = useCallback(
    (step: number) =>
      setOpenUrl((url) =>
        url === null ? null : urls[(urls.indexOf(url) + step + urls.length) % urls.length],
      ),
    [urls],
  );
  const previousImage = useCallback(() => stepImage(-1), [stepImage]);
  const nextImage = useCallback(() => stepImage(1), [stepImage]);

  const scrollRef = useRef<ScrollView>(null);
  const metrics = useRef({ offset: 0, viewport: 0, content: 0 });
  const [hasPrevious, setHasPrevious] = useState(false);
  const [hasNext, setHasNext] = useState(false);
  const measure = useCallback((change: Partial<typeof metrics.current>) => {
    Object.assign(metrics.current, change);
    const { offset, viewport, content } = metrics.current;
    setHasPrevious(offset > 1);
    setHasNext(viewport > 0 && offset + viewport < content - 1);
  }, []);
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => measure({ viewport: event.nativeEvent.layout.width }),
    [measure],
  );
  const onContentSizeChange = useCallback((content: number) => measure({ content }), [measure]);
  const onScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) =>
      measure({ offset: event.nativeEvent.contentOffset.x }),
    [measure],
  );
  const scrollImages = useCallback((direction: 1 | -1) => {
    const { offset, viewport } = metrics.current;
    const distance = Math.max(1, Math.floor(viewport / MEDIA_STEP)) * MEDIA_STEP;
    scrollRef.current?.scrollTo({
      x: Math.max(0, offset + direction * distance),
      animated: true,
    });
  }, []);
  const scrollPrevious = useCallback(() => scrollImages(-1), [scrollImages]);
  const scrollNext = useCallback(() => scrollImages(1), [scrollImages]);

  if (urls.length === 0) return null;
  const steps = urls.length > 1;
  return (
    <View style={styles.mediaStrip}>
      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        onLayout={onLayout}
        onContentSizeChange={onContentSizeChange}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={styles.mediaRow}
      >
        {urls.map((url) => (
          <MediaImage key={url} url={url} onOpen={setOpenUrl} />
        ))}
      </ScrollView>
      {hasPrevious ? (
        <ImageStepButton
          direction="previous"
          onPress={scrollPrevious}
          testID="plugin-media-previous"
        />
      ) : null}
      {hasNext ? (
        <ImageStepButton direction="next" onPress={scrollNext} testID="plugin-media-next" />
      ) : null}
      <AttachmentLightbox
        source={image}
        onClose={close}
        onPrevious={steps ? previousImage : undefined}
        onNext={steps ? nextImage : undefined}
      />
    </View>
  );
}

interface PluginPageModel {
  name: string;
  description?: string;
  authorName?: string;
  authorAvatar?: string;
  installs?: number;
  /** Whether each badge holds on every host that has it. */
  required: boolean;
  failed: boolean;
  /** Why it does not run, and why the last install or update failed. */
  errors: readonly string[];
  overview?: string;
}

function usePluginPageModel({
  gallery,
  subject,
  entry,
  listing,
  detail,
  activity,
}: {
  gallery: PluginGallery;
  subject: PluginPageSubject;
  entry?: PluginAcrossHosts;
  listing?: PluginListing;
  detail?: PluginListingDetail;
  activity: PluginActivity;
}): PluginPageModel {
  const { i18n } = useTranslation();
  const copies = entry?.copies ?? [];
  const text = listing ? listingText(listing, i18n.language) : undefined;
  const failures = copies.flatMap(({ host, error }) =>
    error ? [{ serverId: host.serverId, error }] : [],
  );
  const failure = describeHostFailures(failures, gallery.hosts);
  return {
    name: entry ? pluginDisplayName(entry.plugin) : (text?.name ?? subjectId(subject)),
    description: text?.description ?? entry?.plugin.description,
    authorName: listing ? listingAuthor(listing) : undefined,
    authorAvatar: listing ? listingAuthorAvatar(listing) : undefined,
    installs: listing?.installs,
    required: copies.length > 0 && copies.every((copy) => copy.plugin.required),
    failed: copies.length > 0 && copies.every((copy) => copy.error !== undefined),
    errors: [failure, activity.installError, activity.updateError].flatMap((item) => item || []),
    overview: detail && listingOverview(detail, i18n.language),
  };
}

function subjectId(subject: PluginPageSubject): string {
  return subject.kind === "listing" ? subject.listingId : subject.pluginId;
}

/**
 * The page's own controls. With several hosts, those of an installed plugin are on each host's row,
 * and only the plugin's links are left.
 */
function PageControls({
  gallery,
  entry,
  activity,
  listing,
  displayName,
  onInstall,
  onRemoved,
}: {
  gallery: PluginGallery;
  entry?: PluginAcrossHosts;
  activity: PluginActivity;
  listing?: PluginListing;
  displayName: string;
  onInstall(hosts?: readonly PluginHost[]): void;
  onRemoved(): void;
}) {
  const install = useCallback(() => onInstall(), [onInstall]);
  if (entry && gallery.hosts.length === 1)
    return (
      <InstalledControls
        gallery={gallery}
        copy={entry.copies[0]!}
        activity={activity}
        listing={listing}
        onRemoved={onRemoved}
      />
    );
  if (!listing) return null;
  const links = (
    <PluginActionsMenu serverId="" canManage={false} listing={listing} displayName={displayName} />
  );
  if (entry) return links;
  return (
    <View style={styles.installRow}>
      <ListingInstallControl gallery={gallery} listing={listing} onInstall={install} primary />
      {links}
    </View>
  );
}

function PageBadges({ model }: { model: PluginPageModel }) {
  const { t } = useTranslation();
  return (
    <>
      {model.required ? (
        <StatusBadge label={t("settings.plugins.status.required")} variant="muted" size="xs" />
      ) : null}
      {model.failed ? (
        <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
      ) : null}
    </>
  );
}

function PluginIdentityHeader({
  listing,
  model,
}: {
  listing: PluginListing;
  model: PluginPageModel;
}) {
  return (
    <View style={styles.identityHeader}>
      <PluginTile name={model.name} icon={listing.icon} size="lg" />
      <View style={styles.identity}>
        <View style={styles.nameRow}>
          <Text style={styles.name} numberOfLines={2} testID="plugin-page-name">
            {model.name}
          </Text>
          <PageBadges model={model} />
        </View>
        <View style={styles.authorStatRow}>
          {model.authorAvatar ? <AuthorAvatar url={model.authorAvatar} /> : null}
          {model.authorName ? (
            <Text style={styles.subline} numberOfLines={1}>
              {model.authorName}
            </Text>
          ) : null}
          {model.installs !== undefined ? (
            <>
              <Text style={styles.sep}>·</Text>
              <View style={styles.installsInline}>
                <ThemedDownload size={12} uniProps={foregroundIconColorMapping} />
                <Text style={styles.installsValue}>{formatInstallCount(model.installs)}</Text>
              </View>
            </>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function PluginTabPanel({
  activeTab,
  plugin,
  listing,
  detail,
  reviewPolicyUrl,
  scorecardsSupported,
  overviewLoading,
  markdownReady,
  model,
  settings,
  categoryLabels,
  authorPluginCount,
}: {
  activeTab: PluginPageTab;
  plugin?: PluginListItem;
  listing: PluginListing;
  detail?: PluginListingDetail;
  reviewPolicyUrl?: string;
  scorecardsSupported: boolean;
  overviewLoading: boolean;
  markdownReady: boolean;
  model: PluginPageModel;
  settings: ReactNode;
  categoryLabels: readonly string[];
  authorPluginCount: number;
}) {
  const { t } = useTranslation();
  if (activeTab === "settings") return settings;
  if (activeTab === "scorecard" || activeTab === "updates") {
    // Until the listing's host is known, neither is what it supports.
    if (overviewLoading && !detail) return <OverviewSkeleton />;
    if (!scorecardsSupported) {
      return (
        <Alert
          size="sm"
          variant="info"
          title={t("settings.plugins.gallery.page.updateHostRequired")}
        />
      );
    }
    if (activeTab === "updates") return <PluginUpdatesTab listing={listing} detail={detail} />;
    return (
      <PluginScorecardTab listing={listing} detail={detail} reviewPolicyUrl={reviewPolicyUrl} />
    );
  }
  if (activeTab === "details") {
    return (
      <View style={styles.detailsStack}>
        <DetailsCard
          plugin={plugin}
          listing={listing}
          detail={detail}
          categories={categoryLabels}
        />
        <AuthorCard listing={listing} authorPluginCount={authorPluginCount} />
      </View>
    );
  }
  // Keep one SettingsCard mounted and hold the skeleton until both the README and the web
  // Markdown WASM parser are ready so the card never collapses to an empty box between frames.
  const showOverview = Boolean(model.overview && markdownReady);
  const showOverviewSkeleton = overviewLoading || Boolean(model.overview && !markdownReady);
  if (!showOverview && !showOverviewSkeleton) return null;
  return (
    <SettingsCard>
      {showOverview && model.overview ? (
        <View style={styles.overview}>
          <MarkdownRenderer
            text={model.overview}
            destinations="https"
            forgeShorthand={false}
            softBreaks="join"
          />
        </View>
      ) : (
        <OverviewSkeletonBody />
      )}
    </SettingsCard>
  );
}

function PluginClientBlockedAlert({
  copy: {
    host: { serverId, label },
    plugin,
  },
  named,
}: {
  copy: HostCopy;
  named: boolean;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const decision = usePluginExecutionDecision(serverId, plugin.id);
  const allow = useCallback(() => {
    pluginExecutionApprovals.setDecision(serverId, plugin.id, "approved");
    toast.show(
      t("settings.plugins.clientExecution.allowedToast", { name: pluginDisplayName(plugin) }),
      { variant: "success" },
    );
  }, [plugin, serverId, t, toast]);
  if (!plugin.enabled || decision !== "declined") return null;
  const title = t("settings.plugins.clientExecution.blockedTitle");
  return (
    <View style={styles.block}>
      <Alert
        size="sm"
        variant="warning"
        title={named ? `${label}: ${title}` : title}
        description={t("settings.plugins.clientExecution.blockedDescription")}
        testID="plugin-client-blocked-alert"
      >
        <Button variant="outline" onPress={allow} testID="plugin-client-execution-allow">
          {t("settings.plugins.clientExecution.allowAction")}
        </Button>
      </Alert>
    </View>
  );
}

/** What stops the plugin from working, and why the last install or update failed. */
function PluginPageAlerts({
  gallery,
  entry,
  model,
}: {
  gallery: PluginGallery;
  entry?: PluginAcrossHosts;
  model: PluginPageModel;
}) {
  const copies = entry?.copies ?? [];
  const offline = copies.find((copy) => copy.host.state === "offline");
  return (
    <>
      {offline ? (
        <View style={styles.block}>
          <HostOfflineAlert host={offline.host} />
        </View>
      ) : null}
      {copies.map((copy) => (
        <Fragment key={copy.host.serverId}>
          <PluginsOffAlert host={copy.host} />
          <PluginClientBlockedAlert copy={copy} named={gallery.hosts.length > 1} />
        </Fragment>
      ))}
      {model.description ? <Text style={styles.description}>{model.description}</Text> : null}
      {model.errors.map((error) => (
        <View key={error} style={styles.block}>
          <Alert size="sm" variant="error" title={error} />
        </View>
      ))}
    </>
  );
}

/** Under a plugin's name when no directory describes it: its ID, or the hosts whose disk it is on. */
function UnlistedSubline({ entry, multiHost }: { entry: PluginAcrossHosts; multiHost: boolean }) {
  const { t } = useTranslation();
  const { id, plugin, source, copies } = entry;
  const local = multiHost && !source;
  if (!local && (!plugin.name || plugin.name === id)) return null;
  const where = copies.map((copy) => copy.host.label).join(", ");
  return (
    <Text style={styles.subline} numberOfLines={1}>
      {local ? `${t("settings.plugins.gallery.hosts.local")} · ${where}` : id}
    </Text>
  );
}

function UnlistedPluginView({
  stacked,
  entry,
  model,
  controls,
  alerts,
  hostsCard,
  settings,
}: {
  stacked: boolean;
  entry?: PluginAcrossHosts;
  model: PluginPageModel;
  controls: ReactNode;
  alerts: ReactNode;
  hostsCard: ReactNode;
  settings: ReactNode;
}) {
  const { t } = useTranslation();
  const details = <DetailsCard plugin={entry?.plugin} />;
  const header = (
    <>
      <View style={styles.localHeader}>
        <PluginTile name={model.name} size="lg" />
        <View style={styles.identity}>
          <View style={styles.nameRow}>
            <Text style={styles.name} numberOfLines={1} testID="plugin-page-name">
              {model.name}
            </Text>
            <PageBadges model={model} />
          </View>
          {entry ? <UnlistedSubline entry={entry} multiHost={Boolean(hostsCard)} /> : null}
        </View>
        {controls}
      </View>
      {alerts}
    </>
  );
  if (hostsCard && settings && !stacked)
    return (
      <View>
        {header}
        <View style={styles.twoCol}>
          <View style={styles.main}>{settings}</View>
          <View style={styles.sidebar}>
            {hostsCard}
            {details}
          </View>
        </View>
      </View>
    );
  if (hostsCard)
    return (
      <View>
        {header}
        <View style={styles.stack}>
          {hostsCard}
          {settings}
          {details}
        </View>
      </View>
    );
  return (
    <View>
      {header}
      {settings}
      <SettingsSection title={t("settings.plugins.gallery.sections.details")}>
        {details}
      </SettingsSection>
    </View>
  );
}

function usePluginPageTabs({
  listing,
  detail,
  detailLoading,
  hasSettings,
  stacked,
}: {
  listing?: PluginListing;
  detail?: PluginListingDetail;
  detailLoading: boolean;
  hasSettings: boolean;
  stacked: boolean;
}) {
  const { t } = useTranslation();
  const revisionCount = listing ? pluginRevisions(detail ?? listing).length : 0;
  return useMemo<SegmentedControlOption<PluginPageTab>[]>(() => {
    if (!listing) return [];
    const options: SegmentedControlOption<PluginPageTab>[] = [];
    if (hasSettings) {
      options.push({
        value: "settings",
        label: t("settings.plugins.gallery.page.tabs.settings"),
        testID: "plugin-page-tab-settings",
      });
    }
    options.push(
      {
        value: "overview",
        label: t("settings.plugins.gallery.page.tabs.overview"),
        testID: "plugin-page-tab-overview",
      },
      {
        value: "scorecard",
        label: t("settings.plugins.gallery.page.tabs.scorecard"),
        testID: "plugin-page-tab-scorecard",
      },
      {
        value: "updates",
        label:
          stacked || detailLoading
            ? t("settings.plugins.gallery.page.tabs.updates")
            : t("settings.plugins.gallery.page.tabs.updatesCount", { count: revisionCount }),
        testID: "plugin-page-tab-updates",
      },
    );
    if (stacked) {
      options.push({
        value: "details",
        label: t("settings.plugins.gallery.page.tabs.details"),
        testID: "plugin-page-tab-details",
      });
    }
    return options;
  }, [detailLoading, hasSettings, listing, revisionCount, stacked, t]);
}

function ListedPluginLayout({
  stacked,
  listing,
  plugin,
  detail,
  reviewPolicyUrl,
  scorecardsSupported,
  overviewLoading,
  markdownReady,
  model,
  controls,
  alerts,
  hostsCard,
  settings,
  tabs,
  activeTab,
  onTabChange,
  onOpenScorecard,
  categoryLabels,
  authorPluginCount,
}: {
  stacked: boolean;
  listing: PluginListing;
  /** The only host's copy. Several hosts can differ, so their rows have the versions. */
  plugin?: PluginListItem;
  detail?: PluginListingDetail;
  reviewPolicyUrl?: string;
  scorecardsSupported: boolean;
  overviewLoading: boolean;
  markdownReady: boolean;
  model: PluginPageModel;
  controls: ReactNode;
  alerts: ReactNode;
  hostsCard: ReactNode;
  settings: ReactNode;
  tabs: SegmentedControlOption<PluginPageTab>[];
  activeTab: PluginPageTab;
  onTabChange(tab: PluginPageTab): void;
  onOpenScorecard(): void;
  categoryLabels: readonly string[];
  authorPluginCount: number;
}) {
  const { i18n } = useTranslation();
  const hero = (
    <>
      <View style={styles.heroHeader}>
        <View style={styles.heroIdentity}>
          <PluginIdentityHeader listing={listing} model={model} />
        </View>
        {controls}
      </View>
      {alerts}
      <MediaStrip urls={listingImages(listing, i18n.language)} />
    </>
  );

  const panel = (
    <PluginTabPanel
      activeTab={activeTab}
      plugin={plugin}
      listing={listing}
      detail={detail}
      reviewPolicyUrl={reviewPolicyUrl}
      scorecardsSupported={scorecardsSupported}
      overviewLoading={overviewLoading}
      markdownReady={markdownReady}
      model={model}
      settings={settings}
      categoryLabels={categoryLabels}
      authorPluginCount={authorPluginCount}
    />
  );

  if (stacked) {
    return (
      <View>
        {hero}
        <View style={styles.stack}>
          {hostsCard}
          <ScorecardGlanceCard
            listing={listing}
            detail={detail}
            active={activeTab === "scorecard"}
            inline
            onPress={onOpenScorecard}
          />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.compactTabScroll}
          >
            <SegmentedControl
              options={tabs}
              value={activeTab}
              onValueChange={onTabChange}
              testID="plugin-page-tabs"
            />
          </ScrollView>
          {panel}
        </View>
      </View>
    );
  }

  return (
    <View>
      {hero}
      <View style={styles.twoCol}>
        <View style={styles.main}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabBar}>
            <SegmentedControl
              options={tabs}
              value={activeTab}
              onValueChange={onTabChange}
              testID="plugin-page-tabs"
            />
          </ScrollView>
          {panel}
        </View>

        <View style={styles.sidebar}>
          {hostsCard}
          <ScorecardGlanceCard
            listing={listing}
            detail={detail}
            active={activeTab === "scorecard"}
            onPress={onOpenScorecard}
          />
          <DetailsCard
            plugin={plugin}
            listing={listing}
            detail={detail}
            categories={categoryLabels}
          />
          <AuthorCard listing={listing} authorPluginCount={authorPluginCount} />
        </View>
      </View>
    </View>
  );
}

function useListingDirectoryFacts(
  listing: PluginListing | undefined,
  directory: PluginDirectory | undefined,
) {
  const relatedPlugins = useMemo(
    () => (listing && directory ? selectRelatedPlugins(directory.plugins, listing, 6) : []),
    [directory, listing],
  );
  const authorPluginCount = useMemo(() => {
    if (!listing || !directory) return 1;
    return pluginAuthorCount(directory.plugins, listing.id.split("/")[0]);
  }, [directory, listing]);
  const categoryLabels = useMemo(
    () =>
      listing && directory ? listing.categories.map((slug) => categoryLabel(directory, slug)) : [],
    [directory, listing],
  );
  return { relatedPlugins, authorPluginCount, categoryLabels };
}

/** The tab chosen on the page, or the one it opens on. */
function usePluginPageTab(tabs: readonly { value: PluginPageTab }[], opensOnSettings: boolean) {
  const [chosenTab, setChosenTab] = useState<PluginPageTab | null>(null);
  const chosen = tabs.find((option) => option.value === chosenTab)?.value;
  return { activeTab: chosen ?? (opensOnSettings ? "settings" : "overview"), setChosenTab };
}

function PluginNotFound({ host, error }: { host: PluginHost | undefined; error: unknown }) {
  const { t } = useTranslation();
  if (host?.state === "offline") return <HostOfflineAlert host={host} />;
  return (
    <Alert
      size="sm"
      variant="warning"
      title={t("settings.plugins.gallery.missing")}
      description={error ? toErrorMessage(error) : undefined}
    />
  );
}

interface PluginPageProps {
  gallery: PluginGallery;
  subject: PluginPageSubject;
  onBack(): void;
}

type ResolvedPlugin = ReturnType<typeof useResolvedPlugin>;

/** The confirmation that opens before the plugin is installed on more hosts. */
function usePluginPageInstall({ entry, listing, detail, reader }: ResolvedPlugin) {
  const { i18n } = useTranslation();
  const [installTarget, setInstallTarget] = useState<InstallTarget | null>(null);
  const closeInstall = useCallback(() => setInstallTarget(null), []);
  const install = useCallback(
    (hosts?: readonly PluginHost[]) => {
      const plugin = listing
        ? listingInstallChoice({ serverId: reader, listing, detail }, i18n.language)
        : entry && installedPluginChoice(entry, { serverId: reader, listing }, i18n.language);
      const serverIds = hosts?.map((host) => host.serverId);
      if (plugin) setInstallTarget({ kind: "plugin", plugin, serverIds });
    },
    [detail, entry, i18n.language, listing, reader],
  );
  return { installTarget, install, closeInstall };
}

/** Once the last host's copy is gone, an installed plugin's page has nothing left to show. */
function useLeaveOnRemoved(
  subject: PluginPageSubject,
  { entry, listingId, reader }: ResolvedPlugin,
  onBack: () => void,
) {
  const elsewhere = (entry?.copies.length ?? 0) > 1;
  return useCallback(() => {
    if (subject.kind !== "installed" || elsewhere) return;
    if (listingId) router.replace(buildPluginListingRoute(listingId, reader));
    else onBack();
  }, [elsewhere, listingId, onBack, reader, subject.kind]);
}

/** The app's own list of plugins is still loading, and it may have settings for this page. */
function useIsWaitingForSettings(
  subject: PluginPageSubject,
  routeHost: PluginHost | undefined,
  hasContent: boolean,
): boolean {
  const catalogStatus = usePluginCatalogStatus(routeHost?.serverId);
  if (subject.kind === "listing" || hasContent || !routeHost) return false;
  return routeHost.state !== "offline" && catalogStatus === "loading";
}

/**
 * A plugin's page: identity, hosts, settings, overview, scorecard, updates, details, author, and
 * related plugins. Adapts between two-column wide desktop and single-column compact layouts. With
 * several configured hosts, each has a row with its controls and a card with its settings.
 */
export function PluginPage(props: PluginPageProps) {
  const { gallery, subject } = props;
  const resolved = useResolvedPlugin(gallery, subject);
  const { routeHost, entry, listing } = resolved;
  const settings = usePluginPageSettings(gallery.hosts, subject, entry);
  const hasContent = Boolean(entry || settings);
  const waitingForSettings = useIsWaitingForSettings(subject, routeHost, hasContent);
  if (resolved.loading || waitingForSettings) return <PluginPageSkeleton />;
  if (!hasContent && !listing)
    return <PluginNotFound host={routeHost} error={resolved.detailError} />;
  return <PluginPageContent {...props} resolved={resolved} settings={settings} />;
}

function PluginPageContent({
  gallery,
  subject,
  onBack,
  resolved,
  settings,
}: PluginPageProps & { resolved: ResolvedPlugin; settings: PluginPageSettings | undefined }) {
  const compact = useIsCompactFormFactor();
  const { entry, reader, listingId, listing, detail, detailLoading } = resolved;
  const directory = resolved.directory.index;
  const multiHost = gallery.hosts.length > 1;
  const markdownReady = useMarkdownParserReady({ enabled: Boolean(listing) });
  // COMPAT(pluginRegistryScorecards): added in v0.18.2, remove gate after 2027-06-01.
  const scorecardsSupported = useHostFeature(reader ?? "", "pluginRegistryScorecards");
  const activity = usePluginActivity(gallery, { listingId, pluginId: entry?.id }, entry);
  const model = usePluginPageModel({ gallery, subject, entry, listing, detail, activity });
  const { installTarget, install, closeInstall } = usePluginPageInstall(resolved);
  const narrow = useContainerWidthBelow(PLUGIN_PAGE_STACKED_WIDTH, {
    initialIsBelow: usePluginPageWidth() < PLUGIN_PAGE_STACKED_WIDTH,
  });
  const stacked = compact || narrow.isBelow;
  const detailPending = detailLoading && !detail;
  const onRemoved = useLeaveOnRemoved(subject, resolved, onBack);
  const facts = useListingDirectoryFacts(listing, directory);
  const tabs = usePluginPageTabs({
    listing,
    detail,
    detailLoading: detailPending,
    hasSettings: settings !== undefined,
    stacked,
  });
  const { activeTab, setChosenTab } = usePluginPageTab(
    tabs,
    subject.kind === "installed" && settings !== undefined,
  );
  const openScorecard = useCallback(() => setChosenTab("scorecard"), [setChosenTab]);

  const parts = {
    stacked,
    model,
    controls: (
      <PageControls
        gallery={gallery}
        entry={entry}
        activity={activity}
        listing={listing}
        displayName={model.name}
        onInstall={install}
        onRemoved={onRemoved}
      />
    ),
    alerts: <PluginPageAlerts gallery={gallery} entry={entry} model={model} />,
    // A plugin built into the app is on no host's list, and cannot be installed from one.
    hostsCard:
      multiHost && (entry || listing) ? (
        <PluginHostsCard
          gallery={gallery}
          entry={entry}
          listingId={listingId}
          run={activity.run}
          onInstall={install}
          onRemoved={onRemoved}
        />
      ) : null,
    settings: settings ? (
      <PluginPageSettingsCards settings={settings} named={multiHost} titled={!listing} />
    ) : null,
  };
  return (
    <View onLayout={narrow.onLayout}>
      {listing ? (
        <ListedPluginLayout
          {...parts}
          listing={listing}
          plugin={multiHost ? undefined : entry?.plugin}
          detail={detail}
          reviewPolicyUrl={resolved.reviewPolicyUrl}
          scorecardsSupported={scorecardsSupported}
          overviewLoading={detailLoading}
          markdownReady={markdownReady}
          tabs={tabs}
          activeTab={activeTab}
          onTabChange={setChosenTab}
          onOpenScorecard={openScorecard}
          categoryLabels={facts.categoryLabels}
          authorPluginCount={facts.authorPluginCount}
        />
      ) : (
        <UnlistedPluginView {...parts} entry={entry} />
      )}

      {listing && !detailPending && markdownReady ? (
        <RelatedPluginsSection plugins={facts.relatedPlugins} directory={resolved.directory} />
      ) : null}

      {installTarget ? (
        <InstallPluginSheet gallery={gallery} target={installTarget} onClose={closeInstall} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  twoCol: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[6],
  },
  sidebar: {
    width: 304,
    flexShrink: 0,
    gap: theme.spacing[4],
  },
  main: {
    flex: 1,
    minWidth: 0,
  },
  stack: {
    gap: theme.spacing[4],
  },
  heroHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    marginBottom: theme.spacing[4],
  },
  heroIdentity: {
    flex: 1,
    minWidth: 0,
  },
  localHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    marginBottom: theme.spacing[4],
  },
  identityHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  identity: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  nameRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[2] },
  name: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.medium,
  },
  authorStatRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1.5],
  },
  subline: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  sep: { color: theme.colors.foregroundExtraMuted, fontSize: theme.fontSize.sm },
  installsInline: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  installsValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  controls: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  installRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  tabBar: {
    flexGrow: 0,
    marginBottom: theme.spacing[4],
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  compactTabScroll: { flexGrow: 0 },
  description: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    marginBottom: theme.spacing[6],
  },
  block: { marginBottom: theme.spacing[4] },
  overview: { padding: theme.spacing[4] },
  mediaStrip: { marginBottom: theme.spacing[6] },
  mediaRow: { gap: theme.spacing[3] },
  media: {
    height: MEDIA_HEIGHT,
    aspectRatio: MEDIA_ASPECT_RATIO,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface2,
    overflow: "hidden",
  },
  mediaImage: { width: "100%", height: "100%" },
  detailsStack: { gap: theme.spacing[4] },
}));
