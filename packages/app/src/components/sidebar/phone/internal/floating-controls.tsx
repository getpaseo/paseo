import Settings from "lucide-react-native/icons/settings";
import { memo, useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type ViewStyle } from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useOpenNewWorkspace } from "@/components/sidebar/sidebar-nav-rows";
import type { SidebarListBottomInsets } from "@/components/sidebar/sidebar-list-scroll";
import {
  FloatingBar,
  FloatingBarRow,
  floatingBarClearance,
  floatingBarTop,
} from "@/components/ui/floating-bar";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import {
  iconButtonChromeHitSlop,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeStyle,
} from "@/components/ui/icon-button-chrome";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ToolbarButton } from "@/components/ui/pane-content-toolbar";
import {
  builtinSidebarNavIcon,
  builtinSidebarNavLabelKey,
  type PluginSidebarNavItem,
  type SidebarPlace,
} from "@/sidebar-nav";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { FloatingPlusLauncher } from "./floating-plus-launcher";
import { PhoneMoreSheet, type PhoneMoreActions } from "./more-sheet";

export type { PhoneMoreActions };

/** The list scrolls its last row clear of the scrim, and toasts end above the controls. */
export function phoneFloatingControlsInsets(bottomSafeArea: number): SidebarListBottomInsets {
  return {
    list: floatingBarClearance(bottomSafeArea, FLOATING_CONTROL_SIZE),
    toasts: floatingBarTop(bottomSafeArea, FLOATING_CONTROL_SIZE),
  };
}

const ThemedSearch = withUnistyles(builtinSidebarNavIcon("search"));
const ThemedSettings = withUnistyles(Settings);

/**
 * Search, Settings and More as plain icons on the left, New workspace as a plus button on the right, floating
 * over the list. Rows scroll behind all of it.
 */
export const PhoneFloatingControls = memo(function PhoneFloatingControls({
  more,
  actions,
  bottomSafeArea,
  scrimOverhang,
}: {
  /** The More sheet's place. */
  more: SidebarPlace<PluginSidebarNavItem<"footer">>;
  actions: PhoneMoreActions;
  bottomSafeArea: number;
  /** How far the bottom scrim overhangs above the controls; defaults to `FloatingBar`'s overhang. */
  scrimOverhang?: number;
}) {
  const { t } = useTranslation();
  const openNewWorkspace = useOpenNewWorkspace(actions.closeSidebar);
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const openSearch = useCallback(() => setCommandCenterOpen(true), [setCommandCenterOpen]);
  const capsuleButtonStyle = useIconButtonChromeStyle({ size: "floating", compact: true });
  const capsuleHitSlop = iconButtonChromeHitSlop("floating");
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  const renderFloatingBar = useCallback(
    (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => (
      <FloatingBar
        bottomInset={bottomSafeArea}
        contentHeight={FLOATING_CONTROL_SIZE}
        scrimOverhang={scrimOverhang}
        backdrop="surfaceSidebar"
        testID="sidebar-floating-bar"
      >
        <FloatingBarRow>
          <Animated.View style={peerDimStyle}>
            <FloatingCapsule
              floating={false}
              style={styles.bareCapsule}
              testID="sidebar-floating-capsule"
            >
              <ToolbarButton
                size="floating"
                compact
                label={t(builtinSidebarNavLabelKey("search"))}
                onPress={openSearch}
                testID="sidebar-search"
              >
                <ThemedSearch size={glyphSize} uniProps={foregroundIconColorMapping} />
              </ToolbarButton>
              <ToolbarButton
                size="floating"
                compact
                label={t("sidebar.actions.settings")}
                onPress={actions.onSettings}
                testID="sidebar-settings"
              >
                <ThemedSettings size={glyphSize} uniProps={foregroundIconColorMapping} />
              </ToolbarButton>
              <PhoneMoreSheet
                place={more}
                actions={actions}
                triggerStyle={capsuleButtonStyle}
                triggerHitSlop={capsuleHitSlop}
                glyphSize={glyphSize}
              />
            </FloatingCapsule>
          </Animated.View>
          <View style={styles.spacer} />
          {plusButton}
        </FloatingBarRow>
      </FloatingBar>
    ),
    [
      actions,
      bottomSafeArea,
      capsuleButtonStyle,
      capsuleHitSlop,
      glyphSize,
      more,
      openSearch,
      scrimOverhang,
      t,
    ],
  );

  return (
    <View style={styles.overlay} pointerEvents="box-none" testID="sidebar-floating-controls">
      <FloatingPlusLauncher
        bottomSafeArea={bottomSafeArea}
        accessibilityLabel={t(builtinSidebarNavLabelKey("new-workspace"))}
        onTapNewWorkspace={openNewWorkspace}
        onBeforeNavigate={actions.closeSidebar}
      >
        {renderFloatingBar}
      </FloatingPlusLauncher>
    </View>
  );
});

const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  spacer: { flex: 1 },
  // Plain icons like the rest of the list, not a card: the scrim behind the bar keeps them readable over rows.
  bareCapsule: {
    backgroundColor: "transparent",
    borderColor: "transparent",
  },
});
