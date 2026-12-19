import { router, usePathname } from "expo-router";
import { SidebarViewSlot } from "@/plugins/sidebar-view";
import { useAddHost } from "@/hosts/add-host";
import {
  BotSpecReadOnlyModal,
  useAgentProfileEditor,
  useAgentProfiles,
  type AgentProfile,
} from "@/agent-profiles";
import { BUILTIN_BOT_BUILDER_ID } from "@getpaseo/protocol/agent-profile";
import type { LucideIcon } from "lucide-react-native";
import Archive from "lucide-react-native/icons/archive";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import GitBranch from "lucide-react-native/icons/git-branch";
import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import { useTranslation } from "react-i18next";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import { BackHandler, Platform, Pressable, ScrollView, Text, View } from "react-native";
import { Gesture, ScrollView as GHScrollView } from "react-native-gesture-handler";
import { useSharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { WINDOW_NO_DRAG_DATASET } from "@/components/desktop/titlebar-drag-region";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WindowSidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { resolveDesktopSidebarWidth } from "@/components/desktop-sidebar-layout";
import { useLeadingRegionLayout, useSetLeadingResizeActive } from "@/shell-layout/provider";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import {
  SIDEBAR_RESIZE_ACTIVATION_OFFSET,
  SIDEBAR_RESIZE_FAIL_OFFSET,
} from "@/components/sidebar-resize-handle-layout";
import {
  leadingLineGap,
  SIDEBAR_CONTENT_END_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { SidebarListTopScrimProvider } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarToastRegion, SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { SidebarSelectionHost } from "@/sidebar-selection";
import {
  SidebarNavRows,
  useOpenNewWorkspace,
  useVisibleSidebarNavItems,
} from "@/components/sidebar/sidebar-nav-rows";
import { SidebarFooterIconHighlight } from "@/components/sidebar/sidebar-footer-icon-highlight";
import { SidebarHelpMenu } from "@/components/sidebar/sidebar-help-menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { SidebarFooterOverflowMenu } from "@/components/sidebar/sidebar-footer-overflow-menu";
import type { SidebarFooterAction } from "@/components/sidebar-footer-layout";
import { ICON_BUTTON_SIZES, iconSizeFor, mapLayout } from "@/components/ui/control-geometry";
import { iconButtonChromeHang, useIconButtonChromeStyle } from "@/components/ui/icon-button-chrome";
import { SidebarResizeHandle } from "@/components/sidebar-resize-handle";
import { DensityIcon } from "@/components/ui/density-icon";
import { Shortcut } from "@/components/ui/shortcut";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { isNative as platformIsNative } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useImportSession } from "@/hooks/use-import-session";
import { useShortcutKeys } from "@/keyboard";
import { density } from "@/styles/density";
import { SPACING, type Theme } from "@/styles/theme";
import {
  useSidebarEntriesMap,
  useSidebarListModel,
  type SidebarEntriesStore,
} from "@/components/sidebar/sidebar-model";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  shownSidebarItems,
  useSidebarArrangement,
  type BuiltinSidebarItemId,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { usePanelStore } from "@/stores/panel-store";
import { useHasWindowChromeObstruction, WindowChromeSafeArea } from "@/utils/desktop-window";
import { useCloseAgentListGesture } from "@/mobile-panels/gestures";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import {
  buildSchedulesRoute,
  buildSettingsHostSectionRoute,
  buildSettingsSectionRoute,
  buildNewWorkspaceRoute,
} from "@/utils/host-routes";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useHosts } from "@/runtime/host-runtime";
import { useSettingsSidebarWorkspace } from "@/navigation/settings-presentation";
import { openSettingsFromSidebar } from "@/navigation/settings-navigation";
import { UsageSidebarItem, UsageSidebarRoot, useOpenSidebarUsage } from "@/usage";
import { SidebarAgentListSkeleton } from "./sidebar-agent-list-skeleton";
import { SidebarCalloutSlot } from "./sidebar-callout-slot";
import { PhoneSidebarChrome, type PhoneMoreActions } from "./sidebar/phone";
import { BotSidebarTree } from "./sidebar/bot-tree/bot-sidebar-tree";
import { useSidebarBotActions } from "./sidebar/use-sidebar-bot-actions";

/** The footer icon line's inset; the overflow layout counts it as space the buttons can't use. */
const FOOTER_ROW_PADDING = SPACING[2];
/** The workspace list pads its rows by this much; the top bar shares its trailing rail. */
const LIST_INSET = SPACING[2];

