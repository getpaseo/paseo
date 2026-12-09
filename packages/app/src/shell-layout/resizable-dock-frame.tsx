import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, type SharedValue } from "react-native-reanimated";

let leadingResizeActive = false;
const leadingResizeListeners = new Set<() => void>();

export function setLeadingResizeActive({ active }: { active: boolean }): void {
  if (leadingResizeActive === active) return;
  leadingResizeActive = active;
  for (const listener of leadingResizeListeners) {
    listener();
  }
}

function subscribeLeadingResize(listener: () => void): () => void {
  leadingResizeListeners.add(listener);
  return () => {
    leadingResizeListeners.delete(listener);
  };
}

function getLeadingResizeActive(): boolean {
  return leadingResizeActive;
}

/** True only while the user is actively dragging the leading sidebar's resize handle. */
export function useIsLeadingResizeActive(): boolean {
  return useSyncExternalStore(
    subscribeLeadingResize,
    getLeadingResizeActive,
    getLeadingResizeActive,
  );
}

export interface ResizableDockFrameProps {
  /** Authoritative settled width from `ShellLayout` (committed synchronously by React). */
  width: number;
  /** True when the region is docked in flow; false when overlay/hidden (fills its host). */
  docked: boolean;
  /** True only during an active resize gesture. */
  dragging?: boolean;
  /** UI-thread live width read strictly while `dragging` is true. */
  dragWidth?: SharedValue<number>;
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
 * Enforces the React-idle / Reanimated-drag-only width boundary for docked sidebars.
 *
 * - Idle (`!dragging`): plain React `style={{ width }}` commits synchronously on Frame 1 with zero
 *   `useEffect` lag and zero Reanimated props-registry overrides.
 * - Active drag (`docked && dragging`): an ephemeral `DragWidthSpacer` drives 60/120fps UI-thread
 *   width while `children` stays in the exact same `<View>` slot (zero unmounts).
 */
export function ResizableDockFrame({
  width,
  docked,
  dragging = false,
  dragWidth,
  style,
  children,
}: ResizableDockFrameProps) {
  const activeDrag = docked && dragging && dragWidth !== undefined;
  const containerStyle = useMemo<StyleProp<ViewStyle>>(
    () => [styles.frame, docked && !activeDrag ? { width } : null, style],
    [activeDrag, docked, style, width],
  );

  return (
    <View style={containerStyle}>
      <View style={activeDrag ? styles.draggingContent : styles.content}>{children}</View>
      {activeDrag && dragWidth ? <DragWidthSpacer dragWidth={dragWidth} /> : null}
    </View>
  );
}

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
