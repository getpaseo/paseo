import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  PASEO_LOCKUP_HEIGHT,
  PASEO_LOCKUP_STROKE_WIDTH,
  PaseoLockup,
} from "@/components/icons/paseo-logo";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { SidebarDisplayPreferencesMenu } from "@/components/sidebar/display-preferences/menu";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { leadingLineGap, sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { iconSizeFor } from "@/components/ui/control-geometry";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_RAIL } from "@/components/ui/floating-control";
import { isIOS } from "@/constants/platform";
import { BAR_HEIGHT } from "@/constants/layout";
import { useIsDefaultSidebarViewShown } from "@/plugins/sidebar-view";
import { useLeadingPresentation } from "@/shell-layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { shownSidebarItems, type PluginSidebarNavItem } from "@/sidebar-nav";
import type { PhoneShortcut } from "@/sidebar-nav/phone-shortcuts";
import { usePhoneShortcuts } from "@/sidebar-nav/use-phone-shortcuts";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { UsageSidebarItem, UsageSidebarRoot, useUsageInSidebar } from "@/usage";
import { useVerticalBarUse } from "@/window-layout";
import {
  PhoneCloseButton,
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  PhoneHostsButton,
  type PhoneMoreActions,
} from "./internal/floating-controls";
import {
  defaultCompactDrawerWarmupScheduler,
  scheduleCompactDrawerWarmup,
} from "./internal/idle-warmup";
import { PhoneHostResources } from "./internal/host-resources";
import { PhoneListLeading } from "./internal/list-leading";
import { ShortcutRows } from "./internal/shortcut-rows";
import { PhonePluginsGroup } from "./internal/plugins-group";
import { PhoneSidebarVerticalBar } from "./internal/vertical-bar";

export type { PhoneMoreActions };
export { PhoneHostResources };

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };

/**
 * Defers mounting in-drawer phone chrome (`PhoneListTopView` and regular-phone `PhoneFloatingControls`)
 * past a synchronous wide -> compact fold commit when the drawer is closed, then warms it up on idle
 * so slow interactive edge swipes reveal the complete drawer with zero post-settle row shift.
 * Resets whenever `enabled` returns to `false` (unfold) so the next fold stays fast.
 */
function useCompactDrawerChromeMounted(
  enabled: boolean,
  active: boolean,
  sidebarPresented: boolean,
): boolean {
  const [idleReady, setIdleReady] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setIdleReady(false);
      return;
    }
    if (active || sidebarPresented) {
      setIdleReady(true);
      return;
    }
    if (idleReady) return;
    return scheduleCompactDrawerWarmup({
      ...defaultCompactDrawerWarmupScheduler,
      onReady: () => setIdleReady(true),
    });
  }, [active, enabled, idleReady, sidebarPresented]);

  return enabled && (active || sidebarPresented || idleReady);
}

/**
 * The phone sidebar's chrome around its list: what leads the list (the Paseo mark, the plugin
 * items, and an optional pointer close button), and either the horizontal floating controls on
 * regular phones or `VerticalBarSlot` on folded iPhone Duo. When `enabled` is false, the wrapper
 * providers stay mounted so the sidebar list keeps its tree identity across compact <-> wide
 * transitions; on fold with a closed drawer, hidden phone chrome defers off the fold commit and
 * inactive `VerticalBarSlot` stays unmounted until the sidebar is presented.
 */