const DEV_BUILD_LABEL = process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL?.trim() || null;
const ThemedGitBranch = withUnistyles(GitBranch);
const accentForegroundColorMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
});

function DevBuildBadge({ label }: { label: string }) {
  return (
    <View
      pointerEvents="none"
      style={styles.devBuildBadge}
      testID="dev-build-label"
      accessibilityLabel={`Development build: ${label}`}
    >
      <ThemedGitBranch size={12} uniProps={accentForegroundColorMapping} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={styles.devBuildBadgeText}>
        {label}
      </Text>
    </View>
  );
}

interface SidebarLabels {
  addProject: string;
  archived: string;
  hosts: string;
  newWorkspace: string;
  schedules: string;
  search: string;
  settings: string;
  searchHosts: string;
  usage: string;
  closeSidebar: string;
}

interface ResizeSession {
  baseWidth: number;
  active: boolean;
}

export const LeftSidebar = memo(function LeftSidebar({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const isCompactLayout = useIsCompactFormFactor();
  const leading = useLeadingRegionLayout();
  const viewport = useViewportSnapshot();
  const pathname = usePathname();
  const activeWorkspace = useActiveWorkspaceSelection();
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  const sidebarOriginWorkspace = activeWorkspace ?? settingsSidebarWorkspace;
  const closeSidebar = usePanelStore((state) => state.showMobileAgent);
  const setSidebarWidth = usePanelStore((state) => state.setSidebarWidth);

  const openProjectPicker = useOpenAddProject();
  const { sheet: importSessionSheet } = useImportSession();

  // Workspace destinations close the overlay; Settings retains it for the return journey.
  const handleOpenProject = useCallback(() => {
    void openProjectPicker();
  }, [openProjectPicker]);

  const handleSettings = useCallback(() => {
    openSettingsFromSidebar({
      workspace: sidebarOriginWorkspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
    });
  }, [isCompactLayout, pathname, sidebarOriginWorkspace]);

  const handleAddHost = useAddHost();

  const handleManageHosts = useCallback(() => {
    openSettingsFromSidebar({
      workspace: sidebarOriginWorkspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
      route: buildSettingsSectionRoute("hosts"),
    });
  }, [isCompactLayout, pathname, sidebarOriginWorkspace]);

  const handleOpenHostSettings = useCallback(
    (serverId: string) => {
      openSettingsFromSidebar({
        workspace: sidebarOriginWorkspace,
        isCompact: isCompactLayout,
        currentPathname: pathname,
        route: buildSettingsHostSectionRoute(serverId, "daemon"),
      });
    },
    [isCompactLayout, pathname, sidebarOriginWorkspace],
  );

  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);

  const handleArchived = useCallback(() => {
    setCommandCenterOpen(true, { tab: "archived" });
  }, [setCommandCenterOpen]);

  const handleSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);

  const labels = useMemo(
    (): SidebarLabels => ({
      addProject: t("sidebar.actions.addProject"),
      archived: t("sidebar.archived.title"),
      hosts: t("sidebar.actions.hosts"),
      newWorkspace: t(builtinSidebarNavLabelKey("new-workspace")),
      schedules: t(builtinSidebarNavLabelKey("schedules")),
      search: t(builtinSidebarNavLabelKey("search")),
      settings: t("sidebar.actions.settings"),
      searchHosts: t("sidebar.host.searchPlaceholder"),
      usage: t(builtinSidebarNavLabelKey("usage")),
      closeSidebar: t("sidebar.actions.closeSidebar"),
    }),
    [t],
  );

  const isDocked = leading.placement === "dock";
  const isOverlay = leading.placement === "overlay";
  const isCompactSidebarOpen = usePanelStore(
    (state) => isCompactLayout && isOverlay && state.mobilePanel.target === "agent-list",
  );
  useEffect(() => {
    if (Platform.OS !== "android" || !isCompactSidebarOpen) {
      return;
    }
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      closeSidebar();
      return true;
    });
    return () => subscription.remove();
  }, [closeSidebar, isCompactSidebarOpen]);
  const hasDivision = isDocked && !leading.resizable;
  const viewportWidth = Math.max(
    0,
    viewport.width - viewport.safeArea.left - viewport.safeArea.right,
  );

  const { gesture: closeGesture } = useCloseAgentListGesture(leading.placement === "overlay");

  // Strict drag-only Reanimated state: idle width is owned synchronously by React (`leading.width`),
  // while `dragWidth` drives an ephemeral spacer strictly during an active resize gesture.
  const startWidth = useSharedValue(leading.width);
  const dragWidth = useSharedValue(leading.width);
  const [resizePressed, setResizePressed] = useState(false);
  const [resizeSession, setResizeSession] = useState<ResizeSession | null>(null);
  const isDragging =
    resizeSession !== null &&
    resizeSession.active &&
    resizeSession.baseWidth === leading.width &&
    leading.resizable;

  const setLeadingResizeActive = useSetLeadingResizeActive();
  useEffect(() => {
    setLeadingResizeActive({ active: isDragging });
    return () => {
      if (isDragging) setLeadingResizeActive({ active: false });
    };
  }, [isDragging, setLeadingResizeActive]);

  const markResizePressed = useCallback(() => {
    setResizePressed(true);
  }, []);

  const startResize = useCallback((baseWidth: number) => {
    setResizeSession({ baseWidth, active: true });
  }, []);

  const commitResize = useCallback(
    ({ nextWidth, success }: { nextWidth: number; success: boolean }) => {
      if (success && nextWidth !== leading.width) {
        setSidebarWidth(nextWidth);
      }
      setResizeSession(null);
    },
    [leading.width, setSidebarWidth],
  );

  const finalizeResize = useCallback(() => {
    setResizePressed(false);
    setResizeSession(null);
  }, []);

  const resizeGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(leading.resizable)
        .hitSlop({ left: 8, right: 8, top: 0, bottom: 0 })
        .onBegin(() => {
          scheduleOnRN(markResizePressed);
        })
        // Horizontal intent only, so a finger dragging down the touch grip scrolls
        // the workspace list instead of resizing. Anchoring the start width to the
        // activation translation keeps the extra threshold from jumping the edge.
        .activeOffsetX([-SIDEBAR_RESIZE_ACTIVATION_OFFSET, SIDEBAR_RESIZE_ACTIVATION_OFFSET])
        .failOffsetY([-SIDEBAR_RESIZE_FAIL_OFFSET, SIDEBAR_RESIZE_FAIL_OFFSET])
        .onStart((event) => {
          startWidth.value = leading.width - event.translationX;
          dragWidth.value = leading.width;
          scheduleOnRN(startResize, leading.width);
        })
        .onUpdate((event) => {
          const newWidth = startWidth.value + event.translationX;
          dragWidth.value = resolveDesktopSidebarWidth({
            requestedWidth: newWidth,
            viewportWidth,
          });
        })
        .onEnd((_event, success) => {
          scheduleOnRN(commitResize, { nextWidth: dragWidth.value, success });
        })
        .onFinalize(() => {
          scheduleOnRN(finalizeResize);
        }),
    [
      commitResize,
      dragWidth,
      finalizeResize,
      leading.resizable,
      leading.width,
      markResizePressed,
      startResize,
      startWidth,
      viewportWidth,
    ],
  );

  const { finePointer } = usePointerCapabilities();

  // In compact mode, the list runs to the screen's bottom edge under the system navigation area;
  // PhoneSidebarChrome's floating controls and top capsule clear the bottom and right insets.
  const sidebarSurfaceStyle = useMemo(
    () => [
      styles.sidebarSurface(!isCompactLayout && !hasDivision),
      {
        paddingTop: leading.insets.top,
        paddingBottom: isCompactLayout ? 0 : leading.insets.bottom,
        paddingLeft: isCompactLayout ? 0 : leading.insets.left,
        paddingRight: isCompactLayout ? 0 : leading.insets.right,
      },
    ],
    [
      hasDivision,
      isCompactLayout,
      leading.insets.bottom,
      leading.insets.left,
      leading.insets.right,
      leading.insets.top,
    ],
  );

  const phoneMoreActions = useMemo<PhoneMoreActions>(
    () => ({
      closeSidebar,
      onAddProject: handleOpenProject,
      onSettings: handleSettings,
      onAddHost: handleAddHost,
      onManageHosts: handleManageHosts,
      onOpenHostSettings: handleOpenHostSettings,
    }),
    [
      closeSidebar,
      handleOpenProject,
      handleSettings,
      handleAddHost,
      handleManageHosts,
      handleOpenHostSettings,
    ],
  );

  const hasDesktopNavRows = useVisibleSidebarNavItems().length > 0;
  let desktopTopScrimHeight = 0;
  if (!isCompactLayout) {
    desktopTopScrimHeight = hasDesktopNavRows ? SPACING[2] : SPACING[4];
  }

  const renderSidebarContent = useCallback(
    (phoneListTop: ReactNode) => {
      let listLeading = phoneListTop;
      if (!isCompactLayout) {
        listLeading = hasDesktopNavRows ? undefined : desktopListTopGapNode;
      }
      return (
        <>
          {!isCompactLayout ? <DesktopSidebarNavRows onBeforeNavigate={closeSidebar} /> : null}

          <SidebarListTopScrimProvider height={desktopTopScrimHeight}>
            <SidebarWorkspaceBody
              active={active}
              closeSidebar={closeSidebar}
              leading={listLeading}
            />
          </SidebarListTopScrimProvider>

          {!isCompactLayout ? <SidebarCalloutSlot /> : null}

          {!isCompactLayout ? (
            <SidebarFooter
              handleOpenProject={handleOpenProject}
              handleArchived={handleArchived}
              handleSchedules={handleSchedules}
              handleSettings={handleSettings}
              labels={labels}
              handleAddHost={handleAddHost}
              handleManageHosts={handleManageHosts}
              handleOpenHostSettings={handleOpenHostSettings}
              onBeforeNavigate={closeSidebar}
            />
          ) : null}
        </>
      );
    },
    [
      active,
      closeSidebar,
      desktopTopScrimHeight,
      handleAddHost,
      handleArchived,
      handleManageHosts,
      handleOpenHostSettings,
      handleOpenProject,
      handleSchedules,
      handleSettings,
      hasDesktopNavRows,
      isCompactLayout,
      labels,
    ],
  );

  return (
    <>
      <RetainedPanelActivity active={active}>
        <MobilePanelOverlay
          panel="agent-list"
          presentation={isOverlay ? "overlay" : "dock"}
          dockVisible={isDocked && leading.visible}
          closeGesture={closeGesture}
        >
          <ResizableDockFrame
            width={leading.width}
            docked={isDocked}
            dragging={isDragging}
            dragWidth={dragWidth}
          >
            <View style={sidebarSurfaceStyle}>
              <SidebarTopChrome
                isCompact={isCompactLayout}
                isDocked={isDocked}
                active={active}
                closeSidebar={closeSidebar}
                searchLabel={labels.search}
                newWorkspaceLabel={labels.newWorkspace}
              />

              <PhoneSidebarChrome
                enabled={isCompactLayout}
                showCloseButton={finePointer}
                actions={phoneMoreActions}
              >
                {renderSidebarContent}
              </PhoneSidebarChrome>

              {leading.resizable ? (
                <SidebarResizeHandle
                  edge="right"
                  gesture={resizeGesture}
                  pressed={resizePressed}
                  testID="left-sidebar-resize-handle"
                />
              ) : null}
            </View>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </RetainedPanelActivity>
      {importSessionSheet}
    </>
  );
});

