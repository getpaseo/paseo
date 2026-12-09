import Plus from "lucide-react-native/icons/plus";
import Search from "lucide-react-native/icons/search";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useOpenNewWorkspace } from "@/components/sidebar/sidebar-nav-rows";
import type { SidebarListBottomInsets } from "@/components/sidebar/sidebar-list-scroll";
import { EdgeFade } from "@/components/ui/edge-fade";
import { PressHighlight } from "@/components/ui/press-highlight";
import { FloatingActionButton } from "@/components/ui/floating-action-button";
import {
  FLOATING_ACTION_BUTTON_INSET,
  FLOATING_ACTION_BUTTON_SIZE,
} from "@/components/ui/floating-action-layout";
import { builtinSidebarNavLabelKey } from "@/sidebar-nav/model";
import type { PhonePlacement } from "@/sidebar-nav/phone-placement";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { PhoneMoreSheet, type PhoneMoreActions } from "./more-sheet";

export type { PhoneMoreActions };

/** How far the scrim reaches above the controls' top, so rows dissolve before they reach them. */
const SCRIM_OVERHANG = 56;
/** Share of the scrim, from the screen's bottom edge, at its peak. */
const SCRIM_SOLID_FRACTION = 0.3;
/** The scrim's peak: rows stay readable through it, dimmed. */
const SCRIM_OPACITY = 0.7;
/** A button inside the capsule. */
const CAPSULE_BUTTON_SIZE = 44;
const CAPSULE_PADDING = (FLOATING_ACTION_BUTTON_SIZE - CAPSULE_BUTTON_SIZE) / 2;

/** Where the controls' top sits, measured up from the screen's bottom edge. */
function controlsTop(bottomSafeArea: number): number {
  return bottomSafeArea + FLOATING_ACTION_BUTTON_INSET + FLOATING_ACTION_BUTTON_SIZE;
}

/** The list scrolls its last row clear of the scrim, and toasts end above the controls. */
export function phoneFloatingControlsInsets(bottomSafeArea: number): SidebarListBottomInsets {
  const top = controlsTop(bottomSafeArea);
  return { list: top + SCRIM_OVERHANG, toasts: top };
}

function capsuleTriggerStyle({ pressed }: { pressed: boolean }) {
  return [styles.capsuleButton, pressed && styles.capsuleButtonPressed];
}

const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const ThemedSearch = withUnistyles(Search);

/**
 * Search and More in a capsule on the left, New workspace as a plus button on the right, over a
 * light scrim that starts at the screen's bottom edge. Rows scroll behind all of it.
 */
export function PhoneFloatingControls({
  placement,
  actions,
  bottomSafeArea,
}: {
  placement: PhonePlacement;
  actions: PhoneMoreActions;
  bottomSafeArea: number;
}) {
  const { t } = useTranslation();
  const openNewWorkspace = useOpenNewWorkspace(actions.closeSidebar);
  const setCommandCenterOpen = useKeyboardShortcutsStore((state) => state.setCommandCenterOpen);
  const openSearch = useCallback(() => setCommandCenterOpen(true), [setCommandCenterOpen]);
  const layerStyle = useMemo(
    () => [styles.layer, { height: controlsTop(bottomSafeArea) + SCRIM_OVERHANG }],
    [bottomSafeArea],
  );
  const capsuleStyle = useMemo(
    () => [styles.capsule, { bottom: FLOATING_ACTION_BUTTON_INSET + bottomSafeArea }],
    [bottomSafeArea],
  );
  return (
    <View style={layerStyle} pointerEvents="box-none" testID="sidebar-floating-controls">
      <View style={styles.scrim} pointerEvents="none">
        <EdgeFade
          edge="bottom"
          solidFraction={SCRIM_SOLID_FRACTION}
          backdrop="surfaceSidebar"
          style={styles.fill}
          testID="sidebar-floating-scrim"
        />
      </View>
      <View style={capsuleStyle}>
        <PressHighlight
          style={styles.capsuleButton}
          highlightStyle={styles.capsuleButtonPressed}
          onPress={openSearch}
          accessibilityRole="button"
          accessibilityLabel={t(builtinSidebarNavLabelKey("search"))}
          testID="sidebar-search"
        >
          <ThemedSearch size={ICON_SIZE.lg} uniProps={mutedIconMapping} />
        </PressHighlight>
        <PhoneMoreSheet
          placement={placement}
          actions={actions}
          triggerStyle={capsuleTriggerStyle}
        />
      </View>
      <FloatingActionButton
        icon={Plus}
        tone="primary"
        accessibilityLabel={t(builtinSidebarNavLabelKey("new-workspace"))}
        onPress={openNewWorkspace}
        bottomInset={bottomSafeArea}
        testID="sidebar-global-new-workspace"
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  layer: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
  },
  scrim: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    opacity: SCRIM_OPACITY,
  },
  fill: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  capsule: {
    position: "absolute",
    left: FLOATING_ACTION_BUTTON_INSET,
    height: FLOATING_ACTION_BUTTON_SIZE,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: CAPSULE_PADDING,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    ...theme.shadow.md,
  },
  capsuleButton: {
    width: CAPSULE_BUTTON_SIZE,
    height: CAPSULE_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
  },
  capsuleButtonPressed: {
    backgroundColor: theme.colors.surface2,
  },
}));
