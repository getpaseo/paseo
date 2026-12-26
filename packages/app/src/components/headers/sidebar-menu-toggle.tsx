import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import PanelLeft from "lucide-react-native/icons/panel-left";
import { WINDOW_NO_DRAG_DATASET } from "@/components/desktop/titlebar-drag-region";
import { HeaderToggleButton, headerIconSlotStyle } from "./header-toggle-button";
import { selectIsAgentListOpen, usePanelStore } from "@/stores/panel-store";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { useHasWindowChromeObstruction, useOwnsWindowChromeCorner } from "@/utils/desktop-window";
import { useEffectiveOverlay, useLeadingPresentation } from "@/shell-layout/provider";
import {
  extraMutedIconColorMapping,
  mutedIconColorMapping,
  useIconButtonChromeGlyphSize,
  useIconButtonChromeScope,
} from "@/components/ui/icon-button-chrome";
import { ToolbarPill } from "@/components/ui/toolbar-chrome";

const ThemedPanelLeft = withUnistyles(PanelLeft);

interface SidebarMenuToggleProps {
  style?: StyleProp<ViewStyle>;
  tooltipSide?: "left" | "right" | "top" | "bottom";
  /** Wraps the rendered wide toggle in a 48pt `ToolbarPill` on touch (omits the pill when hidden). */
  pill?: boolean;
  pillTestID?: string;
  testID?: string;
  nativeID?: string;
}

const MOBILE_MENU_LINE_WIDTH = 16;
const MOBILE_MENU_LINE_SHORT_WIDTH = 8;
const MOBILE_MENU_LINE_HEIGHT = 1.5;

function MobileMenuIcon({ extraMuted }: { extraMuted: boolean }) {
  const color = extraMuted ? styles.mobileMenuLineExtraMuted : styles.mobileMenuLineMuted;
  const lineStyle = useMemo(() => [styles.mobileMenuLine, color], [color]);
  const shortLineStyle = useMemo(
    () => [styles.mobileMenuLine, styles.mobileMenuLineShort, color],
    [color],
  );
  return (
    <View style={styles.mobileMenuIcon} pointerEvents="none">
      <View style={lineStyle} />
      <View style={lineStyle} />
      <View style={shortLineStyle} />
    </View>
  );
}

function SidebarMenuToggleButton({
  isMobile,
  extraMutedIdleIcon = false,
  resolvedStyle,
  tooltipSide = "right",
  testID = "menu-button",
  nativeID = "menu-button",
  dataSet,
}: Omit<SidebarMenuToggleProps, "style"> & {
  isMobile: boolean;
  extraMutedIdleIcon?: boolean;
  resolvedStyle: StyleProp<ViewStyle>;
  dataSet?: Record<string, string>;
}) {
  const { t } = useTranslation();
  const chromeScope = useIconButtonChromeScope();
  const glyphSize = useIconButtonChromeGlyphSize("large");
  const isOpen = usePanelStore((state) => selectIsAgentListOpen(state, { isCompact: isMobile }));
  const toggleAgentListForLayout = usePanelStore((state) => state.toggleAgentListForLayout);
  const toggleShortcutKeys = useMemo(
    () => (getShortcutOs() === "mac" ? ["mod", "B"] : ["mod", "."]),
    [],
  );

  const handlePress = useCallback(() => {
    toggleAgentListForLayout({ isCompact: isMobile });
  }, [toggleAgentListForLayout, isMobile]);

  const accessibilityState = useMemo(() => ({ expanded: isOpen }), [isOpen]);
  const useExtraMuted = extraMutedIdleIcon && chromeScope !== "pill";

  return (
    <HeaderToggleButton
      onPress={handlePress}
      tooltipLabel={t("shell.menu.toggleSidebar")}
      tooltipKeys={toggleShortcutKeys}
      tooltipSide={tooltipSide}
      testID={testID}
      nativeID={nativeID}
      dataSet={dataSet}
      style={resolvedStyle}
      accessible
      accessibilityRole="button"
      accessibilityLabel={isOpen ? t("shell.menu.close") : t("shell.menu.open")}
      accessibilityState={accessibilityState}
    >
      {isMobile ? (
        <MobileMenuIcon extraMuted={useExtraMuted} />
      ) : (
        <ThemedPanelLeft
          size={glyphSize}
          uniProps={useExtraMuted ? extraMutedIconColorMapping : mutedIconColorMapping}
        />
      )}
    </HeaderToggleButton>
  );
}