function DesktopSidebarNavRows({ onBeforeNavigate }: { onBeforeNavigate: () => void }) {
  const hasNavRows = useVisibleSidebarNavItems().length > 0;
  if (!hasNavRows) return null;
  return (
    <SidebarNavScroll>
      <SidebarNavRows style={styles.sidebarHeaderGroup} onBeforeNavigate={onBeforeNavigate} />
    </SidebarNavScroll>
  );
}

function SidebarSelectionHostConnector({
  active,
  entriesStore,
}: {
  active: boolean;
  entriesStore: SidebarEntriesStore;
}) {
  const workspaceEntriesByKey = useSidebarEntriesMap(entriesStore);
  return <SidebarSelectionHost active={active} workspaceEntriesByKey={workspaceEntriesByKey} />;
}

function SidebarWorkspaceBody({
  active,
  closeSidebar,
  leading,
}: {
  active: boolean;
  closeSidebar: () => void;
  leading: ReactNode;
}) {
  const activeWorkspace = useActiveWorkspaceSelection();
  const hosts = useHosts();
  const botServerId = activeWorkspace?.serverId ?? hosts[0]?.serverId ?? null;
  const { profiles, mutateProfiles } = useAgentProfiles(botServerId);
  const profileEditor = useAgentProfileEditor(botServerId);
  const [inspectedLockedBot, setInspectedLockedBot] = useState<AgentProfile | null>(null);
  const botActions = useSidebarBotActions({
    closeSidebar,
    mutateProfiles,
    profiles,
    serverId: botServerId,
  });
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const { projects, unownedWorkspaces, entriesStore, isInitialLoad } = useSidebarListModel();

  const showSkeleton = isInitialLoad && !hasActiveHostFilter;
  const newWorkspaceServer = useMemo(
    () => (botServerId ? { serverId: botServerId } : {}),
    [botServerId],
  );
  const handleNewBotManual = useCallback(() => {
    profileEditor.openCreateFromModel({ provider: "claude" });
  }, [profileEditor]);
  const handleEditBot = useCallback(
    (bot: AgentProfile) => {
      profileEditor.openEdit(bot.id);
    },
    [profileEditor],
  );
  const handleCloseInspectedBot = useCallback(() => setInspectedLockedBot(null), []);
  const handleNewBotWithBuilder = useCallback(() => {
    closeSidebar();
    router.push(
      buildNewWorkspaceRoute({
        ...newWorkspaceServer,
        botId: BUILTIN_BOT_BUILDER_ID,
      }),
    );
  }, [closeSidebar, newWorkspaceServer]);
  const handleStartNewSession = useCallback(
    ({
      botId,
      projectId,
      noProject,
    }: {
      botId: string;
      projectId?: string;
      noProject?: boolean;
    }) => {
      closeSidebar();
      router.push(
        buildNewWorkspaceRoute({
          ...newWorkspaceServer,
          ...(projectId ? { projectId } : {}),
          ...(noProject ? { noProject: true } : {}),
          botId,
        }),
      );
    },
    [closeSidebar, newWorkspaceServer],
  );
  const handleStartInspectedBotChat = useCallback(() => {
    setInspectedLockedBot(null);
    closeSidebar();
    router.push(
      buildNewWorkspaceRoute({
        ...newWorkspaceServer,
        botId: BUILTIN_BOT_BUILDER_ID,
      }),
    );
  }, [closeSidebar, newWorkspaceServer]);
  return (
    <>
      <SidebarViewSlot dismiss={closeSidebar} aboveReplacement={leading}>
        <SidebarToastRegion active={active}>
          {showSkeleton ? (
            <>
              {leading}
              <SidebarToastStage>
                <SidebarAgentListSkeleton />
              </SidebarToastStage>
            </>
          ) : (
            <BotSidebarTree
              serverId={botServerId}
              bots={botActions.existingBots}
              projects={projects}
              unownedWorkspaces={unownedWorkspaces}
              leading={leading}
              onNewBotManual={handleNewBotManual}
              onNewBotWithBuilder={handleNewBotWithBuilder}
              onImportBot={botActions.openImport}
              onEditBot={handleEditBot}
              onInspectLockedBot={setInspectedLockedBot}
              onStartNewSession={handleStartNewSession}
              onBeforeNavigate={closeSidebar}
              onBotAction={botActions.onBotAction}
            />
          )}
          <SidebarSelectionHostConnector active={active} entriesStore={entriesStore} />
        </SidebarToastRegion>
      </SidebarViewSlot>
      {profileEditor.element}
      <BotSpecReadOnlyModal
        visible={inspectedLockedBot !== null}
        profile={inspectedLockedBot}
        onClose={handleCloseInspectedBot}
        onStartChat={handleStartInspectedBotChat}
        serverId={botServerId ?? ""}
      />
      {botActions.modals}
    </>
  );
}

