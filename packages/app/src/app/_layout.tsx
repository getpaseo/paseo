import { useHardwareKeyboardPresent } from "@/keyboard";
import { LaunchScreen, useNativeSplashLaunchCommit } from "@/native-splash";
import {
  WindowLayoutActionsHost,
  WindowLayoutSurface,
  WindowLayoutDivisionGap,
} from "@/window-layout";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  mobilePanelTargetToShellOverlay,
  ShellLayoutProvider,
  useShellLayout,
} from "@/shell-layout/provider";
import type { ShellIntent } from "@/shell-layout/types";
import { AddHostProvider, AddHostFlowHost } from "@/hosts/add-host";
import { HostRefusalSheetHost } from "@/hosts/host-refusal-sheet";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useExplorerActivePanelMinWidth } from "@/screens/workspace/explorer-sidebar/active-panel-min-width";
import {
  collectAllTabs,
  findPaneById,
  selectExplorerSidebarPaneId,
  selectIsExplorerSidebarVisible,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { useUsageInSidebar } from "@/usage";
import { ComposerEditingSessionsProvider } from "@/composer/editing-session";
import { SheetHostScope } from "@/components/ui/isolated-bottom-sheet-modal";
import "@/styles/unistyles";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalProvider } from "@gorhom/portal";
import { LucideProvider } from "lucide-react-native/context";
import * as Linking from "expo-linking";
import { useNavigationContainerRef, usePathname, useRouter } from "expo-router";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { AppState, View } from "react-native";
import { GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import { AppearanceProvider, useContributedThemes } from "@/appearance/provider";
import { resolveWindowChromeAppearance } from "@/appearance/theme-catalog";
import { CommandCenter } from "@/command-center/command-center";
import { WorkspaceSwitcherHud } from "@/workspace-switcher";
import { CommandCenterRootActions } from "@/command-center/root-registration";
import { CommandCenterProvider } from "@/command-center/provider";
import { CommandCenterWorkspaceActions } from "@/command-center/workspace-registration";
import { PluginCommandCenterActions } from "@/plugins/command-center/registration";
import { PluginShortcuts, pluginActionOwnerOrder } from "@/plugins/shortcuts";
import { pluginRegistry } from "@/plugins/registry";
import { AddProjectFlowHost } from "@/components/add-project-flow-host";
import { WorktreeSetupCalloutSource } from "@/components/worktree-setup-callout-source";
import { DownloadToast } from "@/components/download-toast";
import { QuittingOverlay } from "@/components/quitting-overlay";
import { KeyboardShortcutsDialog } from "@/components/keyboard-shortcuts-dialog";
import { ChangelogHost } from "@/changelog";
import { OnboardingHost, useIsSetupDecisionPending } from "@/onboarding";
import { AppDiagnosticHost } from "@/components/app-diagnostic-host";
import { AppearanceStyleBoundary } from "@/components/appearance-style-boundary";
import { LeftSidebar } from "@/components/left-sidebar";
import { WindowSidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { DesktopWindowControls } from "@/components/desktop/window-controls";
import { WINDOW_OVERLAY_HOST_DATASET } from "@/components/desktop/titlebar-drag-region";
import { SidebarModelProvider } from "@/components/sidebar/sidebar-model";
import { WorkspacePinShortcutHandler } from "@/components/workspace-pin-shortcut-handler";
import { WorkspaceArchiveShortcutHandler } from "@/components/workspace-archive-shortcut-handler";
import { WorkspaceRenameHost } from "@/components/workspace-rename-host";
import { WorkspaceArchiveUndoShortcutHost } from "@/workspace/archive-undo";
import { WorkspaceExplorerOpenGesture } from "@/mobile-panels/explorer-open-gesture";
import { ProviderSettingsHost } from "@/components/provider-settings-host";
import { WorkspaceSetupDialog } from "@/components/workspace-setup-dialog";
import { WorkspaceShortcutTargetsSubscriber } from "@/components/workspace-shortcut-targets-subscriber";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { HostChooserModal, useHostChooser } from "@/hosts/host-chooser";
import { HostConfirmationSheet } from "@/hosts/host-confirmation-sheet";
import { ExternalProtocolPromptSheet } from "@/external-protocol";
import { PluginExecutionApprovalSheet } from "@/plugins/execution-approval/sheet";
import {
  HEADER_INNER_HEIGHT,
  SETTINGS_DESKTOP_SPLIT_MIN_WIDTH,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { resolveSidebarActivity } from "@/components/desktop-sidebar-layout";
import { isWeb } from "@/constants/platform";
import { HorizontalScrollProvider } from "@/contexts/horizontal-scroll-context";
import { SessionProvider } from "@/contexts/session-context";
import { SidebarCalloutProvider } from "@/contexts/sidebar-callout-context";
import { ToastProvider } from "@/contexts/toast-context";
import { WorkspaceTabCloseErrorToasts } from "@/workspace-tabs/close";
import { VoiceProvider } from "@/contexts/voice-context";
import {
  resolveStartupBlocker,
  resolveStartupNavigationReady,
  startHostRuntimeBootstrap,
  bindHostRuntimeAppState,
  type StartupBlocker,
} from "@/navigation/host-runtime-bootstrap";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import {
  resolveSettingsSidebarGesturesEnabled,
  useSettingsRouteEntry,
  useSettingsSidebarSuspension,
} from "@/navigation/settings-presentation";
import { AppRootStack } from "@/navigation/root-stack";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { AgentNavigationListener } from "@/desktop/agent-navigation";
import { LegacyAgentSkillsMigration } from "@/agent-skills/legacy-migration";
import { legacyFavoriteProfileMigration } from "@/agent-profiles/migration";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { getDesktopHost } from "@/desktop/host";
import { loadDesktopSettings } from "@/desktop/settings/desktop-settings";
import { RosettaCalloutSource } from "@/desktop/updates/rosetta-callout-source";
import { UpdateCalloutSource } from "@/desktop/updates/update-callout-source";
import { useGlobalNewWorkspaceAction } from "@/hooks/use-global-new-workspace-action";
import { useLatchedBoolean } from "@/hooks/use-latched-boolean";
import { useFaviconStatus } from "@/hooks/use-favicon-status";
import { reportNativeUserActivity } from "@/hooks/native-user-activity";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { useCompactWebViewportZoomLock } from "@/hooks/use-compact-web-viewport-zoom-lock";
import {
  createOpenProjectLaunchCoordinator,
  getOpenProjectTargetServerId,
  resolveOpenProjectHostChoiceMode,
} from "@/hooks/open-project-launch";
import { useLocalDaemonServerId } from "@/hooks/use-is-local-daemon";
import { useOpenProject } from "@/hooks/use-open-project";
import { useAppSettings } from "@/hooks/use-settings";
import { useOpenAgentListGesture } from "@/mobile-panels/gestures";
import { MobilePanelsProvider, useIsMobilePanelActive } from "@/mobile-panels/provider";
import { CoreActionsProvider, useAppShellActions, useCoreKeyboardShortcuts } from "@/core-actions";
import { polyfillCrypto } from "@/polyfills/crypto";
import {
  getHostRuntimeStore,
  hasConfiguredLocalDaemonOverride,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import { getDaemonStartService } from "@/runtime/daemon-start-service";
import { usePanelStore, type LeftSidebarPresentation } from "@/stores/panel-store";
import { flushDraftPersistStorage } from "@/stores/draft-store";
import { getNextThemePreference } from "@/styles/theme";
import { iconStrokeWidthForLayout } from "@/components/ui/control-geometry";
import { useSessionStore } from "@/stores/session-store";
import { installWebScrollbarStyles } from "@/styles/install-web-scrollbar-styles";
import type { HostProfile } from "@/types/host-connection";
import {
  useHasWindowChromeObstruction,
  WindowChromeProvider,
  WindowChromeRegion,
  WindowChromeSafeArea,
} from "@/utils/desktop-window";
import {
  buildOpenProjectRoute,
  parseHostWorkspaceRouteFromPathname,
  parseServerIdFromPathname,
} from "@/utils/host-routes";
import { NotificationOpenRouter } from "@/notification-open/react";
import { ensureOsNotificationPermission } from "@/utils/os-notifications";

polyfillCrypto();

export interface HostRuntimeBootstrapState {
  splashError: string | null;
  retry: () => void;
  isWaitingForHost: boolean;
  isWaitingForSetup: boolean;
  storeReady: boolean;
  startupBlocker: StartupBlocker;
}

const HostRuntimeBootstrapContext = createContext<HostRuntimeBootstrapState>({
  splashError: null,
  retry: () => {},
  isWaitingForHost: true,
  isWaitingForSetup: false,
  storeReady: false,
  startupBlocker: { kind: "none" },
});

function ManagedDaemonSession({ daemon }: { daemon: HostProfile }) {
  const client = useHostRuntimeClient(daemon.serverId);

  if (!client) {
    return null;
  }

  return (
    <SessionProvider key={daemon.serverId} serverId={daemon.serverId} client={client}>
      <LegacyFavoriteProfileMigrationBootstrap serverId={daemon.serverId} client={client} />
    </SessionProvider>
  );
}

function LegacyFavoriteProfileMigrationBootstrap({
  serverId,
  client,
}: {
  serverId: string;
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>;
}) {
  const serverInfo = useSessionStore((state) => state.sessions[serverId]?.serverInfo ?? null);
  const isConnected = useHostRuntimeIsConnected(serverId);

  useEffect(() => {
    if (!serverInfo || !isConnected) {
      return;
    }
    void legacyFavoriteProfileMigration.migrateHost(serverId, client).catch((error) => {
      console.warn("[AgentProfiles] Failed to migrate legacy favourites", error);
    });
  }, [client, isConnected, serverId, serverInfo]);

  return null;
}

function HostSessionManager() {
  const hosts = useHosts();

  if (hosts.length === 0) {
    return null;
  }

  return (
    <>
      {hosts.map((daemon) => (
        <ManagedDaemonSession key={daemon.serverId} daemon={daemon} />
      ))}
    </>
  );
}

export function useEarliestOnlineHostServerId(): string | null {
  const store = getHostRuntimeStore();
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribeAll = store.subscribeAll(listener);
      const unsubscribeHostList = store.subscribeHostList(listener);
      return () => {
        unsubscribeAll();
        unsubscribeHostList();
      };
    },
    [store],
  );
  return useSyncExternalStore(
    subscribe,
    () => store.getEarliestOnlineHostServerId(),
    () => store.getEarliestOnlineHostServerId(),
  );
}

function useDaemonStartLastError(): string | null {
  const service = getDaemonStartService({ store: getHostRuntimeStore() });
  return useSyncExternalStore(
    (listener) => service.subscribe(listener),
    () => service.getLastError(),
    () => service.getLastError(),
  );
}

function useDaemonStartIsRunning(): boolean {
  const service = getDaemonStartService({ store: getHostRuntimeStore() });
  return useSyncExternalStore(
    (listener) => service.subscribe(listener),
    () => service.isRunning(),
    () => service.isRunning(),
  );
}

// How long the splash waits on top of host startup to learn whether setup opens. A slow host
// lands on the home instead, and setup opens over it once it is decided.
const STARTUP_SETUP_WAIT_TIMEOUT_MS = 3_000;

async function shouldStartBuiltInDaemon(): Promise<boolean> {
  if (!shouldUseDesktopDaemon()) {
    return false;
  }
  if (hasConfiguredLocalDaemonOverride()) {
    return false;
  }
  const settings = await loadDesktopSettings();
  return settings.daemon.manageBuiltInDaemon;
}

function HostRuntimeBootstrapProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const store = getHostRuntimeStore();
    return bindHostRuntimeAppState(store, AppState);
  }, []);

  const [isWaitingForHost, setIsWaitingForHost] = useState(true);
  useEffect(() => {
    let isMounted = true;
    const store = getHostRuntimeStore();
    const daemonStartService = getDaemonStartService({ store });
    void startHostRuntimeBootstrap({
      store,
      daemonStartService,
      shouldStartDaemon: shouldStartBuiltInDaemon,
    }).then(() => {
      if (isMounted) {
        setIsWaitingForHost(false);
      }
      return;
    });
    return () => {
      isMounted = false;
    };
  }, []);

  const anyOnlineHostServerId = useEarliestOnlineHostServerId();
  const daemonStartError = useDaemonStartLastError();
  const daemonStartIsRunning = useDaemonStartIsRunning();
  const isDesktopRuntime = shouldUseDesktopDaemon();
  const startupBlocker = useMemo(
    () =>
      resolveStartupBlocker({
        isDesktopRuntime,
        anyOnlineHostServerId,
        daemonStartIsRunning,
        daemonStartError,
      }),
    [anyOnlineHostServerId, daemonStartError, daemonStartIsRunning, isDesktopRuntime],
  );
  const isSetupDecisionPending = useIsSetupDecisionPending();
  const [hasGivenUpWaitingForSetup, setHasGivenUpWaitingForSetup] = useState(false);
  const isWaitingForSetup = isSetupDecisionPending && !hasGivenUpWaitingForSetup;
  const shouldRunSetupWaitTimer = isWaitingForSetup && startupBlocker.kind === "none";

  useEffect(() => {
    if (!shouldRunSetupWaitTimer) {
      return;
    }
    const handle = setTimeout(() => {
      setHasGivenUpWaitingForSetup(true);
    }, STARTUP_SETUP_WAIT_TIMEOUT_MS);
    return () => {
      clearTimeout(handle);
    };
  }, [shouldRunSetupWaitTimer]);

  const retry = useCallback(() => {
    const daemonStartService = getDaemonStartService({ store: getHostRuntimeStore() });
    void daemonStartService.startIfEnabled({ shouldStart: shouldStartBuiltInDaemon });
  }, []);

  const splashError =
    startupBlocker.kind === "managed-daemon-error" ? startupBlocker.message : null;
  const storeReady = resolveStartupNavigationReady({ startupBlocker });

  const state = useMemo<HostRuntimeBootstrapState>(
    () => ({
      splashError,
      retry,
      isWaitingForHost,
      isWaitingForSetup,
      storeReady,
      startupBlocker,
    }),
    [splashError, retry, isWaitingForHost, isWaitingForSetup, storeReady, startupBlocker],
  );

  return (
    <HostRuntimeBootstrapContext.Provider value={state}>
      {children}
    </HostRuntimeBootstrapContext.Provider>
  );
}

