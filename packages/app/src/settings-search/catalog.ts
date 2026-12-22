import { SYNTAX_THEME_OPTIONS } from "@getpaseo/highlight/themes";
import { NOTIFICATION_EVENT_KEYS } from "@/components/settings/notifications-model";
import { TAILSCALE_LABEL } from "@/devices/tailscale-state";
import type { HostFeatureName } from "@/runtime/host-features";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";

export type SettingsSearchPage =
  | { scope: "app"; section: SettingsSectionSlug }
  | { scope: "host"; section: HostSectionSlug };

export type SettingsCatalogLabel =
  | { kind: "i18n"; key: string }
  | { kind: "literal"; text: string };

/** Mirrors the rendering conditions of every settings page so search never lists hidden rows. */
export interface SettingsSearchEnvironment {
  isDesktopApp: boolean;
  isWeb: boolean;
  isWideLayout: boolean;
  hardwareKeyboardPresent: boolean;
  sendShortcutConfigurable: boolean;
  pushNotifications: boolean;
  hasExternalAppLinks: boolean;
  canEnableBuiltInDaemon: boolean;
  /** Fills `{{modifier}}` in option labels, such as "⌘". */
  sendModifier: string;
  hasHost: boolean;
  hostConnected: boolean;
  isLocalHost: boolean;
  canManageAccess: boolean;
  canManageDaemon: boolean;
  canUpdateRemoteDaemon: boolean;
  hasPreferredMetadataModel: boolean;
  mcpServerAuthOpen: boolean;
  hasMcpServerUrls: boolean;
  hasMcpCustomUrl: boolean;
  supportsHostFeature: (feature: HostFeatureName) => boolean;
}

export interface SettingsCatalogEntry {
  page: SettingsSearchPage;
  label: SettingsCatalogLabel;
  /** The section the row sits in, so "fonts" lists every font setting. */
  sectionKey?: string;
  /** What the setting can be set to, or what it holds. Matched but not shown. */
  optionKeys?: readonly string[];
  /** Literal keywords matched as-is, such as syntax highlight theme names. */
  extraKeywords?: readonly string[];
  /** Stable reveal id for rows whose label is dynamic or shared across rows in a locale. */
  revealId?: string;
  /** Collapsible group to expand before revealing a nested row. */
  expandGroupId?: string;
  isShown?: (environment: SettingsSearchEnvironment) => boolean;
}

type EntryDetails = Omit<SettingsCatalogEntry, "page" | "label">;

function onAppPage(section: SettingsSectionSlug) {
  return function createAppEntry(
    labelKey: string,
    details: EntryDetails = {},
  ): SettingsCatalogEntry {
    return {
      page: { scope: "app", section },
      label: { kind: "i18n", key: labelKey },
      ...details,
    };
  };
}

function onHostPage(section: HostSectionSlug) {
  return function createHostEntry(
    labelKey: string,
    details: EntryDetails = {},
  ): SettingsCatalogEntry {
    return {
      page: { scope: "host", section },
      label: { kind: "i18n", key: labelKey },
      ...details,
    };
  };
}

function onConnectedHostPage(section: HostSectionSlug) {
  return function createConnectedHostEntry(
    labelKey: string,
    { isShown, ...details }: EntryDetails = {},
  ): SettingsCatalogEntry {
    return {
      page: { scope: "host", section },
      label: { kind: "i18n", key: labelKey },
      ...details,
      isShown: (environment) =>
        environment.hostConnected && (isShown === undefined || isShown(environment)),
    };
  };
}

function withPrefix(prefix: string, names: readonly string[]): string[] {
  return names.map((name) => `${prefix}.${name}`);
}

const general = onAppPage("general");
const hosts = onAppPage("hosts");
const appearance = onAppPage("appearance");
const sidebar = onAppPage("sidebar");
const chat = onAppPage("chat");
const notifications = onAppPage("notifications");
const about = onAppPage("about");
const tools = onConnectedHostPage("tools");
const workspaces = onConnectedHostPage("workspaces");
const voice = onConnectedHostPage("voice");
const terminals = onConnectedHostPage("terminals");
const devices = onConnectedHostPage("devices");
const mcpServer = onConnectedHostPage("mcp-server");
const daemon = onHostPage("daemon");