const SidebarTopChrome = memo(function SidebarTopChrome({
  isCompact,
  isDocked,
  active,
  closeSidebar,
  searchLabel,
  newWorkspaceLabel,
}: {
  isCompact: boolean;
  isDocked: boolean;
  active: boolean;
  closeSidebar: () => void;
  searchLabel: string;
  newWorkspaceLabel: string;
}) {
  if (isCompact) {
    return <WindowChromeSafeArea placement="below" />;
  }
  return (
    <DesktopSidebarTopChrome
      isDocked={isDocked}
      active={active}
      closeSidebar={closeSidebar}
      searchLabel={searchLabel}
      newWorkspaceLabel={newWorkspaceLabel}
    />
  );
});

function DesktopSidebarTopChrome({
  isDocked,
  active,
  closeSidebar,
  searchLabel,
  newWorkspaceLabel,
}: {
  isDocked: boolean;
  active: boolean;
  closeSidebar: () => void;
  searchLabel: string;
  newWorkspaceLabel: string;
}) {
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const searchKeys = useShortcutKeys(builtinSidebarNavShortcutAction("search"));
  const newWorkspaceKeys = useShortcutKeys(builtinSidebarNavShortcutAction("new-workspace"));
  const handleSearch = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);
  const handleNewWorkspace = useOpenNewWorkspace(closeSidebar);
  const showSidebarToggle = !hasTopLeftWindowControls && (isDocked || active);

  return (
    <View style={styles.sidebarDragArea}>
      <TitlebarDragSurface style={styles.desktopChromeRow}>
        {showSidebarToggle ? (
          <WindowSidebarMenuToggle style={styles.topBarLeadingToggle} tooltipSide="bottom" />
        ) : null}
        <View style={styles.chromeSpacer} />
        {DEV_BUILD_LABEL ? <DevBuildBadge label={DEV_BUILD_LABEL} /> : null}
        <View style={styles.topBarActions}>
          <TopBarIconButton
            onPress={handleSearch}
            testID="sidebar-search"
            label={searchLabel}
            icon={builtinSidebarNavIcon("search")}
            shortcutKeys={searchKeys}
          />
          <TopBarIconButton
            onPress={handleNewWorkspace}
            testID="sidebar-global-new-workspace"
            label={newWorkspaceLabel}
            icon={builtinSidebarNavIcon("new-workspace")}
            shortcutKeys={newWorkspaceKeys}
          />
        </View>
      </TitlebarDragSurface>
    </View>
  );
}

