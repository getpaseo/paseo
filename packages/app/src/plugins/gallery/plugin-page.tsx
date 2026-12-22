import { useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import Download from "lucide-react-native/icons/download";
import { useCallback, useMemo, useRef, useState } from "react";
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
import type { PluginListItem, PluginUpdatePreview } from "@getpaseo/protocol/messages";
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
import { SettingsBackLink, SettingsCard, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import { StatusBadge } from "@/components/ui/status-badge";
import { Switch } from "@/components/ui/switch";
import {
  SETTINGS_DESKTOP_DETAIL_MIN_WIDTH,
  SETTINGS_DESKTOP_SIDEBAR_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { useToast } from "@/contexts/toast-api-context";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { pluginExecutionApprovals, usePluginExecutionDecision } from "@/plugins/execution-approval";
import { pluginDisplayName } from "@/plugins/plugin-list";
import {
  useInstalledPlugin,
  usePluginCatalogStatus,
  usePluginEvaluationError,
} from "@/plugins/registry";
import { PluginSettingsContent } from "@/plugins/settings";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { SPACING } from "@/styles/theme";
import { usePluginActions, type PluginAction } from "./actions";
import { pluginErrorText } from "./error-text";
import { ListingInstallControl } from "./install-control";
import { InstallPluginSheet, type InstallTarget } from "./install-sheet";
import {
  categoryLabel,
  formatInstallCount,
  installedByListing,
  installedListingId,
  listingAuthor,
  listingAuthorAvatar,
  listingImages,
  listingOverview,
  listingText,
} from "./listing";
import { PluginActionsMenu } from "./menus";
import { updatePlugins, usePluginOperation, type PluginOperation } from "./operations";
import { AuthorAvatar, PluginTile } from "./plugin-row";
import { PluginScorecardTab, ScorecardGlanceCard } from "./plugin-scorecard";
import { AuthorCard, DetailsCard } from "./plugin-sidebar";
import { PluginUpdatesTab } from "./plugin-updates";
import { PluginsOffAlert } from "./plugins-off-alert";
import {
  useLivePluginList,
  usePluginDirectory,
  usePluginListing,
  usePluginUpdates,
} from "./queries";
import { RelatedPluginsSection } from "./related-plugins";
import { buildPluginListingRoute } from "./routes";
import { OverviewSkeleton, OverviewSkeletonBody, PluginPageSkeleton } from "./skeletons";

const ThemedDownload = withUnistyles(Download);
const PLUGIN_PAGE_STACKED_WIDTH = 700;

/** Matches PageLayout width="wide" inside SettingsScreen so the first frame picks the final layout. */
function estimatePluginPageWidth({
  windowWidth,
  compact,
}: {
  windowWidth: number;
  compact: boolean;
}): number {
  const paneWidth = compact
    ? windowWidth
    : Math.max(SETTINGS_DESKTOP_DETAIL_MIN_WIDTH, windowWidth - SETTINGS_DESKTOP_SIDEBAR_WIDTH);
  return Math.min(PAGE_LAYOUT_WIDE_MAX_WIDTH, paneWidth) - SPACING[4] * 2;
}

/** Which plugin the page is for: one installed on the host, or one listed in the directory. */
export type PluginPageSubject =
  | { kind: "installed"; pluginId: string; screenId?: string }
  | { kind: "listing"; listingId: string };

type PluginPageTab = "settings" | "overview" | "scorecard" | "updates" | "details";

function useResolvedPlugin(serverId: string, subject: PluginPageSubject) {
  const plugins = useLivePluginList(serverId);
  const plugin = useMemo(() => {
    const list = plugins.data ?? [];
    if (subject.kind === "installed") return list.find((item) => item.id === subject.pluginId);
    return installedByListing(list).get(subject.listingId);
  }, [plugins.data, subject]);
  const listingId =
    subject.kind === "listing" ? subject.listingId : plugin && installedListingId(plugin);
  const detail = usePluginListing(serverId, listingId);
  const directory = usePluginDirectory(serverId);
  const listing =
    detail.data ?? directory.query.data?.plugins.find((entry) => entry.id === listingId);
  const listingLoading = detail.isLoading && !listing;
  return {
    plugin,
    listingId,
    listing,
    detail,
    directory: directory.query.data,
    loading: plugins.isLoading || (subject.kind === "listing" && listingLoading),
  };
}

function UpdateButton({ serverId, plugin }: { serverId: string; plugin: PluginListItem }) {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId);
  const updates = usePluginUpdates(serverId);
  const operation = usePluginOperation(serverId, plugin.id);
  const preview = updates.data?.find((candidate) => candidate.id === plugin.id);
  const update = useCallback(() => {
    if (!client || !preview?.proposal) return;
    void updatePlugins({
      client,
      queryClient,
      serverId,
      proposals: [preview.proposal],
      onUpdated: ([updated]) =>
        toast.show(
          t("settings.plugins.gallery.update.updated", { name: pluginDisplayName(updated!) }),
          { variant: "success" },
        ),
    });
  }, [client, preview, queryClient, serverId, t, toast]);
  if (!preview) return null;
  const running = operation?.status === "running";
  let label = t("settings.plugins.gallery.actions.update");
  if (running) label = t("settings.plugins.gallery.actions.updating");
  else if (operation?.status === "failed") label = t("settings.plugins.gallery.actions.retry");
  return (
    <Button variant="outline" onPress={update} loading={running} testID="plugin-update">
      {label}
    </Button>
  );
}

function InstalledControls({
  serverId,
  plugin,
  listing,
  onRemoved,
  includeMenu = true,
}: {
  serverId: string;
  plugin: PluginListItem;
  listing?: PluginListing;
  onRemoved(): void;
  includeMenu?: boolean;
}) {
  const { t } = useTranslation();
  const actions = usePluginActions(serverId);
  const name = pluginDisplayName(plugin);
  const pendingAction =
    actions.pending?.pluginId === plugin.id ? actions.pending.action : undefined;
  const toggle = useCallback(
    (enabled: boolean) => void actions.run(enabled ? "enable" : "disable", plugin),
    [actions, plugin],
  );
  const act = useCallback(
    async (action: PluginAction) => {
      if ((await actions.run(action, plugin)) && action === "remove") onRemoved();
    },
    [actions, onRemoved, plugin],
  );
  const onAction = useCallback((action: PluginAction) => void act(action), [act]);
  return (
    <View style={styles.controls}>
      <UpdateButton serverId={serverId} plugin={plugin} />
      <Switch
        value={plugin.enabled}
        onValueChange={toggle}
        disabled={pendingAction !== undefined}
        accessibilityLabel={`${name}: ${t(
          plugin.enabled ? "settings.plugins.actions.disable" : "settings.plugins.actions.enable",
        )}`}
      />
      {includeMenu ? (
        <PluginActionsMenu
          serverId={serverId}
          plugin={plugin}
          listing={listing}
          repositoryUrl={listing?.repository.url}
          pendingAction={pendingAction}
          onAction={onAction}
        />
      ) : null}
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
  error?: string;
  updateError?: string;
  overview?: string;
}

function usePluginPageModel({
  serverId,
  subject,
  plugin,
  listing,
  detail,
  installOperation,
}: {
  serverId: string;
  subject: PluginPageSubject;
  plugin?: PluginListItem;
  listing?: PluginListing;
  detail?: PluginListingDetail;
  installOperation: PluginOperation | undefined;
}): PluginPageModel {
  const { i18n } = useTranslation();
  const pluginId = plugin?.id ?? "";
  const evaluationError = usePluginEvaluationError(serverId, pluginId);
  const pluginOperation = usePluginOperation(serverId, pluginId);
  const updates = usePluginUpdates(serverId);
  const text = listing ? listingText(listing, i18n.language) : undefined;
  return {
    name: plugin ? pluginDisplayName(plugin) : (text?.name ?? subjectId(subject)),
    description: text?.description ?? plugin?.description,
    authorName: listing ? listingAuthor(listing) : undefined,
    authorAvatar: listing ? listingAuthorAvatar(listing) : undefined,
    installs: listing?.installs,
    error: plugin ? (evaluationError ?? plugin.error) : failedError(installOperation),
    updateError: failedUpdateError(pluginOperation, updates.data, pluginId),
    overview: detail && listingOverview(detail, i18n.language),
  };
}

function usePluginPageSettings(
  serverId: string,
  subject: PluginPageSubject,
  plugin: PluginListItem | undefined,
) {
  const pluginId = subject.kind === "installed" ? subject.pluginId : (plugin?.id ?? "");
  const installedPlugin = useInstalledPlugin(serverId, pluginId);
  const requestedScreen = subject.kind === "installed" ? subject.screenId : undefined;
  const screenId = requestedScreen ?? installedPlugin?.settingsScreens[0]?.id;
  return (plugin || installedPlugin) && screenId ? { pluginId, screenId } : undefined;
}

function subjectId(subject: PluginPageSubject): string {
  return subject.kind === "listing" ? subject.listingId : subject.pluginId;
}

function failedError(operation: PluginOperation | undefined): string | undefined {
  return operation?.status === "failed" ? operation.error : undefined;
}

function failedUpdateError(
  operation: PluginOperation | undefined,
  updates: PluginUpdatePreview[] | undefined,
  pluginId: string,
): string | undefined {
  if (operation?.kind !== "update" || !updates?.some((preview) => preview.id === pluginId))
    return undefined;
  return failedError(operation);
}

function HeaderActionRow({
  serverId,
  plugin,
  listing,
  displayName,
  installOperation,
  onInstall,
  onRemoved,
}: {
  serverId: string;
  plugin?: PluginListItem;
  listing?: PluginListing;
  displayName: string;
  installOperation: PluginOperation | undefined;
  onInstall(listing: PluginListing): void;
  onRemoved(): void;
}) {
  if (plugin) {
    return (
      <InstalledControls
        serverId={serverId}
        plugin={plugin}
        listing={listing}
        onRemoved={onRemoved}
      />
    );
  }
  if (!listing) return null;
  return (
    <View style={styles.installRow}>
      <ListingInstallControl
        listing={listing}
        operation={installOperation}
        onInstall={onInstall}
        primary
      />
      <PluginActionsMenu serverId={serverId} listing={listing} displayName={displayName} />
    </View>
  );
}

function PluginIdentityHeader({
  listing,
  plugin,
  model,
}: {
  listing: PluginListing;
  plugin?: PluginListItem;
  model: PluginPageModel;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.identityHeader}>
      <PluginTile name={model.name} icon={listing.icon} size="lg" />
      <View style={styles.identity}>
        <View style={styles.nameRow}>
          <Text style={styles.name} numberOfLines={2} testID="plugin-page-name">
            {model.name}
          </Text>
          {plugin?.required ? (
            <StatusBadge label={t("settings.plugins.status.required")} variant="muted" size="xs" />
          ) : null}
          {plugin && model.error ? (
            <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
          ) : null}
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
  serverId,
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
  serverId: string;
  plugin?: PluginListItem;
  listing: PluginListing;
  detail?: PluginListingDetail;
  reviewPolicyUrl?: string;
  scorecardsSupported: boolean;
  overviewLoading: boolean;
  markdownReady: boolean;
  model: PluginPageModel;
  settings?: { pluginId: string; screenId: string };
  categoryLabels: readonly string[];
  authorPluginCount: number;
}) {
  const { t } = useTranslation();
  if (activeTab === "settings" && settings) {
    return <PluginSettingsContent serverId={serverId} {...settings} />;
  }
  if (activeTab === "scorecard") {
    if (!scorecardsSupported) {
      return (
        <Alert
          size="sm"
          variant="info"
          title={t("settings.plugins.gallery.page.updateHostRequired")}
        />
      );
    }
    if (overviewLoading && !detail) return <OverviewSkeleton />;
    return (
      <PluginScorecardTab listing={listing} detail={detail} reviewPolicyUrl={reviewPolicyUrl} />
    );
  }
  if (activeTab === "updates") {
    if (!scorecardsSupported) {
      return (
        <Alert
          size="sm"
          variant="info"
          title={t("settings.plugins.gallery.page.updateHostRequired")}
        />
      );
    }
    if (overviewLoading && !detail) return <OverviewSkeleton />;
    return <PluginUpdatesTab listing={listing} detail={detail} />;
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
  serverId,
  plugin,
}: {
  serverId: string;
  plugin: PluginListItem;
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
  return (
    <View style={styles.block}>
      <Alert
        size="sm"
        variant="warning"
        title={t("settings.plugins.clientExecution.blockedTitle")}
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

function UnlistedPluginView({
  compact,
  onBack,
  serverId,
  plugin,
  model,
  settings,
  onRemoved,
}: {
  compact: boolean;
  onBack(): void;
  serverId: string;
  plugin?: PluginListItem;
  model: PluginPageModel;
  settings?: { pluginId: string; screenId: string };
  onRemoved(): void;
}) {
  const { t } = useTranslation();
  return (
    <View>
      {compact ? null : (
        <View style={styles.back}>
          <SettingsBackLink label={t("settings.plugins.screens.backToPlugins")} onPress={onBack} />
        </View>
      )}
      <View style={styles.localHeader}>
        <PluginTile name={model.name} size="lg" />
        <View style={styles.identity}>
          <View style={styles.nameRow}>
            <Text style={styles.name} numberOfLines={1} testID="plugin-page-name">
              {model.name}
            </Text>
            {plugin?.required ? (
              <StatusBadge
                label={t("settings.plugins.status.required")}
                variant="muted"
                size="xs"
              />
            ) : null}
            {plugin && model.error ? (
              <StatusBadge label={t("settings.plugins.status.failed")} variant="error" size="xs" />
            ) : null}
          </View>
          {plugin && plugin.name && plugin.name !== plugin.id ? (
            <Text style={styles.subline} numberOfLines={1}>
              {plugin.id}
            </Text>
          ) : null}
        </View>
        {plugin ? (
          <InstalledControls serverId={serverId} plugin={plugin} onRemoved={onRemoved} />
        ) : null}
      </View>
      {plugin ? <PluginsOffAlert serverId={serverId} /> : null}
      {plugin ? <PluginClientBlockedAlert serverId={serverId} plugin={plugin} /> : null}
      {model.description ? <Text style={styles.description}>{model.description}</Text> : null}
      {model.error ? (
        <View style={styles.block}>
          <Alert size="sm" variant="error" title={model.error} />
        </View>
      ) : null}
      {model.updateError ? (
        <View style={styles.block}>
          <Alert size="sm" variant="error" title={model.updateError} />
        </View>
      ) : null}
      {settings ? <PluginSettingsContent serverId={serverId} {...settings} /> : null}
      <SettingsSection title={t("settings.plugins.gallery.sections.details")}>
        <DetailsCard plugin={plugin} />
      </SettingsSection>
    </View>
  );
}

function usePluginPageTabs({
  listing,
  detail,
  detailLoading,
  settings,
  stacked,
}: {
  listing?: PluginListing;
  detail?: PluginListingDetail;
  detailLoading: boolean;
  settings?: { pluginId: string; screenId: string };
  stacked: boolean;
}) {
  const { t } = useTranslation();
  const revisionCount = listing ? pluginRevisions(detail ?? listing).length : 0;
  return useMemo<SegmentedControlOption<PluginPageTab>[]>(() => {
    if (!listing) return [];
    const options: SegmentedControlOption<PluginPageTab>[] = [];
    if (settings) {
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
  }, [detailLoading, listing, revisionCount, settings, stacked, t]);
}

function ListedPluginLayout({
  stacked,
  serverId,
  plugin,
  listing,
  detail,
  reviewPolicyUrl,
  scorecardsSupported,
  overviewLoading,
  markdownReady,
  model,
  settings,
  tabs,
  activeTab,
  onTabChange,
  onOpenScorecard,
  installOperation,
  onInstall,
  onRemoved,
  categoryLabels,
  authorPluginCount,
}: {
  stacked: boolean;
  serverId: string;
  plugin?: PluginListItem;
  listing: PluginListing;
  detail?: PluginListingDetail;
  reviewPolicyUrl?: string;
  scorecardsSupported: boolean;
  overviewLoading: boolean;
  markdownReady: boolean;
  model: PluginPageModel;
  settings?: { pluginId: string; screenId: string };
  tabs: SegmentedControlOption<PluginPageTab>[];
  activeTab: PluginPageTab;
  onTabChange(tab: PluginPageTab): void;
  onOpenScorecard(): void;
  installOperation: PluginOperation | undefined;
  onInstall(listing: PluginListing): void;
  onRemoved(): void;
  categoryLabels: readonly string[];
  authorPluginCount: number;
}) {
  const { i18n } = useTranslation();
  const hero = (
    <>
      <View style={styles.heroHeader}>
        <View style={styles.heroIdentity}>
          <PluginIdentityHeader listing={listing} plugin={plugin} model={model} />
        </View>
        <HeaderActionRow
          serverId={serverId}
          plugin={plugin}
          listing={listing}
          displayName={model.name}
          installOperation={installOperation}
          onInstall={onInstall}
          onRemoved={onRemoved}
        />
      </View>
      {plugin ? <PluginsOffAlert serverId={serverId} /> : null}
      {plugin ? <PluginClientBlockedAlert serverId={serverId} plugin={plugin} /> : null}
      {model.description ? <Text style={styles.description}>{model.description}</Text> : null}
      {model.error ? (
        <View style={styles.block}>
          <Alert size="sm" variant="error" title={model.error} />
        </View>
      ) : null}
      {model.updateError ? (
        <View style={styles.block}>
          <Alert size="sm" variant="error" title={model.updateError} />
        </View>
      ) : null}
      <MediaStrip urls={listingImages(listing, i18n.language)} />
    </>
  );

  const panel = (
    <PluginTabPanel
      activeTab={activeTab}
      serverId={serverId}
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
        <View style={styles.compactStack}>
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

function PageBackLink({ compact, onBack }: { compact: boolean; onBack(): void }) {
  const { t } = useTranslation();
  if (compact) return null;
  return (
    <View style={styles.back}>
      <SettingsBackLink label={t("settings.plugins.screens.backToPlugins")} onPress={onBack} />
    </View>
  );
}

function isWaitingForSettings(
  subject: PluginPageSubject,
  plugin: PluginListItem | undefined,
  settings: { pluginId: string; screenId: string } | undefined,
  connected: boolean,
  catalogStatus: string,
): boolean {
  return (
    subject.kind === "installed" && !plugin && !settings && connected && catalogStatus === "loading"
  );
}

function useListingDirectoryFacts(
  listing: PluginListing | undefined,
  directory: ReturnType<typeof usePluginDirectory>["query"]["data"],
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

/**
 * A plugin's page: identity, install or enable controls, settings, overview, scorecard, updates,
 * details, author, and related plugins. Adapts between two-column wide desktop and single-column
 * compact layouts.
 */
export function PluginPage({
  serverId,
  subject,
  onBack,
}: {
  serverId: string;
  subject: PluginPageSubject;
  onBack(): void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const { width: windowWidth } = useWindowDimensions();
  const { plugin, listingId, listing, detail, directory, loading } = useResolvedPlugin(
    serverId,
    subject,
  );
  const markdownReady = useMarkdownParserReady({ enabled: Boolean(listing) });
  const settings = usePluginPageSettings(serverId, subject, plugin);
  // COMPAT(pluginRegistryScorecards): added in v0.18.2, remove gate after 2027-06-01.
  const scorecardsSupported = useHostFeature(serverId, "pluginRegistryScorecards");
  const catalogStatus = usePluginCatalogStatus(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const installOperation = usePluginOperation(serverId, listingId);
  const model = usePluginPageModel({
    serverId,
    subject,
    plugin,
    listing,
    detail: detail.data,
    installOperation,
  });
  const [installTarget, setInstallTarget] = useState<InstallTarget | null>(null);
  const [chosenTab, setChosenTab] = useState<PluginPageTab | null>(null);
  const narrow = useContainerWidthBelow(PLUGIN_PAGE_STACKED_WIDTH, {
    initialIsBelow: estimatePluginPageWidth({ windowWidth, compact }) < PLUGIN_PAGE_STACKED_WIDTH,
  });
  const stacked = compact || narrow.isBelow;
  const detailPending = detail.isLoading && !detail.data;
  const install = useCallback(
    (target: PluginListing) =>
      setInstallTarget({ kind: "listing", listing: target, detail: detail.data }),
    [detail.data],
  );
  const closeInstall = useCallback(() => setInstallTarget(null), []);
  const onRemoved = useCallback(() => {
    if (subject.kind !== "installed") return;
    if (listingId) router.replace(buildPluginListingRoute(serverId, listingId));
    else onBack();
  }, [listingId, onBack, serverId, subject.kind]);
  const openScorecard = useCallback(() => setChosenTab("scorecard"), []);

  const { relatedPlugins, authorPluginCount, categoryLabels } = useListingDirectoryFacts(
    listing,
    directory,
  );
  const tabs = usePluginPageTabs({
    listing,
    detail: detail.data,
    detailLoading: detailPending,
    settings,
    stacked,
  });
  const defaultTab: PluginPageTab =
    subject.kind === "installed" && settings ? "settings" : "overview";
  const activeTab: PluginPageTab =
    chosenTab && tabs.some((option) => option.value === chosenTab) ? chosenTab : defaultTab;

  const waitingForSettings = isWaitingForSettings(
    subject,
    plugin,
    settings,
    connected,
    catalogStatus,
  );
  if (loading || waitingForSettings) {
    return (
      <View>
        <PageBackLink compact={compact} onBack={onBack} />
        <PluginPageSkeleton />
      </View>
    );
  }
  if (!plugin && !listing && !settings) {
    return (
      <Alert
        size="sm"
        variant="warning"
        title={t("settings.plugins.gallery.missing")}
        description={detail.error ? pluginErrorText(detail.error) : undefined}
      />
    );
  }
  if (!listing) {
    return (
      <UnlistedPluginView
        compact={compact}
        onBack={onBack}
        serverId={serverId}
        plugin={plugin}
        model={model}
        settings={settings}
        onRemoved={onRemoved}
      />
    );
  }

  return (
    <View onLayout={narrow.onLayout}>
      <PageBackLink compact={compact} onBack={onBack} />
      <ListedPluginLayout
        stacked={stacked}
        serverId={serverId}
        plugin={plugin}
        listing={listing}
        detail={detail.data}
        reviewPolicyUrl={directory?.registry.reviewPolicyUrl}
        scorecardsSupported={scorecardsSupported}
        overviewLoading={detail.isLoading}
        markdownReady={markdownReady}
        model={model}
        settings={settings}
        tabs={tabs}
        activeTab={activeTab}
        onTabChange={setChosenTab}
        onOpenScorecard={openScorecard}
        installOperation={installOperation}
        onInstall={install}
        onRemoved={onRemoved}
        categoryLabels={categoryLabels}
        authorPluginCount={authorPluginCount}
      />

      {!detailPending && markdownReady ? (
        <RelatedPluginsSection serverId={serverId} plugins={relatedPlugins} />
      ) : null}

      {installTarget ? (
        <InstallPluginSheet serverId={serverId} target={installTarget} onClose={closeInstall} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  back: { marginBottom: theme.spacing[4] },
  twoCol: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[6],
  },
  sidebar: {
    width: 284,
    flexShrink: 0,
    gap: theme.spacing[4],
  },
  main: {
    flex: 1,
    minWidth: 0,
  },
  compactStack: {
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
