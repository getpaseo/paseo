import { useCenterRegionLayout, ResizableDockFrame } from "@/shell-layout";
import { useEdgeResize } from "@/components/resize-handle";
import { usePanelStore } from "@/stores/panel-store";
import { settingsSidebarWidth } from "@/components/settings/sidebar-width";
import { AppearanceText as Text } from "@/appearance/text";
import { useAddHost } from "@/hosts/add-host";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Alert, ScrollView, View, type ViewStyle } from "react-native";
import { Redirect, useRouter, type Href } from "expo-router";
import { useFocusEffect } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { McpServerSettings } from "@/mcp-server";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import {
  SettingsCard,
  SettingsDetailRow,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@/components/settings";
import { SettingsListAndItem, useIsSettingsSplit } from "@/components/settings/list-and-item";
import {
  SettingsLeaveGuard,
  useLeaveAfterOwnAction,
  useSettingsLeave,
} from "@/components/settings/unsaved-changes";
import { AppearanceSection } from "@/screens/settings/appearance/appearance-section";
import { OpenLocationSection } from "@/screens/settings/open-location/open-location-section";
import { TerminalSection } from "@/screens/settings/terminal/terminal-section";
import { ChatSection } from "@/screens/settings/chat/chat-section";
import { SidebarNavSection } from "@/screens/settings/sidebar/sidebar-nav-section";
import { SendingSection } from "@/screens/settings/general/sending-section";
import {
  useAppSettings,
  useSettings,
  type AppSettings,
  type Settings as EffectiveSettings,
} from "@/hooks/use-settings";
import { HostGlyph } from "@/hosts/host-glyph";
import { useHosts } from "@/runtime/host-runtime";
import { WindowChromeRegion } from "@/utils/desktop-window";
import { confirmDialog } from "@/utils/confirm-dialog";
import { BackHeader } from "@/components/headers/back-header";
import { PageLayout, type PageHost } from "@/components/page-layout";
import {
  KeyboardShortcutsSection,
  ResetAllShortcutsAction,
} from "@/screens/settings/keyboard-shortcuts-section";
import { EditorSection } from "@/screens/settings/editor-section";
import { supportsVimKeybindings } from "@/file-panels/source/editor/capabilities";
import { FilesSection } from "@/screens/settings/files-section";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { ProgressBar } from "@/components/ui/progress-bar";
import { Switch } from "@/components/ui/switch";
import { CommunityLinks } from "@/components/community-links";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DesktopPermissionsSection } from "@/desktop/components/desktop-permissions-section";
import { NotificationsSection } from "@/components/settings/notifications-section";
import { BrowserDataSection } from "@/desktop/browser/settings/browser-data-section";
import { ExternalAppLinksRow } from "@/desktop/components/external-app-links-row";
import { getExternalProtocolApprovalsHandle } from "@/external-protocol";
import { IntegrationsSection } from "@/desktop/components/integrations-section";
import { isElectronRuntime } from "@/desktop/host";
import { useDesktopSettings, type DesktopUpdateMode } from "@/desktop/settings/desktop-settings";
import { useDesktopAppUpdater } from "@/desktop/updates/use-desktop-app-updater";
import {
  buildNightlyChangesUrl,
  formatVersionWithPrefix,
  resolveReleaseChannelStatus,
  type ReleaseChannelStatus,
} from "@/desktop/updates/desktop-updates";
import { buildBugReportUrl } from "@/utils/bug-report";
import { formatNightlyBuildDetails, resolveAppVersion } from "@/utils/app-version";
import { openChangelog } from "@/changelog";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { settingsStyles } from "@/styles/settings";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { useVoiceAudioEngineOptional } from "@/contexts/voice-context";
import {
  LANGUAGE_OPTIONS,
  formatLanguageOptionLabel,
  parseAppLanguage,
  type AppLanguage,
  type SupportedLocale,
} from "@/i18n/locales";
import { retryLanguage } from "@/i18n/provider";
import { AgentProfilePage, AgentProfilesListAndItem } from "@/agent-profiles";
import { PairDeviceHeaderAction } from "@/devices";
import {
  HostDevicesPage,
  HostToolsPage,
  HostDaemonPage,
  HostStatusBadges,
  HostWorkspacesPage,
  HostProvidersPage,
  HostUsagePage,
  HostTerminalsPage,
} from "@/screens/settings/host-page";
import { HostConnectionPage } from "@/screens/settings/host-connection-page";
import {
  APP_PAGE_LABEL_KEYS,
  HOST_PAGE_LABEL_KEYS,
  HostPagesList,
  SettingsRail,
  SettingsRootList,
  useHostConnectionSummary,
  useIsAppPageAvailable,
  type RailSelection,
} from "@/screens/settings/settings-nav";
import {
  pluginExecutionApprovals,
  usePluginExecutionApprovalBypass,
  usePluginExecutionBypassDisableUnsaved,
} from "@/plugins/execution-approval";
import { HostVoicePage } from "@/screens/settings/voice/voice-page";
import ProjectsScreen from "@/screens/projects-screen";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { ProviderDetailPage, ProvidersListAndItem, useAddProvider } from "@/provider-settings";
import { SETTINGS_DESKTOP_DETAIL_MIN_WIDTH, useIsCompactFormFactor } from "@/constants/layout";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  buildPluginsRoute,
  buildSettingsHostRoute,
  buildSettingsHostSectionRoute,
  buildSettingsRoute,
  buildSettingsSectionRoute,
  type HostSectionSlug,
  type SettingsSectionSlug,
} from "@/utils/host-routes";
import { ICON_SIZE } from "@/styles/theme";
import {
  leaveRemovedHostSettings,
  openAgentProfileSettings,
  openProjectSettings,
  openProviderSettings,
  returnFromSettings,
  type SettingsItemOptions,
  type SettingsView,
} from "@/navigation/settings-navigation";
import { isNative, isWeb } from "@/constants/platform";
import { useOpenOnboarding } from "@/onboarding";

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