export function useStoreReady(): boolean {
  return useContext(HostRuntimeBootstrapContext).storeReady;
}

export function useHostRuntimeBootstrapState(): HostRuntimeBootstrapState {
  return useContext(HostRuntimeBootstrapContext);
}

const rowStyle = { flex: 1, flexDirection: "row" } as const;
const flexStyle = { flex: 1 } as const;
const MOBILE_WEB_GESTURE_TOUCH_ACTION = isWeb ? "auto" : "pan-y";

interface AppContainerProps {
  children: ReactNode;
  chromeEnabled?: boolean;
}

const WINDOW_SIDEBAR_TOGGLE_HORIZONTAL_PADDING = 12;

const EMPTY_EXPLORER_TABS: never[] = [];

function AppShellLayoutProvider({
  chromeEnabled,
  children,
}: {
  chromeEnabled: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const isWorkspaceRoute = parseHostWorkspaceRouteFromPathname(pathname) !== null;
  const isSettingsRoute = pathname.includes("/settings");
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const isWorkspaceFocusModeEnabled = isWorkspaceRoute && isFocusModeEnabled;
  const leadingWantedDocked = usePanelStore((state) => state.desktop.agentListOpen);
  const leadingPreferredWidth = usePanelStore((state) => state.sidebarWidth);
  const mobilePanelTarget = usePanelStore((state) => state.mobilePanel.target);
  const activeWorkspace = useActiveWorkspaceSelection();
  const activeWorkspaceKey = activeWorkspace
    ? `${activeWorkspace.serverId}:${activeWorkspace.workspaceId}`
    : null;
  const trailingPaneVisible = useWorkspaceLayoutStore((state) =>
    activeWorkspaceKey ? selectIsExplorerSidebarVisible(state, activeWorkspaceKey) : false,
  );
  const trailingPreferredWidth = useWorkspaceLayoutStore(
    (state) =>
      (activeWorkspaceKey
        ? state.explorerSidebarWidthByWorkspace[activeWorkspaceKey]
        : undefined) ?? 320,
  );
  const activeWorkspaceLayout = useWorkspaceLayoutStore((state) =>
    isWorkspaceRoute && activeWorkspaceKey && trailingPaneVisible
      ? (state.layoutByWorkspace[activeWorkspaceKey] ?? null)
      : null,
  );
  const activeExplorerPaneId = useWorkspaceLayoutStore((state) =>
    isWorkspaceRoute && activeWorkspaceKey && trailingPaneVisible
      ? selectExplorerSidebarPaneId(state, activeWorkspaceKey)
      : null,
  );
  const activeExplorerPane = useMemo(
    () =>
      activeWorkspaceLayout && activeExplorerPaneId
        ? findPaneById(activeWorkspaceLayout.root, activeExplorerPaneId)
        : null,
    [activeExplorerPaneId, activeWorkspaceLayout],
  );
  const activeExplorerTabs = useMemo(
    () =>
      activeWorkspaceLayout ? collectAllTabs(activeWorkspaceLayout.root) : EMPTY_EXPLORER_TABS,
    [activeWorkspaceLayout],
  );
  const trailingMinWidth =
    useExplorerActivePanelMinWidth({
      serverId: activeWorkspace?.serverId ?? "",
      workspaceId: activeWorkspace?.workspaceId ?? "",
      pane: activeExplorerPane,
      tabs: activeExplorerTabs,
    }) ?? 240;
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const settingsSuspension = useSettingsSidebarSuspension();
  const { inSidebar: leadingUsageItemShown } = useUsageInSidebar();
  const hasMountedDesktopSidebar = useLatchedBoolean(chromeEnabled);

  const intent = useMemo<ShellIntent>(
    () => ({
      chromeEnabled,
      focusMode: isWorkspaceFocusModeEnabled,
      leadingWantedDocked,
      leadingPreferredWidth,
      trailingWantedOpen: isWorkspaceRoute && trailingPaneVisible,
      trailingPreferredWidth,
      trailingMinWidth,
      centerMinWidth: isSettingsRoute ? SETTINGS_DESKTOP_SPLIT_MIN_WIDTH : 0,
      activeOverlay: mobilePanelTargetToShellOverlay(mobilePanelTarget),
      leadingSuspended: settingsSuspension.suspended,
      leadingSuspendedVisible: settingsSuspension.visible,
      floatingHeaderEligible: isWorkspaceRoute,
      hasTopLeftWindowControls,
      leadingUsageItemShown,
      leadingMounted: hasMountedDesktopSidebar && !isWorkspaceFocusModeEnabled,
      consumesWideTopInset: isWeb,
    }),
    [
      chromeEnabled,
      hasMountedDesktopSidebar,
      hasTopLeftWindowControls,
      isSettingsRoute,
      isWorkspaceFocusModeEnabled,
      isWorkspaceRoute,
      leadingPreferredWidth,
      leadingUsageItemShown,
      leadingWantedDocked,
      mobilePanelTarget,
      settingsSuspension.suspended,
      settingsSuspension.visible,
      trailingMinWidth,
      trailingPaneVisible,
      trailingPreferredWidth,
    ],
  );

  return <ShellLayoutProvider intent={intent}>{children}</ShellLayoutProvider>;
}

function AppContainer({ children, chromeEnabled: chromeEnabledOverride }: AppContainerProps) {
  const daemons = useHosts();
  const { settings, updateSettings } = useAppSettings();
  const toggleMobileAgentList = usePanelStore((state) => state.toggleMobileAgentList);
  const toggleDesktopAgentList = usePanelStore((state) => state.toggleDesktopAgentList);
  const exitFocusMode = usePanelStore((state) => state.exitFocusMode);
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const layout = useShellLayout();
  const isCompactLayout = !layout.canDockSidebars;
  const divisionLayout = layout.division;

  const cycleTheme = useCallback(() => {
    void updateSettings({ theme: getNextThemePreference(settings.theme) });
  }, [settings.theme, updateSettings]);

  useCompactWebViewportZoomLock(isCompactLayout);
  const pathname = usePathname();
  const isWorkspaceRoute = parseHostWorkspaceRouteFromPathname(pathname) !== null;
  const isWorkspaceFocusModeEnabled = isWorkspaceRoute && isFocusModeEnabled;
  const chromeEnabled = chromeEnabledOverride ?? daemons.length > 0;
  const hasMountedDesktopSidebar = useLatchedBoolean(chromeEnabled);
  const toggleAgentList = isCompactLayout ? toggleMobileAgentList : toggleDesktopAgentList;
  // TODO: stop matching pathname here as a branch. `chromeEnabled` should not
  // conflate workspace/project-specific chrome (sidebar, mobile gesture) with
  // global concerns like keyboard shortcuts. Split those out so settings (and
  // other non-workspace routes) don't need a special-case to keep shortcuts alive.
  const keyboardShortcutsEnabled = chromeEnabled || pathname.startsWith("/settings");

  useAppShellActions({ isMobile: isCompactLayout, toggleAgentList, cycleTheme });
  useCoreKeyboardShortcuts({
    enabled: keyboardShortcutsEnabled,
    isMobile: isCompactLayout,
    isWorkspaceFocusModeEnabled,
    exitFocusMode,
  });
  useGlobalNewWorkspaceAction();

  const desktopSidebarMounted = hasMountedDesktopSidebar && !isWorkspaceFocusModeEnabled;
  const desktopSidebarVisible = layout.leading.placement === "dock";
  const sidebarPresentation: LeftSidebarPresentation = layout.leading.suspended
    ? "suspended"
    : layout.leading.placement;
  const sidebarCorners = layout.chromeCorners.leading;
  const contentCorners =
    !isCompactLayout && sidebarCorners === "top-left" ? ("top-right" as const) : ("both" as const);
  const sidebarToggleOwner = layout.chromeCorners.sidebarToggleOwner;
  const sidebarChrome = (
    <SidebarChrome
      mounted={isCompactLayout ? chromeEnabled : desktopSidebarMounted}
      presentation={sidebarPresentation}
      keyboardShortcutsEnabled={keyboardShortcutsEnabled}
    />
  );
  let themedSidebarChrome = sidebarChrome;
  if (isWeb) {
    themedSidebarChrome = <AppearanceStyleBoundary>{sidebarChrome}</AppearanceStyleBoundary>;
  }
  const workspaceChrome = (
    <WindowLayoutSurface compact={isCompactLayout} style={rowStyle}>
      {!isCompactLayout ? (
        <WindowChromeRegion corners={sidebarCorners}>{themedSidebarChrome}</WindowChromeRegion>
      ) : null}
      <WindowLayoutDivisionGap
        layout={divisionLayout}
        sidebarVisible={desktopSidebarVisible}
        compact={isCompactLayout}
      />
      <WorkspaceExplorerOpenGesture enabled={chromeEnabled && isCompactLayout}>
        <WindowChromeRegion corners={contentCorners}>
          <View style={flexStyle}>{children}</View>
        </WindowChromeRegion>
      </WorkspaceExplorerOpenGesture>
    </WindowLayoutSurface>
  );

  // Native panel gesture hosts outlive appearance keys, like native navigators.
  // Their tracked styles update in place; web numeric styles still need remounting.
  const surface = (
    <View style={layoutStyles.surfaceFill}>
      {workspaceChrome}
      <AddHostFlowHost />
      <HostRefusalSheetHost />
      <WorkspaceArchiveShortcutHandler />
      <AppearanceStyleBoundary>
        {!isCompactLayout && sidebarToggleOwner === "window" ? (
          <WindowChromeRegion corners="top-left">
            <WindowChromeSafeArea
              placement="inline"
              horizontalPadding={WINDOW_SIDEBAR_TOGGLE_HORIZONTAL_PADDING}
              pointerEvents="box-none"
              style={layoutStyles.windowSidebarToggle}
            >
              <WindowSidebarMenuToggle />
            </WindowChromeSafeArea>
          </WindowChromeRegion>
        ) : null}
        <DesktopWindowControls />
        <FloatingPanelPortalHost />
      </AppearanceStyleBoundary>
      {isCompactLayout ? (
        <CompactSidebarHost interactive={chromeEnabled}>{themedSidebarChrome}</CompactSidebarHost>
      ) : null}
      <AppearanceStyleBoundary>
        <DownloadToast />
        <RosettaCalloutSource />
        <UpdateCalloutSource />
        <LegacyAgentSkillsMigration />
        <WorktreeSetupCalloutSource />
        <CommandCenterRootActions />
        <CommandCenterWorkspaceActions />
        <PluginCommandCenterActions />
        <PluginShortcuts plugins={pluginRegistry} />
        <WorkspacePinShortcutHandler />
        <WorkspaceRenameHost />
        <WorkspaceArchiveUndoShortcutHost />
        <CommandCenter />
        <WorkspaceSwitcherHud />
        <AddProjectFlowHost />
        <HostChooserModal />
        <HostConfirmationSheet />
        <ExternalProtocolPromptSheet />
        <PluginExecutionApprovalSheet />
        <ProviderSettingsHost />
        <WorkspaceSetupDialog />
        <KeyboardShortcutsDialog />
        <AppDiagnosticHost />
        <ChangelogHost />
        <QuittingOverlay />
      </AppearanceStyleBoundary>
      {/* Setup changes the theme while it is open, so it stays out of the remount above. Its
          colors are CSS variables and themed props, which update in place, and setup changes no
          font size. */}
      <OnboardingHost />
    </View>
  );

  return (
    <AppContainerLifetime
      sidebarGesturesEnabled={resolveSettingsSidebarGesturesEnabled({
        presentation: sidebarPresentation,
        pathname,
      })}
    >
      <SheetHostScope enabled={isCompactLayout}>{surface}</SheetHostScope>
    </AppContainerLifetime>
  );
}

// Keep native scroll ranges and gesture hosts intact while Settings uses the sidebar slide.
function CompactSidebarHost({
  interactive,
  children,
}: {
  interactive: boolean;
  children: ReactNode;
}) {
  return (
    <View
      collapsable={false}
      dataSet={interactive ? WINDOW_OVERLAY_HOST_DATASET : undefined}
      style={layoutStyles.compactSidebarHost}
      pointerEvents={interactive ? "box-none" : "none"}
      accessibilityElementsHidden={!interactive}
      importantForAccessibility={interactive ? "auto" : "no-hide-descendants"}
    >
      {children}
    </View>
  );
}

function AppContainerLifetime({
  children,
  sidebarGesturesEnabled,
}: {
  children: ReactNode;
  sidebarGesturesEnabled: boolean;
}) {
  return (
    <ComposerEditingSessionsProvider>
      <CommandCenterProvider>
        <MobileGestureWrapper chromeEnabled={sidebarGesturesEnabled}>
          {children}
        </MobileGestureWrapper>
      </CommandCenterProvider>
    </ComposerEditingSessionsProvider>
  );
}

function SidebarChrome({
  mounted,
  presentation,
  keyboardShortcutsEnabled,
}: {
  mounted: boolean;
  presentation: LeftSidebarPresentation;
  keyboardShortcutsEnabled: boolean;
}) {
  const isCompactLayout = useIsCompactFormFactor();
  const isMobileActive = useIsMobilePanelActive("agent-list");
  const overlay = presentation === "overlay";
  const active = resolveSidebarActivity(
    presentation !== "hidden" && presentation !== "suspended",
    overlay,
    isMobileActive,
  );
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  return (
    <SidebarModelProvider
      active={active}
      keyboardNavigationActive={keyboardShortcutsEnabled && hardwareKeyboardPresent}
    >
      {mounted || presentation === "suspended" ? (
        <LeftSidebar active={active} desktopOverlay={overlay && !isCompactLayout} />
      ) : null}
      <WorkspaceShortcutTargetsSubscriber enabled={keyboardShortcutsEnabled} />
    </SidebarModelProvider>
  );
}

function MobileGestureWrapper({
  children,
  chromeEnabled,
}: {
  children: ReactNode;
  chromeEnabled: boolean;
}) {
  const isCompactLayout = useIsCompactFormFactor();
  const openGesture = useOpenAgentListGesture(chromeEnabled);

  return (
    <GestureDetector gesture={openGesture} touchAction={MOBILE_WEB_GESTURE_TOUCH_ACTION}>
      <View
        collapsable={false}
        style={layoutStyles.surfaceFill}
        testID={isCompactLayout ? "compact-shell" : "wide-shell"}
      >
        {children}
      </View>
    </GestureDetector>
  );
}

function ProvidersWrapper({ children }: { children: ReactNode }) {
  return (
    <AppearanceProvider>
      <VoiceProvider>
        <DesktopWindowControlsSync />
        <OfferLinkListener />
        <HostSessionManager />
        <FaviconStatusSync />
        {children}
      </VoiceProvider>
    </AppearanceProvider>
  );
}

function DesktopWindowControlsSync() {
  const { settings, isLoading } = useAppSettings();
  const { selected: selectedPluginTheme } = useContributedThemes();
  const { theme } = useUnistyles();
  const surface0 = theme.colors.surface0;
  const appearance = resolveWindowChromeAppearance({
    theme: settings.theme,
    hasContributedTheme: selectedPluginTheme !== null,
    colorScheme: theme.colorScheme,
  });

  useEffect(() => {
    if (isLoading) return;
    void desktopWindowChromeHost
      .updateChrome({
        backgroundColor: surface0,
        appearance,
        trafficLightOffsetY: -4,
      })
      .catch((error) => {
        console.warn("[DesktopWindow] Failed to update window controls overlay", error);
      });
  }, [appearance, isLoading, surface0]);

  return null;
}

function OfferLinkListener() {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    const handleUrl = async (url: string | null) => {
      if (!url) return;
      if (!url.includes("#offer=") && !url.includes("#connect=") && !url.startsWith("relay://"))
        return;
      try {
        const result = await getHostRuntimeStore().importConnectionLink(url, "openProject");
        if (!cancelled && result.status === "connected") router.replace(buildOpenProjectRoute());
      } catch (error) {
        console.warn("[OfferLinkListener] Pairing link failed", error);
      }
    };

    void Linking.getInitialURL()
      .then((url) => handleUrl(url))
      .catch(() => undefined);

    const subscription = Linking.addEventListener("url", (event) => {
      void handleUrl(event.url);
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [router]);

  return null;
}

interface OpenProjectEventPayload {
  path?: unknown;
}

function OpenProjectListener() {
  const chooseHost = useHostChooser();
  const hosts = useHosts();
  const hasHosts = hosts.length > 0;
  const localDaemonServerId = useLocalDaemonServerId();
  const isLocalHostRegistered =
    localDaemonServerId !== null && hosts.some((host) => host.serverId === localDaemonServerId);
  const { isWaitingForHost, startupBlocker } = useHostRuntimeBootstrapState();
  const daemonStartIsRunning = useDaemonStartIsRunning();
  const hasDaemonStartError = useDaemonStartLastError() !== null && !isLocalHostRegistered;
  const [coordinator] = useState(createOpenProjectLaunchCoordinator);
  const launchState = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getState,
    coordinator.getState,
  );
  const targetServerId = getOpenProjectTargetServerId(launchState);
  const openProject = useOpenProject(targetServerId);
  const isHostConnected = useHostRuntimeIsConnected(targetServerId ?? "");

  // Wait for startup host sources and Retry blockers to clear. If local daemon startup
  // failed while another host is online (no Retry screen), require explicit host choice
  // so a local folder is never auto-sent to a remote host.
  const hostChoiceMode = resolveOpenProjectHostChoiceMode({
    isWaitingForHost,
    daemonStartIsRunning,
    hasDaemonStartError,
    startupBlocker,
  });

  useEffect(() => {
    coordinator.sync({
      hostChoiceMode,
      hasHosts,
      isHostConnected,
      chooseHost,
      openProject,
    });
  }, [
    chooseHost,
    coordinator,
    hasHosts,
    hostChoiceMode,
    isHostConnected,
    launchState,
    openProject,
  ]);

  // Reading the pending path consumes it, so this effect must not re-run and discard the reply.
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    function queuePath(path: string) {
      if (!disposed) {
        coordinator.queuePath(path);
      }
    }

    void getDesktopHost()
      ?.getPendingOpenProject?.()
      ?.then((pending) => {
        if (pending) {
          queuePath(pending);
        }
        return;
      })
      .catch(() => undefined);

    void listenToDesktopEvent<OpenProjectEventPayload>("open-project", (payload) => {
      if (typeof payload?.path === "string") {
        queuePath(payload.path);
      }
    })
      .then((dispose) => {
        if (disposed) {
          dispose();
          return;
        }
        unlisten = dispose;
        return;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [coordinator]);

  return null;
}

function FaviconStatusSync() {
  useFaviconStatus();
  return null;
}

function RootStack() {
  const storeReady = useStoreReady();
  useNativeSplashLaunchCommit();
  return <AppRootStack storeReady={storeReady} />;
}

function WorkspaceRouteNavigationBridge() {
  const navigationRef = useNavigationContainerRef();

  useEffect(() => {
    return registerWorkspaceRouteNavigationRef(navigationRef);
  }, [navigationRef]);

  return null;
}

function AppShell() {
  useEffect(() => {
    if (getDesktopHost()) void ensureOsNotificationPermission();
  }, []);
  useSettingsRouteEntry();
  const pathname = usePathname();
  const hosts = useHosts();
  const storeReady = useStoreReady();
  const routeServerId = useMemo(() => parseServerIdFromPathname(pathname), [pathname]);
  const routeHasKnownHost =
    routeServerId !== null && hosts.some((host) => host.serverId === routeServerId);
  const shouldShowAppChrome =
    storeReady &&
    (pathname === "/open-project" ||
      pathname === "/new" ||
      pathname === "/schedules" ||
      routeHasKnownHost);
  return (
    <AppShellLayoutProvider chromeEnabled={shouldShowAppChrome}>
      <MobilePanelsProvider>
        <HorizontalScrollProvider>
          <OpenProjectListener />
          <AgentNavigationListener />
          <AppContainer chromeEnabled={shouldShowAppChrome}>
            <WorkspaceRouteNavigationBridge />
            <RootStack />
          </AppContainer>
        </HorizontalScrollProvider>
      </MobilePanelsProvider>
    </AppShellLayoutProvider>
  );
}

function NotificationOpenBridge() {
  const { startupBlocker } = useHostRuntimeBootstrapState();
  return <NotificationOpenRouter startupBlocked={startupBlocker.kind !== "none"} />;
}

function RuntimeProviders({ children }: { children: ReactNode }) {
  return (
    <HostRuntimeBootstrapProvider>
      <NotificationOpenBridge />
      <SidebarCalloutProvider>
        <ProvidersWrapper>{children}</ProvidersWrapper>
      </SidebarCalloutProvider>
    </HostRuntimeBootstrapProvider>
  );
}

// PortalProvider must stay inside normal app-wide context providers.
// `@gorhom/portal` renders portaled children at the host's location in the
// tree, so any context a portaled sheet might consume (QueryClient, theme,
// auth, settings, ...) must wrap PortalProvider, not be wrapped by it.
// BottomSheetModalProvider is the exception: Gorhom modals consume portal
// context and need one shared provider for sibling sheets to stack.
function RootOverlayProviders({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <PortalProvider>
        <BottomSheetModalProvider>
          {children}
          <WindowLayoutActionsHost />
          <WorkspaceTabCloseErrorToasts />
        </BottomSheetModalProvider>
      </PortalProvider>
    </ToastProvider>
  );
}

function RootProviders({ children }: { children: ReactNode }) {
  return (
    <CoreActionsProvider orderOwners={pluginActionOwnerOrder}>
      <ViewportProvider>
        <WindowChromeProvider>
          <KeyboardProvider>
            <KeyboardShiftProvider>
              <RootOverlayProviders>{children}</RootOverlayProviders>
            </KeyboardShiftProvider>
          </KeyboardProvider>
        </WindowChromeProvider>
      </ViewportProvider>
    </CoreActionsProvider>
  );
}

/** Every glyph's stroke, heavier in touch layouts. Glyphs that set their own keep it. */
function IconStrokeProvider({ children }: { children: ReactNode }) {
  const isCompactLayout = useIsCompactFormFactor();
  return (
    <LucideProvider strokeWidth={iconStrokeWidthForLayout(isCompactLayout)}>
      {children}
    </LucideProvider>
  );
}

function RootAppTree() {
  return (
    <GestureHandlerRootView
      style={flexStyle}
      onTouchStart={reportNativeUserActivity}
      onTouchEnd={reportNativeUserActivity}
    >
      <View style={layoutStyles.surfaceFill}>
        <IconStrokeProvider>
          <AddHostProvider>
            <RootProviders>
              <RuntimeProviders>
                <AppShell />
              </RuntimeProviders>
            </RootProviders>
          </AddHostProvider>
        </IconStrokeProvider>
      </View>
      <LaunchScreen />
    </GestureHandlerRootView>
  );
}

export default function RootLayout() {
  useEffect(() => installWebScrollbarStyles(), []);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") {
        void flushDraftPersistStorage();
      }
    });
    return () => subscription.remove();
  }, []);

  return <RootAppTree />;
}

const layoutStyles = StyleSheet.create((theme) => ({
  compactSidebarHost: { position: "absolute", top: 0, bottom: 0, left: 0, right: 0 },
  surfaceFill: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  windowSidebarToggle: {
    position: "absolute",
    top: 1,
    left: 0,
    zIndex: 20,
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
}));
