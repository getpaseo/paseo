import Server from "lucide-react-native/icons/server";
import X from "lucide-react-native/icons/x";
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  PASEO_LOCKUP_HEIGHT,
  PASEO_LOCKUP_STROKE_WIDTH,
  PaseoLockup,
} from "@/components/icons/paseo-logo";
import { SidebarDisplayPreferencesMenu } from "@/components/sidebar/display-preferences/menu";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import { leadingLineGap, sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { iconSizeFor } from "@/components/ui/control-geometry";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_RAIL } from "@/components/ui/floating-control";
import { useIconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import { useIsDefaultSidebarViewShown } from "@/plugins/sidebar-view";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { shownSidebarItems, useSidebarArrangement, type PluginSidebarNavItem } from "@/sidebar-nav";
import { UsageSidebarItem, UsageSidebarRoot, useUsageInSidebar } from "@/usage";
import {
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  type PhoneMoreActions,
} from "./internal/floating-controls";
import { PhonePluginsGroup } from "./internal/plugins-group";

export type { PhoneMoreActions };

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };
const ThemedServer = withUnistyles(Server);
const ThemedX = withUnistyles(X);

/**
 * The phone sidebar's chrome around its list: what leads the list (the Paseo mark, the plugin
 * items, and an optional pointer close button), and the controls floating over the list's bottom
 * (Search, Settings, More, and New workspace). `children` renders the list with what leads it;
 * the list leaves room at its end for the controls. When `enabled` is false, the wrapper providers
 * stay mounted so the sidebar list keeps its tree identity across compact <-> wide transitions.
 */
export const PhoneSidebarChrome = memo(function PhoneSidebarChrome({
  enabled = true,
  showCloseButton = false,
  actions,
  children,
}: {
  enabled?: boolean;
  showCloseButton?: boolean;
  actions: PhoneMoreActions;
  /** Renders the list, led by `top`, or what a plugin puts in the list's place, under `top`. */
  children: (top: ReactNode) => ReactNode;
}) {
  const { safeArea } = useViewportSnapshot();
  const { arrangement } = useSidebarArrangement("compact");
  const isDefaultSidebarView = useIsDefaultSidebarViewShown();
  const plugins = useMemo(() => shownSidebarItems(arrangement.plugins), [arrangement.plugins]);
  const bottomInsets = useMemo<SidebarListBottomInsets>(
    () => (enabled ? phoneFloatingControlsInsets(safeArea.bottom) : NO_BOTTOM_INSETS),
    [enabled, safeArea.bottom],
  );
  const listTop = useMemo(
    () =>
      enabled ? (
        <PhoneListTopView
          plugins={plugins}
          showCloseButton={showCloseButton}
          rightInset={safeArea.right}
          actions={actions}
        />
      ) : undefined,
    [actions, enabled, plugins, safeArea.right, showCloseButton],
  );
  return (
    <UsageSidebarRoot>
      <SidebarListBottomInsetsProvider insets={bottomInsets}>
        {children(listTop)}
      </SidebarListBottomInsetsProvider>
      {enabled ? (
        <PhoneFloatingControls
          more={arrangement.more}
          actions={actions}
          bottomSafeArea={safeArea.bottom}
          scrimOverhang={isDefaultSidebarView ? undefined : 0}
        />
      ) : null}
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

function PhoneHostsButton({
  onAddHost,
  onManageHosts,
  onOpenHostSettings,
}: Pick<PhoneMoreActions, "onAddHost" | "onManageHosts" | "onOpenHostSettings">) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<View | null>(null);
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const hostsLabel = t("sidebar.actions.hosts");
  const openHosts = useCallback(() => setOpen(true), []);

  return (
    <SidebarHostPicker
      label={hostsLabel}
      open={open}
      onOpenChange={setOpen}
      anchorRef={triggerRef}
      onAddHost={onAddHost}
      onManageHosts={onManageHosts}
      onOpenHostSettings={onOpenHostSettings}
    >
      <View ref={triggerRef} collapsable={false}>
        <ToolbarButton
          size="floating"
          compact
          label={hostsLabel}
          onPress={openHosts}
          testID="sidebar-hosts-trigger"
        >
          <ThemedServer size={glyphSize} uniProps={foregroundIconColorMapping} />
        </ToolbarButton>
      </View>
    </SidebarHostPicker>
  );
}

/**
 * The top line (Paseo lockup on the 16pt left rail and the non-floating display/hosts capsule —
 * plus pointer close button inside the capsule when `showCloseButton` is set — on the right rail),
 * then the Usage summary strip when enabled in the sidebar, then the Plugins group, then the rule
 * above the list. The first section bar follows the line as it follows a section.
 */
export const PhoneListTopView = memo(function PhoneListTopView({
  plugins,
  showCloseButton = false,
  rightInset,
  actions,
}: {
  plugins: readonly PluginSidebarNavItem[];
  showCloseButton?: boolean;
  rightInset: number;
  actions: PhoneMoreActions;
}) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const showDisplayMenu = useIsDefaultSidebarViewShown();
  const { inSidebar: showUsage } = useUsageInSidebar();
  const hasPlugins = plugins.length > 0;
  return (
    <View>
      <View style={styles.leadingLine}>
        <View style={styles.closeLine(rightInset)}>
          <View style={styles.logoSlot} aria-hidden testID="sidebar-phone-logo">
            <PaseoLockup height={LOCKUP_HEIGHT} />
          </View>
          <FloatingCapsule
            floating={false}
            style={styles.topCapsule}
            testID="sidebar-phone-top-capsule"
          >
            {showDisplayMenu ? <SidebarDisplayPreferencesMenu variant="capsule" /> : null}
            <PhoneHostsButton
              onAddHost={actions.onAddHost}
              onManageHosts={actions.onManageHosts}
              onOpenHostSettings={actions.onOpenHostSettings}
            />
            {showCloseButton ? (
              <ToolbarButton
                size="floating"
                compact
                label={t("sidebar.actions.closeSidebar")}
                onPress={actions.closeSidebar}
                testID="sidebar-close"
                nativeID="sidebar-close"
              >
                <ThemedX size={glyphSize} uniProps={foregroundIconColorMapping} />
              </ToolbarButton>
            ) : null}
          </FloatingCapsule>
        </View>
      </View>
      {showUsage ? (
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
  leadingLine: {
    paddingTop: theme.spacing[2],
    marginBottom: leadingLineGap(TOP_LINE_HEIGHT, iconSizeFor("md")),
  },
  closeLine: (rightInset: number) => ({
    height: TOP_LINE_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    paddingLeft: theme.spacing[4],
    paddingRight: FLOATING_RAIL + rightInset,
  }),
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
