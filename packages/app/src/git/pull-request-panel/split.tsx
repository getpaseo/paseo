import { useSidebarSurfaceStyles } from "@/components/sidebar-surface";
import { Children, useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollView, View, type LayoutChangeEvent } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SplitResizeHandle } from "@/components/resize-handle";

/** Most of the pane the overview may take before it scrolls, until the user drags the separator. */
const DEFAULT_OVERVIEW_SHARE = 0.5;

interface PullRequestPaneSplitProps {
  /**
   * Exactly three children, in order:
   * 1. the overview (the PR's header and checks), which scrolls in its own region;
   * 2. the Activity disclosure row, docked to the bottom of the pane while collapsed;
   * 3. the Activity timeline, filling the space below the separator while open.
   *
   * Slots are children because `react-perf/jsx-no-jsx-as-prop` rejects JSX in a prop. Pass all
   * three unconditionally, the way `TreeRail` takes its slots.
   */
  children: ReactNode;
  activityOpen: boolean;
}

/**
 * Lays the pane out the way stacked sidebar sections behave: the overview and Activity share the
 * height, a separator between them resizes the share, and a collapsed Activity gives its space
 * back by docking its header to the bottom.
 */
export function PullRequestPaneSplit({ children, activityOpen }: PullRequestPaneSplitProps) {
  const surfaceStyles = useSidebarSurfaceStyles();
  const [overview, activityHeader, activityTimeline] = Children.toArray(children);
  const insets = useSafeAreaInsets();
  const [overviewShare, setOverviewShare] = useState(DEFAULT_OVERVIEW_SHARE);
  // `splitHeight` and `drawnShare` drive numeric pixel `maxHeight` on the UI thread with zero
  // React commits during drag or container resize. JS-side layout measurements stay in plain refs
  // so `onLayout` and `handleResize` never read back freshly written SharedValues synchronously
  // (on native/GPUI, JS writes to a SharedValue enqueue onto the UI thread asynchronously).
  const splitHeight = useSharedValue(0);
  const splitHeightRef = useRef(0);
  const overviewHeightRef = useRef(0);
  const drawnShare = useSharedValue(DEFAULT_OVERVIEW_SHARE);
  // The overview stops at its content height, so a drag starts from where the separator is
  // drawn rather than from the share the overview may grow to.
  const separatorSizes = useSharedValue([DEFAULT_OVERVIEW_SHARE, 1 - DEFAULT_OVERVIEW_SHARE]);
  const overviewContentHeightRef = useRef(0);

  const syncSeparatorSizes = useCallback(() => {
    const total = splitHeightRef.current;
    const measuredOverview = overviewHeightRef.current;
    const share = total > 0 && measuredOverview > 0 ? measuredOverview / total : overviewShare;
    separatorSizes.value = [share, 1 - share];
  }, [overviewShare, separatorSizes]);

  const handleSplitLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const height = event.nativeEvent.layout.height;
      splitHeightRef.current = height;
      splitHeight.value = height;
      syncSeparatorSizes();
    },
    [splitHeight, syncSeparatorSizes],
  );
  const handleOverviewLayout = useCallback(
    (event: LayoutChangeEvent) => {
      overviewHeightRef.current = event.nativeEvent.layout.height;
      syncSeparatorSizes();
    },
    [syncSeparatorSizes],
  );
  const handleOverviewContentSizeChange = useCallback((_width: number, height: number) => {
    overviewContentHeightRef.current = height;
  }, []);
  const handlePreviewResize = useCallback(
    (nextSizes: number[]) => {
      "worklet";
      const share = nextSizes[0];
      if (share !== undefined) {
        drawnShare.value = share;
      }
    },
    [drawnShare],
  );
  const handleResize = useCallback(
    (nextSizes: number[]) => {
      const share = nextSizes[0];
      const totalHeight = splitHeightRef.current;
      if (share === undefined || totalHeight <= 0) {
        drawnShare.value = overviewShare;
        return;
      }
      const contentShare = overviewContentHeightRef.current / totalHeight;
      const resolved = resolveDraggedShare(share, overviewShare, contentShare);
      drawnShare.value = resolved;
      setOverviewShare(resolved);
    },
    [drawnShare, overviewShare],
  );
  const handleCancelResize = useCallback(() => {
    drawnShare.value = overviewShare;
  }, [drawnShare, overviewShare]);

  // The Activity header docks to the bottom edge, so it clears the home indicator the way the
  // Changes pane's docked Commits section does. The split is measured inside that padding: the
  // overview's height resolves against this box, so the drag must use the same one.
  const rootStyle = useMemo(
    () => [styles.root, surfaceStyles.base, { paddingBottom: insets.bottom }],
    [insets.bottom, surfaceStyles.base],
  );
  // Before the first `onLayout`, fall back to percentage maxHeight so Frame 0 matches the initial
  // share. Once measured, animate numeric pixel `maxHeight` so GPUI/native never interpolate strings
  // and container resizes update immediately on the UI thread.
  const overviewStyle = useMemo(
    () =>
      activityOpen
        ? [styles.overviewShared, { maxHeight: `${overviewShare * 100}%` as const }]
        : styles.overviewFill,
    [activityOpen, overviewShare],
  );
  // The dependency list lets browser tests, which run without the Babel plugin, follow the values.
  const animatedOverviewStyle = useAnimatedStyle(() => {
    const totalHeight = splitHeight.value;
    if (totalHeight <= 0) {
      return {};
    }
    if (!activityOpen) {
      return { maxHeight: totalHeight };
    }
    return { maxHeight: drawnShare.value * totalHeight };
  }, [activityOpen, drawnShare, splitHeight]);

  return (
    <View style={rootStyle} testID="pr-pane">
      <View style={styles.split} onLayout={handleSplitLayout}>
        <Animated.ScrollView
          style={[overviewStyle, animatedOverviewStyle]}
          onLayout={handleOverviewLayout}
          onContentSizeChange={handleOverviewContentSizeChange}
          showsVerticalScrollIndicator={false}
          testID="pr-pane-overview"
        >
          {overview}
        </Animated.ScrollView>
        {activityOpen ? (
          <SplitResizeHandle
            testID="pr-pane-split-handle"
            axis="vertical"
            index={0}
            sizes={separatorSizes}
            containerSize={splitHeight}
            onPreview={handlePreviewResize}
            onResize={handleResize}
            onCancel={handleCancelResize}
          />
        ) : (
          <View style={styles.divider} />
        )}
        {/* The header keeps one slot in both states, so toggling it does not remount the row
            and drop keyboard focus. Only the timeline mounts and unmounts. */}
        {activityHeader}
        {activityOpen ? (
          <ScrollView style={styles.activityScroll} showsVerticalScrollIndicator={false}>
            {activityTimeline}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}

/**
 * The share a drag leaves the overview. Short content stops the separator at the content's
 * bottom, so a drag that ends there or below saves what was drawn and keeps any larger share
 * the overview already had. The separator then neither jumps to the pointer nor stays pinned
 * at the old content height when the content grows.
 */
function resolveDraggedShare(pointerShare: number, currentShare: number, contentShare: number) {
  if (pointerShare < contentShare) return pointerShare;
  return Math.max(currentShare, contentShare);
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    minHeight: 0,
  },
  split: {
    flex: 1,
    minHeight: 0,
  },
  overviewShared: {
    flexGrow: 0,
    flexShrink: 1,
    minHeight: 0,
  },
  overviewFill: {
    flex: 1,
    minHeight: 0,
  },
  // Same 1px line the separator draws, so collapsing Activity does not move the boundary's look.
  divider: {
    height: 1,
    backgroundColor: theme.colors.border,
  },
  activityScroll: {
    flex: 1,
    minHeight: 0,
  },
}));
