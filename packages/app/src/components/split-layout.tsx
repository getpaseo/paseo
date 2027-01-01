import { Fragment, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { View, type LayoutChangeEvent } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { SplitResizeHandle, type ResizeAxis } from "@/components/resize-handle";
import { RetainedPanel } from "@/components/retained-panel";
import { splitNodeContainsPane } from "@/components/split-layout-focus";
import { isWeb } from "@/constants/platform";
import {
  resolveGroupSizes,
  type SplitGroup,
  type SplitNode,
  type SplitPane,
} from "@/stores/workspace-layout-store";
import {
  WindowChromeRegion,
  resolveChildWindowChromeCorners,
  type WindowChromeCorners,
} from "@/utils/desktop-window";

/** The space the layout gives one pane. */
export interface SplitPaneFrame {
  availableWidth: number;
}

export interface SplitLayoutProps {
  root: SplitNode;
  /** Sizes the user has dragged, by group id. A group without one is drawn with its own. */
  savedSizes: Record<string, number[]> | undefined;
  /** The pane drawn over all the others, or `null`. */
  maximizedPaneId: string | null;
  /** The window chrome corners the whole tree covers. Each pane gets the ones it touches. */
  windowChromeCorners: WindowChromeCorners;
  /** The exact width of the whole tree. */
  availableWidth: number;
  renderPane: (paneId: string, frame: SplitPaneFrame) => ReactNode;
  /** Called once when a divider drag ends. */
  onResize: (groupId: string, sizes: number[]) => void;
}

/**
 * Draws a pane tree: group directions, child sizes, dividers and resize drags. It knows nothing
 * about what a pane holds.
 */
export function SplitLayout({ root, ...props }: SplitLayoutProps) {
  // A lone pane is drawn inside a group, so splitting it adds a sibling without remounting it.
  const renderRoot = useMemo(() => wrapRootPaneForStableMount(root), [root]);
  return <SplitNodeView node={renderRoot} {...props} />;
}

interface SplitNodeViewProps extends Omit<SplitLayoutProps, "root"> {
  node: SplitNode;
}

function SplitNodeView({ node, ...props }: SplitNodeViewProps) {
  if (node.kind === "group") {
    return <SplitGroupView group={node.group} {...props} />;
  }
  return <SplitPaneSlot pane={node.pane} {...props} />;
}

function SplitPaneSlot({
  pane,
  maximizedPaneId,
  windowChromeCorners,
  availableWidth,
  renderPane,
}: Omit<SplitNodeViewProps, "node"> & { pane: SplitPane }) {
  return (
    <RetainedPanel
      active={pane.hidden !== true && (!maximizedPaneId || pane.id === maximizedPaneId)}
    >
      <WindowChromeRegion corners={windowChromeCorners}>
        {renderPane(pane.id, { availableWidth })}
      </WindowChromeRegion>
    </RetainedPanel>
  );
}

function SplitGroupChild({
  resizeFlex,
  index,
  hidden,
  children,
}: {
  resizeFlex: SharedValue<number[]>;
  index: number;
  hidden: boolean;
  children: ReactNode;
}) {
  // The dependency list lets browser tests, which run without the Babel plugin, follow the value.
  const resizeStyle = useAnimatedStyle(
    () => ({ flexGrow: resizeFlex.value[index] ?? 0 }),
    [resizeFlex, index],
  );
  const childStyle = useMemo(
    () => [
      styles.groupChild,
      {
        flexShrink: hidden ? 0 : 1,
        flexBasis: 0,
        ...(hidden ? { width: 0, height: 0 } : {}),
      },
    ],
    [hidden],
  );
  return (
    <Animated.View
      style={[childStyle, resizeStyle]}
      testID={hidden ? "split-group-child-hidden" : "split-group-child"}
    >
      {children}
    </Animated.View>
  );
}

/**
 * Flex grow per child, renormalized so the visible ones always sum to 1.
 *
 * `sizes` are fractions, so a two-pane group is `[0.5, 0.5]`. Hiding one child drops the group's
 * total grow factor to 0.5, and CSS hands children that sum to less than 1 only that fraction of
 * the free space — the other half of the row is simply left empty. Renormalizing is what makes a
 * hidden pane give its space back instead of just going invisible. The stored `sizes` are never
 * touched, so unhiding restores the width the user dragged to.
 */
function resolveVisibleGroupFlex(
  children: SplitNode[],
  sizes: number[],
  maximizedPaneId: string | null,
): { visibleFlex: number[]; visibleTotal: number } {
  const visibleTotal = children.reduce(
    (total, child, index) =>
      isSplitNodeHiddenForPresentation(child, maximizedPaneId)
        ? total
        : total + (sizes[index] ?? 1),
    0,
  );
  if (visibleTotal <= 0) {
    return { visibleFlex: children.map(() => 0), visibleTotal: 0 };
  }
  return {
    visibleFlex: children.map((child, index) =>
      isSplitNodeHiddenForPresentation(child, maximizedPaneId)
        ? 0
        : (sizes[index] ?? 1) / visibleTotal,
    ),
    visibleTotal,
  };
}

function SplitGroupDivider({
  axis,
  groupId,
  index,
  sizes,
  visibleFlex,
  visibleTotal,
  containerSize,
  measureContainerSize,
  resizeFlex,
  onResize,
}: {
  axis: ResizeAxis;
  groupId: string;
  index: number;
  sizes: number[];
  visibleFlex: number[];
  visibleTotal: number;
  containerSize: SharedValue<number>;
  measureContainerSize?: () => number;
  resizeFlex: SharedValue<number[]>;
  onResize: (groupId: string, sizes: number[]) => void;
}) {
  const handlePreview = useCallback(
    (nextSizes: number[]) => {
      "worklet";
      if (visibleTotal <= 0) {
        return;
      }
      const nextFlex = visibleFlex.slice();
      nextFlex[index] = (nextSizes[index] ?? 0) / visibleTotal;
      nextFlex[index + 1] = (nextSizes[index + 1] ?? 0) / visibleTotal;
      resizeFlex.value = nextFlex;
    },
    [index, resizeFlex, visibleFlex, visibleTotal],
  );
  const handleResize = useCallback(
    (nextSizes: number[]) => {
      onResize(groupId, nextSizes);
    },
    [groupId, onResize],
  );
  const handleCancel = useCallback(() => {
    resizeFlex.value = visibleFlex;
  }, [resizeFlex, visibleFlex]);

  return (
    <SplitResizeHandle
      testID="workspace-split-resize-handle"
      axis={axis}
      index={index}
      sizes={sizes}
      containerSize={containerSize}
      measureContainerSize={measureContainerSize}
      onPreview={handlePreview}
      onResize={handleResize}
      onCancel={handleCancel}
    />
  );
}

function isSplitNodeHiddenForPresentation(
  node: SplitNode,
  maximizedPaneId: string | null,
): boolean {
  return (
    isSplitNodeHidden(node) ||
    Boolean(maximizedPaneId && !splitNodeContainsPane(node, maximizedPaneId))
  );
}

function isSplitNodeHidden(node: SplitNode): boolean {
  if (node.kind === "pane") {
    return node.pane.hidden === true;
  }
  return node.group.children.every(isSplitNodeHidden);
}

function SplitGroupView({
  group,
  savedSizes,
  maximizedPaneId,
  windowChromeCorners,
  availableWidth,
  renderPane,
  onResize,
}: Omit<SplitNodeViewProps, "node"> & { group: SplitGroup }) {
  const groupRef = useRef<View>(null);
  // The group's size lives in a SharedValue so the UI-thread worklet reads it synchronously at drag
  // start without React state re-renders during continuous sidebar resizes.
  const groupContainerSize = useSharedValue(0);
  const groupChildren = group.children;
  const groupDirection = group.direction;

  // Dragged sizes live per group id, apart from the layout tree, and a group keeps its id when
  // panes are added or removed. A list of the wrong length would leave the dividers past its end
  // unable to move.
  const groupSizes = resolveGroupSizes(group, savedSizes?.[group.id]);
  const { visibleFlex, visibleTotal } = useMemo(
    () => resolveVisibleGroupFlex(groupChildren, groupSizes, maximizedPaneId),
    [groupChildren, groupSizes, maximizedPaneId],
  );
  const resizeFlex = useSharedValue(visibleFlex);
  useEffect(() => {
    resizeFlex.value = visibleFlex;
  }, [resizeFlex, visibleFlex]);
  const handleGroupLayout = useCallback(
    (event: LayoutChangeEvent) => {
      groupContainerSize.value =
        groupDirection === "horizontal"
          ? event.nativeEvent.layout.width
          : event.nativeEvent.layout.height;
    },
    [groupContainerSize, groupDirection],
  );

  const measureGroupForDrag = useCallback(() => {
    const element = groupRef.current as unknown as HTMLElement | null;
    if (!element) return 0;
    return groupDirection === "horizontal" ? element.offsetWidth : element.offsetHeight;
  }, [groupDirection]);

  const groupStyle = useMemo(
    () => [
      styles.group,
      groupDirection === "horizontal" ? styles.groupHorizontal : styles.groupVertical,
    ],
    [groupDirection],
  );

  const visibleChildCount = groupChildren.filter(
    (child) => !isSplitNodeHiddenForPresentation(child, maximizedPaneId),
  ).length;
  const horizontalDividerBudget =
    groupDirection === "horizontal" ? Math.max(0, visibleChildCount - 1) : 0;
  const horizontalUsableWidth = Math.max(0, availableWidth - horizontalDividerBudget);

  return (
    <View ref={groupRef} style={groupStyle} onLayout={isWeb ? undefined : handleGroupLayout}>
      {groupChildren.map((child, index) => {
        const childAvailableWidth =
          groupDirection !== "horizontal" || visibleChildCount <= 1
            ? availableWidth
            : Math.round(horizontalUsableWidth * (visibleFlex[index] ?? 0));
        return (
          <Fragment key={getNodeKey(child)}>
            <SplitGroupChild
              resizeFlex={resizeFlex}
              index={index}
              hidden={isSplitNodeHiddenForPresentation(child, maximizedPaneId)}
            >
              <SplitNodeView
                node={child}
                savedSizes={savedSizes}
                maximizedPaneId={maximizedPaneId}
                windowChromeCorners={resolveChildWindowChromeCorners({
                  corners: windowChromeCorners,
                  direction: groupDirection,
                  isFirst:
                    groupChildren.findIndex(
                      (candidate) => !isSplitNodeHiddenForPresentation(candidate, maximizedPaneId),
                    ) === index,
                  isLast:
                    groupChildren.findLastIndex(
                      (candidate) => !isSplitNodeHiddenForPresentation(candidate, maximizedPaneId),
                    ) === index,
                })}
                availableWidth={childAvailableWidth}
                renderPane={renderPane}
                onResize={onResize}
              />
            </SplitGroupChild>
            {index < groupChildren.length - 1 &&
            !isSplitNodeHiddenForPresentation(child, maximizedPaneId) &&
            !isSplitNodeHiddenForPresentation(groupChildren[index + 1], maximizedPaneId) ? (
              <SplitGroupDivider
                axis={groupDirection}
                groupId={group.id}
                index={index}
                sizes={groupSizes}
                visibleFlex={visibleFlex}
                visibleTotal={visibleTotal}
                containerSize={groupContainerSize}
                measureContainerSize={isWeb ? measureGroupForDrag : undefined}
                resizeFlex={resizeFlex}
                onResize={onResize}
              />
            ) : null}
          </Fragment>
        );
      })}
    </View>
  );
}

function getNodeKey(node: SplitNode): string {
  if (node.kind === "pane") {
    return node.pane.id;
  }
  return node.group.id;
}

function wrapRootPaneForStableMount(node: SplitNode): SplitNode {
  if (node.kind === "group") {
    return node;
  }

  return {
    kind: "group",
    group: {
      id: `root:${node.pane.id}`,
      direction: "horizontal",
      children: [node],
      sizes: [1],
    },
  };
}

const styles = StyleSheet.create(() => ({
  group: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  groupHorizontal: {
    flexDirection: "row",
  },
  groupVertical: {
    flexDirection: "column",
  },
  groupChild: {
    flexBasis: 0,
    minWidth: 0,
    minHeight: 0,
  },
}));
