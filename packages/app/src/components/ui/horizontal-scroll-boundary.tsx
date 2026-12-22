import { useCallback, useId } from "react";
import type { LayoutChangeEvent } from "react-native";
import Animated, {
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type AnimatedStyle,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";

const EDGE_EPSILON = 1;
const SHADE_WIDTH = 24;

function ScrollBoundaryShadeSvg({ side, color }: { side: "left" | "right"; color: string }) {
  const gradientId = `horizontal-scroll-boundary-${side}-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <Svg width="100%" height="100%" preserveAspectRatio="none">
      <Defs>
        <LinearGradient
          id={gradientId}
          x1={side === "left" ? "100%" : "0%"}
          y1="0%"
          x2={side === "left" ? "0%" : "100%"}
          y2="0%"
        >
          <Stop offset="0%" stopColor={color} stopOpacity={0} />
          <Stop offset="100%" stopColor={color} stopOpacity={1} />
        </LinearGradient>
      </Defs>
      <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

const ThemedScrollBoundaryShadeSvg = withUnistyles(ScrollBoundaryShadeSvg);
const surfaceColorMapping = (theme: Theme) => ({ color: theme.colors.surface0 });
const sidebarColorMapping = (theme: Theme) => ({ color: theme.colors.surfaceSidebar });

export function useHorizontalScrollBoundary(options?: { onScrollOffsetX?: (x: number) => void }) {
  const offset = useSharedValue(0);
  const viewportWidth = useSharedValue(0);
  const contentWidth = useSharedValue(0);
  const onScrollOffsetX = options?.onScrollOffsetX;
  const onLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportWidth.value = event.nativeEvent.layout.width;
    },
    [viewportWidth],
  );
  const onContentSizeChange = useCallback(
    (width: number) => {
      contentWidth.value = width;
    },
    [contentWidth],
  );
  const onScroll = useAnimatedScrollHandler(
    (event) => {
      const x = event.contentOffset.x;
      offset.value = x;
      viewportWidth.value = event.layoutMeasurement.width;
      contentWidth.value = event.contentSize.width;
      if (onScrollOffsetX) {
        scheduleOnRN(onScrollOffsetX, x);
      }
    },
    [onScrollOffsetX],
  );
  const leftShadeStyle = useAnimatedStyle(() => ({
    opacity: Number(offset.value > EDGE_EPSILON),
  }));
  const rightShadeStyle = useAnimatedStyle(() => ({
    opacity: Number(offset.value + viewportWidth.value < contentWidth.value - EDGE_EPSILON),
  }));
  return { onLayout, onContentSizeChange, onScroll, leftShadeStyle, rightShadeStyle };
}

export function HorizontalScrollBoundaryShades({
  visible,
  backdrop,
  leftStyle,
  rightStyle,
  testIDPrefix = "horizontal-scroll-boundary",
  bottomInset = 1,
}: {
  visible: boolean;
  backdrop: "surface" | "sidebar";
  leftStyle: AnimatedStyle<{ opacity: number }>;
  rightStyle: AnimatedStyle<{ opacity: number }>;
  testIDPrefix?: string;
  /** Set to 0 when the scrolled content's own border reaches the bottom edge and must fade too. */
  bottomInset?: number;
}) {
  if (!visible) return null;
  const colorMapping = backdrop === "sidebar" ? sidebarColorMapping : surfaceColorMapping;
  return (
    <>
      <Animated.View
        pointerEvents="none"
        testID={`${testIDPrefix}-left`}
        style={[styles.shade(bottomInset), styles.left, leftStyle]}
      >
        <ThemedScrollBoundaryShadeSvg side="left" uniProps={colorMapping} />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        testID={`${testIDPrefix}-right`}
        style={[styles.shade(bottomInset), styles.right, rightStyle]}
      >
        <ThemedScrollBoundaryShadeSvg side="right" uniProps={colorMapping} />
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create(() => ({
  shade: (bottomInset: number) => ({
    position: "absolute",
    top: 0,
    bottom: bottomInset,
    width: SHADE_WIDTH,
  }),
  left: { left: 0 },
  right: { right: 0 },
}));