export const PhoneSidebarChrome = memo(function PhoneSidebarChrome({
  enabled = true,
  navigationButton,
  showCloseButton = false,
  actions,
  children,
}: {
  enabled?: boolean;
  /** Keep Search and the collapse control pinned when the sidebar shares the window. */
  navigationButton?: ReactNode;
  showCloseButton?: boolean;
  actions: PhoneMoreActions;
  /** Renders the list, led by `top`, or what a plugin puts in the list's place, under `top`. */
  children: (top: ReactNode) => ReactNode;
}) {
  const active = useRetainedPanelActive();
  const leadingPresentation = useLeadingPresentation();
  const overlayAllowed = leadingPresentation === "overlay";
  const sidebarPresented = usePanelStore(
    (state) => selectPresentedMobilePanel(state) === "agent-list",
  );
  const { safeArea } = useViewportSnapshot();
  const barUse = useVerticalBarUse("leading");
  const controlsInVerticalBar = barUse === "everything";
  const drawerChromeMounted = useCompactDrawerChromeMounted(
    enabled,
    active,
    overlayAllowed && sidebarPresented,
  );
  const verticalBarActive = enabled && controlsInVerticalBar && overlayAllowed && sidebarPresented;
  const { arrangement, shortcuts, showHostStatus } = usePhoneShortcuts();
  const isDefaultSidebarView = useIsDefaultSidebarViewShown();
  const plugins = useMemo(() => shownSidebarItems(arrangement.plugins), [arrangement.plugins]);
  const bottomInsets = useMemo<SidebarListBottomInsets>(() => {
    if (!enabled) return NO_BOTTOM_INSETS;
    if (controlsInVerticalBar) {
      return { list: safeArea.bottom, toasts: safeArea.bottom };
    }
    return phoneFloatingControlsInsets(safeArea.bottom);
  }, [controlsInVerticalBar, enabled, safeArea.bottom]);
  const listTop = useMemo(
    () =>
      drawerChromeMounted ? (
        <PhoneListTopView
          plugins={plugins}
          pinnedToolbar={Boolean(navigationButton)}
          mainShortcuts={isIOS ? shortcuts.main : undefined}
          showHostStatus={showHostStatus}
          showCloseButton={showCloseButton}
          controlsInVerticalBar={controlsInVerticalBar}
          actions={actions}
        />
      ) : undefined,
    [
      actions,
      controlsInVerticalBar,
      drawerChromeMounted,
      navigationButton,
      plugins,
      shortcuts.main,
      showCloseButton,
      showHostStatus,
    ],
  );
  let controls: ReactNode = null;
  if (verticalBarActive) {
    controls = (
      <PhoneSidebarVerticalBar
        active
        showDisplayMenu={isDefaultSidebarView}
        showCloseButton={showCloseButton}
        more={arrangement.more}
        shortcuts={isIOS ? shortcuts.more : undefined}
        actions={actions}
        bottomSafeArea={safeArea.bottom}
      />
    );
  } else if (drawerChromeMounted && !controlsInVerticalBar) {
    controls = (
      <PhoneFloatingControls
        more={arrangement.more}
        shortcuts={isIOS ? shortcuts.more : undefined}
        actions={actions}
        bottomSafeArea={safeArea.bottom}
        scrimOverhang={isDefaultSidebarView ? undefined : 0}
      />
    );
  }
  return (
    <UsageSidebarRoot>
      {enabled && navigationButton ? (
        <SidebarToolbar navigationButton={navigationButton} actions={actions} />
      ) : null}
      <SidebarListBottomInsetsProvider insets={navigationButton ? NO_BOTTOM_INSETS : bottomInsets}>
        {children(listTop)}
      </SidebarListBottomInsetsProvider>
      {/* In a shared window the narrow column ends above the controls. The launcher
          still owns the full panel overlay for its recent-project gesture. */}
      {enabled && navigationButton ? (
        <View aria-hidden pointerEvents="none" style={styles.toolbarSpace(bottomInsets.toasts)} />
      ) : null}
      {controls}
    </UsageSidebarRoot>
  );
});

/**
 * The top line's fixed frame: matches `FLOATING_CONTROL_SIZE` so the inline top-right capsule sits
 * flush in the line and stays vertically centred with the Paseo lockup.
 */
const TOP_LINE_HEIGHT = FLOATING_CONTROL_SIZE;
/** Matches the website's `SiteHeader` and `DocsSidebar` lockup height (`h-[22px]`). */
const LOCKUP_HEIGHT = 22;
/**
 * Visible left ink inset of the canonical 580×144 Paseo lockup (`minX 13.29` minus half-stroke
 * `12.49 / 2`), scaled to `LOCKUP_HEIGHT`, so the butterfly's visible ink aligns to the 16pt
 * project-tile rail below.
 */
const LOCKUP_INK_LEFT_OFFSET =
  ((13.29 - PASEO_LOCKUP_STROKE_WIDTH / 2) * LOCKUP_HEIGHT) / PASEO_LOCKUP_HEIGHT;