function isDesktopApp(environment: SettingsSearchEnvironment): boolean {
  return environment.isDesktopApp;
}

function isWebEnv(environment: SettingsSearchEnvironment): boolean {
  return environment.isWeb;
}

function isWideLayout(environment: SettingsSearchEnvironment): boolean {
  return environment.isWideLayout;
}

function hasExternalAppLinks(environment: SettingsSearchEnvironment): boolean {
  return environment.hasExternalAppLinks;
}

function canEnableBuiltInDaemon(environment: SettingsSearchEnvironment): boolean {
  return environment.canEnableBuiltInDaemon;
}

function canConfigureSendShortcut(environment: SettingsSearchEnvironment): boolean {
  return environment.hardwareKeyboardPresent && environment.sendShortcutConfigurable;
}

function hasPushNotifications(environment: SettingsSearchEnvironment): boolean {
  return environment.pushNotifications;
}

function isLocalDesktopHost(environment: SettingsSearchEnvironment): boolean {
  return environment.isDesktopApp && environment.isLocalHost;
}

function canUpdateRemoteDaemon(environment: SettingsSearchEnvironment): boolean {
  return environment.canUpdateRemoteDaemon;
}

function hasResumeOnStartup(environment: SettingsSearchEnvironment): boolean {
  return environment.hostConnected && environment.supportsHostFeature("resumeOnStartupSetting");
}

function hasIdleRuntimeCleanup(environment: SettingsSearchEnvironment): boolean {
  return environment.hostConnected && environment.supportsHostFeature("idleRuntimeCleanupSetting");
}

function hasDaemonToolsConfig(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("daemonToolsConfig");
}

function hasSkillManagement(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("skillManagement");
}

function hasPreferredMetadataModel(environment: SettingsSearchEnvironment): boolean {
  return environment.hasPreferredMetadataModel;
}

function hasMetadataInstructions(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("metadataGenerationInstructions");
}

function hasSpeechSettings(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("speechSettings");
}

function canToggleAccessControl(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("daemonAccounts") && environment.canManageAccess;
}

function canManageHostPassword(environment: SettingsSearchEnvironment): boolean {
  return (
    environment.supportsHostFeature("daemonPasswordManagement") &&
    environment.canManageAccess &&
    environment.canManageDaemon
  );
}

function hasTailscaleRow(environment: SettingsSearchEnvironment): boolean {
  return (
    environment.hostConnected &&
    environment.supportsHostFeature("daemonAccounts") &&
    environment.canManageDaemon
  );
}

function isLegacyDevicesHost(environment: SettingsSearchEnvironment): boolean {
  return !environment.supportsHostFeature("daemonAccounts");
}

function hasMcpServer(environment: SettingsSearchEnvironment): boolean {
  return environment.supportsHostFeature("mcpServer");
}

function hasMcpCustomUrl(environment: SettingsSearchEnvironment): boolean {
  return hasMcpServer(environment) && environment.hasMcpCustomUrl;
}

function hasNoMcpCustomUrl(environment: SettingsSearchEnvironment): boolean {
  return hasMcpServer(environment) && !environment.hasMcpCustomUrl;
}

function canManageMcpAccess(environment: SettingsSearchEnvironment): boolean {
  return hasMcpServer(environment) && environment.canManageAccess;
}

function canManageMcpOAuth(environment: SettingsSearchEnvironment): boolean {
  return canManageMcpAccess(environment) && environment.supportsHostFeature("mcpServerOAuth");
}

function hasMcpDefaultAccess(environment: SettingsSearchEnvironment): boolean {
  return canManageMcpAccess(environment) && environment.mcpServerAuthOpen;
}

function hasMcpServerUrls(environment: SettingsSearchEnvironment): boolean {
  return hasMcpServer(environment) && environment.hasMcpServerUrls;
}

const OPEN_LOCATION = "settings.layout.openInSidePane";
const PANE_OPTIONS = withPrefix(`${OPEN_LOCATION}.destinations`, ["main", "side"]);
const SYNTAX_THEME_LABELS = SYNTAX_THEME_OPTIONS.map((option) => option.label);
const TOOLS_EXPAND_GROUP_ID = "host.tools.groups";

function openLocation(source: string, optionKeys: readonly string[]): SettingsCatalogEntry {
  return chat(`${OPEN_LOCATION}.sources.${source}.label`, {
    sectionKey: `${OPEN_LOCATION}.title`,
    optionKeys,
    isShown: isDesktopApp,
  });
}