/** The host page a view is in. An open item's page is in its list's page. */
function hostPageOf(view: SettingsView): HostSectionSlug | null {
  if (view.kind === "host") return view.section;
  if (view.kind === "project") return "projects";
  if (view.kind === "provider") return "providers";
  if (view.kind === "agentProfile") return "agent-profiles";
  return null;
}

function railSelectionOf(view: SettingsView): RailSelection | null {
  if (view.kind === "section") return { serverId: null, page: view.section };
  const page = hostPageOf(view);
  return "serverId" in view && page ? { serverId: view.serverId, page } : null;
}

function renderDaemonPage(view: Extract<SettingsView, { kind: "host" }>): ReactNode {
  switch (view.section) {
    case "connection":
      // Needs the screen's own handlers; SettingsScreen draws it.
      return null;
    case "providers":
    case "projects":
    case "agent-profiles":
      // A list with item pages; SettingsScreen builds it with its open item.
      return null;
    case "tools":
      return <HostToolsPage serverId={view.serverId} />;
    case "workspaces":
      return <HostWorkspacesPage serverId={view.serverId} />;
    case "voice":
      return <HostVoicePage serverId={view.serverId} />;
    case "usage":
      return <HostUsagePage serverId={view.serverId} />;
    case "terminals":
      return <HostTerminalsPage serverId={view.serverId} />;
    case "devices":
      return <HostDevicesPage serverId={view.serverId} />;
    case "mcp-server":
      return <McpServerSettings serverId={view.serverId} />;
    case "daemon":
      return <HostDaemonPage serverId={view.serverId} />;
  }
}

function getActiveLocale(language: string | undefined): SupportedLocale {
  const parsed = parseAppLanguage(language);
  return parsed && parsed !== "system" ? parsed : "en";
}

// ---------------------------------------------------------------------------
// Section components
// ---------------------------------------------------------------------------

interface GeneralSectionProps {
  settings: AppSettings;
  handleLanguageChange: (language: AppLanguage) => void;
}

interface LanguageMenuItemProps {
  value: AppLanguage;
  activeLocale: SupportedLocale;
  selected: boolean;
  onChange: (value: AppLanguage) => void;
}

function LanguageMenuItem({ value, activeLocale, selected, onChange }: LanguageMenuItemProps) {
  const { t } = useTranslation();
  const handleSelect = useCallback(() => {
    onChange(value);
  }, [onChange, value]);
  const option = LANGUAGE_OPTIONS.find((entry) => entry.value === value);
  const label = option
    ? formatLanguageOptionLabel(option, activeLocale, t(option.labelKey))
    : value;

  return (
    <DropdownMenuItem selected={selected} onSelect={handleSelect}>
      {label}
    </DropdownMenuItem>
  );
}

