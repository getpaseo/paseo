import { ComposerDockBackground } from "@/composer/dock";
import { useMemo, type ReactNode } from "react";
import type { LayoutChangeEvent } from "react-native";
import { View, type StyleProp, type ViewStyle } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StyleSheet } from "react-native-unistyles";
import {
  BAR_HEIGHT,
  HEADER_INNER_HEIGHT,
  HEADER_INNER_HEIGHT_MOBILE,
  HEADER_TOP_PADDING_MOBILE,
  useIsCompactFormFactor,
} from "@/constants/layout";
import { FLOATING_GAP, FLOATING_RAIL } from "@/components/ui/floating-control";
import {
  resolveWideTouchTopRowPadding,
  ToolbarChrome,
  useToolbarStyle,
} from "@/components/ui/toolbar-chrome";
import { SPACING } from "@/styles/theme";
import {
  useOwnedTopBandTrailingObstructionWidth,
  WindowChromeSafeArea,
} from "@/utils/desktop-window";
import { TitlebarDragSurface } from "@/components/desktop/titlebar-drag-surface";

interface ScreenHeaderProps {
  left?: ReactNode;
  right?: ReactNode;
  leftStyle?: StyleProp<ViewStyle>;
  rightStyle?: StyleProp<ViewStyle>;
  borderless?: boolean;
  testID?: string;
  onRowLayout?: (event: LayoutChangeEvent) => void;
}

/**
 * Shared frame for the home/back headers so we only maintain padding, border,
 * and safe-area logic in one place.
 */
export function ScreenHeader({
  left,
  right,
  leftStyle,
  rightStyle,
  borderless,
  testID = "composer-dock-header",
  onRowLayout,
}: ScreenHeaderProps) {
  const insets = useSafeAreaInsets();
  const isMobile = useIsCompactFormFactor();
  const toolbarStyle = useToolbarStyle();
  const topBandTrailingObstructionWidth = useOwnedTopBandTrailingObstructionWidth();
  const isWideTouchPill = !isMobile && toolbarStyle === "pill";
  // Only add extra padding on mobile for better touch targets; on desktop, only use safe area insets
  const topPadding = isMobile ? HEADER_TOP_PADDING_MOBILE : 0;
  const baseHorizontalPadding = isMobile ? SPACING[2] : SPACING[3];
  const paddingLeft: number = isWideTouchPill ? FLOATING_RAIL : baseHorizontalPadding;
  let paddingRight: number = baseHorizontalPadding;
  if (isWideTouchPill) {
    paddingRight = topBandTrailingObstructionWidth > 0 ? 0 : FLOATING_RAIL;
  }

  const innerStyle = useMemo(() => {
    if (isWideTouchPill) {
      return [styles.inner, resolveWideTouchTopRowPadding(insets.top)];
    }
    return [styles.inner, { paddingTop: insets.top + topPadding }];
  }, [insets.top, isWideTouchPill, topPadding]);
  const rowStyle = useMemo(() => {
    if (isWideTouchPill) {
      return [styles.row, styles.rowWideTouch, styles.borderless];
    }
    return [
      styles.row,
      isMobile ? styles.rowCompact : styles.rowWide,
      borderless && styles.borderless,
    ];
  }, [borderless, isMobile, isWideTouchPill]);
  const leftCombinedStyle = useMemo(
    () => [styles.left, isWideTouchPill && styles.leftWideTouch, leftStyle],
    [isWideTouchPill, leftStyle],
  );
  const rightCombinedStyle = useMemo(
    () => [styles.right, isWideTouchPill && styles.rightWideTouch, rightStyle],
    [isWideTouchPill, rightStyle],
  );

  const content = (
    <View style={innerStyle}>
      <TitlebarDragSurface style={styles.dragSurface}>
        <WindowChromeSafeArea
          placement="inline"
          paddingLeft={paddingLeft}
          paddingRight={paddingRight}
          onLayout={onRowLayout}
          style={rowStyle}
          testID="screen-header-row"
        >
          <View style={leftCombinedStyle}>{left}</View>
          <View style={rightCombinedStyle}>{right}</View>
        </WindowChromeSafeArea>
      </TitlebarDragSurface>
    </View>
  );

  return (
    <ComposerDockBackground style={styles.header} testID={testID}>
      {isWideTouchPill ? <ToolbarChrome>{content}</ToolbarChrome> : content}
    </ComposerDockBackground>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: {
    backgroundColor: theme.colors.surface0,
  },
  inner: {},
  dragSurface: {
    position: "relative",
  },
  row: {
    position: "relative",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    userSelect: "none",
  },
  rowCompact: {
    height: HEADER_INNER_HEIGHT_MOBILE,
  },
  rowWide: {
    height: HEADER_INNER_HEIGHT,
  },
  rowWideTouch: {
    height: BAR_HEIGHT.touch,
    borderBottomWidth: 0,
    overflow: "visible",
  },
  left: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minWidth: 0,
  },
  leftWideTouch: {
    gap: FLOATING_GAP,
  },
  right: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flexShrink: 0,
  },
  rightWideTouch: {
    gap: FLOATING_GAP,
  },
  borderless: {
    borderBottomColor: "transparent",
  },
}));