/**
 * The settings search can open, in the order their pages show them. A page itself needs no entry.
 * Rows named by data, such as plugins, projects or keyboard shortcuts, are found through their page.
 */
export const SETTINGS_CATALOG: readonly SettingsCatalogEntry[] = [
  general("settings.general.language.label", {
    optionKeys: withPrefix("settings.general.language.options", [
      "system",
      "ar",
      "en",
      "es",
      "fr",
      "ja",
      "ko",
      "ptBR",
      "ru",
      "zhCN",
    ]),
  }),
  general("settings.general.setup.label", { isShown: isWebEnv }),
  general("settings.general.pluginExecutionBypass.label"),
  general("settings.general.externalAppLinks.label", { isShown: hasExternalAppLinks }),
  general("settings.integrations.commandLine.title", {
    sectionKey: "settings.integrations.title",
    isShown: isDesktopApp,
  }),

  hosts("settings.addHost"),
  hosts("settings.enableBuiltInDaemon", { isShown: canEnableBuiltInDaemon }),

  appearance("settings.appearance.theme.title", {
    optionKeys: withPrefix("settings.appearance.theme.options", [
      "light",
      "dark",
      "zinc",
      "midnight",
      "claude",
      "ghostty",
      "nikus",
      "pureBlack",
      "auto",
    ]),
  }),
  appearance("settings.appearance.fonts.interfaceFont", {
    sectionKey: "settings.appearance.fonts.title",
    isShown: isWebEnv,
  }),
  appearance("settings.appearance.fonts.interfaceSize", {
    sectionKey: "settings.appearance.fonts.title",
  }),
  appearance("settings.appearance.fonts.contentSize", {
    sectionKey: "settings.appearance.fonts.title",
  }),
  appearance("settings.appearance.fonts.codeFont", {
    sectionKey: "settings.appearance.fonts.title",
  }),
  appearance("settings.appearance.fonts.codeSize", {
    sectionKey: "settings.appearance.fonts.title",
  }),
  appearance("settings.appearance.layout.contentWidth", {
    sectionKey: "settings.appearance.layout.title",
    optionKeys: withPrefix("settings.appearance.layout", [
      "contentWidthDefault",
      "contentWidthWide",
      "contentWidthFull",
    ]),
  }),
  appearance("settings.appearance.syntax.highlightTheme", {
    sectionKey: "settings.appearance.syntax.title",
    extraKeywords: SYNTAX_THEME_LABELS,
  }),

  sidebar("settings.appearance.sidebar.view.title", {
    optionKeys: ["settings.appearance.sidebar.view.default"],
  }),
  sidebar(builtinSidebarNavLabelKey("usage"), {
    sectionKey: "settings.appearance.sidebar.footer.title",
    isShown: isWideLayout,
  }),

  chat("settings.general.sendShortcut.label", {
    sectionKey: "settings.general.sending",
    optionKeys: withPrefix("settings.general.sendShortcut.options", ["enter", "mod-enter"]),
    isShown: canConfigureSendShortcut,
  }),
  chat("settings.general.defaultSend.label", {
    sectionKey: "settings.general.sending",
    optionKeys: withPrefix("settings.general.defaultSend.options", ["interrupt", "steer", "queue"]),
  }),
  chat("settings.general.autoExpandReasoning.label", {
    sectionKey: "settings.appearance.detailLevel.title",
  }),
  chat("settings.general.chatDisplay.label", {
    sectionKey: "settings.appearance.detailLevel.title",
    optionKeys: withPrefix("settings.general.chatDisplay.options", [
      "full",
      "collapseToolCalls",
      "collapseTurns",
    ]),
  }),
  chat("settings.appearance.chatOutline.title", {
    sectionKey: "settings.appearance.detailLevel.title",
    isShown: isWebEnv,
  }),
  openLocation("explorerFiles", PANE_OPTIONS),
  openLocation("diffs", PANE_OPTIONS),
  openLocation("chatFiles", PANE_OPTIONS),
  openLocation("diffFiles", PANE_OPTIONS),
  openLocation("subagents", PANE_OPTIONS),
  openLocation("pullRequests", [...PANE_OPTIONS, `${OPEN_LOCATION}.destinations.explorer`]),
  openLocation(
    "serviceUrls",
    withPrefix("settings.general.serviceUrls.options", ["ask", "inApp", "external"]),
  ),
  chat("settings.editor.vimKeybindings", {
    sectionKey: "settings.editor.title",
    isShown: isWebEnv,
  }),
  chat("settings.general.terminalScrollback.label", {
    sectionKey: "settings.sections.terminal",
  }),
  chat("settings.general.browserData.profilesTitle", {
    optionKeys: ["settings.general.browserData.clear", "settings.general.browserData.siteData"],
    isShown: isDesktopApp,
  }),

  notifications("settings.notifications.enabled.label"),
  notifications("settings.notifications.hidePreviews.label", { isShown: hasPushNotifications }),
  ...NOTIFICATION_EVENT_KEYS.map((eventKey) =>
    notifications(`settings.notifications.events.${eventKey}.label`, {
      sectionKey: "settings.notifications.events.title",
    }),
  ),
  notifications("settings.notifications.plugins.enabled.label"),
  notifications("settings.notifications.permission", { isShown: isDesktopApp }),
  notifications("settings.notifications.playSound", { isShown: isDesktopApp }),
  notifications("settings.notifications.test", { isShown: isDesktopApp }),
  notifications("settings.permissions.microphone", {
    sectionKey: "settings.permissions.title",
    isShown: isDesktopApp,
  }),

  about("settings.about.appVersion"),
  about("changelog.title"),
  about("settings.about.releaseChannel.label", {
    optionKeys: withPrefix("settings.about.releaseChannel", ["stable", "nightly"]),
    isShown: isDesktopApp,
  }),
  about("settings.about.autoUpdate.label", {
    optionKeys: withPrefix("settings.about.autoUpdate.options", ["automatic", "notify", "off"]),
    isShown: isDesktopApp,
  }),
  about("settings.about.updates.label", { isShown: isDesktopApp }),
  about("settings.diagnostics.app.rowTitle", { sectionKey: "settings.diagnostics.title" }),
  about("settings.diagnostics.testAudio", { sectionKey: "settings.diagnostics.title" }),

  tools("settings.host.orchestration.systemPrompt.title", {
    sectionKey: "settings.host.tools.instructionsTitle",
  }),
  tools("settings.host.orchestration.enableTools.title", {
    sectionKey: "settings.host.tools.toolsTitle",
  }),
  tools("settings.host.tools.groups.orchestration.title", {
    sectionKey: "settings.host.orchestration.enableTools.title",
    expandGroupId: TOOLS_EXPAND_GROUP_ID,
    isShown: hasDaemonToolsConfig,
  }),
  tools("settings.host.tools.groups.schedules.title", {
    sectionKey: "settings.host.orchestration.enableTools.title",
    expandGroupId: TOOLS_EXPAND_GROUP_ID,
    isShown: hasDaemonToolsConfig,
  }),
  tools("settings.host.tools.groups.changeRequests.title", {
    sectionKey: "settings.host.orchestration.enableTools.title",
    expandGroupId: TOOLS_EXPAND_GROUP_ID,
    isShown: hasDaemonToolsConfig,
  }),
  tools("settings.host.tools.groups.browser.title", {
    sectionKey: "settings.host.orchestration.enableTools.title",
    expandGroupId: TOOLS_EXPAND_GROUP_ID,
  }),
  tools("settings.host.skills.title", {
    sectionKey: "settings.host.skills.sectionTitle",
    isShown: hasSkillManagement,
  }),

  workspaces("settings.host.workspaces.archiveAfterMerge.label"),
  workspaces("settings.metadataGeneration.selection", {
    sectionKey: "settings.metadataGeneration.title",
    optionKeys: withPrefix("settings.metadataGeneration", ["automatic", "preferred"]),
  }),
  workspaces("settings.metadataGeneration.model", {
    sectionKey: "settings.metadataGeneration.title",
    isShown: hasPreferredMetadataModel,
  }),
  workspaces("settings.metadataGeneration.instructions", {
    sectionKey: "settings.metadataGeneration.title",
    isShown: hasMetadataInstructions,
  }),

  voice("settings.voice.dictation.enabled", {
    revealId: "voice.dictation.enabled",
    isShown: hasSpeechSettings,
  }),
  voice("settings.voice.sites.dictationStt", {
    sectionKey: "settings.voice.dictation.title",
    revealId: "voice.site.dictation.stt",
    isShown: hasSpeechSettings,
  }),
  voice("settings.voice.voiceMode.enabled", {
    revealId: "voice.voiceMode.enabled",
    isShown: hasSpeechSettings,
  }),
  voice("settings.voice.sites.voiceModeStt", {
    sectionKey: "settings.voice.voiceMode.title",
    revealId: "voice.site.voiceMode.stt",
    isShown: hasSpeechSettings,
  }),
  voice("settings.voice.sites.voiceModeTts", {
    sectionKey: "settings.voice.voiceMode.title",
    revealId: "voice.site.voiceMode.tts",
    isShown: hasSpeechSettings,
  }),

  terminals("settings.host.terminalAgents.hooks.label", {
    sectionKey: "settings.host.terminalAgents.title",
  }),
  terminals("settings.host.terminalProfiles.sectionTitle"),

  devices("devices.access.enableLabel", {
    sectionKey: "devices.access.title",
    isShown: canToggleAccessControl,
  }),
  devices("devices.access.passwordLabel", {
    sectionKey: "devices.access.title",
    isShown: canManageHostPassword,
  }),
  {
    page: { scope: "host", section: "devices" },
    label: { kind: "literal", text: TAILSCALE_LABEL },
    sectionKey: "devices.waysToConnect",
    isShown: hasTailscaleRow,
  },
  devices("devices.connected.title", {
    isShown: isLegacyDevicesHost,
  }),

  mcpServer("mcpServer.server.enable", {
    sectionKey: "mcpServer.server.section",
    isShown: hasMcpServer,
  }),
  mcpServer("mcpServer.urls.tunnel", {
    sectionKey: "mcpServer.urls.section",
    revealId: "mcp.tunnel",
    isShown: hasMcpServer,
  }),
  mcpServer("mcpServer.urls.customUrlAdd", {
    sectionKey: "mcpServer.urls.section",
    optionKeys: ["mcpServer.urls.customUrl"],
    revealId: "mcp.customUrl",
    isShown: hasNoMcpCustomUrl,
  }),
  mcpServer("mcpServer.urls.customUrl", {
    sectionKey: "mcpServer.urls.section",
    optionKeys: ["mcpServer.urls.customUrlAdd"],
    revealId: "mcp.customUrl",
    isShown: hasMcpCustomUrl,
  }),
  mcpServer("mcpServer.auth.bearerTokens", {
    sectionKey: "mcpServer.auth.section",
    isShown: canManageMcpAccess,
  }),
  mcpServer("mcpServer.auth.oauth", {
    sectionKey: "mcpServer.auth.section",
    isShown: canManageMcpOAuth,
  }),
  mcpServer("mcpServer.auth.defaultAccess", {
    sectionKey: "mcpServer.auth.section",
    optionKeys: [
      "mcpServer.auth.defaultAccessNone",
      "mcpServer.presets.read",
      "mcpServer.presets.orchestrate",
      "mcpServer.presets.full",
    ],
    isShown: hasMcpDefaultAccess,
  }),
  mcpServer("mcpServer.guides.connect", {
    sectionKey: "mcpServer.guides.section",
    isShown: hasMcpServerUrls,
  }),

  daemon("desktop.daemon.management.title", { isShown: isLocalDesktopHost }),
  daemon("desktop.daemon.keepRunning.title", { isShown: isLocalDesktopHost }),
  daemon("desktop.daemon.logs.title", { isShown: isLocalDesktopHost }),
  daemon("desktop.daemon.fullStatus.title", { isShown: isLocalDesktopHost }),
  daemon("settings.host.daemon.update.title", { isShown: canUpdateRemoteDaemon }),
  daemon("settings.host.agents.resumeOnStartup.title", {
    sectionKey: "settings.host.daemon.runtimeTitle",
    isShown: hasResumeOnStartup,
  }),
  daemon("settings.host.agents.idleRuntimeCleanup.title", {
    sectionKey: "settings.host.daemon.runtimeTitle",
    isShown: hasIdleRuntimeCleanup,
  }),
  daemon("settings.host.daemon.restart.title", {
    sectionKey: "settings.host.daemon.dangerZone",
  }),
];
