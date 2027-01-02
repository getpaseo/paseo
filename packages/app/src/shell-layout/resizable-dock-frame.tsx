import { Portal } from "@gorhom/portal";
import { useLayoutEffect, useState, useRef } from "react";
import { isNative } from "@/constants/platform";
import { resizeEdgeOffset } from "@/components/resize-handle/geometry";
import {
  measureFloatingPanelPortalHost,
  useFloatingPanelPortalHostName,
} from "@/components/ui/floating-panel-portal";
import { useMemo, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";
import { StyleSheet as ThemedStyleSheet } from "react-native-unistyles";
import { ResizeHandle, type EdgeResize } from "@/components/resize-handle";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { DOCK_DIVIDER_WIDTH } from "./solver";

export interface ResizableDockFrameProps {
  /** True when the region is docked in flow; false when overlay/hidden (fills its host). */
  docked: boolean;
  /**
   * The panel's width and the drag on one of its edges. The handle mounts over the panel while
   * enabled.
   */
  resize: EdgeResize;
  resizeHandleTestID?: string;
  /** A scrollbar runs along the resizing edge. */
  scrollbarOnEdge?: boolean;
  /**
   * Draw the panel's 1px line against its neighbour, on the resizing edge. The line lies over the
   * panel's edge, so the content keeps the whole configured width.
   */
  divider?: boolean;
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

function NativeDragEdge({
  edge,
  width,
  dragWidth,
}: Pick<EdgeResize, "edge" | "width" | "dragWidth">) {
  const anchor = useRef<View>(null);
  const hostName = useFloatingPanelPortalHostName();
  const [position, setPosition] = useState<{ left: number; top: number; height: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    let active = true;
    anchor.current?.measureInWindow((x, y, w, height) => {
      void measureFloatingPanelPortalHost(hostName).then((host) => {
        if (active && host)
          setPosition({ left: x - host.x + (edge === "right" ? w : 0), top: y - host.y, height });
        return host;
      });
    });
    return () => {
      active = false;
    };
  }, [edge, hostName, width]);
  const motion = useAnimatedStyle(
    () => ({ transform: [{ translateX: resizeEdgeOffset(edge, width, dragWidth.value) }] }),
    [edge, width, dragWidth],
  );
  return (
    <View ref={anchor} pointerEvents="none" collapsable={false} style={StyleSheet.absoluteFill}>
      {position ? (
        <Portal hostName={hostName}>
          <Animated.View pointerEvents="none" style={[dividerStyles.preview, position, motion]} />
        </Portal>
      ) : null}
    </View>
  );
}

/**
 * A panel beside the workspace: its width, its divider line and its resize handle.
 *
 * Enforces the React-idle / Reanimated-drag-only width boundary:
 *
 * - Idle: plain React `inlineUnistylesStyle({ width })` commits synchronously on Frame 1 with zero
 *   `useEffect` lag, zero Reanimated props-registry overrides, and zero web shared-stylesheet rule
 *   churn during interactive web resize previews.
 * - Native drags move only the preview edge. The workspace reflows once on release.
 * - Web drag: an ephemeral `DragWidthSpacer` drives 60/120fps UI-thread width while `children`
 *   stays in the exact same `<View>` slot (zero unmounts).
 */
export function ResizableDockFrame({
  docked,
  resize,
  resizeHandleTestID,
  scrollbarOnEdge,
  divider,
  style,
  children,
}: ResizableDockFrameProps) {
  const { width } = resize;
  const activeDrag = docked && resize.dragging && !isNative;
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
            testID={`dock-divider-${resize.edge}`}
            style={dividerStyles[resize.edge]}
          />
        ) : null}
        {/* After the content, so it sits above it without depending on `zIndex`. */}
        {resize.enabled ? (
          <ResizeHandle
            placement={`${resize.edge}-edge`}
            drag={resize.drag}
            pressed={resize.pressed}
            scrollbarOnEdge={scrollbarOnEdge}
            testID={resizeHandleTestID}
          />
        ) : null}
      </View>
      {isNative && docked && resize.dragging ? (
        <NativeDragEdge edge={resize.edge} width={width} dragWidth={resize.dragWidth} />
      ) : null}
      {activeDrag ? <DragWidthSpacer dragWidth={resize.dragWidth} /> : null}
    </View>
  );
}

// Level with the resize handle, which renders later and so keeps its highlight on top.
const dividerStyles = ThemedStyleSheet.create((theme) => ({
  preview: { position: "absolute", width: 3, backgroundColor: theme.colors.foreground },
  left: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: DOCK_DIVIDER_WIDTH,
    zIndex: 10,
    backgroundColor: theme.colors.border,
  },
  right: {
    position: "absolute",
    top: 0,
    bottom: 0,
    right: 0,
    width: DOCK_DIVIDER_WIDTH,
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
