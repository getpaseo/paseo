import { memo, useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { PaseoLogo } from "@/components/icons/paseo-logo";
import {
  SidebarListBottomInsetsProvider,
  type SidebarListBottomInsets,
} from "@/components/sidebar/sidebar-list-scroll";
import {
  leadingLineGap,
  SIDEBAR_CONTENT_END_INSET,
  trailingRailMargin,
} from "@/components/sidebar/sidebar-metrics";
import {
  ICON_BUTTON_SIZES,
  iconSizeFor,
  mapLayout,
  TOUCH_TARGET,
} from "@/components/ui/control-geometry";
import { SidebarSectionRule } from "@/components/sidebar/sidebar-section-header";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { shownSidebarItems, useSidebarArrangement, type PluginSidebarNavItem } from "@/sidebar-nav";
import { UsageSidebarRoot } from "@/usage";
import {
  PhoneFloatingControls,
  phoneFloatingControlsInsets,
  type PhoneMoreActions,
} from "./internal/floating-controls";
import { PhonePluginsGroup } from "./internal/plugins-group";

export type { PhoneMoreActions };

const NO_BOTTOM_INSETS: SidebarListBottomInsets = { list: 0, toasts: 0 };

/**
 * The phone sidebar's chrome around its list: what leads the list (the Paseo mark, the plugin
 * items, and the close button), and the controls floating over the list's bottom (Search, Settings,
 * More, and New workspace). `children` renders the list with what leads it; the list leaves room
 * at its end for the controls. When `enabled` is false, the wrapper providers stay mounted so the
 * sidebar list keeps its tree identity across compact <-> wide transitions.
 */
export const PhoneSidebarChrome = memo(function PhoneSidebarChrome({
  enabled = true,
  closeButton,
  actions,
  children,
}: {
  enabled?: boolean;
  closeButton: ReactNode;
  actions: PhoneMoreActions;
  /** Renders the list, led by `top`, or what a plugin puts in the list's place, under `top`. */
  children: (top: ReactNode) => ReactNode;
}) {
  const { safeArea } = useViewportSnapshot();
  const { arrangement } = useSidebarArrangement("compact");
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
          closeButton={closeButton}
          rightInset={safeArea.right}
          onBeforeNavigate={actions.closeSidebar}
        />
      ) : undefined,
    [actions.closeSidebar, closeButton, enabled, plugins, safeArea.right],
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
        />
      ) : null}
    </UsageSidebarRoot>
  );
});

/** The close button's frame: one touch target, on the list's first line. */
const CLOSE_BUTTON_SIZE = TOUCH_TARGET;
const LOGO_SIZE = 24;
/**
 * Visible left ink inset of the canonical 700×700 Paseo mark (minX 114.98 minus half-stroke 25),
 * scaled to `LOGO_SIZE`, so the mark's visible ink aligns to the 16pt project-tile rail below.
 */
const LOGO_INK_LEFT_OFFSET = ((114.98 - 25) * LOGO_SIZE) / 700;

/**
 * The top line (Paseo logo on the 16pt left rail, close button on the right rail), then the
 * Plugins group, then the rule above the list. The first section bar follows the line as it
 * follows a section.
 */
const PhoneListTopView = memo(function PhoneListTopView({
  plugins,
  closeButton,
  rightInset,
  onBeforeNavigate,
}: {
  plugins: readonly PluginSidebarNavItem[];
  closeButton: ReactNode;
  rightInset: number;
  onBeforeNavigate: () => void;
}) {
  const hasPlugins = plugins.length > 0;
  return (
    <View>
      <View style={styles.leadingLine}>
        <View style={styles.closeLine}>
          <View style={styles.logoSlot} aria-hidden testID="sidebar-phone-logo">
            <PaseoLogo size={LOGO_SIZE} />
          </View>
        </View>
      </View>
      {hasPlugins ? (
        <PhonePluginsGroup items={plugins} ruled={false} onBeforeNavigate={onBeforeNavigate} />
      ) : null}
      {hasPlugins ? <SidebarSectionRule testID="sidebar-nav-separator" /> : null}
      {/* Drawn after the line it sits over, so it takes the presses there. */}
      <View style={styles.closeSlot(rightInset)}>{closeButton}</View>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  leadingLine: {
    marginBottom: leadingLineGap(CLOSE_BUTTON_SIZE, iconSizeFor("md")),
  },
  closeLine: {
    height: CLOSE_BUTTON_SIZE,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: theme.spacing[4],
  },
  logoSlot: {
    // Optical: pulls the 24pt SVG box left so the butterfly's visible ink sits on the 16pt rail.
    marginLeft: -LOGO_INK_LEFT_OFFSET,
  },
  closeSlot: (rightInset: number) => ({
    position: "absolute",
    top: 0,
    right: mapLayout(
      trailingRailMargin(ICON_BUTTON_SIZES.large),
      (margin) => theme.spacing[2] + SIDEBAR_CONTENT_END_INSET + margin + rightInset,
    ),
    zIndex: 1,
  }),
}));
