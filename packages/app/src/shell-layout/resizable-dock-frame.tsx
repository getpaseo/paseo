import { useMemo, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { StyleSheet as ThemedStyleSheet } from "react-native-unistyles";
import { ResizeHandle, type EdgeResize } from "@/components/resize-handle";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

export interface ResizableDockFrameProps {
  /** Authoritative settled width from `ShellLayout` (committed synchronously by React). */
  width: number;
  /** True when the region is docked in flow; false when overlay/hidden (fills its host). */
  docked: boolean;
  /** The drag on one edge of the panel. Its handle mounts over the panel while enabled. */
  resize?: EdgeResize;
  resizeHandleTestID?: string;
  /**
   * The side on which the panel draws its 1px line against its neighbour. The line lies over the
   * panel's edge, so the content keeps the whole configured width.
   */
  divider?: "left" | "right";
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
}

/**
 * Mounted ONLY while a resize drag is active so Reanimated's `AnimatedPropsRegistry` never holds
 * a stale `width` entry when idle, rotating, folding, or toggling sidebars. Unmounting this empty
 * spacer on drag release automatically evicts its tag while React commits the settled width.
 */
function DragWidthSpacer({ dragWidth }: { dragWidth: SharedValue<number> }) {
  const animatedStyle = useAnimatedStyle(
    () => ({
      width: dragWidth.value,
    }),
    [dragWidth],
  );
  return <Animated.View pointerEvents="none" style={[styles.dragSpacer, animatedStyle]} />;
}

/**
 * A panel beside the workspace: its width, its divider line and its resize handle.
 *
 * Enforces the React-idle / Reanimated-drag-only width boundary:
 *
 * - Idle: plain React `inlineUnistylesStyle({ width })` commits synchronously on Frame 1 with zero
 *   `useEffect` lag, zero Reanimated props-registry overrides, and zero web shared-stylesheet rule
 *   churn during interactive web resize previews.
 * - Active drag: an ephemeral `DragWidthSpacer` drives 60/120fps UI-thread width while `children`
 *   stays in the exact same `<View>` slot (zero unmounts).
 */
export function ResizableDockFrame({
  width,
  docked,
  resize,
  resizeHandleTestID,
  divider,
  style,
  children,
}: ResizableDockFrameProps) {
  const activeDrag = docked && resize?.dragging === true;
  const containerStyle = useMemo<StyleProp<ViewStyle>>(
    () => [styles.frame, docked && !activeDrag ? inlineUnistylesStyle({ width }) : null, style],
    [activeDrag, docked, style, width],
  );
  return (
    <View style={containerStyle}>
      <View style={activeDrag ? styles.draggingContent : styles.content}>
        {children}
        {divider ? (
          <View
            pointerEvents="none"
            testID={`dock-divider-${divider}`}
            style={divider === "left" ? dividerStyles.left : dividerStyles.right}
          />
        ) : null}
        {/* After the content, so it sits above it without depending on `zIndex`. */}
        {resize?.enabled ? (
          <ResizeHandle
            placement={`${resize.edge}-edge`}
            gesture={resize.gesture}
            pressed={resize.pressed}
            testID={resizeHandleTestID}
          />
        ) : null}
      </View>
      {activeDrag ? <DragWidthSpacer dragWidth={resize.dragWidth} /> : null}
    </View>
  );
}

// Level with the resize handle, which renders later and so keeps its highlight on top.
const dividerStyles = ThemedStyleSheet.create((theme) => ({
  left: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: 1,
    zIndex: 10,
    backgroundColor: theme.colors.border,
  },
  right: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    width: 1,
    zIndex: 10,
    backgroundColor: theme.colors.border,
  },
}));

const styles = StyleSheet.create({
  frame: {
    position: "relative",
    flex: 1,
    minHeight: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
  },
  draggingContent: {
    ...StyleSheet.absoluteFill,
  },
  dragSpacer: {
    height: 0,
    flexShrink: 0,
  },
});