function GeneralSection({ settings, handleLanguageChange }: GeneralSectionProps) {
  const { t, i18n } = useTranslation();
  const activeLocale = getActiveLocale(i18n.language);
  const selectedLanguageOption = LANGUAGE_OPTIONS.find(
    (option) => option.value === settings.language,
  );
  const selectedLanguageLabel = selectedLanguageOption
    ? formatLanguageOptionLabel(
        selectedLanguageOption,
        activeLocale,
        t(selectedLanguageOption.labelKey),
      )
    : settings.language;
  return (
    <SettingsSection title={t("settings.general.title")}>
      <SettingsCard>
        <SettingsRow
          label={t("settings.general.language.label")}
          hint={t("settings.general.language.description")}
        >
          <DropdownMenu>
            <DropdownTrigger accessibilityRole="button" accessibilityLabel={selectedLanguageLabel}>
              {selectedLanguageLabel}
            </DropdownTrigger>
            <DropdownMenuContent side="bottom" align="end" width={300}>
              {LANGUAGE_OPTIONS.map((option) => (
                <LanguageMenuItem
                  key={option.value}
                  value={option.value}
                  activeLocale={activeLocale}
                  selected={settings.language === option.value}
                  onChange={handleLanguageChange}
                />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
        {isNative ? null : <ShowSetupAgainRow />}
        <PluginExecutionBypassRow />
        {getExternalProtocolApprovalsHandle() ? <ExternalAppLinksRow /> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function ShowSetupAgainRow() {
  const { t } = useTranslation();
  const openOnboarding = useOpenOnboarding();
  return (
    <SettingsRow
      label={t("settings.general.setup.label")}
      hint={t("settings.general.setup.description")}
    >
      <Button variant="secondary" onPress={openOnboarding ?? undefined} disabled={!openOnboarding}>
        {t("settings.general.setup.action")}
      </Button>
    </SettingsRow>
  );
}

function PluginExecutionBypassRow() {
  const { t } = useTranslation();
  const bypass = usePluginExecutionApprovalBypass();
  const disableUnsaved = usePluginExecutionBypassDisableUnsaved();
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const persistBypass = useCallback(
    async (enabled: boolean) => {
      setSaving(true);
      setSaveError(null);
      try {
        await pluginExecutionApprovals.setBypassEnabled(enabled);
      } catch {
        if (!mountedRef.current) return;
        setSaveError(t("common.errors.unableToSave"));
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    },
    [t],
  );

  const handleChange = useCallback(
    (enabled: boolean) => {
      if (enabled) {
        setConfirming(true);
        return;
      }
      void persistBypass(false);
    },
    [persistBypass],
  );

  const handleCancel = useCallback(() => {
    setConfirming(false);
  }, []);

  const handleConfirm = useCallback(() => {
    setConfirming(false);
    void persistBypass(true);
  }, [persistBypass]);

  const handleRetryDisable = useCallback(() => {
    void persistBypass(false);
  }, [persistBypass]);

  const confirmHeader = useMemo<SheetHeader>(
    () => ({ title: t("settings.general.pluginExecutionBypass.confirmTitle") }),
    [t],
  );

  const label = t("settings.general.pluginExecutionBypass.label");
  const hint = t("settings.general.pluginExecutionBypass.description");
  const visibleError = saveError ?? (disableUnsaved ? t("common.errors.unableToSave") : undefined);

  return (
    <>
      {disableUnsaved ? (
        <SettingsRow
          label={label}
          hint={hint}
          error={visibleError}
          testID="settings-plugin-execution-bypass-row"
        >
          <View style={styles.bypassControls}>
            <Button variant="outline" onPress={handleRetryDisable} disabled={saving}>
              {t("common.actions.retry")}
            </Button>
            <Switch
              value={bypass}
              onValueChange={handleChange}
              disabled={saving}
              accessibilityLabel={label}
            />
          </View>
        </SettingsRow>
      ) : (
        <SettingsSwitch
          label={label}
          hint={hint}
          value={bypass}
          onValueChange={handleChange}
          disabled={saving}
          error={visibleError}
          testID="settings-plugin-execution-bypass-row"
        />
      )}
      {confirming ? (
        <AdaptiveModalSheet
          header={confirmHeader}
          visible
          onClose={handleCancel}
          testID="plugin-execution-bypass-confirm-modal"
        >
          <Text style={styles.confirmText}>
            {t("settings.general.pluginExecutionBypass.confirmMessage")}
          </Text>
          <View style={styles.confirmActions}>
            <Button variant="secondary" style={FLEX_1_STYLE} onPress={handleCancel}>
              {t("common.actions.cancel")}
            </Button>
            <Button
              variant="destructive"
              style={FLEX_1_STYLE}
              onPress={handleConfirm}
              testID="plugin-execution-bypass-confirm"
            >
              {t("settings.general.pluginExecutionBypass.confirmAction")}
            </Button>
          </View>
        </AdaptiveModalSheet>
      ) : null}
    </>
  );
}

interface DiagnosticsSectionProps {
  voiceAudioEngine: ReturnType<typeof useVoiceAudioEngineOptional>;
  isPlaybackTestRunning: boolean;
  playbackTestResult: string | null;
  handlePlaybackTest: () => Promise<void>;
}

function DiagnosticsSection({
  voiceAudioEngine,
  isPlaybackTestRunning,
  playbackTestResult,
  handlePlaybackTest,
}: DiagnosticsSectionProps) {
  const { t } = useTranslation();
  const openAppDiagnostic = useAppDiagnosticStore((state) => state.open);
  const handlePlayPress = useCallback(() => {
    void handlePlaybackTest();
  }, [handlePlaybackTest]);
  return (
    <SettingsSection title={t("settings.diagnostics.title")}>
      <SettingsCard>
        <SettingsRow
          label={t("settings.diagnostics.app.rowTitle")}
          hint={t("settings.diagnostics.app.rowHint")}
          testID="app-diagnostic-row"
        >
          <Button variant="secondary" onPress={openAppDiagnostic}>
            {t("settings.diagnostics.app.run")}
          </Button>
        </SettingsRow>
        <SettingsRow
          label={t("settings.diagnostics.testAudio")}
          hint={playbackTestResult ?? undefined}
        >
          <Button
            variant="secondary"
            onPress={handlePlayPress}
            disabled={!voiceAudioEngine || isPlaybackTestRunning}
          >
            {isPlaybackTestRunning
              ? t("settings.diagnostics.playing")
              : t("settings.diagnostics.playTest")}
          </Button>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}

interface AboutSectionProps {
  appVersionText: string;
  nightlyBuildDetails: string | null;
  isDesktopApp: boolean;
  diagnostics: DiagnosticsSectionProps;
}

function AboutSection({
  appVersionText,
  nightlyBuildDetails,
  isDesktopApp,
  diagnostics,
}: AboutSectionProps) {
  const { t } = useTranslation();
  const appVersionHint = nightlyBuildDetails
    ? `${t("settings.about.thisDevice")} · ${nightlyBuildDetails}`
    : t("settings.about.thisDevice");
  return (
    <>
      <SettingsSection title={t("settings.about.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.about.appVersion")} hint={appVersionHint}>
            <Text style={styles.aboutValue}>{appVersionText}</Text>
          </SettingsRow>
          <WhatsNewRow />
          {isDesktopApp ? <DesktopAppUpdateRow /> : null}
        </SettingsCard>
      </SettingsSection>
      <DiagnosticsSection {...diagnostics} />
      <View style={styles.aboutCommunity}>
        <CommunityLinks />
      </View>
    </>
  );
}

function WhatsNewRow() {
  const { t } = useTranslation();
  return (
    <SettingsDetailRow
      label={t("changelog.title")}
      hint={t("settings.about.whatsNewHint")}
      onPress={openChangelog}
      testID="settings-whats-new"
    />
  );
}

function getUpdateButtonLabel(
  t: TFunction,
  input: {
    isInstalling: boolean;
    isDownloading: boolean;
    isActionable: boolean;
    readyToInstall: boolean;
    latestVersion: string | null | undefined;
  },
): string {
  if (input.isInstalling) {
    return input.isDownloading
      ? t("settings.about.updates.downloading")
      : t("settings.about.updates.installing");
  }
  if (input.isActionable && !input.readyToInstall) {
    if (input.latestVersion) {
      return t("settings.about.updates.downloadTo", {
        version: formatVersionWithPrefix(input.latestVersion),
      });
    }
    return t("settings.about.updates.download");
  }
  if (input.latestVersion) {
    return t("settings.about.updates.updateTo", {
      version: formatVersionWithPrefix(input.latestVersion),
    });
  }
  return t("settings.about.updates.update");
}

function getUpdateModeDescription(t: TFunction, mode: DesktopUpdateMode): string {
  if (mode === "off") return t("settings.about.autoUpdate.descriptions.off");
  if (mode === "notify") return t("settings.about.autoUpdate.descriptions.notify");
  return t("settings.about.autoUpdate.descriptions.automatic");
}

function getUpdateConfirmDialogCopy(t: TFunction, isUpdateReady: boolean) {
  if (isUpdateReady) {
    return {
      title: t("settings.about.updates.installTitle"),
      message: t("settings.about.updates.installMessage"),
      confirmLabel: t("settings.about.updates.installConfirm"),
      cancelLabel: t("common.actions.cancel"),
    };
  }
  return {
    title: t("settings.about.updates.downloadTitle"),
    message: t("settings.about.updates.downloadMessage"),
    confirmLabel: t("settings.about.updates.downloadConfirm"),
    cancelLabel: t("common.actions.cancel"),
  };
}

function getReleaseChannelHint(t: TFunction, status: ReleaseChannelStatus): string {
  if (status === "nightly") return t("settings.about.releaseChannel.nightlyDescription");
  if (status === "leavingNightly") return t("settings.about.releaseChannel.leavingNightly");
  return t("settings.about.releaseChannel.description");
}

function confirmNightly(t: TFunction): Promise<boolean> {
  return confirmDialog({
    title: t("settings.about.releaseChannel.confirmTitle"),
    message: t("settings.about.releaseChannel.confirmMessage"),
    confirmLabel: t("settings.about.releaseChannel.confirmLabel"),
    cancelLabel: t("common.actions.cancel"),
  });
}

function DesktopAppUpdateRow() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useSettings();
  const {
    settings: desktopSettings,
    isLoading: isLoadingDesktopSettings,
    updateSettings: updateDesktopSettings,
  } = useDesktopSettings();
  const updateMode = desktopSettings.updates.mode;
  const {
    isDesktopApp,
    status,
    statusText,
    availableUpdate,
    downloadProgress,
    errorMessage,
    isChecking,
    isInstalling,
    checkForUpdates,
    installUpdate,
  } = useDesktopAppUpdater();

  useFocusEffect(
    useCallback(() => {
      if (!isDesktopApp || isLoadingDesktopSettings || updateMode === "off") {
        return undefined;
      }
      void checkForUpdates({ intent: "automatic", silent: true });
      return undefined;
    }, [checkForUpdates, isDesktopApp, isLoadingDesktopSettings, updateMode]),
  );

  const handleCheckForUpdates = useCallback(() => {
    if (!isDesktopApp) {
      return;
    }
    void checkForUpdates();
  }, [checkForUpdates, isDesktopApp]);

  const handleReleaseChannelChange = useCallback(
    (releaseChannel: EffectiveSettings["releaseChannel"]) => {
      if (releaseChannel === "stable") {
        void updateSettings({ releaseChannel });
        return;
      }
      void confirmNightly(t).then((confirmed) => {
        if (!confirmed) {
          return undefined;
        }
        return updateSettings({ releaseChannel });
      });
    },
    [t, updateSettings],
  );
  const releaseChannelOptions = useMemo(
    () => [
      { value: "stable" as const, label: t("settings.about.releaseChannel.stable") },
      { value: "nightly" as const, label: t("settings.about.releaseChannel.nightly") },
    ],
    [t],
  );
  const appVersion = resolveAppVersion();
  const releaseChannelStatus = resolveReleaseChannelStatus(settings.releaseChannel, appVersion);
  const nightlyLinks = useMemo(
    () => [
      {
        href: buildBugReportUrl(appVersion),
        label: t("settings.about.releaseChannel.reportIssue"),
        testID: "settings-release-channel-report-issue",
      },
      {
        href: buildNightlyChangesUrl(appVersion),
        label: t("settings.about.releaseChannel.viewChanges"),
        testID: "settings-release-channel-view-changes",
      },
    ],
    [appVersion, t],
  );

  const handleUpdateModeChange = useCallback(
    (mode: DesktopUpdateMode) => {
      void updateDesktopSettings({ updates: { mode } });
    },
    [updateDesktopSettings],
  );
  const updateModeOptions = useMemo(
    () => [
      { value: "automatic" as const, label: t("settings.about.autoUpdate.options.automatic") },
      { value: "notify" as const, label: t("settings.about.autoUpdate.options.notify") },
      { value: "off" as const, label: t("settings.about.autoUpdate.options.off") },
    ],
    [t],
  );

  const isUpdateReady = availableUpdate?.readyToInstall === true;
  const isUpdateActionable = status === "available" && availableUpdate?.hasUpdate === true;
  const readyUpdateVersion = isUpdateReady ? availableUpdate?.latestVersion : null;
  const actionableVersion = isUpdateActionable ? availableUpdate?.latestVersion : null;
  const downloadPercent =
    (isInstalling || status === "pending") && downloadProgress
      ? Math.max(0, Math.min(100, Math.round(downloadProgress.percent)))
      : null;

  const handleInstallUpdate = useCallback(() => {
    if (!isDesktopApp) {
      return;
    }

    void confirmDialog(getUpdateConfirmDialogCopy(t, isUpdateReady))
      .then((confirmed) => {
        if (!confirmed) {
          return;
        }
        void installUpdate();
        return;
      })
      .catch((error) => {
        console.error("[Settings] Failed to open app update confirmation", error);
        Alert.alert(
          t("settings.about.updates.alertTitle"),
          t("settings.about.updates.alertMessage"),
        );
      });
  }, [installUpdate, isDesktopApp, isUpdateReady, t]);

  const updatesHint = useMemo(
    () => (
      <>
        <Text style={styles.aboutUpdateHint}>{statusText}</Text>
        {readyUpdateVersion ? (
          <Text style={styles.aboutUpdateHint}>
            {t("settings.about.updates.readyToInstall", {
              version: formatVersionWithPrefix(readyUpdateVersion),
            })}
          </Text>
        ) : null}
        {downloadPercent !== null ? (
          <ProgressBar
            percent={downloadPercent}
            style={styles.aboutUpdateProgress}
            testID="settings-about-update-progress"
          />
        ) : null}
      </>
    ),
    [downloadPercent, readyUpdateVersion, statusText, t],
  );

  if (!isDesktopApp) {
    return null;
  }

  return (
    <>
      <SettingsRow
        label={t("settings.about.releaseChannel.label")}
        hint={getReleaseChannelHint(t, releaseChannelStatus)}
        links={releaseChannelStatus === "stable" ? undefined : nightlyLinks}
        testID="settings-release-channel"
      >
        <SegmentedControl
          value={settings.releaseChannel}
          onValueChange={handleReleaseChannelChange}
          options={releaseChannelOptions}
          testID="settings-release-channel-control"
        />
      </SettingsRow>
      <View style={settingsStyles.rowBorder}>
        <SettingsRow
          label={t("settings.about.autoUpdate.label")}
          hint={getUpdateModeDescription(t, updateMode)}
        >
          <SegmentedControl
            value={updateMode}
            onValueChange={handleUpdateModeChange}
            options={updateModeOptions}
            testID="settings-about-update-mode"
          />
        </SettingsRow>
      </View>
      <View style={settingsStyles.rowBorder}>
        <SettingsRow
          label={t("settings.about.updates.label")}
          hint={updatesHint}
          error={errorMessage}
        >
          <View style={styles.aboutUpdateActions}>
            <Button
              variant="outline"
              onPress={handleCheckForUpdates}
              disabled={isChecking || isInstalling}
            >
              {isChecking
                ? t("settings.about.updates.checking")
                : t("settings.about.updates.check")}
            </Button>
            <Button
              variant="default"
              onPress={handleInstallUpdate}
              disabled={isChecking || isInstalling || !isUpdateActionable}
            >
              {getUpdateButtonLabel(t, {
                isInstalling,
                isDownloading: isInstalling && downloadProgress != null,
                isActionable: isUpdateActionable,
                readyToInstall: isUpdateReady,
                latestVersion: actionableVersion,
              })}
            </Button>
          </View>
        </SettingsRow>
      </View>
    </>
  );
}

function renderListAndItem(input: {
  view: SettingsView;
  title: string;
  host: PageHost | undefined;
  onBack: () => void;
  addProvider: ReturnType<typeof useAddProvider>;
  onOpenProvider: (providerId: string) => void;
  onProviderRemoved: (serverId: string, providerId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenAgentProfile: (profileId: string | null) => void;
  onAgentProfileRemoved: (serverId: string, profileId: string) => void;
}): ReactNode {
  const { view, title, host, onBack } = input;
  const section = hostPageOf(view);
  if (!("serverId" in view)) return null;
  if (section === "providers") {
    const openProviderId = view.kind === "provider" ? view.providerId : null;
    const layout = {
      listKey: `providers:${view.serverId}`,
      title,
      host,
      onBack,
      list: (
        <HostProvidersPage
          serverId={view.serverId}
          addProvider={input.addProvider}
          selectedProviderId={openProviderId}
          onOpenProvider={input.onOpenProvider}
          onProviderRemoved={input.onProviderRemoved}
        />
      ),
      item:
        openProviderId === null
          ? null
          : {
              key: openProviderId,
              page: (
                <ProviderDetailPage
                  serverId={view.serverId}
                  provider={openProviderId}
                  onBack={onBack}
                  onOpenProvider={input.onOpenProvider}
                />
              ),
            },
    };
    return (
      <ProvidersListAndItem {...layout} serverId={view.serverId} addProvider={input.addProvider} />
    );
  }
  if (section === "projects") {
    const openProjectId = view.kind === "project" ? view.projectId : null;
    const layout = {
      listKey: `projects:${view.serverId}`,
      title,
      host,
      onBack,
      list: (
        <ProjectsScreen
          serverId={view.serverId}
          selectedProjectId={openProjectId}
          onOpenProject={input.onOpenProject}
        />
      ),
      item:
        openProjectId === null
          ? null
          : {
              key: openProjectId,
              page: (
                <ProjectSettingsScreen
                  serverId={view.serverId}
                  projectId={openProjectId}
                  onBackToProjects={onBack}
                />
              ),
            },
    };
    return <SettingsListAndItem {...layout} />;
  }
  if (section === "agent-profiles") {
    const isItemOpen = view.kind === "agentProfile";
    const openProfileId = isItemOpen ? view.profileId : null;
    const layout = {
      listKey: `agent-profiles:${view.serverId}`,
      title,
      host,
      onBack,
      item: isItemOpen
        ? {
            key: openProfileId === null ? "new" : `edit:${openProfileId}`,
            page: (
              <AgentProfilePage
                serverId={view.serverId}
                profileId={openProfileId}
                onBack={onBack}
                onOpenProfile={input.onOpenAgentProfile}
              />
            ),
          }
        : null,
    };
    return (
      <AgentProfilesListAndItem
        {...layout}
        serverId={view.serverId}
        selectedProfileId={openProfileId}
        onOpenProfile={input.onOpenAgentProfile}
        onProfileRemoved={input.onAgentProfileRemoved}
      />
    );
  }
  return null;
}

/** A phone screen that lists where to go next. */
function CompactListScreen({
  title,
  titleIcon,
  subtitle,
  onBack,
  onLayout,
  children,
}: {
  title: string;
  titleIcon?: ReactNode;
  subtitle?: string;
  onBack: () => void;
  onLayout: () => void;
  children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const insetBottomStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  return (
    <View style={[styles.container, COMPACT_LIST_TOUCH_STYLE]} onLayout={onLayout}>
      <BackHeader title={title} titleIcon={titleIcon} subtitle={subtitle} onBack={onBack} />
      <ScrollView
        style={[styles.scrollView, COMPACT_LIST_TOUCH_STYLE]}
        contentContainerStyle={insetBottomStyle}
      >
        {children}
      </ScrollView>
    </View>
  );
}

/** A phone's screen for one host. */
function HostRootScreen({
  serverId,
  onBack,
  onOpenPage,
  onLayout,
}: {
  serverId: string;
  onBack: () => void;
  onOpenPage: (serverId: string, page: HostSectionSlug) => void;
  onLayout: () => void;
}) {
  const host = useHosts().find((entry) => entry.serverId === serverId);
  const summary = useHostConnectionSummary(serverId);
  const icon = useMemo(() => <HostGlyph serverId={serverId} size={ICON_SIZE.md} />, [serverId]);
  if (!host) return <Redirect href={buildSettingsRoute()} />;
  return (
    <CompactListScreen
      title={host.label}
      titleIcon={icon}
      subtitle={summary}
      onBack={onBack}
      onLayout={onLayout}
    >
      <HostPagesList serverId={serverId} onOpenPage={onOpenPage} />
    </CompactListScreen>
  );
}

// ---------------------------------------------------------------------------
// Main screen
// ---------------------------------------------------------------------------

export interface SettingsScreenProps {
  view: SettingsView;
  onContentLayout: () => void;
}

export default function SettingsScreen(props: SettingsScreenProps) {
  return (
    <SettingsLeaveGuard>
      <SettingsScreenContent {...props} />
    </SettingsLeaveGuard>
  );
}

/** What the open page is called, and the host it is about. */
function useSettingsPageNames(view: SettingsView): { pageTitle?: string; host?: PageHost } {
  const { t } = useTranslation();
  const hosts = useHosts();
  const hostPage = hostPageOf(view);
  if (view.kind === "section") return { pageTitle: t(APP_PAGE_LABEL_KEYS[view.section]) };
  if (!("serverId" in view)) return {};
  const host = hosts.find((entry) => entry.serverId === view.serverId);
  return {
    pageTitle: hostPage ? t(HOST_PAGE_LABEL_KEYS[hostPage]) : undefined,
    host: host ? { serverId: host.serverId, name: host.label } : undefined,
  };
}

/** What a page's title holds beside and under its name. */
function useTitleSlots(view: SettingsView, host: PageHost | undefined) {
  const devicesServerId = view.kind === "host" && view.section === "devices" ? view.serverId : null;
  const daemonServerId = view.kind === "host" && view.section === "daemon" ? host?.serverId : null;
  const showsShortcuts = view.kind === "section" && view.section === "shortcuts";
  const actions = useMemo(() => {
    if (devicesServerId) return <PairDeviceHeaderAction serverId={devicesServerId} />;
    if (showsShortcuts) return <ResetAllShortcutsAction />;
    return undefined;
  }, [devicesServerId, showsShortcuts]);
  const status = useMemo(
    () => (daemonServerId ? <HostStatusBadges serverId={daemonServerId} /> : undefined),
    [daemonServerId],
  );
  return { actions, status };
}

function SettingsSidebarFrame({ children }: { children: ReactNode }) {
  const { width: available } = useCenterRegionLayout();
  const preferred = usePanelStore((s) => s.sidebarWidth);
  const onResize = usePanelStore((s) => s.setSidebarWidth);
  const clampWidth = useCallback(
    (value: number) => {
      "worklet";
      return settingsSidebarWidth(value, available);
    },
    [available],
  );
  const width = clampWidth(preferred);
  const resize = useEdgeResize({
    width,
    enabled: clampWidth(0) < clampWidth(Infinity),
    edge: "right",
    clampWidth,
    onResize,
  });
  return (
    <View style={desktopStyles.sidebarFrame}>
      <ResizableDockFrame
        docked
        resize={resize}
        resizeHandleTestID="settings-sidebar-resize-handle"
      >
        {children}
      </ResizableDockFrame>
    </View>
  );
}

function SettingsScreenContent({ view, onContentLayout }: SettingsScreenProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const voiceAudioEngine = useVoiceAudioEngineOptional();
  const { settings, isLoading: settingsLoading, updateSettings } = useAppSettings();
  const [isPlaybackTestRunning, setIsPlaybackTestRunning] = useState(false);
  const [playbackTestResult, setPlaybackTestResult] = useState<string | null>(null);
  const isDesktopApp = isElectronRuntime();
  const isAppPageAvailable = useIsAppPageAvailable();
  const appVersion = resolveAppVersion();
  const appVersionText = formatVersionWithPrefix(appVersion);
  const nightlyBuildDetails = formatNightlyBuildDetails();
  const isCompactLayout = useIsCompactFormFactor();
  const isSplit = useIsSettingsSplit();
  const hosts = useHosts();

  const { pageTitle, host } = useSettingsPageNames(view);

  const handleLanguageChange = useCallback(
    (language: AppLanguage) => {
      if (language === settings.language) {
        retryLanguage(language);
        return;
      }
      void updateSettings({ language });
    },
    [settings.language, updateSettings],
  );

  const handlePlaybackTest = useCallback(async () => {
    if (!voiceAudioEngine || isPlaybackTestRunning) {
      return;
    }

    setIsPlaybackTestRunning(true);
    setPlaybackTestResult(null);

    try {
      const { source } = await loadThinkingCue();
      await voiceAudioEngine.initialize();
      voiceAudioEngine.stop();
      await voiceAudioEngine.play(source);
      setPlaybackTestResult(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("[Settings] Playback test failed", error);
      setPlaybackTestResult(t("settings.diagnostics.playbackFailed", { message }));
    } finally {
      setIsPlaybackTestRunning(false);
    }
  }, [isPlaybackTestRunning, t, voiceAudioEngine]);

  const handleHostAdded = useCallback(
    (serverId: string) => {
      const target = buildSettingsHostSectionRoute(serverId, "connection");
      if (isCompactLayout) {
        router.push(target);
      } else {
        router.replace(target);
      }
    },
    [isCompactLayout, router],
  );

  const handleAddHost = useAddHost({ onAdded: handleHostAdded });
  const { confirmLeave } = useSettingsLeave();
  const leaveAfterOwnAction = useLeaveAfterOwnAction();

  const navigateRoute = useCallback(
    (target: Parameters<typeof router.push>[0]) => {
      if (isCompactLayout) {
        router.push(target);
      } else {
        router.replace(target);
      }
    },
    [isCompactLayout, router],
  );

  const handleSelectSection = useCallback(
    (section: SettingsSectionSlug) => {
      if (view.kind === "section" && view.section === section) {
        return;
      }
      const target = buildSettingsSectionRoute(section);
      confirmLeave(() => navigateRoute(target));
    },
    [confirmLeave, navigateRoute, view],
  );

  const handleOpenHost = useCallback(
    (_serverId: string, pathname: string) => confirmLeave(() => navigateRoute(pathname as Href)),
    [confirmLeave, navigateRoute],
  );

  const handleOpenHostRoot = useCallback(
    (serverId: string) => navigateRoute(buildSettingsHostRoute(serverId)),
    [navigateRoute],
  );

  const handleOpenPlugins = useCallback(() => {
    confirmLeave(() => navigateRoute(buildPluginsRoute()));
  }, [confirmLeave, navigateRoute]);

  const handleBackFromDetail = useCallback(() => {
    confirmLeave(() => returnFromSettings(view));
  }, [confirmLeave, view]);

  // A provider removed from its row may be the one whose page is open beside the list. Both are
  // stable, so each reads the view of its own moment: the answer arrives late, and the leave waits
  // until this screen is in front.
  const isOpenProvider = useStableEvent(
    (serverId: string, providerId: string) =>
      view.kind === "provider" && view.serverId === serverId && view.providerId === providerId,
  );
  const leaveRemovedProvider = useStableEvent((serverId: string, providerId: string) => {
    if (isOpenProvider(serverId, providerId)) handleBackFromDetail();
  });
  const handleProviderRemoved = useStableEvent((serverId: string, providerId: string) => {
    if (!isOpenProvider(serverId, providerId)) return;
    leaveAfterOwnAction(() => leaveRemovedProvider(serverId, providerId));
  });

  // An agent profile removed from its row may be the one open beside the list. Leave without
  // asking about unsaved edits to the profile that was just deleted.
  const handleAgentProfileRemoved = useStableEvent((serverId: string, profileId: string) => {
    if (view.kind !== "agentProfile") return;
    if (view.serverId === serverId && view.profileId === profileId) {
      leaveAfterOwnAction(() => returnFromSettings(view));
    }
  });

  const handleOpenHostPage = useCallback(
    (serverId: string, page: HostSectionSlug) => {
      const isShowingPage =
        hostPageOf(view) === page && "serverId" in view && view.serverId === serverId;
      if (isShowingPage) {
        // Pressing the page of an open item closes it back to the list it came from.
        if (view.kind !== "host") handleBackFromDetail();
        return;
      }
      confirmLeave(() => navigateRoute(buildSettingsHostSectionRoute(serverId, page)));
    },
    [confirmLeave, handleBackFromDetail, navigateRoute, view],
  );

  const handleHostRemoved = useCallback(() => {
    leaveRemovedHostSettings({ isCompact: isCompactLayout });
  }, [isCompactLayout]);

  const addProvider = useAddProvider();
  /** Opens an item from a list or its page. Beside the list, it takes the open item's place. */
  const openListItem = useCallback(
    (open: (serverId: string, options: SettingsItemOptions) => void) => {
      if (
        view.kind !== "host" &&
        view.kind !== "provider" &&
        view.kind !== "project" &&
        view.kind !== "agentProfile"
      )
        return;
      const replacesOpenItem = view.kind !== "host" && isSplit;
      confirmLeave(() => open(view.serverId, { replacesOpenItem }));
    },
    [confirmLeave, isSplit, view],
  );

  const handleOpenProvider = useCallback(
    (providerId: string) => {
      // The open provider's own row replaces nothing, so it must not ask about its unsaved edits.
      if (view.kind === "provider" && view.providerId === providerId) return;
      openListItem((serverId, options) => openProviderSettings(serverId, providerId, options));
    },
    [openListItem, view],
  );

  const handleOpenProject = useCallback(
    (projectId: string) => {
      // The open project's own row replaces nothing, so it must not ask about its unsaved edits.
      if (view.kind === "project" && view.projectId === projectId) return;
      openListItem((serverId, options) => openProjectSettings(serverId, projectId, options));
    },
    [openListItem, view],
  );

  const handleOpenAgentProfile = useCallback(
    (profileId: string | null) => {
      // An empty ID has no URL of its own; keep the current view.
      if (profileId === "") return;
      // The open profile's own row (or New profile when already creating) replaces nothing, so it
      // must not ask about its unsaved edits.
      if (view.kind === "agentProfile" && view.profileId === profileId) return;
      openListItem((serverId, { replacesOpenItem }) =>
        openAgentProfileSettings(
          serverId,
          profileId,
          replacesOpenItem && view.kind === "agentProfile"
            ? { replacing: view.profileId }
            : undefined,
        ),
      );
    },
    [openListItem, view],
  );

  const handleBackToWorkspace = useCallback(() => {
    const canOpenSidebar = isCompactLayout && hosts.length > 0;
    confirmLeave(() => returnFromSettings({ kind: "root" }, { canOpenSidebar }));
  }, [confirmLeave, isCompactLayout, hosts.length]);

  const titleSlots = useTitleSlots(view, host);

  const aboutDiagnostics = useMemo(
    () => ({
      voiceAudioEngine,
      isPlaybackTestRunning,
      playbackTestResult,
      handlePlaybackTest,
    }),
    [handlePlaybackTest, isPlaybackTestRunning, playbackTestResult, voiceAudioEngine],
  );

  const content: ReactNode = (() => {
    if (view.kind === "host" && view.section === "connection") {
      return (
        <HostConnectionPage
          serverId={view.serverId}
          onAddHost={handleAddHost}
          onHostRemoved={handleHostRemoved}
        />
      );
    }
    if (view.kind === "host") return renderDaemonPage(view);
    if (view.kind === "section") {
      if (!isAppPageAvailable(view.section)) return null;
      switch (view.section) {
        case "general":
          return (
            <>
              <GeneralSection settings={settings} handleLanguageChange={handleLanguageChange} />
              {isDesktopApp ? <IntegrationsSection /> : null}
            </>
          );
        case "appearance":
          return <AppearanceSection />;
        case "sidebar":
          return <SidebarNavSection />;
        case "shortcuts":
          return <KeyboardShortcutsSection />;
        case "chat":
          return (
            <>
              <SendingSection />
              <ChatSection />
              {isDesktopApp ? <OpenLocationSection /> : null}
              {supportsVimKeybindings ? <EditorSection /> : null}
              <TerminalSection />
              <FilesSection />
              {isDesktopApp ? <BrowserDataSection /> : null}
            </>
          );
        case "notifications":
          return (
            <>
              <NotificationsSection />
              {isDesktopApp ? <DesktopPermissionsSection /> : null}
            </>
          );
        case "about":
          return (
            <AboutSection
              appVersionText={appVersionText}
              nightlyBuildDetails={nightlyBuildDetails}
              isDesktopApp={isDesktopApp}
              diagnostics={aboutDiagnostics}
            />
          );
      }
    }
    return null;
  })();

  const listAndItem = renderListAndItem({
    view,
    title: pageTitle ?? "",
    host,
    onBack: handleBackFromDetail,
    addProvider,
    onOpenProvider: handleOpenProvider,
    onProviderRemoved: handleProviderRemoved,
    onOpenProject: handleOpenProject,
    onOpenAgentProfile: handleOpenAgentProfile,
    onAgentProfileRemoved: handleAgentProfileRemoved,
  });

  if (settingsLoading) {
    return (
      <View style={styles.loadingContainer} onLayout={onContentLayout}>
        <Text style={styles.loadingText}>{t("settings.loading")}</Text>
      </View>
    );
  }

  if (isCompactLayout && view.kind === "root") {
    return (
      <CompactListScreen
        title={t("settings.title")}
        onBack={handleBackToWorkspace}
        onLayout={onContentLayout}
      >
        <SettingsRootList
          onOpenAppPage={handleSelectSection}
          onOpenHost={handleOpenHostRoot}
          onOpenPlugins={handleOpenPlugins}
          onAddHost={handleAddHost}
        />
      </CompactListScreen>
    );
  }

  if (isCompactLayout && view.kind === "hostRoot") {
    return (
      <HostRootScreen
        serverId={view.serverId}
        onBack={handleBackFromDetail}
        onOpenPage={handleOpenHostPage}
        onLayout={onContentLayout}
      />
    );
  }

  // Desktop split view and compact detail view share one wrapper tree around the
  // detail pane so resizing across the compact breakpoint never unmounts active
  // detail screens or discards in-progress edits (e.g., a half-filled agent profile).
  return (
    <View style={styles.container} onLayout={onContentLayout}>
      <View style={desktopStyles.row}>
        {isCompactLayout ? null : (
          <WindowChromeRegion corners="top-left">
            <SettingsSidebarFrame>
              <SettingsRail
                selection={railSelectionOf(view)}
                onOpenAppPage={handleSelectSection}
                onOpenHostPage={handleOpenHostPage}
                onOpenHost={handleOpenHost}
                onOpenPlugins={handleOpenPlugins}
                onAddHost={handleAddHost}
                onBackToWorkspace={handleBackToWorkspace}
              />
            </SettingsSidebarFrame>
          </WindowChromeRegion>
        )}
        <WindowChromeRegion corners={isCompactLayout ? "both" : "top-right"}>
          <View
            style={isCompactLayout ? desktopStyles.compactContentPane : desktopStyles.contentPane}
            testID={isCompactLayout ? undefined : "settings-detail-pane"}
          >
            {listAndItem ?? (
              <PageLayout
                title={pageTitle}
                host={host}
                onBack={isCompactLayout ? handleBackFromDetail : undefined}
                actions={titleSlots.actions}
                status={titleSlots.status}
                titleTestID={isCompactLayout ? undefined : "settings-detail-header-title"}
                testID={isCompactLayout ? undefined : "settings-detail-scroll-body"}
              >
                {content}
              </PageLayout>
            )}
          </View>
        </WindowChromeRegion>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const styles = StyleSheet.create((theme) => ({
  loadingContainer: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
    alignItems: "center",
    justifyContent: "center",
  },
  loadingText: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  container: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  scrollView: {
    flex: 1,
  },
  aboutValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  aboutUpdateHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  aboutCommunity: {
    marginTop: theme.spacing[4],
  },
  aboutUpdateActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  aboutUpdateProgress: {
    marginTop: theme.spacing[2],
    maxWidth: 260,
  },
  placeholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[8],
  },
  placeholderText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  confirmText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  confirmActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
  bypassControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
}));

const FLEX_1_STYLE = { flex: 1 } as const;
// A compact list screen only scrolls vertically, so allow vertical browser
// panning while leaving horizontal edge swipes to MobileGestureWrapper on web.
const COMPACT_LIST_TOUCH_STYLE = isWeb
  ? ({ touchAction: "pan-y" } as unknown as ViewStyle)
  : undefined;

const desktopStyles = StyleSheet.create({
  sidebarFrame: { flexShrink: 0, minHeight: 0 },
  row: {
    flex: 1,
    flexDirection: "row",
  },
  contentPane: {
    flex: 1,
    minWidth: SETTINGS_DESKTOP_DETAIL_MIN_WIDTH,
  },
  compactContentPane: {
    flex: 1,
    minWidth: 0,
  },
});