function TopBarIconButton({
  onPress,
  testID,
  label,
  icon,
  shortcutKeys,
}: {
  onPress: () => void;
  testID: string;
  label: string;
  icon: LucideIcon;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  const buttonStyle = useIconButtonChromeStyle({ size: "large" });
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        style={buttonStyle}
        testID={testID}
        nativeID={testID}
        collapsable={false}
        accessible
        accessibilityLabel={label}
        accessibilityRole="button"
        dataSet={WINDOW_NO_DRAG_DATASET}
        onPress={onPress}
      >
        {({ hovered }) => (
          <DensityIcon icon={icon} size="md" color={hovered ? "foreground" : "foregroundMuted"} />
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8} testID={`${testID}-tooltip`}>
        <IconTooltipContent label={label} shortcutKeys={shortcutKeys} />
      </TooltipContent>
    </Tooltip>
  );
}
function FooterIconButton({
  buttonRef,
  onPress,
  testID,
  label,
  icon,
  iconSizeAdjustment = 0,
  shortcutKeys,
}: {
  onPress: () => void;
  testID: string;
  label: string;
  icon: LucideIcon;
  /** Only for a glyph that reads larger than the others at the same size. */
  iconSizeAdjustment?: number;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
  buttonRef?: RefObject<View | null>;
}) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          ref={buttonRef}
          style={styles.footerIconButton}
          testID={testID}
          nativeID={testID}
          collapsable={false}
          accessible
          accessibilityLabel={label}
          accessibilityRole="button"
          onPress={onPress}
        >
          {({ hovered, pressed }) => (
            <>
              <SidebarFooterIconHighlight visible={pressed} />
              <DensityIcon
                icon={icon}
                size="md"
                sizeAdjustment={iconSizeAdjustment}
                color={hovered ? "foreground" : "foregroundMuted"}
              />
            </>
          )}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="top" align="center" offset={8} testID={`${testID}-tooltip`}>
        <IconTooltipContent label={label} shortcutKeys={shortcutKeys} />
      </TooltipContent>
    </Tooltip>
  );
}

