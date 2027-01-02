import { CompactSidebarTopChrome } from "./desktop/compact-sidebar-top-chrome";
import { router } from "expo-router";
import { SidebarViewSlot, useIsDefaultSidebarViewShown } from "@/plugins/sidebar-view";
import { useAddHost } from "@/hosts/add-host";
import GitBranch from "lucide-react-native/icons/git-branch";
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
} from "react";
import { ScrollView, Text, View } from "react-native";
import { ScrollView as GHScrollView } from "react-native-gesture-handler";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { WINDOW_NO_DRAG_DATASET } from "@/components/desktop/titlebar-drag-region";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";
import { WindowSidebarMenuToggle } from "@/components/headers/sidebar-menu-toggle";
import { resolveDesktopSidebarWidth } from "@/components/desktop-sidebar-layout";
import {
  DOCK_DIVIDER_WIDTH,
  ResizableDockFrame,
  useContentArea,
  useLeadingRegionLayout,
  useSetLeadingResizeActive,
} from "@/shell-layout";
import {
  leadingLineGap,
  SIDEBAR_CONTENT_END_INSET,
  TRAILING_GLYPH_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import { SidebarSeparator } from "@/components/sidebar/sidebar-separator";
import { SidebarListTopScrimProvider } from "@/components/sidebar/sidebar-list-scroll";
import { SidebarToastRegion, SidebarToastStage } from "@/components/sidebar/sidebar-toast-region";
import { SidebarSelectionHost, useIsSidebarSelectionMode } from "@/sidebar-selection";
import {
  SidebarNavRows,
  useOpenNewWorkspace,
  useVisibleSidebarNavItems,
} from "@/components/sidebar/sidebar-nav-rows";
import {
  FooterIconButton,
  IconTooltipContent,
} from "@/components/sidebar/sidebar-footer-icon-button";
import { SidebarHelpMenu } from "@/components/sidebar/sidebar-help-menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import {
  SidebarFooterOverflowMenu,
  type SidebarFooterOverflowEntry,
} from "@/components/sidebar/sidebar-footer-overflow-menu";
import {
  isSidebarFooterAction,
  resolveSidebarFooterLayout,
  resolveSidebarFooterMetrics,
  resolveSidebarFooterPadding,
  sidebarFooterActions,
  type SidebarFooterAction,
} from "@/components/sidebar-footer-layout";
import {
  bySizing,
  ICON_BUTTON_SIZES,
  iconSizeFor,
  mapLayout,
  TOOLBAR_CONTROL_SIZES,
  type ControlSizing,
  type SizingValue,
} from "@/components/ui/control-geometry";
import {
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import {
  iconButtonChromeHang,
  useIconButtonChromeHitSlop,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { PillGroup } from "@/components/ui/pill-surface";
import {
  resolveWideTouchTopRowPadding,
  ToolbarCapsule,
  ToolbarChrome,
  ToolbarPill,
  useToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { useEdgeResize } from "@/components/resize-handle";
import { Icon, type IconName } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { BAR_HEIGHT, HEADER_INNER_HEIGHT, useIsCompactFormFactor } from "@/constants/layout";
import { isNative as platformIsNative } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { useOpenAddProject } from "@/hooks/use-open-add-project";
import { useImportSession } from "@/hooks/use-import-session";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useShortcutKeys } from "@/keyboard";
import { density } from "@/styles/density";
import { SPACING, type Theme } from "@/styles/theme";
import {
  SidebarWorkspaceList,
  useSidebarEntriesMap,
  useSidebarListMeta,
  type SidebarEntriesStore,
} from "@/components/sidebar/workspaces";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { isPluginSidebarFooterIcon } from "@/plugins/sidebar-groups";
import { PluginSidebarItem } from "@/plugins/sidebar-items";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  builtinSidebarNavShortcutAction,
  shownSidebarItems,
  useSidebarArrangement,
  type BuiltinSidebarItemId,
  type SidebarNavItem,
  type PluginSidebarNavItem,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { useHasWindowChromeObstruction } from "@/utils/desktop-window";
import { systemBackPress, type BackPressSource } from "@/components/ui/system-back-press";
import { useCloseAgentListGesture } from "@/mobile-panels/gestures";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import {
  buildPluginsRoute,
  buildSchedulesRoute,
  buildSettingsHostSectionRoute,
  buildSettingsHostsRoute,
} from "@/utils/host-routes";
import {
  useGetCurrentRouteLocation,
  useIsPluginsRoute,
  useIsSchedulesRoute,
} from "@/navigation/route-location";
import { getSettingsSidebarWorkspace } from "@/navigation/settings-presentation";
import { openSettingsFromSidebar } from "@/navigation/settings-navigation";
import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation";
import { UsageSidebarItem, UsageSidebarRoot, useOpenSidebarUsage } from "@/usage";
import {
  getSidebarSurfaceStyles,
  resolveLeadingSidebarSurface,
  SidebarSurfaceProvider,
} from "./sidebar-surface";
import { SidebarAgentListSkeleton } from "./sidebar-agent-list-skeleton";
import { SidebarCalloutSlot } from "./sidebar-callout-slot";
import { PhoneSidebarChrome, type PhoneMoreActions } from "./sidebar/phone";

/** The workspace list pads its rows by this much; the top bar and footer share its outer rails. */
const LIST_INSET = SPACING[2];
/** The top bar and every list row start their leading `md` glyph this far from the left edge. */
const LEADING_GLYPH_START = SPACING[4];
/** The top bar and every list row centre their trailing glyph this far from the inner right edge. */
const TRAILING_GLYPH_CENTER_INSET = LIST_INSET + SIDEBAR_CONTENT_END_INSET + TRAILING_GLYPH_INSET;

function footerPaddingForSizing(sizing: ControlSizing) {
  return resolveSidebarFooterPadding({
    leadingGlyphStart: LEADING_GLYPH_START,
    trailingGlyphCenterInset: TRAILING_GLYPH_CENTER_INSET,
    glyphSize: iconSizeFor("md")[sizing],
    buttonSize: TOOLBAR_CONTROL_SIZES[sizing],
  });
}

const FOOTER_PADDING_LEFT: SizingValue = {
  touch: footerPaddingForSizing("touch").left,
  pointer: footerPaddingForSizing("pointer").left,
};
const FOOTER_PADDING_RIGHT: SizingValue = {
  touch: footerPaddingForSizing("touch").right,
  pointer: footerPaddingForSizing("pointer").right,
};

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
  plugins: string;
  schedules: string;
  search: string;
  settings: string;
  searchHosts: string;
  usage: string;
  closeSidebar: string;
}

export function useCompactSidebarBackHandler(input: {
  enabled: boolean;
  closeSidebar: () => void;
  backPressSource?: BackPressSource;
}): void {
  const { enabled, closeSidebar, backPressSource = systemBackPress } = input;
  const isCompactSidebarOpen = usePanelStore(
    (state) => enabled && selectPresentedMobilePanel(state) === "agent-list",
  );
  const openOverChat = useStableEvent(() => {
    const { mobilePanel, showMobileAgentList } = usePanelStore.getState();
    if (!enabled || mobilePanel.target !== "agent" || !getFocusedWorkspaceSelection()) return false;
    showMobileAgentList();
    return true;
  });
  // Android offers Back to the newest listener first. Held for the sidebar's whole life, this one
  // stays older than any sheet or fullscreen composer, so those close first. Subscribing again when
  // `enabled` changes would put it ahead of a composer that stays fullscreen through a fold.
  useEffect(() => backPressSource.subscribe(openOverChat), [backPressSource, openOverChat]);
  useEffect(() => {
    if (!isCompactSidebarOpen) {
      return;
    }
    return backPressSource.subscribe(() => {
      if (usePanelStore.getState().mobilePanel.closingWorkspaceSidebar) {
        // Consume Back throughout the entire close slide (before and after laidOut()) so it
        // neither strips the switch cover off already-navigated destination UI nor pops the stack.
        return true;
      }
      // Back from a chat opens this list, so from here it leaves the app. Over any other screen,
      // such as Settings, it closes the list.
      if (getFocusedWorkspaceSelection()) return false;
      closeSidebar();
      return true;
    });
  }, [backPressSource, closeSidebar, isCompactSidebarOpen]);
}

export const LeftSidebar = memo(function LeftSidebar({ active }: { active: boolean }) {
  const { t } = useTranslation();
  const isCompactLayout = useIsCompactFormFactor();
  const leading = useLeadingRegionLayout();
  const { width: contentAreaWidth } = useContentArea();
  const getRouteLocation = useGetCurrentRouteLocation();
  const closeSidebar = usePanelStore((state) => state.showMobileAgent);
  const setSidebarWidth = usePanelStore((state) => state.setSidebarWidth);

  const openProjectPicker = useOpenAddProject();
  const { open: openImportSession, sheet: importSessionSheet } = useImportSession();

  const readSidebarSettingsOrigin = useCallback(() => {
    const location = getRouteLocation();
    const settingsSidebarWorkspace = getSettingsSidebarWorkspace({
      isSettingsRoute: location.isSettingsRoute,
      isCompact: isCompactLayout,
    });
    return {
      pathname: location.pathname,
      workspace: location.activeWorkspace ?? settingsSidebarWorkspace,
    };
  }, [getRouteLocation, isCompactLayout]);

  // Workspace destinations close the overlay; Settings retains it for the return journey.
  const handleOpenProject = useCallback(() => {
    void openProjectPicker();
  }, [openProjectPicker]);

  const handleSettings = useCallback(() => {
    const { pathname, workspace } = readSidebarSettingsOrigin();
    openSettingsFromSidebar({
      workspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
    });
  }, [isCompactLayout, readSidebarSettingsOrigin]);

  const handleAddHost = useAddHost();

  const handleManageHosts = useCallback(() => {
    const { pathname, workspace } = readSidebarSettingsOrigin();
    openSettingsFromSidebar({
      workspace,
      isCompact: isCompactLayout,
      currentPathname: pathname,
      // The Settings root lists the hosts on a phone. The rail does in a wide window.
      route: isCompactLayout ? undefined : buildSettingsHostsRoute(),
    });
  }, [isCompactLayout, readSidebarSettingsOrigin]);

  const handleOpenHostSettings = useCallback(
    (serverId: string) => {
      const { pathname, workspace } = readSidebarSettingsOrigin();
      openSettingsFromSidebar({
        workspace,
        isCompact: isCompactLayout,
        currentPathname: pathname,
        route: buildSettingsHostSectionRoute(serverId, "daemon"),
      });
    },
    [isCompactLayout, readSidebarSettingsOrigin],
  );

  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);

  const handleArchived = useCallback(() => {
    setCommandCenterOpen(true, { tab: "archived" });
  }, [setCommandCenterOpen]);

  const handleSchedules = useCallback(() => {
    closeSidebar();
    router.push(buildSchedulesRoute());
  }, [closeSidebar]);

  const handlePlugins = useCallback(() => {
    closeSidebar();
    router.push(buildPluginsRoute());
  }, [closeSidebar]);

  const labels = useMemo(
    (): SidebarLabels => ({
      addProject: t("sidebar.actions.addProject"),
      archived: t("sidebar.archived.title"),
      hosts: t("sidebar.actions.hosts"),
      newWorkspace: t(builtinSidebarNavLabelKey("new-workspace")),
      plugins: t("sidebar.plugins.title"),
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
  const sidebarSurface = resolveLeadingSidebarSurface(leading.placement);
  const sidebarSurfaceStyles = getSidebarSurfaceStyles(sidebarSurface);
  useCompactSidebarBackHandler({
    enabled: isCompactLayout && isOverlay,
    closeSidebar,
  });
  const hasDivision = isDocked && !leading.resizable;
  const hasDivider = !isCompactLayout && !hasDivision;
  // The built-in list draws no scrollbar. A plugin's view may, along the edge the handle sits on.
  const showsDefaultView = useIsDefaultSidebarViewShown();
  const viewportWidth = contentAreaWidth;

  const { gesture: closeGesture, gestureRef: closeGestureRef } = useCloseAgentListGesture(
    leading.placement === "overlay",
  );

  const clampSidebarWidth = useCallback(
    (requestedWidth: number) => {
      "worklet";
      return resolveDesktopSidebarWidth({ requestedWidth, viewportWidth });
    },
    [viewportWidth],
  );
  const resize = useEdgeResize({
    edge: "right",
    width: leading.width,
    enabled: leading.resizable,
    clampWidth: clampSidebarWidth,
    onResize: setSidebarWidth,
  });
  const isDragging = resize.dragging;

  const setLeadingResizeActive = useSetLeadingResizeActive();
  useEffect(() => {
    setLeadingResizeActive({ active: isDragging });
    return () => {
      if (isDragging) setLeadingResizeActive({ active: false });
    };
  }, [isDragging, setLeadingResizeActive]);

  const { finePointer } = usePointerCapabilities();

  // Horizontal safe areas are owned by WindowLayoutSurface (dock) and RegionSlot (overlay).
  // In compact mode, the list runs to the screen's bottom edge under the system navigation area;
  // PhoneSidebarChrome's floating controls clear the bottom inset.
  const sidebarSurfaceStyle = useMemo(
    () => [
      styles.sidebarSurface,
      sidebarSurfaceStyles.base,
      hasDivider && styles.sidebarSurfaceUnderDivider,
      {
        paddingTop: leading.insets.top,
        paddingBottom: isCompactLayout ? 0 : leading.insets.bottom,
      },
    ],
    [
      hasDivider,
      isCompactLayout,
      leading.insets.bottom,
      leading.insets.top,
      sidebarSurfaceStyles.base,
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

  const toolbarStyle = useToolbarStyle();
  const isWideTouchPill = !isCompactLayout && toolbarStyle === "pill";
  const hasDesktopNavRows = useVisibleSidebarNavItems().length > 0;
  let desktopTopScrimHeight = 0;
  if (!isCompactLayout) {
    if (hasDesktopNavRows) {
      desktopTopScrimHeight = SPACING[2];
    } else {
      desktopTopScrimHeight = isWideTouchPill ? 0 : SPACING[4];
    }
  }

  const renderSidebarContent = useCallback(
    (phoneListTop: ReactNode) => {
      let listLeading = phoneListTop;
      if (!isCompactLayout) {
        listLeading = hasDesktopNavRows || isWideTouchPill ? undefined : desktopListTopGapNode;
      }
      return (
        <>
          {!isCompactLayout ? <DesktopSidebarNavRows onBeforeNavigate={closeSidebar} /> : null}

          <SidebarListTopScrimProvider height={desktopTopScrimHeight}>
            <SidebarWorkspaceBody
              active={active}
              closeSidebar={closeSidebar}
              leading={listLeading}
              onAddProject={handleOpenProject}
              onImportSession={openImportSession}
              parentGestureRef={closeGestureRef}
            />
          </SidebarListTopScrimProvider>

          {!isCompactLayout ? <SidebarCalloutSlot /> : null}

          {!isCompactLayout ? (
            <SidebarFooter
              handleOpenProject={handleOpenProject}
              handleArchived={handleArchived}
              handlePlugins={handlePlugins}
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
      closeGestureRef,
      closeSidebar,
      desktopTopScrimHeight,
      handleAddHost,
      handleArchived,
      handleManageHosts,
      handleOpenHostSettings,
      handleOpenProject,
      handlePlugins,
      handleSchedules,
      handleSettings,
      hasDesktopNavRows,
      isCompactLayout,
      isWideTouchPill,
      labels,
      openImportSession,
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
            docked={isDocked}
            resize={resize}
            resizeHandleTestID="left-sidebar-resize-handle"
            divider={hasDivider}
            scrollbarOnEdge={!showsDefaultView}
          >
            <SidebarSurfaceProvider surface={sidebarSurface}>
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
              </View>
            </SidebarSurfaceProvider>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </RetainedPanelActivity>
      {importSessionSheet}
    </>
  );
});

type SidebarWorkspaceListProps = React.ComponentProps<typeof SidebarWorkspaceList>;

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
  const selectionMode = useIsSidebarSelectionMode();
  const workspaceEntriesByKey = useSidebarEntriesMap(entriesStore, selectionMode && active);
  return <SidebarSelectionHost active={active} workspaceEntriesByKey={workspaceEntriesByKey} />;
}

function SidebarWorkspaceBody({
  active,
  closeSidebar,
  leading,
  onAddProject,
  onImportSession,
  parentGestureRef,
}: Pick<SidebarWorkspaceListProps, "onAddProject" | "onImportSession" | "parentGestureRef"> & {
  active: boolean;
  closeSidebar: () => void;
  leading: ReactNode;
}) {
  const hasActiveHostFilter = useSidebarViewStore((state) => state.hostFilters.length > 0);
  const { entriesStore, isInitialLoad } = useSidebarListMeta();

  const showSkeleton = isInitialLoad && !hasActiveHostFilter;

  return (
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
          <SidebarWorkspaceList
            leading={leading}
            onAddProject={onAddProject}
            onImportSession={onImportSession}
            parentGestureRef={parentGestureRef}
            onBeforeCreateNavigate={closeSidebar}
          />
        )}
        <SidebarSelectionHostConnector active={active} entriesStore={entriesStore} />
      </SidebarToastRegion>
    </SidebarViewSlot>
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
    return <CompactSidebarTopChrome />;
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

export function DesktopSidebarTopChrome({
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
  const leading = useLeadingRegionLayout();
  const toolbarStyle = useToolbarStyle();
  const isPill = toolbarStyle === "pill";
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const searchKeys = useShortcutKeys(builtinSidebarNavShortcutAction("search"));
  const newWorkspaceKeys = useShortcutKeys(builtinSidebarNavShortcutAction("new-workspace"));
  const handleSearch = useCallback(() => {
    setCommandCenterOpen(true);
  }, [setCommandCenterOpen]);
  const handleNewWorkspace = useOpenNewWorkspace(closeSidebar);
  const showSidebarToggle = !hasTopLeftWindowControls && (isDocked || active);

  // `sidebarSurfaceStyle` already applies `leading.insets.top`, so only the overhang top-guard
  // (when `topInset < 2`) and the 12pt clearance below pills live on this row's wrapper.
  const pillDragAreaStyle = useMemo(() => {
    if (!isPill) return styles.sidebarDragArea;
    const padding = resolveWideTouchTopRowPadding(leading.insets.top);
    return [
      styles.sidebarDragArea,
      {
        paddingTop: Math.max(0, padding.paddingTop - leading.insets.top),
        paddingBottom: padding.paddingBottom,
      },
    ];
  }, [isPill, leading.insets.top]);

  const topBarActions = (
    <>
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
    </>
  );

  let leadingToggle: ReactNode = null;
  if (showSidebarToggle) {
    leadingToggle = isPill ? (
      <ToolbarPill floating={false} testID="sidebar-top-menu-pill">
        <WindowSidebarMenuToggle tooltipSide="bottom" />
      </ToolbarPill>
    ) : (
      <WindowSidebarMenuToggle style={styles.topBarLeadingToggle} tooltipSide="bottom" />
    );
  }

  const rowInner = (
    <>
      {leadingToggle}
      <View style={styles.chromeSpacer} />
      {DEV_BUILD_LABEL ? <DevBuildBadge label={DEV_BUILD_LABEL} /> : null}
      {isPill ? (
        <ToolbarCapsule floating={false} testID="sidebar-top-actions-capsule">
          {topBarActions}
        </ToolbarCapsule>
      ) : (
        <View style={styles.topBarActions}>{topBarActions}</View>
      )}
    </>
  );

  const chrome = (
    <View style={pillDragAreaStyle} testID="sidebar-top-chrome">
      <TitlebarDragSurface
        style={
          isPill ? [styles.desktopChromeRow, styles.desktopChromeRowPill] : styles.desktopChromeRow
        }
      >
        {isPill ? (
          <PillGroup spacing={FLOATING_GAP} style={styles.desktopChromePillGroup}>
            {rowInner}
          </PillGroup>
        ) : (
          rowInner
        )}
      </TitlebarDragSurface>
    </View>
  );

  return isPill ? <ToolbarChrome toolbarStyle="pill">{chrome}</ToolbarChrome> : chrome;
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
  icon: IconName;
  shortcutKeys?: ReturnType<typeof useShortcutKeys>;
}) {
  const buttonStyle = useIconButtonChromeStyle({ size: "large" });
  const hitSlop = useIconButtonChromeHitSlop("large");
  return (
    <Tooltip delayDuration={300} enabledOnDesktop enabledOnMobile={false}>
      <TooltipTrigger
        style={buttonStyle}
        hitSlop={hitSlop}
        testID={testID}
        nativeID={testID}
        collapsable={false}
        accessible
        accessibilityLabel={label}
        accessibilityRole="button"
        dataSet={WINDOW_NO_DRAG_DATASET}
        onPress={onPress}
      >
        {({ hovered }) => <Icon name={icon} tone={hovered ? "foreground" : undefined} />}
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8} testID={`${testID}-tooltip`}>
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
        icon="hosts"
        // Server's two boxes fill more of the square than the other glyphs.
        iconSizeAdjustment={-1}
      />
    </SidebarHostPicker>
  );
}

function SidebarFooterCluster({
  isPill,
  testID,
  children,
}: {
  isPill: boolean;
  testID: string;
  children: ReactNode;
}) {
  if (!isPill) return children;
  return (
    <ToolbarCapsule floating={false} testID={testID}>
      {children}
    </ToolbarCapsule>
  );
}

function SidebarFooterLineFrame({
  isPill,
  insetBottom,
  iconLineRef,
  children,
}: {
  isPill: boolean;
  insetBottom: boolean;
  iconLineRef: React.RefObject<View | null>;
  children: ReactNode;
}) {
  const lineStyle = isPill
    ? [
        styles.sidebarFooter,
        styles.sidebarFooterPill,
        insetBottom ? styles.sidebarFooterPillInsetBottom : styles.sidebarFooterPillFlushBottom,
      ]
    : styles.sidebarFooter;
  const line = (
    <View
      ref={iconLineRef}
      collapsable={false}
      style={lineStyle}
      testID="sidebar-footer-bottom-line"
    >
      {isPill ? (
        <PillGroup spacing={FLOATING_GAP} style={styles.sidebarFooterPillGroup}>
          {children}
        </PillGroup>
      ) : (
        children
      )}
    </View>
  );
  return isPill ? <ToolbarChrome toolbarStyle="pill">{line}</ToolbarChrome> : line;
}

export function SidebarFooter({
  handleOpenProject,
  handleArchived,
  handlePlugins,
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
  handlePlugins: () => void;
  handleSchedules: () => void;
  handleSettings: () => void;
  labels: {
    addProject: string;
    archived: string;
    hosts: string;
    plugins: string;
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
  const newAgentKeys = useShortcutKeys("paseo.project.open");
  const settingsKeys = useShortcutKeys("paseo.settings.toggle");
  const geometry = useLeadingRegionLayout();
  const toolbarStyle = useToolbarStyle();
  const isPill = toolbarStyle === "pill";
  const { arrangement } = useSidebarArrangement("wide");
  const footerItems = shownSidebarItems(arrangement.footer);
  const iconItems = footerItems.filter(
    (item): item is PluginSidebarNavItem<"footer"> =>
      item.kind === "plugin" && isPluginSidebarFooterIcon(item.group),
  );
  const iconKeys = iconItems.map((item) => item.key);
  const footerPadding = footerPaddingForSizing(geometry.footerSizing);
  const footerActions = sidebarFooterActions({
    usageItemShown: footerItems.some((item) => item.kind === "builtin" && item.id === "usage"),
  });
  const footerMetrics = resolveSidebarFooterMetrics({
    toolbarStyle,
    sizing: geometry.footerSizing,
    bareRowPadding: footerPadding.rowPadding,
  });
  const layout = resolveSidebarFooterLayout({
    rowWidth: geometry.footerRowWidth,
    ...footerMetrics,
    actions: footerActions,
    pluginActions: iconKeys,
  });
  const { inline, overflow }: { inline: readonly string[]; overflow: readonly string[] } = layout;
  const iconItemsByKey = new Map(iconItems.map((item) => [item.key, item] as const));
  const overflowEntries: SidebarFooterOverflowEntry[] = [];
  for (const key of overflow) {
    const pluginItem = iconItemsByKey.get(key);
    if (pluginItem) {
      overflowEntries.push({ kind: "plugin", item: pluginItem });
    } else if (isSidebarFooterAction(key)) {
      overflowEntries.push({ kind: "action", action: key });
    }
  }
  const schedulesOpen = useIsSchedulesRoute();
  const pluginsOpen = useIsPluginsRoute();
  // Archived is a Command Center tab, not a route.
  const archivedOpen = useKeyboardShortcutsStore(
    (state) => state.commandCenterOpen && state.commandCenterTab === "archived",
  );
  const iconLineRef = useRef<View | null>(null);
  const isInline = (action: SidebarFooterAction) => inline.includes(action);

  // One line of icons: Add project, Usage (unless the Usage item above opens it), Hosts,
  // Schedules, Archived, Plugins, then Help and Settings at the end. Actions that don't fit move
  // behind a caret before Settings. The one whose screen is open is highlighted.
  const iconLineContent = (
    <>
      <SidebarFooterCluster isPill={isPill} testID="sidebar-footer-leading-capsule">
        {isInline("add-project") ? (
          <FooterIconButton
            onPress={handleOpenProject}
            testID="sidebar-add-project"
            label={labels.addProject}
            icon="add-project"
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
            active={schedulesOpen}
          />
        ) : null}
        {isInline("archived") ? (
          <FooterIconButton
            onPress={handleArchived}
            testID="sidebar-archived"
            label={labels.archived}
            icon="archive"
            active={archivedOpen}
          />
        ) : null}
        {isInline("plugins") ? (
          <FooterIconButton
            onPress={handlePlugins}
            testID="sidebar-plugins"
            label={labels.plugins}
            icon="plugins"
            active={pluginsOpen}
          />
        ) : null}
        {iconItems.map((item) =>
          inline.includes(item.key) ? (
            <PluginSidebarItem
              key={item.key}
              group={item.group}
              section="footer"
              presentation="icon"
              fallbackAnchorRef={iconLineRef}
              onBeforeNavigate={onBeforeNavigate}
            />
          ) : null,
        )}
      </SidebarFooterCluster>
      <View style={isPill ? styles.footerSpacerPill : styles.footerSpacer} />
      <SidebarFooterCluster isPill={isPill} testID="sidebar-footer-trailing-capsule">
        {isInline("help") ? <SidebarHelpMenu /> : null}
        {overflowEntries.length > 0 ? (
          <SidebarFooterOverflowMenu
            entries={overflowEntries}
            onBeforePluginNavigate={onBeforeNavigate}
            labels={labels}
            onAddProject={handleOpenProject}
            onArchived={handleArchived}
            onPlugins={handlePlugins}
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
            icon="settings"
            shortcutKeys={settingsKeys}
          />
        ) : null}
      </SidebarFooterCluster>
    </>
  );

  return (
    <UsageSidebarRoot>
      <View style={styles.footerContainer} testID="sidebar-footer">
        <SidebarFooterRows
          visibleItems={footerItems.filter((item) => !iconKeys.includes(item.key))}
          onBeforeNavigate={onBeforeNavigate}
        />
        <SidebarFooterLineFrame
          isPill={isPill}
          insetBottom={geometry.insets.bottom > 0}
          iconLineRef={iconLineRef}
        >
          {iconLineContent}
        </SidebarFooterLineFrame>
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
function SidebarFooterRows({
  visibleItems,
  onBeforeNavigate,
}: {
  visibleItems: readonly SidebarNavItem<"footer">[];
  onBeforeNavigate?: () => void;
}) {
  const rowsRef = useRef<View | null>(null);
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
  sidebarSurface: {
    flex: 1,
    minHeight: 0,
  },
  // The dock frame draws its line over this edge. This gives the line its own point, so content
  // keeps the same inset from the line as from the left edge.
  sidebarSurfaceUnderDivider: {
    borderRightWidth: DOCK_DIVIDER_WIDTH,
    borderRightColor: "transparent",
  },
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
    paddingLeft: LEADING_GLYPH_START,
    paddingRight: LIST_INSET + SIDEBAR_CONTENT_END_INSET,
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: "transparent",
  },
  desktopChromeRowPill: {
    height: BAR_HEIGHT.touch,
    paddingLeft: FLOATING_RAIL,
    paddingRight: FLOATING_RAIL,
    borderBottomWidth: 0,
    overflow: "visible",
  },
  desktopChromePillGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    overflow: "visible",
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
    paddingLeft: bySizing(FOOTER_PADDING_LEFT),
    paddingRight: bySizing(FOOTER_PADDING_RIGHT),
    paddingVertical: theme.spacing[1.5],
  },
  sidebarFooterPill: {
    minHeight: FLOATING_CONTROL_SIZE + theme.spacing[1.5] + theme.spacing[1],
    paddingLeft: FLOATING_RAIL,
    paddingRight: FLOATING_RAIL,
    paddingTop: theme.spacing[1.5],
  },
  sidebarFooterPillInsetBottom: {
    paddingBottom: theme.spacing[1],
  },
  sidebarFooterPillFlushBottom: {
    paddingBottom: FLOATING_GAP,
  },
  sidebarFooterPillGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
  },
  // Pushes Help and Settings to the end of the icon line.
  footerSpacer: {
    flex: 1,
  },
  footerSpacerPill: {
    flex: 1,
    minWidth: FLOATING_GAP,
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
}));