function SidebarToolbar({
  navigationButton,
  actions,
  showCloseButton = false,
  controlsInVerticalBar = false,
}: {
  navigationButton?: ReactNode;
  actions: PhoneMoreActions;
  showCloseButton?: boolean;
  controlsInVerticalBar?: boolean;
}) {
  const showDisplayMenu = useIsDefaultSidebarViewShown();
  const showHosts = !isIOS;
  return (
    <View style={controlsInVerticalBar ? styles.leadingLineVerticalBar : styles.leadingLine}>
      <View style={controlsInVerticalBar ? styles.closeLineVerticalBar : styles.closeLine}>
        {navigationButton}
        {isIOS && !controlsInVerticalBar ? (
          <PhoneListLeading />
        ) : (
          <View style={styles.logoSlot} aria-hidden testID="sidebar-phone-logo">
            <PaseoLockup height={LOCKUP_HEIGHT} />
          </View>
        )}
        {!controlsInVerticalBar && (showHosts || showDisplayMenu || showCloseButton) ? (
          <FloatingCapsule
            floating={false}
            style={styles.topCapsule}
            testID="sidebar-phone-top-capsule"
          >
            {showDisplayMenu ? <SidebarDisplayPreferencesMenu variant="capsule" /> : null}
            {showHosts ? (
              <PhoneHostsButton
                onAddHost={actions.onAddHost}
                onManageHosts={actions.onManageHosts}
                onOpenHostSettings={actions.onOpenHostSettings}
              />
            ) : null}
            {showCloseButton ? <PhoneCloseButton onPress={actions.closeSidebar} /> : null}
          </FloatingCapsule>
        ) : null}
      </View>
    </View>
  );
}

/**
 * iOS shows Search, an optional host card and the shortcuts from Settings › Sidebar.
 * The top line (Paseo lockup on the 16pt left rail and, when not hosted in `VerticalBarSlot`, the
 * inline display/hosts capsule on the right rail), then the Usage summary strip when enabled in
 * the sidebar, then the Plugins group, then the rule above the list.
 */
export const PhoneListTopView = memo(function PhoneListTopView({
  plugins,
  mainShortcuts,
  showHostStatus = true,
  pinnedToolbar = false,
  showCloseButton = false,
  controlsInVerticalBar = false,
  actions,
}: {
  plugins: readonly PluginSidebarNavItem[];
  mainShortcuts?: readonly PhoneShortcut[];
  showHostStatus?: boolean;
  pinnedToolbar?: boolean;
  showCloseButton?: boolean;
  controlsInVerticalBar?: boolean;
  actions: PhoneMoreActions;
}) {
  const { inSidebar: showUsage } = useUsageInSidebar();
  const hasPlugins = !mainShortcuts && plugins.length > 0;
  return (
    <View>
      {pinnedToolbar ? null : (
        <SidebarToolbar
          actions={actions}
          showCloseButton={showCloseButton}
          controlsInVerticalBar={controlsInVerticalBar}
        />
      )}
      {isIOS && showHostStatus ? (
        <PhoneHostResources onOpenHostSettings={actions.onOpenHostSettings} />
      ) : null}
      {mainShortcuts ? <ShortcutRows rows={mainShortcuts} actions={actions} /> : null}
      {!mainShortcuts && showUsage ? (
        <View style={styles.usageStrip}>
          <UsageSidebarItem />
        </View>
      ) : null}
      {hasPlugins ? (
        <PhonePluginsGroup items={plugins} ruled={false} onBeforeNavigate={actions.closeSidebar} />
      ) : null}
      {hasPlugins ? <SidebarSectionRule testID="sidebar-nav-separator" /> : null}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  toolbarSpace: (barTop: number) => ({ height: barTop + theme.spacing[2] }),
  leadingLine: {
    paddingTop: theme.spacing[2],
    marginBottom: leadingLineGap(TOP_LINE_HEIGHT, iconSizeFor("md")),
  },
  // On folded Duo `leading.insets.top` already aligns the top row to `topBar.y` (26pt); using
  // `BAR_HEIGHT.touch` (44pt) with no extra top padding centres the Paseo lockup on y = 48.
  leadingLineVerticalBar: {
    paddingTop: 0,
    marginBottom: leadingLineGap(BAR_HEIGHT.touch, iconSizeFor("md")),
  },
  closeLine: {
    height: TOP_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[4],
    paddingRight: FLOATING_RAIL,
  },
  closeLineVerticalBar: {
    height: BAR_HEIGHT.touch,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[4],
    paddingRight: FLOATING_RAIL,
  },
  logoSlot: {
    // Optical: pulls the 22pt lockup left so the butterfly's visible ink sits on the 16pt rail.
    marginLeft: -LOCKUP_INK_LEFT_OFFSET,
    flexShrink: 1,
    minWidth: 0,
    overflow: "hidden",
  },
  topCapsule: {
    flexShrink: 0,
  },
  usageStrip: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: theme.spacing[1],
    paddingBottom: sidebarMetrics(theme.fontSize.base).itemGap,
  },
}));