function SidebarFooterHostPicker({
  label,
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: {
  label: string;
  onAddHost: () => void;
  onManageHosts: () => void;
  onOpenHostSettings: (serverId: string) => void;
}) {
  const triggerRef = useRef<View | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const handleOpen = useCallback(() => setIsOpen(true), []);

  return (
    <SidebarHostPicker
      label={label}
      open={isOpen}
      onOpenChange={setIsOpen}
      anchorRef={triggerRef}
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      onOpenHostSettings={onOpenHostSettings}
    >
      <FooterIconButton
        buttonRef={triggerRef}
        onPress={handleOpen}
        testID="sidebar-hosts-trigger"
        label={label}
        icon={Server}
        // Server's two boxes fill more of the square than the other glyphs.
        iconSizeAdjustment={-1}
      />
    </SidebarHostPicker>
  );
}

function IconTooltipContent({
  label,
  shortcutKeys,
}: {
  label: string;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  return (
    <View style={styles.tooltipRow}>
      <Text style={styles.tooltipText}>{label}</Text>
      {shortcutKeys ? <Shortcut chord={shortcutKeys} /> : null}
    </View>
  );
}

export function SidebarFooter({
  handleOpenProject,
  handleArchived,
  handleSchedules,
  handleSettings,
  labels,
  handleAddHost,
  handleManageHosts,
  handleOpenHostSettings,
  onBeforeNavigate,
}: {
  handleOpenProject: () => void;
  handleArchived: () => void;
  handleSchedules: () => void;
  handleSettings: () => void;
  labels: {
    addProject: string;
    archived: string;
    hosts: string;
    schedules: string;
    settings: string;
    searchHosts: string;
    usage: string;
  };
  handleAddHost: () => void;
  handleManageHosts: () => void;
  handleOpenHostSettings: (serverId: string) => void;
  onBeforeNavigate?: () => void;
}) {
  const newAgentKeys = useShortcutKeys("paseo/project.open");
  const settingsKeys = useShortcutKeys("paseo/settings.toggle");
  const { footerInlineActions: inline, footerOverflowActions: overflow } = useLeadingRegionLayout();
  const isInline = (action: SidebarFooterAction) => inline.includes(action);

  // One line of icons: Add project, Usage (unless the Usage item above opens it), Hosts,
  // Schedules, Archived, then Help and Settings at the end. Actions that don't fit move behind
  // a caret before Settings.
  return (
    <UsageSidebarRoot>
      <View style={styles.footerContainer} testID="sidebar-footer">
        <SidebarFooterRows onBeforeNavigate={onBeforeNavigate} />
        <View style={styles.sidebarFooter} testID="sidebar-footer-bottom-line">
          {isInline("add-project") ? (
            <FooterIconButton
              onPress={handleOpenProject}
              testID="sidebar-add-project"
              label={labels.addProject}
              icon={FolderPlus}
              shortcutKeys={newAgentKeys}
            />
          ) : null}
          {isInline("usage") ? <SidebarUsageIcon label={labels.usage} /> : null}
          {isInline("hosts") ? (
            <SidebarFooterHostPicker
              label={labels.hosts}
              onAddHost={handleAddHost}
              onManageHosts={handleManageHosts}
              onOpenHostSettings={handleOpenHostSettings}
            />
          ) : null}
          {isInline("schedules") ? (
            <FooterIconButton
              onPress={handleSchedules}
              testID="sidebar-schedules"
              label={labels.schedules}
              icon={builtinSidebarNavIcon("schedules")}
            />
          ) : null}
          {isInline("archived") ? (
            <FooterIconButton
              onPress={handleArchived}
              testID="sidebar-archived"
              label={labels.archived}
              icon={Archive}
            />
          ) : null}
          <View style={styles.footerSpacer} />
          {isInline("help") ? <SidebarHelpMenu /> : null}
          {overflow.length > 0 ? (
            <SidebarFooterOverflowMenu
              actions={overflow}
              labels={labels}
              onAddProject={handleOpenProject}
              onArchived={handleArchived}
              onSchedules={handleSchedules}
              onSettings={handleSettings}
              onAddHost={handleAddHost}
              onManageHosts={handleManageHosts}
              onOpenHostSettings={handleOpenHostSettings}
            />
          ) : null}
          {isInline("settings") ? (
            <FooterIconButton
              onPress={handleSettings}
              testID="sidebar-settings"
              label={labels.settings}
              icon={Settings}
              shortcutKeys={settingsKeys}
            />
          ) : null}
        </View>
      </View>
    </UsageSidebarRoot>
  );
}

function SidebarUsageIcon({ label }: { label: string }) {
  const openUsage = useOpenSidebarUsage();
  return (
    <FooterIconButton
      onPress={openUsage}
      testID="sidebar-usage-icon"
      label={label}
      icon={builtinSidebarNavIcon("usage")}
    />
  );
}

/** A row for each built-in item of the footer. */
const FOOTER_BUILTIN_ROWS: Record<BuiltinSidebarItemId<"footer">, ComponentType> = {
  usage: UsageSidebarItem,
};

/**
 * The footer rows in the user's `sidebarFooterItems` order: the Usage item and plugin rows. Each
 * row the user keeps on is there from the first frame, whatever its data.
 */
function SidebarFooterRows({ onBeforeNavigate }: { onBeforeNavigate?: () => void }) {
  const { arrangement } = useSidebarArrangement("wide");
  const rowsRef = useRef<View | null>(null);
  const visibleItems = shownSidebarItems(arrangement.footer);
  if (visibleItems.length === 0) return null;
  return (
    <>
      <View ref={rowsRef} collapsable={false} style={styles.footerRows}>
        {visibleItems.map((item) => {
          if (item.kind === "plugin") {
            return (
              <PluginSidebarItem
                key={item.key}
                group={item.group}
                section="footer"
                fallbackAnchorRef={rowsRef}
                onBeforeNavigate={onBeforeNavigate}
              />
            );
          }
          const Row = FOOTER_BUILTIN_ROWS[item.id];
          return <Row key={item.key} />;
        })}
      </View>
      <View style={styles.footerRowsSpacer} />
    </>
  );
}

// The capped, scrolling nav block above the wide list, with the divider below it. The divider is
// a sibling because Unistyles does not patch the gesture-handler ScrollView.
function SidebarNavScroll({ children }: { children: ReactNode }) {
  return (
    <>
      {platformIsNative ? (
        <GHScrollView
          // Keep vertical scroll and the sidebar close pan mutually exclusive: whichever activates
          // first cancels the other so slow vertical drift during a close drag never scrolls nav rows.
          style={styles.navScroll}
          showsVerticalScrollIndicator={false}
          alwaysBounceVertical={false}
          testID="sidebar-nav-scroll"
        >
          {children}
        </GHScrollView>
      ) : (
        <ScrollView
          style={styles.navScroll}
          showsVerticalScrollIndicator={false}
          alwaysBounceVertical={false}
          testID="sidebar-nav-scroll"
        >
          {children}
        </ScrollView>
      )}
      <SidebarSeparator testID="sidebar-nav-separator" />
    </>
  );
}

function DesktopListTopGap() {
  return <View style={styles.desktopListTopGap} aria-hidden />;
}

const desktopListTopGapNode = <DesktopListTopGap />;

const styles = StyleSheet.create((theme) => ({
  // The rows start flush: the chrome row or top band above them gives the inset.
  sidebarHeaderGroup: {
    gap: 2,
    paddingBottom: theme.spacing[1.5],
  },
  // The nav block caps at half the sidebar; a long item list scrolls inside the
  // cap instead of crowding the workspace list off a short screen.
  navScroll: {
    flexGrow: 0,
    flexShrink: 1,
    maxHeight: "50%",
  },
  sidebarSurface: (hasRightBorder: boolean) => ({
    flex: 1,
    minHeight: 0,
    borderRightWidth: hasRightBorder ? 1 : 0,
    borderRightColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceSidebar,
  }),
  sidebarDragArea: {
    position: "relative",
  },
  // Placed inside the scroll content rather than on the top chrome so scrolled rows pass
  // smoothly behind the top EdgeFade instead of clipping below a dead margin gap.
  desktopListTopGap: {
    height: leadingLineGap(HEADER_INNER_HEIGHT, iconSizeFor("md")),
  },
  desktopChromeRow: {
    position: "relative",
    height: HEADER_INNER_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[4],
    paddingRight: LIST_INSET + SIDEBAR_CONTENT_END_INSET,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
  topBarLeadingToggle: {
    marginLeft: iconButtonChromeHang("large"),
  },
  chromeSpacer: {
    flex: 1,
  },
  topBarActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[0.5],
    marginRight: trailingRailMargin(ICON_BUTTON_SIZES.large),
  },
  devBuildBadge: {
    maxWidth: "45%",
    marginRight: theme.spacing[2],
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  devBuildBadgeText: {
    minWidth: 0,
    flexShrink: 1,
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.medium,
  },
  footerContainer: {
    borderTopWidth: 1,
    borderTopColor: "transparent",
  },
  // Buttons sit edge to edge; their own inset spaces the glyphs.
  // As tall as its buttons from the first frame, which places none until the row has measured.
  sidebarFooter: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: mapLayout(density.iconButton, (height) => height + theme.spacing[1.5] * 2),
    paddingHorizontal: FOOTER_ROW_PADDING,
    paddingVertical: theme.spacing[1.5],
  },
  // Pushes Help and Settings to the end of the icon line.
  footerSpacer: {
    flex: 1,
  },
  // Usage and plugin rows sit above the footer's icon line, spaced like the header nav rows.
  footerRows: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1.5],
    gap: 2,
  },
  footerRowsSpacer: {
    height: theme.borderWidth[1],
  },
  footerIconButton: {
    width: density.iconButton,
    height: density.iconButton,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: theme.spacing[1],
    paddingHorizontal: theme.spacing[1],
  },
  tooltipRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
