import Server from "lucide-react-native/icons/server";
import Settings from "lucide-react-native/icons/settings";
import X from "lucide-react-native/icons/x";
import { memo, useCallback, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View, type ViewStyle } from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SidebarHostPicker } from "@/components/sidebar/sidebar-host-picker";
import { useOpenNewWorkspace } from "@/components/sidebar/sidebar-nav-rows";
import type { SidebarListBottomInsets } from "@/components/sidebar/sidebar-list-scroll";
import { useSidebarSurface } from "@/components/sidebar-surface";
import {
  FloatingBar,
  FloatingBarRow,
  floatingBarClearance,
  floatingBarTop,
} from "@/components/ui/floating-bar";
import { FloatingCapsule } from "@/components/ui/floating-action-button";
import { FLOATING_CONTROL_SIZE } from "@/components/ui/floating-control";
import {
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
import type { FloatingPillDirection } from "./floating-pill-geometry";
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
const ThemedServer = withUnistyles(Server);
const ThemedSettings = withUnistyles(Settings);
const ThemedX = withUnistyles(X);

export function PhoneHostsButton({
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

export function PhoneCloseButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  return (
    <ToolbarButton
      size="floating"
      compact
      label={t("sidebar.actions.closeSidebar")}
      onPress={onPress}
      testID="sidebar-close"
      nativeID="sidebar-close"
    >
      <ThemedX size={glyphSize} uniProps={foregroundIconColorMapping} />
    </ToolbarButton>
  );
}

export function PhoneSearchButton() {
  const { t } = useTranslation();
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const openSearch = useCallback(() => setCommandCenterOpen(true), [setCommandCenterOpen]);
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  return (
    <ToolbarButton
      size="floating"
      compact
      label={t(builtinSidebarNavLabelKey("search"))}
      onPress={openSearch}
      testID="sidebar-search"
    >
      <ThemedSearch size={glyphSize} uniProps={foregroundIconColorMapping} />
    </ToolbarButton>
  );
}

export function PhoneSettingsButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  return (
    <ToolbarButton
      size="floating"
      compact
      label={t("sidebar.actions.settings")}
      onPress={onPress}
      testID="sidebar-settings"
    >
      <ThemedSettings size={glyphSize} uniProps={foregroundIconColorMapping} />
    </ToolbarButton>
  );
}

export function PhoneMoreButton({
  place,
  actions,
}: {
  place: SidebarPlace<PluginSidebarNavItem<"footer">>;
  actions: PhoneMoreActions;
}) {
  const capsuleButtonStyle = useIconButtonChromeStyle({ size: "floating", compact: true });
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);
  return (
    <PhoneMoreSheet
      place={place}
      actions={actions}
      triggerStyle={capsuleButtonStyle}
      glyphSize={glyphSize}
    />
  );
}

/** Shared launcher wiring used by both the horizontal phone bar and folded Duo vertical bar. */
export function PhoneNewWorkspaceLauncher({
  bottomSafeArea,
  verticalBarDirection = null,
  closeSidebar,
  children,
}: {
  bottomSafeArea: number;
  verticalBarDirection?: FloatingPillDirection | null;
  closeSidebar: () => void;
  children: (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => ReactNode;
}) {
  const { t } = useTranslation();
  const openNewWorkspace = useOpenNewWorkspace(closeSidebar);
  return (
    <FloatingPlusLauncher
      bottomSafeArea={bottomSafeArea}
      verticalBarDirection={verticalBarDirection}
      accessibilityLabel={t(builtinSidebarNavLabelKey("new-workspace"))}
      onTapNewWorkspace={openNewWorkspace}
      onBeforeNavigate={closeSidebar}
    >
      {children}
    </FloatingPlusLauncher>
  );
}

/**
 * Search, Settings and More in a capsule on the left, New workspace as a plus button on the right, floating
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
  const sidebarSurface = useSidebarSurface();
  const renderFloatingBar = useCallback(
    (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => (
      <FloatingBar
        bottomInset={bottomSafeArea}
        contentHeight={FLOATING_CONTROL_SIZE}
        scrimOverhang={scrimOverhang}
        backdrop={sidebarSurface}
        testID="sidebar-floating-bar"
      >
        <FloatingBarRow>
          <Animated.View style={peerDimStyle}>
            <FloatingCapsule>
              <PhoneSearchButton />
              <PhoneSettingsButton onPress={actions.onSettings} />
              <PhoneMoreButton place={more} actions={actions} />
            </FloatingCapsule>
          </Animated.View>
          <View style={styles.spacer} pointerEvents="none" />
          {plusButton}
        </FloatingBarRow>
      </FloatingBar>
    ),
    [actions, bottomSafeArea, more, scrimOverhang, sidebarSurface],
  );

  return (
    <View style={styles.overlay} pointerEvents="box-none" testID="sidebar-floating-controls">
      <PhoneNewWorkspaceLauncher
        bottomSafeArea={bottomSafeArea}
        closeSidebar={actions.closeSidebar}
      >
        {renderFloatingBar}
      </PhoneNewWorkspaceLauncher>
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
});
