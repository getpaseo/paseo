import { useHardwareKeyboardPresent } from "@/keyboard";
import { LaunchScreen, useNativeSplashLaunchCommit } from "@/native-splash";
import { WindowLayoutSurface, WindowLayoutDivisionGap } from "@/window-layout";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import {
  mobilePanelTargetToShellOverlay,
  ShellLayoutProvider,
  useShellLayout,
} from "@/shell-layout/provider";
import { RegionSlot } from "@/shell-layout/region-slot";
import type { ShellIntent } from "@/shell-layout/types";
import { AddHostProvider, AddHostFlowHost, useOpenAddHost } from "@/hosts/add-host";
import { onLinkOpened } from "@/hosts/opened-links";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import { HostRefusalSheetHost } from "@/hosts/host-refusal-sheet";
import { PresentedWorkspaceProvider } from "@/screens/workspace/presented-workspace";
import { useActiveWorkspaceExplorerIntent } from "@/shell-layout/use-active-workspace-explorer-intent";
import { syncWorkspaceLayoutMode } from "@/stores/workspace-layout-store";
import { useUsageInSidebar } from "@/usage";
import { ComposerEditingSessionsProvider } from "@/composer/editing-session";
import { AppSurfaceStack } from "@/components/app-surface-stack";
import { DictationFloatingPill } from "@/components/dictation-floating-pill";
import { DictationToasts } from "@/components/dictation-toasts";
import "@/styles/unistyles";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { DragProvider } from "@/dnd";
import { LucideProvider } from "lucide-react-native/context";
import { useNavigationContainerRef, useRouter } from "expo-router";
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
import { resolveWindowChrome } from "@/appearance/theme-catalog";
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
import { SidebarModelProvider } from "@/components/sidebar/workspaces/model";
import { WorkspacePinShortcutHandler } from "@/components/workspace-pin-shortcut-handler";
import { WorkspaceArchiveShortcutHandler } from "@/components/workspace-archive-shortcut-handler";
import { WorkspaceRenameHost } from "@/components/workspace-rename-host";
import { GitErrorLogHost } from "@/git/error-log";
import { WorkspaceArchiveUndoShortcutHost } from "@/workspace/archive-undo";
import { LiveHeartbeatsHost } from "@/schedules/live-heartbeats";
import { WorkspaceExplorerOpenGesture } from "@/mobile-panels/explorer-open-gesture";
import { WorkspaceSwitchDeck } from "@/mobile-panels/switch-cover";
import { ProviderSettingsHost } from "@/components/provider-settings-host";
import { WorkspaceSetupDialog } from "@/components/workspace-setup-dialog";
import { WorkspaceShortcutTargetsSubscriber } from "@/components/workspace-shortcut-targets-subscriber";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { HostChooserModal, useHostChooser } from "@/hosts/host-chooser";
import { HostConfirmationSheet } from "@/hosts/host-confirmation-sheet";
import { ExternalProtocolPromptSheet } from "@/external-protocol";
import { PluginExecutionApprovalSheet } from "@/plugins/execution-approval/sheet";
import { McpServerApprovalPrompts } from "@/mcp-server";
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
  bindHostRuntimeAppState,
  type StartupBlocker,
} from "@/navigation/host-runtime-bootstrap";
import {
  isWaitingForAppHostRuntimeBootstrap,
  shouldStartBuiltInDaemon,
  startAppHostRuntimeBootstrap,
  subscribeAppHostRuntimeBootstrap,
} from "@/bootstrap-app-runtime";
import { registerWorkspaceRouteNavigationRef } from "@/navigation/workspace-route-navigation";
import {
  RouteLocationProvider,
  useAppChromeRouteSlice,
  useIsSettingsRootRoute,
  useIsSettingsRoute,
  useIsWorkspaceRoute,
} from "@/navigation/route-location";
import { recordCommittedWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  resolveSettingsSidebarGesturesEnabled,
  useSettingsRouteEntry,
} from "@/navigation/settings-presentation";
import { AppRootStack } from "@/navigation/root-stack";
import { shouldUseDesktopDaemon } from "@/desktop/daemon/desktop-daemon";
import { AgentNavigationListener } from "@/desktop/agent-navigation";
import { EditCommandListener } from "@/desktop/edit-command-listener";
import { LegacyAgentSkillsMigration } from "@/agent-skills/legacy-migration";
import { legacyFavoriteProfileMigration } from "@/agent-profiles/migration";
import { listenToDesktopEvent } from "@/desktop/electron/events";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";
import { getDesktopHost } from "@/desktop/host";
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
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import { getDaemonStartService } from "@/runtime/daemon-start-service";
import {
  selectPresentedMobilePanel,
  usePanelStore,
  type LeftSidebarPresentation,
} from "@/stores/panel-store";
import { flushDraftPersistStorage } from "@/stores/draft-store";
import { ITEM_PREFIX, refreshOutbox, useOutboxStore } from "@/composer/outbox/store";
import { drainPendingOutbox } from "@/composer/outbox/delivery";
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
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { NotificationOpenRouter } from "@/notification-open/react";
import { StartupSplashContinuityProvider } from "@/screens/startup-redirect-surface";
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

  // oxlint-disable-next-line paseo/no-connection-gated-render -- Headless session provider requires a live DaemonClient and renders no UI.
  if (!client) {
    return null;
  }

  return (
    <SessionProvider key={daemon.serverId} serverId={daemon.serverId} client={client}>
      <OutboxDrain serverId={daemon.serverId} client={client} />
      <LegacyFavoriteProfileMigrationBootstrap serverId={daemon.serverId} client={client} />
    </SessionProvider>
  );
}