export type WideSidebarMenuToggleSlot = "hidden" | "placeholder" | "button";

/**
 * Single source of truth for what `SidebarMenuToggle` renders on wide layouts so callers budgeting
 * top-row width never drift from corner ownership, window-control obstruction, or overlay state.
 */
export function useWideSidebarMenuToggleSlot(): WideSidebarMenuToggleSlot {
  const ownsTopLeft = useOwnsWindowChromeCorner("top-left");
  const hasTopLeftWindowControls = useHasWindowChromeObstruction("top-left");
  const leftSidebarPresentation = useLeadingPresentation();
  const isOverlayOpen = useEffectiveOverlay() === "leading";

  if (!ownsTopLeft) {
    return "hidden";
  }
  // Without left window controls, the sidebar's own top bar owns the toggle while docked or open.
  if (!hasTopLeftWindowControls && leftSidebarPresentation === "dock") {
    return "hidden";
  }
  if (hasTopLeftWindowControls || (leftSidebarPresentation === "overlay" && isOverlayOpen)) {
    return "placeholder";
  }
  return "button";
}

export function SidebarMenuToggle({
  style,
  pill = false,
  pillTestID = "header-sidebar-pill",
  ...props
}: SidebarMenuToggleProps = {}) {
  const isMobile = useIsCompactFormFactor();
  const chromeScope = useIconButtonChromeScope();
  const wideSlot = useWideSidebarMenuToggleSlot();
  const inPill = chromeScope === "pill";
  const resolvedStyle = useMemo(
    () => [isMobile || inPill ? styles.leadingToggleCompact : styles.leadingToggleWide, style],
    [inPill, isMobile, style],
  );
  const placeholderStyle = useMemo(
    () => [headerIconSlotStyle.slot, resolvedStyle],
    [resolvedStyle],
  );

  if (!isMobile && wideSlot === "hidden") {
    return null;
  }

  if (!isMobile && wideSlot === "placeholder") {
    return (
      <View pointerEvents="none" style={placeholderStyle}>
        <View style={styles.desktopMenuIconSpace} />
      </View>
    );
  }

  const button = (
    <SidebarMenuToggleButton {...props} isMobile={isMobile} resolvedStyle={resolvedStyle} />
  );
  if (pill) {
    return (
      <ToolbarPill floating={false} testID={pillTestID}>
        {button}
      </ToolbarPill>
    );
  }
  return button;
}

export function WindowSidebarMenuToggle({ style, ...props }: SidebarMenuToggleProps = {}) {
  const chromeScope = useIconButtonChromeScope();
  const resolvedStyle = useMemo(
    () => [chromeScope === "pill" ? styles.leadingToggleCompact : styles.leadingToggleWide, style],
    [chromeScope, style],
  );
  return (
    <SidebarMenuToggleButton
      {...props}
      isMobile={false}
      extraMutedIdleIcon
      dataSet={WINDOW_NO_DRAG_DATASET}
      resolvedStyle={resolvedStyle}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  leadingToggleCompact: {
    marginLeft: 0,
  },
  leadingToggleWide: {
    marginLeft: -theme.spacing[2],
  },
  mobileMenuIcon: {
    width: MOBILE_MENU_LINE_WIDTH,
    height: 12,
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  desktopMenuIconSpace: {
    width: theme.iconSize.md,
    height: theme.iconSize.md,
  },
  mobileMenuLine: {
    width: MOBILE_MENU_LINE_WIDTH,
    height: MOBILE_MENU_LINE_HEIGHT,
    borderRadius: theme.borderRadius.full,
  },
  mobileMenuLineMuted: {
    backgroundColor: theme.colors.foregroundMuted,
  },
  mobileMenuLineExtraMuted: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
  mobileMenuLineShort: {
    width: MOBILE_MENU_LINE_SHORT_WIDTH,
  },
}));
