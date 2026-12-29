import HardDrive from "lucide-react-native/icons/hard-drive";
import { PluginSettingsContent } from "@/plugins/settings";
import { useInstalledPlugin } from "@/plugins/registry";
import { AppearanceText as Text } from "@/appearance/text";
import { useHardwareKeyboardPresent } from "@/keyboard";
import { useAddHost } from "@/hosts/add-host";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComponentType, ReactNode } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  View,
  type PressableStateCallbackType,
  type ViewStyle,
} from "react-native";
import { useRouter } from "expo-router";
import { useFocusEffect } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import ArrowLeft from "lucide-react-native/icons/arrow-left";
import Settings from "lucide-react-native/icons/settings";
import Palette from "lucide-react-native/icons/palette";
import Server from "lucide-react-native/icons/server";
import Boxes from "lucide-react-native/icons/boxes";
import Keyboard from "lucide-react-native/icons/keyboard";
import Info from "lucide-react-native/icons/info";
import Bell from "lucide-react-native/icons/bell";
import Plus from "lucide-react-native/icons/plus";
import FolderOpen from "lucide-react-native/icons/folder-open";
import FolderGit2 from "lucide-react-native/icons/folder-git-2";
import SquareTerminal from "lucide-react-native/icons/square-terminal";
import Smartphone from "lucide-react-native/icons/smartphone";
import Sparkles from "lucide-react-native/icons/sparkles";
import Mic from "lucide-react-native/icons/mic";
import Blocks from "lucide-react-native/icons/blocks";
import MessageSquare from "lucide-react-native/icons/message-square";
import Layers from "lucide-react-native/icons/layers";
import Laptop from "lucide-react-native/icons/laptop";
import Cable from "lucide-react-native/icons/cable";
import { McpServerSettings } from "@/mcp-server";
import { useHostFeature } from "@/runtime/host-features";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { ComboboxTrigger, type ComboboxTriggerState } from "@/components/ui/combobox-trigger";
import { SidebarHeaderRow } from "@/components/sidebar/sidebar-header-row";
import { HostPicker as SharedHostPicker } from "@/components/hosts/host-picker";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import type { SurfaceBackdrop } from "@/styles/surface-backdrop";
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
import { useHosts } from "@/runtime/host-runtime";
import {
  orderHostsLocalFirst,
  resolveActiveHostServerId,
  type HostProfile,
} from "@/types/host-connection";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WindowChromeRegion, WindowChromeSafeArea } from "@/utils/desktop-window";
import { confirmDialog } from "@/utils/confirm-dialog";
import { BackHeader } from "@/components/headers/back-header";
import { PageLayout } from "@/components/page-layout";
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
  HostWorkspacesPage,
  HostProvidersPage,
  HostUsagePage,
  HostTerminalsPage,
} from "@/screens/settings/host-page";
import { ClientHostDetailPage, ClientHostsSection } from "@/screens/settings/client-hosts-page";
import {
  pluginExecutionApprovals,
  usePluginExecutionApprovalBypass,
  usePluginExecutionBypassDisableUnsaved,
} from "@/plugins/execution-approval";
import { HostVoicePage } from "@/screens/settings/voice/voice-page";
import ProjectsScreen from "@/screens/projects-screen";
import ProjectSettingsScreen from "@/screens/project-settings-screen";
import { ProviderDetailPage, ProvidersListAndItem, useAddProvider } from "@/provider-settings";
import {
  SETTINGS_DESKTOP_DETAIL_MIN_WIDTH,
  SETTINGS_DESKTOP_SIDEBAR_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { resolveLayoutValue } from "@/components/ui/control-sizing";
import { density, densityIconSize } from "@/styles/density";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useStableEvent } from "@/hooks/use-stable-event";
import {
  type EnableBuiltInDaemonOption,
  useEnableBuiltInDaemonOption,
} from "@/desktop/hooks/use-enable-built-in-daemon-option";
import {
  buildClientHostSettingsRoute,
  buildPluginsRoute,
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
  type HostSectionSlug,
  type SettingsSectionSlug,
} from "@/utils/host-routes";
import {
  selectSettingsHost,
  useSettingsHostSelection,
  useSettingsScrollPosition,
} from "@/navigation/settings-presentation";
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
import { lucideIcon } from "@/components/ui/icon";
import { builtinSidebarNavIcon } from "@/sidebar-nav";

// ---------------------------------------------------------------------------
// View model
// ---------------------------------------------------------------------------