function OutboxDrain({
  serverId,
  client,
}: {
  serverId: string;
  client: NonNullable<ReturnType<typeof useHostRuntimeClient>>;
}) {
  const connected = useHostRuntimeIsConnected(serverId);
  const hasPending = useOutboxStore((state) =>
    state.items.some(
      (item) =>
        item.serverId === serverId &&
        (item.status === "pending" || item.status === "in_flight" || item.status === "checking"),
    ),
  );
  useEffect(() => {
    const drain = (checkUnknown = true) =>
      void refreshOutbox()
        .then(() =>
          connected ? drainPendingOutbox({ serverId, client, checkUnknown }) : undefined,
        )
        .catch((error) => console.warn("[Outbox] Could not resume pending messages", error));
    drain();
    const onStorage = (event: StorageEvent) => {
      if (event.key?.startsWith(ITEM_PREFIX)) drain(false);
    };
    if (isWeb) window.addEventListener("storage", onStorage);
    return () => {
      if (isWeb) window.removeEventListener("storage", onStorage);
    };
  }, [client, connected, serverId]);
  useEffect(() => {
    if (!connected || !hasPending) return;
    const timer = setInterval(() => {
      void drainPendingOutbox({ serverId, client, checkUnknown: false }).catch((error) =>
        console.warn("[Outbox] Drain failed", error),
      );
    }, 2000);
    return () => clearInterval(timer);
  }, [client, connected, hasPending, serverId]);
  return null;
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

function HostRuntimeBootstrapProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    const store = getHostRuntimeStore();
    return bindHostRuntimeAppState(store, AppState);
  }, []);

  const isWaitingForHost = useSyncExternalStore(
    subscribeAppHostRuntimeBootstrap,
    isWaitingForAppHostRuntimeBootstrap,
    isWaitingForAppHostRuntimeBootstrap,
  );
  useEffect(() => {
    void startAppHostRuntimeBootstrap();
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
      <StartupSplashContinuityProvider>{children}</StartupSplashContinuityProvider>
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

function AppShellLayoutProvider({
  chromeEnabled,
  children,
}: {
  chromeEnabled: boolean;
  children: ReactNode;
}) {
  const isCompactLayout = useIsCompactFormFactor();
  const isWorkspaceRoute = useIsWorkspaceRoute();
  const isSettingsRoute = useIsSettingsRoute();
  const isFocusModeEnabled = usePanelStore((state) => state.desktop.focusModeEnabled);
  const isWorkspaceFocusModeEnabled = isWorkspaceRoute && isFocusModeEnabled;
  const leadingWantedDocked = usePanelStore((state) => state.desktop.agentListOpen);
  const leadingPreferredWidth = usePanelStore((state) => state.sidebarWidth);
  const mobilePanelTarget = usePanelStore(selectPresentedMobilePanel);
  const explorerIntent = useActiveWorkspaceExplorerIntent({
    enabled: isWorkspaceRoute && !isCompactLayout,
  });
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const { inSidebar: leadingUsageItemShown } = useUsageInSidebar();
  const hasMountedSidebar = useLatchedBoolean(chromeEnabled);

  const intent = useMemo<ShellIntent>(
    () => ({
      chromeEnabled,
      focusMode: isWorkspaceFocusModeEnabled,
      leadingWantedDocked,
      leadingPreferredWidth,
      trailingWantedOpen: explorerIntent.open,
      trailingPreferredWidth: explorerIntent.preferredWidth,
      trailingMinWidth: explorerIntent.minWidth,
      centerMinWidth: isSettingsRoute ? SETTINGS_DESKTOP_SPLIT_MIN_WIDTH : 0,
      activeOverlay: mobilePanelTargetToShellOverlay(mobilePanelTarget),
      floatingHeaderEligible: isWorkspaceRoute,
      hasTopLeftWindowControls,
      leadingUsageItemShown,
      leadingMounted: hasMountedSidebar,
      consumesWideTopInset: isWeb,
    }),
    [
      chromeEnabled,
      explorerIntent.minWidth,
      explorerIntent.open,
      explorerIntent.preferredWidth,
      hasMountedSidebar,
      hasTopLeftWindowControls,
      isSettingsRoute,
      isWorkspaceFocusModeEnabled,
      isWorkspaceRoute,
      leadingPreferredWidth,
      leadingUsageItemShown,
      leadingWantedDocked,
      mobilePanelTarget,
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
  const isWorkspaceRoute = useIsWorkspaceRoute();
  const isSettingsRoute = useIsSettingsRoute();
  const isSettingsRootRoute = useIsSettingsRootRoute();
  const isWorkspaceFocusModeEnabled = isWorkspaceRoute && isFocusModeEnabled;
  const chromeEnabled = chromeEnabledOverride ?? daemons.length > 0;
  const hasMountedSidebar = useLatchedBoolean(chromeEnabled);
  const toggleAgentList = isCompactLayout ? toggleMobileAgentList : toggleDesktopAgentList;
  // TODO: stop matching route here as a branch. `chromeEnabled` should not
  // conflate workspace/project-specific chrome (sidebar, mobile gesture) with
  // global concerns like keyboard shortcuts. Split those out so settings (and
  // other non-workspace routes) don't need a special-case to keep shortcuts alive.
  const keyboardShortcutsEnabled = chromeEnabled || isSettingsRoute;

  useAppShellActions({ isMobile: isCompactLayout, toggleAgentList, cycleTheme });
  useCoreKeyboardShortcuts({
    enabled: keyboardShortcutsEnabled,
    isMobile: isCompactLayout,
    isWorkspaceFocusModeEnabled,
    exitFocusMode,
  });
  useGlobalNewWorkspaceAction();

  const desktopSidebarVisible = layout.leading.placement === "dock";
  const sidebarPresentation: LeftSidebarPresentation = layout.leading.placement;
  const sidebarCorners = layout.chromeCorners.leading;
  const contentCorners =
    !isCompactLayout && sidebarCorners === "top-left" ? ("top-right" as const) : ("both" as const);
  const sidebarToggleOwner = layout.chromeCorners.sidebarToggleOwner;
  const sidebarChrome = (
    <SidebarChrome
      mounted={hasMountedSidebar}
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
      <RegionSlot geometry={layout.leading} testID="leading-region-slot">
        <WindowChromeRegion corners={sidebarCorners}>{themedSidebarChrome}</WindowChromeRegion>
      </RegionSlot>
      <WindowLayoutDivisionGap
        layout={divisionLayout}
        sidebarVisible={desktopSidebarVisible}
        compact={isCompactLayout}
      />
      <WorkspaceExplorerOpenGesture enabled={chromeEnabled && isCompactLayout}>
        <WindowChromeRegion corners={contentCorners}>
          <WorkspaceSwitchDeck>{children}</WorkspaceSwitchDeck>
        </WindowChromeRegion>
      </WorkspaceExplorerOpenGesture>
    </WindowLayoutSurface>
  );

  // Native panel gesture hosts outlive appearance keys, like native navigators.
  // Their tracked styles update in place; web numeric styles still need remounting.
  const overlayHosts = (
    <>
      <AddHostFlowHost />
      <HostRefusalSheetHost />
      <LiveHeartbeatsHost />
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
      <AppearanceStyleBoundary>
        <DownloadToast />
        <DictationFloatingPill />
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
        <McpServerApprovalPrompts />
        <ProviderSettingsHost />
        <WorkspaceSetupDialog />
        <KeyboardShortcutsDialog />
        <AppDiagnosticHost />
        <GitErrorLogHost />
        <ChangelogHost />
        <QuittingOverlay />
      </AppearanceStyleBoundary>
      {/* Setup changes the theme while it is open, so it stays out of the remount above. Its
          colors are CSS variables and themed props, which update in place, and setup changes no
          font size. */}
      <OnboardingHost />
    </>
  );

  const sidebarGesturesEnabled = resolveSettingsSidebarGesturesEnabled({
    presentation: sidebarPresentation,
    isSettingsRoute,
    isSettingsRoot: isSettingsRootRoute,
  });

  return (
    <AppContainerLifetime sidebarGesturesEnabled={sidebarGesturesEnabled}>
      <AppSurfaceStack compact={isCompactLayout} style={layoutStyles.surfaceFill}>
        {workspaceChrome}
        {overlayHosts}
      </AppSurfaceStack>
    </AppContainerLifetime>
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
  const isMobileActive = useIsMobilePanelActive("agent-list");
  const overlay = presentation === "overlay";
  const active = resolveSidebarActivity(presentation !== "hidden", overlay, isMobileActive);
  const hardwareKeyboardPresent = useHardwareKeyboardPresent();
  return (
    <SidebarModelProvider
      active={active}
      keyboardNavigationActive={keyboardShortcutsEnabled && hardwareKeyboardPresent}
    >
      {mounted ? <LeftSidebar active={active} /> : null}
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
  const chrome = resolveWindowChrome({
    theme: settings.theme,
    hasContributedTheme: selectedPluginTheme !== null,
    colorScheme: theme.colorScheme,
  });
  const appearance = chrome.appearance;
  const darkBackgroundColor =
    chrome.appearance === "system" ? chrome.darkBackgroundColor : undefined;
  const lightBackgroundColor =
    chrome.appearance === "system" ? chrome.lightBackgroundColor : undefined;

  useEffect(() => {
    if (isLoading) return;
    void desktopWindowChromeHost
      .updateChrome({
        backgroundColor: surface0,
        appearance,
        ...(darkBackgroundColor !== undefined ? { darkBackgroundColor } : {}),
        ...(lightBackgroundColor !== undefined ? { lightBackgroundColor } : {}),
        trafficLightOffsetY: -4,
      })
      .catch((error) => {
        console.warn("[DesktopWindow] Failed to update window controls overlay", error);
      });
  }, [appearance, darkBackgroundColor, isLoading, lightBackgroundColor, surface0]);

  return null;
}

function OfferLinkListener() {
  const router = useRouter();
  const openAddHost = useOpenAddHost();

  useEffect(
    () =>
      onLinkOpened((url) => {
        if (!isImportableConnectionLink(url)) return;
        openAddHost({
          openedLink: url,
          onAdded: (serverId) => router.replace(buildNewWorkspaceRoute({ serverId })),
        });
      }),
    [openAddHost, router],
  );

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

function SettingsRouteEntryBridge() {
  useSettingsRouteEntry();
  return null;
}

function AppShell() {
  useEffect(() => {
    if (getDesktopHost()) void ensureOsNotificationPermission();
  }, []);
  const { routeServerId, isAppWide, isSettings } = useAppChromeRouteSlice();
  const hosts = useHosts();
  const storeReady = useStoreReady();
  const isCompactLayout = useIsCompactFormFactor();
  const routeHasKnownHost =
    routeServerId !== null && hosts.some((host) => host.serverId === routeServerId);
  const isCompactSettingsRoute = isCompactLayout && hosts.length > 0 && isSettings;
  const shouldShowAppChrome =
    storeReady && (isAppWide || isCompactSettingsRoute || routeHasKnownHost);
  return (
    <AppShellLayoutProvider chromeEnabled={shouldShowAppChrome}>
      <MobilePanelsProvider>
        <SettingsRouteEntryBridge />
        <HorizontalScrollProvider>
          <OpenProjectListener />
          <AgentNavigationListener />
          <EditCommandListener />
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
      <PortalProvider shouldAddRootHost={false}>
        <DragProvider>
          <BottomSheetModalProvider>
            {children}
            <WorkspaceTabCloseErrorToasts />
            <DictationToasts />
          </BottomSheetModalProvider>
          <PortalHost name="root" />
        </DragProvider>
      </PortalProvider>
    </ToastProvider>
  );
}

function RootProviders({ children }: { children: ReactNode }) {
  return (
    <CoreActionsProvider orderOwners={pluginActionOwnerOrder}>
      <ViewportProvider onCanDockSidebarsChange={syncWorkspaceLayoutMode}>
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
      <View style={flexStyle}>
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

  return (
    <RouteLocationProvider onCommitActiveWorkspace={recordCommittedWorkspaceSelection}>
      <PresentedWorkspaceProvider>
        <RootAppTree />
      </PresentedWorkspaceProvider>
    </RouteLocationProvider>
  );
}

const layoutStyles = StyleSheet.create((theme) => ({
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
