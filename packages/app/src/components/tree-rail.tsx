import type { ReactNode } from "react";
import { Children, useCallback, useRef } from "react";
import { View, useWindowDimensions, type LayoutChangeEvent } from "react-native";
import { useSharedValue } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useEdgeResize } from "@/components/resize-handle";
import {
  acceptTreeRailContainerMeasurement,
  resolveVisibleTreeRailWidth,
} from "@/components/tree-rail-layout";
import { useMeasuredWidth } from "@/hooks/use-measured-width";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { usePanelStore } from "@/stores/panel-store";

export interface TreeRailProps {
  /**
   * Exactly two children, in order: content, then tree.
   *
   * Slots are children rather than `content` / `tree` props because `react-perf/jsx-no-jsx-as-prop`
   * rejects JSX in a prop, including via a local variable. Pass both unconditionally — a `{cond &&
   * …}` slot collapses out of the array and silently promotes the tree into the content position.
   * Branch around the whole rail instead, the way `diff-panel.tsx` does.
   */
  children: ReactNode;
  testID?: string;
  width?: number;
  onWidthChange?: (width: number) => void;
  minimumWidth?: number;
}

/** Content-left/tree-right master-detail geometry with one app-wide tree width. */
export function TreeRail({ children, testID, width, onWidthChange, minimumWidth }: TreeRailProps) {
  const [content, tree] = Children.toArray(children);
  const sharedWidth = usePanelStore((state) => state.treeRailWidth);
  const setSharedWidth = usePanelStore((state) => state.setTreeRailWidth);
  const requestedWidth = width ?? sharedWidth;
  const { width: viewportWidth } = useWindowDimensions();
  // The container resizes on every step of a sidebar drag. The rail re-renders only when that
  // changes the width it shows.
  const containerRef = useRef<View>(null);
  const measuredContainer = useMeasuredWidth(containerRef, viewportWidth);
  const containerWidth = useSharedValue(viewportWidth);
  const visibleWidth = measuredContainer.useSelection((measured) =>
    resolveVisibleTreeRailWidth(requestedWidth, measured ?? viewportWidth, minimumWidth),
  );
  const clampRailWidth = useCallback(
    (draggedWidth: number) => {
      "worklet";
      return resolveVisibleTreeRailWidth(draggedWidth, containerWidth.value, minimumWidth);
    },
    [containerWidth, minimumWidth],
  );
  const resize = useEdgeResize({
    edge: "left",
    width: visibleWidth,
    enabled: true,
    clampWidth: clampRailWidth,
    onResize: onWidthChange ?? setSharedWidth,
  });
  const handleMeasuredLayout = measuredContainer.onLayout;
  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      containerWidth.value = acceptTreeRailContainerMeasurement(
        containerWidth.value,
        event.nativeEvent.layout.width,
      );
      handleMeasuredLayout(event);
    },
    [containerWidth, handleMeasuredLayout],
  );

  return (
    <View ref={containerRef} style={styles.container} testID={testID} onLayout={handleLayout}>
      <View style={styles.content} testID={testID ? `${testID}-content` : undefined}>
        {content}
      </View>
      <View style={styles.rail} testID={testID ? `${testID}-tree` : undefined}>
        <ResizableDockFrame
          docked
          resize={resize}
          resizeHandleTestID={testID ? `${testID}-resize-handle` : "tree-rail-resize-handle"}
          divider
          scrollbarOnEdge
        >
          {tree}
        </ResizableDockFrame>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
    flexDirection: "row",
  },
  content: {
    flex: 1,
    minWidth: 0,
  },
  rail: {
    flexShrink: 0,
  },
});