interface SidebarSectionItem {
  id: SettingsSectionSlug;
  labelKey: string;
  icon: ComponentType<{ size: number; color: string }>;
  desktopOnly?: boolean;
  webOnly?: boolean;
  hardwareKeyboardOnly?: boolean;
  /** The page body, for pages that need nothing from the settings screen. */
  Content?: ComponentType;
}

const SIDEBAR_SECTION_ITEMS: SidebarSectionItem[] = [
  { id: "general", labelKey: "settings.sections.general", icon: Settings },
  { id: "hosts", labelKey: "settings.sections.hosts", icon: Laptop },
  {
    id: "appearance",
    labelKey: "settings.sections.appearance",
    icon: Palette,
    Content: AppearanceSection,
  },
  {
    id: "sidebar",
    labelKey: "settings.sections.sidebar",
    icon: lucideIcon("sidebar-left"),
    Content: SidebarNavSection,
  },
  { id: "chat", labelKey: "settings.sections.chatAndPanes", icon: MessageSquare },
  {
    id: "shortcuts",
    labelKey: "settings.sections.shortcuts",
    icon: Keyboard,
    hardwareKeyboardOnly: true,
    Content: KeyboardShortcutsSection,
  },
  {
    id: "notifications",
    labelKey: "settings.sections.notifications",
    icon: Bell,
  },
  { id: "about", labelKey: "settings.sections.about", icon: Info },
];

function isSectionAvailable(
  item: SidebarSectionItem,
  isDesktopApp: boolean,
  hardwareKeyboardPresent: boolean,
): boolean {
  if (item.hardwareKeyboardOnly && !hardwareKeyboardPresent) return false;
  return (!item.desktopOnly || isDesktopApp) && (!item.webOnly || isWeb);
}

interface HostSectionItem {
  id: HostSectionSlug;
  labelKey: string;
  icon: ComponentType<{ size: number; color: string }>;
}

const HOST_SECTION_ITEMS: HostSectionItem[] = [
  { id: "providers", labelKey: "settings.hostSections.providers", icon: Boxes },
  { id: "agent-profiles", labelKey: "settings.hostSections.agentProfiles", icon: Layers },
  { id: "tools", labelKey: "settings.hostSections.tools", icon: Sparkles },
  { id: "projects", labelKey: "settings.projects", icon: FolderOpen },
  { id: "workspaces", labelKey: "settings.hostSections.workspaces", icon: FolderGit2 },
  { id: "storage", labelKey: "settings.hostSections.storage", icon: HardDrive },
  { id: "voice", labelKey: "settings.hostSections.voice", icon: Mic },
  {
    id: "usage",
    labelKey: "settings.hostSections.usage",
    icon: lucideIcon(builtinSidebarNavIcon("usage")),
  },
  { id: "terminals", labelKey: "settings.hostSections.terminals", icon: SquareTerminal },
  { id: "plugins", labelKey: "settings.hostSections.plugins", icon: Blocks },
  { id: "devices", labelKey: "devices.title", icon: Smartphone },
  { id: "mcp-server", labelKey: "mcpServer.title", icon: Cable },
  { id: "daemon", labelKey: "settings.hostSections.daemon", icon: Server },
];

/** The host section a view is in. An open item's page is in its list's section. */
function hostSectionOf(view: SettingsView): HostSectionSlug | null {
  if (view.kind === "host") return view.section;
  if (view.kind === "project") return "projects";
  if (view.kind === "provider") return "providers";
  if (view.kind === "agentProfile") return "agent-profiles";
  return null;
}

function WorkspaceStorageSettings({ serverId }: { serverId: string }) {
  const [screenId, setScreenId] = useState("storage");
  return (
    <PluginSettingsContent
      serverId={serverId}
      pluginId="workspace-storage"
      screenId={screenId}
      onSelectScreen={setScreenId}
    />
  );
}

function renderHostSettingsContent(view: Extract<SettingsView, { kind: "host" }>): ReactNode {
  switch (view.section) {
    case "providers":
    case "projects":
    case "agent-profiles":
      // A list with item pages; SettingsScreen builds it with its open item.
      return null;
    case "tools":
      return <HostToolsPage serverId={view.serverId} />;
    case "storage":
      return <WorkspaceStorageSettings key={view.serverId} serverId={view.serverId} />;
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

// ---------------------------------------------------------------------------
// Trigger + sidebar style helpers
// ---------------------------------------------------------------------------

function makeSidebarItemStyle({
  isCompact,
  isSelected,
}: {
  isCompact: boolean;
  isSelected: boolean;
}) {
  return ({ hovered, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
    sidebarStyles.item,
    isCompact ? sidebarStyles.itemCompact : sidebarStyles.itemWide,
    Boolean(hovered) && sidebarStyles.itemHovered,
    isSelected && sidebarStyles.itemSelected,
    pressed && sidebarStyles.itemPressed,
  ];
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

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

/**
 * Local daemon first, then remaining hosts in their existing order.
 */
function useSortedHosts(
  hosts: HostProfile[],
  localServerId: string | null,
): readonly HostProfile[] {
  return useMemo(() => orderHostsLocalFirst(hosts, localServerId), [hosts, localServerId]);
}

interface SidebarSectionButtonProps {
  itemId: SettingsSectionSlug;
  label: string;
  icon: ComponentType<{ size: number; color: string }>;
  isSelected: boolean;
  onSelect: (section: SettingsSectionSlug) => void;
}

function SidebarSectionButton({
  itemId,
  label,
  icon: IconComponent,
  isSelected,
  onSelect,
}: SidebarSectionButtonProps) {
  const { theme, rt } = useUnistyles();
  const isCompact = useIsCompactFormFactor();
  const handlePress = useCallback(() => {
    onSelect(itemId);
  }, [onSelect, itemId]);
  const accessibilityState = useMemo(() => ({ selected: isSelected }), [isSelected]);
  const itemStyle = useMemo(
    () => makeSidebarItemStyle({ isCompact, isSelected }),
    [isCompact, isSelected],
  );
  const labelStyle = useMemo(
    () => [
      sidebarStyles.label,
      isCompact ? sidebarStyles.labelCompact : sidebarStyles.labelWide,
      isSelected && { color: theme.colors.foreground },
    ],
    [isCompact, isSelected, theme.colors.foreground],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      onPress={handlePress}
      testID={`settings-section-${itemId}`}
      style={itemStyle}
    >
      <IconComponent
        size={densityIconSize(rt, "md")}
        color={isSelected ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text style={labelStyle} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

interface SidebarHostSectionButtonProps {
  itemId: HostSectionSlug;
  label: string;
  icon: ComponentType<{ size: number; color: string }>;
  isSelected: boolean;
  onSelect: (section: HostSectionSlug) => void;
}

function SidebarHostSectionButton({
  itemId,
  label,
  icon: IconComponent,
  isSelected,
  onSelect,
}: SidebarHostSectionButtonProps) {
  const { theme, rt } = useUnistyles();
  const isCompact = useIsCompactFormFactor();
  const handlePress = useCallback(() => {
    onSelect(itemId);
  }, [onSelect, itemId]);
  const accessibilityState = useMemo(() => ({ selected: isSelected }), [isSelected]);
  const itemStyle = useMemo(
    () => makeSidebarItemStyle({ isCompact, isSelected }),
    [isCompact, isSelected],
  );
  const labelStyle = useMemo(
    () => [
      sidebarStyles.label,
      isCompact ? sidebarStyles.labelCompact : sidebarStyles.labelWide,
      isSelected && { color: theme.colors.foreground },
    ],
    [isCompact, isSelected, theme.colors.foreground],
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={accessibilityState}
      onPress={handlePress}
      testID={`settings-host-section-${itemId}`}
      style={itemStyle}
    >
      <IconComponent
        size={densityIconSize(rt, "md")}
        color={isSelected ? theme.colors.foreground : theme.colors.foregroundMuted}
      />
      <Text style={labelStyle} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

interface HostPickerProps {
  activeServerId: string | null;
  sortedHosts: readonly HostProfile[];
  onSelectHost: (serverId: string) => void;
  onAddHost: () => void;
  enableBuiltInDaemonOption: EnableBuiltInDaemonOption;
  layout: "desktop" | "mobile";
}

/**
 * Scopes the host sections to a host. Reuses the canonical sidebar host
 * switcher pattern (left-sidebar.tsx): a quiet row-styled trigger opening a
 * <Combobox>. The local host is listed first, each row shows the connection it
 * is using right now; an "Add host" row is always reachable from the list —
 * even with a single host.
 */
function HostPicker({
  activeServerId,
  sortedHosts,
  onSelectHost,
  onAddHost,
  enableBuiltInDaemonOption,
  layout,
}: HostPickerProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const activeHost =
    sortedHosts.find((host) => host.serverId === activeServerId) ?? sortedHosts[0] ?? null;

  const handleOpen = useCallback(() => setIsOpen(true), []);
  const hostOptionTestID = useCallback(
    (serverId: string) => `settings-host-picker-item-${serverId}`,
    [],
  );
  const triggerStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => [
      sidebarStyles.pickerTrigger,
      isCompact ? sidebarStyles.pickerTriggerCompact : sidebarStyles.pickerTriggerWide,
      hovered && sidebarStyles.pickerTriggerHovered,
      pressed && sidebarStyles.itemPressed,
    ],
    [isCompact],
  );
  const renderTriggerContent = useCallback(
    ({ hovered, pressed }: ComboboxTriggerState) => {
      let backdrop: SurfaceBackdrop;
      if (pressed) {
        backdrop = "surfaceSidebarSelected";
      } else if (hovered) {
        backdrop = "surfaceSidebarHover";
      } else {
        backdrop = layout === "mobile" ? "surface1" : "surfaceSidebar";
      }
      return (
        <>
          {activeHost ? (
            <HostStatusIcon serverId={activeHost.serverId} size="md" density backdrop={backdrop} />
          ) : null}
          <Text
            style={[
              sidebarStyles.pickerTriggerLabel,
              isCompact ? sidebarStyles.labelCompact : sidebarStyles.labelWide,
            ]}
            numberOfLines={1}
          >
            {activeHost?.label ?? t("settings.groups.host")}
          </Text>
        </>
      );
    },
    [activeHost, isCompact, layout, t],
  );

  return (
    <SharedHostPicker
      hosts={sortedHosts}
      value={activeServerId ?? ""}
      onSelect={onSelectHost}
      open={isOpen}
      onOpenChange={setIsOpen}
      anchorRef={triggerRef}
      includeAddHost
      onAddHost={onAddHost}
      includeEnableBuiltInDaemon={enableBuiltInDaemonOption.visible}
      onEnableBuiltInDaemon={enableBuiltInDaemonOption.onPress}
      showActiveConnection
      searchable={false}
      title={t("settings.hostPicker.switchHost")}
      desktopMinWidth={328}
      addHostTestID="settings-add-host"
      hostOptionTestID={hostOptionTestID}
    >
      <ComboboxTrigger
        ref={triggerRef}
        block
        style={triggerStyle}
        onPress={handleOpen}
        accessibilityRole="button"
        accessibilityLabel={t("settings.hostPicker.switchHost")}
        testID="settings-host-picker"
      >
        {renderTriggerContent}
      </ComboboxTrigger>
    </SharedHostPicker>
  );
}

/** A labelled group of sidebar rows. On compact layouts the rows sit together in one island. */
function SidebarGroup({ label, children }: { label?: string; children: ReactNode }) {
  const isCompact = useIsCompactFormFactor();
  return (
    <View
      style={[
        sidebarStyles.group,
        isCompact ? sidebarStyles.groupCompact : sidebarStyles.groupWide,
      ]}
    >
      {label ? (
        <Text
          style={[
            sidebarStyles.groupLabel,
            isCompact ? sidebarStyles.groupLabelCompact : sidebarStyles.groupLabelWide,
          ]}
        >
          {label}
        </Text>
      ) : null}
      <View
        style={[
          sidebarStyles.island,
          isCompact ? sidebarStyles.islandCompact : sidebarStyles.islandWide,
        ]}
      >
        {children}
      </View>
    </View>
  );
}

interface SettingsSidebarProps {
  view: SettingsView;
  onSelectSection: (section: SettingsSectionSlug) => void;
  onSelectHostSection: (section: HostSectionSlug) => void;
  onSelectHost: (serverId: string) => void;
  onAddHost: () => void;
  onBackToWorkspace: () => void;
  activeHostServerId: string | null;
  layout: "desktop" | "mobile";
}

function SettingsSidebar({
  view,
  onSelectSection,
  onSelectHostSection,
  onSelectHost,
  onAddHost,
  onBackToWorkspace,
  activeHostServerId,
  layout,
}: SettingsSidebarProps) {
  const { theme, rt } = useUnistyles();
  const { t } = useTranslation();
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const sortedHosts = useSortedHosts(hosts, localServerId);
  const hasHosts = sortedHosts.length > 0;
  const enableBuiltInDaemonOption = useEnableBuiltInDaemonOption();
  const isDesktopApp = isElectronRuntime();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const supportsMcpServer = useHostFeature(activeHostServerId, "mcpServer");
  const storage = useInstalledPlugin(activeHostServerId ?? "", "workspace-storage");
  const hostItems = HOST_SECTION_ITEMS.filter(
    (item) => (item.id !== "mcp-server" || supportsMcpServer) && (item.id !== "storage" || storage),
  );
  const items = SIDEBAR_SECTION_ITEMS.filter((item) =>
    isSectionAvailable(item, isDesktopApp, hardwareKeyboardPresent),
  );
  const insets = useSafeAreaInsets();
  const isCompact = useIsCompactFormFactor();
  const isDesktop = layout === "desktop";
  const actionItemStyle = useMemo(
    () => makeSidebarItemStyle({ isCompact, isSelected: false }),
    [isCompact],
  );
  const actionLabelStyle = useMemo(
    () => [sidebarStyles.label, isCompact ? sidebarStyles.labelCompact : sidebarStyles.labelWide],
    [isCompact],
  );
  const { scroll: sidebarScroll } = useSettingsScrollPosition("sidebar", isDesktop);
  const outerContainerStyle = useMemo(
    () => [isDesktop ? sidebarStyles.desktopContainer : sidebarStyles.mobileContainer],
    [isDesktop],
  );
  const innerContainerStyle = useMemo(
    () => [{ flex: 1 }, isDesktop ? { paddingTop: insets.top } : null],
    [insets.top, isDesktop],
  );
  let selectedSectionId: SettingsSectionSlug | null = null;
  if (view.kind === "section") {
    selectedSectionId = view.section;
  } else if (view.kind === "clientHost") {
    selectedSectionId = "hosts";
  }
  const selectedHostSection = hostSectionOf(view);

  const sidebarBody = (
    <>
      <SidebarGroup label={t("settings.groups.app")}>
        {items.map((item) => (
          <SidebarSectionButton
            key={item.id}
            itemId={item.id}
            label={t(item.labelKey)}
            icon={item.icon}
            isSelected={selectedSectionId === item.id}
            onSelect={onSelectSection}
          />
        ))}
      </SidebarGroup>
      {hasHosts ? (
        <SidebarGroup label={t("settings.groups.host")}>
          <HostPicker
            activeServerId={activeHostServerId}
            sortedHosts={sortedHosts}
            onSelectHost={onSelectHost}
            onAddHost={onAddHost}
            enableBuiltInDaemonOption={enableBuiltInDaemonOption}
            layout={layout}
          />
          {hostItems.map((item) => (
            <SidebarHostSectionButton
              key={item.id}
              itemId={item.id}
              label={t(item.labelKey)}
              icon={item.icon}
              isSelected={selectedHostSection === item.id}
              onSelect={onSelectHostSection}
            />
          ))}
        </SidebarGroup>
      ) : (
        <SidebarGroup>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("settings.addHost")}
            onPress={onAddHost}
            testID="settings-add-host"
            style={actionItemStyle}
          >
            <Plus size={densityIconSize(rt, "md")} color={theme.colors.foregroundMuted} />
            <Text style={actionLabelStyle} numberOfLines={1}>
              {t("settings.addHost")}
            </Text>
          </Pressable>
          {enableBuiltInDaemonOption.visible ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("settings.enableBuiltInDaemon")}
              onPress={enableBuiltInDaemonOption.onPress}
              testID="settings-enable-built-in-daemon"
              style={actionItemStyle}
            >
              <Server size={densityIconSize(rt, "md")} color={theme.colors.foregroundMuted} />
              <Text style={actionLabelStyle} numberOfLines={1}>
                {t("settings.enableBuiltInDaemon")}
              </Text>
            </Pressable>
          ) : null}
        </SidebarGroup>
      )}
    </>
  );

  return (
    <View
      accessibilityLabel={t("settings.title")}
      role="navigation"
      style={outerContainerStyle}
      testID="settings-sidebar"
    >
      {isDesktop ? (
        <View style={innerContainerStyle}>
          <TitlebarDragSurface style={sidebarStyles.sidebarDragArea}>
            <WindowChromeSafeArea placement="below" />
            <SidebarHeaderRow
              icon={ArrowLeft}
              label={t("settings.backToWorkspace")}
              onPress={onBackToWorkspace}
              testID="settings-back-to-workspace"
            />
          </TitlebarDragSurface>
          <ScrollView
            style={sidebarStyles.scrollBody}
            showsVerticalScrollIndicator={false}
            testID="settings-sidebar-scroll-body"
            {...sidebarScroll}
          >
            {sidebarBody}
          </ScrollView>
        </View>
      ) : (
        sidebarBody
      )}
    </View>
  );
}

function renderListAndItem(input: {
  view: SettingsView;
  title: string;
  onBack: () => void;
  addProvider: ReturnType<typeof useAddProvider>;
  onOpenProvider: (providerId: string) => void;
  onProviderRemoved: (serverId: string, providerId: string) => void;
  onOpenProject: (projectId: string) => void;
  onOpenAgentProfile: (profileId: string | null) => void;
  onAgentProfileRemoved: (serverId: string, profileId: string) => void;
}): ReactNode {
  const { view, title, onBack } = input;
  const section = hostSectionOf(view);
  if (!("serverId" in view)) return null;
  if (section === "providers") {
    const openProviderId = view.kind === "provider" ? view.providerId : null;
    const layout = {
      listKey: `providers:${view.serverId}`,
      title,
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

function SettingsDetailPane({
  view,
  isCompactLayout,
  detailTitle,
  detailActions,
  onBack,
  content,
  listAndItem,
}: {
  view: SettingsView;
  isCompactLayout: boolean;
  detailTitle: string | undefined;
  detailActions: React.ReactNode;
  onBack: () => void;
  content: React.ReactNode;
  /** A section with item pages lays itself out; `content` covers every other page. */
  listAndItem: React.ReactNode;
}) {
  const pageTitle = !isCompactLayout && view.kind === "clientHost" ? undefined : detailTitle;

  const page = listAndItem ?? (
    <PageLayout
      // A client host page draws its own title on desktop, naming the list it came from.
      title={pageTitle}
      onBack={isCompactLayout ? onBack : undefined}
      actions={detailActions}
      titleTestID={isCompactLayout ? undefined : "settings-detail-header-title"}
      testID={isCompactLayout ? undefined : "settings-detail-scroll-body"}
    >
      {content}
    </PageLayout>
  );

  return (
    <WindowChromeRegion corners={isCompactLayout ? "both" : "top-right"}>
      <View
        style={isCompactLayout ? desktopStyles.compactContentPane : desktopStyles.contentPane}
        testID={isCompactLayout ? undefined : "settings-detail-pane"}
      >
        {page}
      </View>
    </WindowChromeRegion>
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

function SettingsScreenContent({ view, onContentLayout }: SettingsScreenProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const voiceAudioEngine = useVoiceAudioEngineOptional();
  const { settings, isLoading: settingsLoading, updateSettings } = useAppSettings();
  const [isPlaybackTestRunning, setIsPlaybackTestRunning] = useState(false);
  const [playbackTestResult, setPlaybackTestResult] = useState<string | null>(null);
  const isDesktopApp = isElectronRuntime();
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  const appVersion = resolveAppVersion();
  const appVersionText = formatVersionWithPrefix(appVersion);
  const nightlyBuildDetails = formatNightlyBuildDetails();
  const isCompactLayout = useIsCompactFormFactor();
  const isSplit = useIsSettingsSplit();
  const insets = useSafeAreaInsets();
  const insetBottomStyle = useMemo(() => ({ paddingBottom: insets.bottom }), [insets.bottom]);
  const hosts = useHosts();
  const localServerId = useLocalDaemonServerId();
  const sortedHosts = useSortedHosts(hosts, localServerId);
  const selectedSettingsHostServerId = useSettingsHostSelection();

  // The host the four sections scope to: the host on the active view, otherwise
  // the picker choice, otherwise the connected local daemon, otherwise the first host.
  const activeHostServerId = useMemo(() => {
    if (
      view.kind === "host" ||
      view.kind === "project" ||
      view.kind === "provider" ||
      view.kind === "agentProfile"
    )
      return view.serverId;
    return resolveActiveHostServerId({
      selectedServerId: selectedSettingsHostServerId,
      localServerId,
      hosts,
      orderedHosts: sortedHosts,
    });
  }, [view, selectedSettingsHostServerId, localServerId, hosts, sortedHosts]);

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
      selectSettingsHost(serverId);
      const target = buildClientHostSettingsRoute(serverId);
      if (isCompactLayout) {
        router.push(target);
      } else {
        router.replace(target);
      }
    },
    [isCompactLayout, router],
  );

  const handleAddHost = useAddHost({ onAdded: handleHostAdded });
  const enableBuiltInDaemonOption = useEnableBuiltInDaemonOption();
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

  // Picker: choose the host for host-section rows. If the user is already on a
  // host detail route, keep that detail section and swap only the host segment.
  const handleSelectHost = useCallback(
    (serverId: string) => {
      if (view.kind === "host" && view.serverId === serverId) {
        return;
      }
      const applySelection = () => {
        selectSettingsHost(serverId);
        // An open item belongs to the old host, so the new one opens at its list.
        const section = hostSectionOf(view);
        if (section) {
          navigateRoute(buildSettingsHostSectionRoute(serverId, section));
        }
      };
      confirmLeave(applySelection);
    },
    [confirmLeave, navigateRoute, view],
  );

  const handleBackFromDetail = useCallback(() => {
    confirmLeave(() => {
      if (view.kind === "clientHost" && !isCompactLayout) {
        router.replace(buildSettingsSectionRoute("hosts"));
        return;
      }
      returnFromSettings(view);
    });
  }, [confirmLeave, isCompactLayout, router, view]);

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

  const handleSelectHostSection = useCallback(
    (section: HostSectionSlug) => {
      if (!activeHostServerId) {
        confirmLeave(handleAddHost);
        return;
      }
      const isShowingSection =
        hostSectionOf(view) === section &&
        "serverId" in view &&
        view.serverId === activeHostServerId;
      if (isShowingSection) {
        // Pressing the section of an open item closes it back to the list it came from.
        if (view.kind !== "host") handleBackFromDetail();
        return;
      }
      if (section === "plugins") {
        confirmLeave(() => navigateRoute(buildPluginsRoute()));
        return;
      }
      const target = buildSettingsHostSectionRoute(activeHostServerId, section);
      confirmLeave(() => navigateRoute(target));
    },
    [activeHostServerId, confirmLeave, handleAddHost, handleBackFromDetail, navigateRoute, view],
  );

  const handleSelectClientHost = useCallback(
    (serverId: string) => {
      const target = buildClientHostSettingsRoute(serverId);
      confirmLeave(() => navigateRoute(target));
    },
    [confirmLeave, navigateRoute],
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
    const canOpenSidebar = isCompactLayout && sortedHosts.length > 0;
    confirmLeave(() => returnFromSettings({ kind: "root" }, { canOpenSidebar }));
  }, [confirmLeave, isCompactLayout, sortedHosts.length]);

  const detailTitle = ((): string | undefined => {
    if (view.kind === "host") {
      const item = HOST_SECTION_ITEMS.find((s) => s.id === view.section);
      return item ? t(item.labelKey) : undefined;
    }
    if (view.kind === "section") {
      const item = SIDEBAR_SECTION_ITEMS.find((s) => s.id === view.section);
      return item ? t(item.labelKey) : undefined;
    }
    if (view.kind === "clientHost") {
      return t("settings.sections.hosts");
    }
    if (view.kind === "project") {
      return t("settings.projects");
    }
    if (view.kind === "provider") return t("settings.hostSections.providers");
    if (view.kind === "agentProfile") return t("settings.host.agentProfiles.sectionTitle");
    return undefined;
  })();

  const devicesServerId = view.kind === "host" && view.section === "devices" ? view.serverId : null;
  const showsShortcuts = view.kind === "section" && view.section === "shortcuts";
  const detailActions = useMemo(() => {
    if (devicesServerId) return <PairDeviceHeaderAction serverId={devicesServerId} />;
    if (showsShortcuts) return <ResetAllShortcutsAction />;
    return undefined;
  }, [devicesServerId, showsShortcuts]);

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
    if (view.kind === "clientHost") {
      return (
        <ClientHostDetailPage
          serverId={view.serverId}
          onBack={handleBackFromDetail}
          onAddHost={handleAddHost}
          onHostRemoved={handleHostRemoved}
        />
      );
    }
    if (view.kind === "host") {
      return renderHostSettingsContent(view);
    }
    if (view.kind === "section") {
      const item = SIDEBAR_SECTION_ITEMS.find((candidate) => candidate.id === view.section);
      if (!item || !isSectionAvailable(item, isDesktopApp, hardwareKeyboardPresent)) return null;
      switch (view.section) {
        case "general":
          return (
            <>
              <GeneralSection settings={settings} handleLanguageChange={handleLanguageChange} />
              {isDesktopApp ? <IntegrationsSection /> : null}
            </>
          );
        case "hosts":
          return (
            <ClientHostsSection
              onSelectHost={handleSelectClientHost}
              onAddHost={handleAddHost}
              enableBuiltInDaemonOption={enableBuiltInDaemonOption}
            />
          );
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
        default:
          return item.Content ? <item.Content /> : null;
      }
    }
    return null;
  })();

  const listAndItem = renderListAndItem({
    view,
    title: detailTitle ?? "",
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

  // Mobile root: full-screen sidebar-as-list.
  if (isCompactLayout && view.kind === "root") {
    return (
      <View style={[styles.container, COMPACT_ROOT_TOUCH_STYLE]} onLayout={onContentLayout}>
        <BackHeader title={t("settings.title")} onBack={handleBackToWorkspace} />
        <ScrollView
          style={[styles.scrollView, COMPACT_ROOT_TOUCH_STYLE]}
          contentContainerStyle={insetBottomStyle}
        >
          <SettingsSidebar
            view={view}
            onSelectSection={handleSelectSection}
            onSelectHostSection={handleSelectHostSection}
            onSelectHost={handleSelectHost}
            onAddHost={handleAddHost}
            onBackToWorkspace={handleBackToWorkspace}
            activeHostServerId={activeHostServerId}
            layout="mobile"
          />
        </ScrollView>
      </View>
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
            <SettingsSidebar
              view={view}
              onSelectSection={handleSelectSection}
              onSelectHostSection={handleSelectHostSection}
              onSelectHost={handleSelectHost}
              onAddHost={handleAddHost}
              onBackToWorkspace={handleBackToWorkspace}
              activeHostServerId={activeHostServerId}
              layout="desktop"
            />
          </WindowChromeRegion>
        )}
        <SettingsDetailPane
          view={view}
          isCompactLayout={isCompactLayout}
          detailTitle={detailTitle}
          detailActions={detailActions}
          onBack={handleBackFromDetail}
          content={content}
          listAndItem={listAndItem}
        />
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
// Compact /settings root only scrolls vertically, so allow vertical browser
// panning while leaving horizontal edge swipes to MobileGestureWrapper on web.
const COMPACT_ROOT_TOUCH_STYLE = isWeb
  ? ({ touchAction: "pan-y" } as unknown as ViewStyle)
  : undefined;

const desktopStyles = StyleSheet.create({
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

const sidebarStyles = StyleSheet.create((theme) => ({
  desktopContainer: {
    width: SETTINGS_DESKTOP_SIDEBAR_WIDTH,
    flexShrink: 1,
    borderRightWidth: 1,
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSidebar,
  },
  scrollBody: {
    flex: 1,
  },
  sidebarDragArea: {
    position: "relative",
  },
  mobileContainer: {
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  // Compact values draw each group as an island of tiles; desktop keeps a plain list.
  // Use vertical margin rather than padding so trailing empty group padding cannot
  // intersect the scrollport top alone and capture browser scroll anchoring.
  group: {
    marginVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
  },
  groupCompact: {
    gap: theme.spacing[1],
  },
  groupWide: {
    gap: theme.spacing[0.5],
  },
  groupLabel: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
    color: theme.colors.foregroundExtraMuted,
    paddingVertical: theme.spacing[1],
  },
  groupLabelCompact: {
    paddingHorizontal: theme.spacing[4],
  },
  groupLabelWide: {
    paddingHorizontal: theme.spacing[2],
  },
  island: {
    overflow: "hidden",
  },
  islandCompact: {
    gap: 2,
    borderRadius: theme.borderRadius["2xl"],
  },
  islandWide: {
    gap: theme.spacing[0.5],
    borderRadius: 0,
  },
  item: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[1],
  },
  itemCompact: {
    gap: theme.spacing[3],
    minHeight: 52,
    paddingHorizontal: theme.spacing[4],
    borderRadius: 0,
    backgroundColor: theme.colors.surface1,
  },
  itemWide: {
    gap: theme.spacing[2],
    minHeight: resolveLayoutValue(density.tightRowHeight, { compactLayout: false }),
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: "transparent",
  },
  itemHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  itemSelected: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  // The workspace rows' pressed fill.
  itemPressed: {
    backgroundColor: theme.colors.surfaceSidebarSelected,
  },
  label: {
    color: theme.colors.foregroundMuted,
    fontWeight: theme.fontWeight.normal,
    flex: 1,
  },
  labelCompact: {
    fontSize: theme.fontSize.lg,
  },
  labelWide: {
    fontSize: theme.fontSize.base,
  },
  pickerTrigger: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[1],
  },
  pickerTriggerCompact: {
    gap: theme.spacing[3],
    minHeight: 52,
    paddingHorizontal: theme.spacing[4],
    borderRadius: 0,
    backgroundColor: theme.colors.surface1,
  },
  pickerTriggerWide: {
    gap: theme.spacing[2],
    minHeight: resolveLayoutValue(density.tightRowHeight, { compactLayout: false }),
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    backgroundColor: "transparent",
  },
  pickerTriggerHovered: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  pickerTriggerLabel: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.normal,
  },
}));
