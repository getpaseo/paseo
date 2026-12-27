import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
  type LayoutChangeEvent,
  type ViewStyle,
} from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  Easing,
  useAnimatedStyle,
  useDerivedValue,
  useSharedValue,
  withDelay,
  withSpring,
  withTiming,
  type AnimatedStyle,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import { ProjectStatusIndicator } from "@/components/sidebar/project-leading-visual";
import {
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import { Icon } from "@/components/ui/icon";
import { PillSurface } from "@/components/ui/pill-surface";
import { isIOS, isWeb } from "@/constants/platform";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import { HostBadge } from "@/hosts/host-badge";
import { useMobilePanelGestureRefs } from "@/mobile-panels/provider";
import { useContentArea, useLeadingRegionLayout } from "@/shell-layout/provider";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { builtinSidebarNavIcon } from "@/sidebar-nav";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import {
  hitTestFloatingPill,
  resolveFloatingPillPlacement,
  type FloatingButtonWindowRect,
  type FloatingPillDirection,
} from "./floating-pill-geometry";
import {
  useRecentProjectCombos,
  type RecentProjectComboViewModel,
} from "./use-recent-project-combos";

const LONG_PRESS_ACTIVATE_MS = 180;
const PILL_STAGGER_MS = 20;
const SCRIM_OPEN_MS = 150;
const CLOSE_DURATION_MS = 130;
const ACTIVE_HIGHLIGHT_MS = 80;

const OPEN_SPRING = { stiffness: 700, damping: 42, mass: 1 } as const;
const ACTIVE_SPRING = { stiffness: 800, damping: 45, mass: 1 } as const;
const CLOSE_TIMING = {
  duration: CLOSE_DURATION_MS,
  easing: Easing.out(Easing.quad),
} as const;
const ACTIVE_HIGHLIGHT_TIMING = { duration: ACTIVE_HIGHLIGHT_MS } as const;
const ACTIVATE_ACCESSIBILITY_ACTIONS = [{ name: "activate" }] as const;

function triggerOpenHaptic(): void {
  if (supportsTouchHaptics) {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  }
}

function triggerSelectionHaptic(): void {
  if (supportsTouchHaptics) {
    void Haptics.selectionAsync().catch(() => {});
  }
}

/**
 * Floating `+` button on the phone sidebar's bottom-right rail.
 *
 * - Short tap opens New Workspace immediately on finger-up with zero added delay.
 * - Holding for ~180ms springs up to 3 recent `(project, host)` pills above `+` on the UI thread
 *   in the same continuous touch; sliding up onto a pill highlights it with haptic ticks, and
 *   releasing over a pill launches New Workspace preselected to that exact project and host.
 * - Releasing back over `+`, in the gap below the bottom pill, or outside the scrub corridor
 *   cancels cleanly without navigating.
 */
export function FloatingPlusLauncher({
  bottomSafeArea,
  verticalBarDirection = null,
  accessibilityLabel,
  onTapNewWorkspace,
  onBeforeNavigate,
  children,
}: {
  bottomSafeArea: number;
  /** Inward direction from an active `VerticalBarSlot` (`"left"` or `"right"`), or `null` on regular phones. */
  verticalBarDirection?: FloatingPillDirection | null;
  accessibilityLabel: string;
  onTapNewWorkspace: () => void;
  onBeforeNavigate: () => void;
  /**
   * Optional bar renderer that places the `+` button in flex flow (e.g. inside `FloatingBarRow`
   * or `VerticalBarSlot`) while receiving the dim style for peer controls.
   */
  children?: (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => ReactNode;
}) {
  const inVerticalBar = verticalBarDirection !== null;
  const showLabel = isIOS && !inVerticalBar;
  const combos = useRecentProjectCombos();
  const { width: viewportWidth, height: viewportHeight } = useViewportSnapshot();
  const contentArea = useContentArea();
  const { width: leadingWidth } = useLeadingRegionLayout();
  const panelGestures = useMobilePanelGestureRefs();
  const plusButtonRef = useRef<View | null>(null);
  const [measuredButtonRect, setMeasuredButtonRect] = useState<FloatingButtonWindowRect | null>(
    null,
  );

  const measurePlusButton = useCallback(() => {
    if (!inVerticalBar) return;
    plusButtonRef.current?.measureInWindow((x, y, width, height) => {
      if (!(width > 0 && height > 0)) return;
      setMeasuredButtonRect((prev) =>
        prev && prev.x === x && prev.y === y && prev.width === width && prev.height === height
          ? prev
          : { x, y, width, height },
      );
    });
  }, [inVerticalBar]);

  useEffect(() => {
    if (!inVerticalBar) {
      setMeasuredButtonRect(null);
      return;
    }
    measurePlusButton();
  }, [
    contentArea.width,
    contentArea.x,
    inVerticalBar,
    measurePlusButton,
    verticalBarDirection,
    viewportHeight,
    viewportWidth,
  ]);

  const placement = useMemo(
    () =>
      resolveFloatingPillPlacement({
        viewportWidth,
        viewportHeight,
        contentArea,
        leadingWidth,
        bottomSafeArea,
        verticalBarDirection,
        measuredButtonRect,
      }),
    [
      bottomSafeArea,
      contentArea,
      leadingWidth,
      measuredButtonRect,
      verticalBarDirection,
      viewportHeight,
      viewportWidth,
    ],
  );
  const { direction, horizontalOffset, maxPillWidth, pillStackBottom } = placement;
  const hostBadgeMaxWidth = Math.max(72, Math.round(maxPillWidth * 0.45));

  const combosRef = useRef(combos);
  combosRef.current = combos;

  // All gesture + animation state lives in Reanimated shared values so opening, scrubbing,
  // highlighting, and closing require zero React re-renders.
  const comboCount = useSharedValue(combos.length);
  const maxPillWidthSV = useSharedValue(maxPillWidth);
  const directionSV = useSharedValue<FloatingPillDirection>(direction);
  const horizontalOffsetSV = useSharedValue(horizontalOffset);
  // The scrub corridor is anchored to the trailing edge even when a translated label widens the button.
  const launcherWidth = useSharedValue<number>(FLOATING_CONTROL_SIZE);
  const measureLauncher = useCallback(
    (event: LayoutChangeEvent) => {
      launcherWidth.value = event.nativeEvent.layout.width;
      measurePlusButton();
    },
    [launcherWidth, measurePlusButton],
  );
  const isPressed = useSharedValue(0);
  const isOpen = useSharedValue(0);
  const activeIndex = useSharedValue(-1);
  const openProgress = useSharedValue(0);
  const scrimProgress = useSharedValue(0);
  const pillProgress0 = useSharedValue(0);
  const pillProgress1 = useSharedValue(0);
  const pillProgress2 = useSharedValue(0);

  useEffect(() => {
    comboCount.value = combos.length;
  }, [comboCount, combos.length]);

  useEffect(() => {
    maxPillWidthSV.value = maxPillWidth;
    directionSV.value = direction;
    horizontalOffsetSV.value = horizontalOffset;
  }, [direction, directionSV, horizontalOffset, horizontalOffsetSV, maxPillWidth, maxPillWidthSV]);

  const launchComboAtIndex = useCallback(
    (index: number) => {
      const combo = combosRef.current[index];
      if (!combo) return;
      onBeforeNavigate();
      router.push(
        buildNewWorkspaceRoute({
          serverId: combo.serverId,
          sourceDirectory: combo.sourceDirectory,
          projectId: combo.projectId,
        }),
      );
    },
    [onBeforeNavigate],
  );

  const handleAccessibilityAction = useCallback(
    (event: AccessibilityActionEvent) => {
      if (event.nativeEvent.actionName === "activate") {
        onTapNewWorkspace();
      }
    },
    [onTapNewWorkspace],
  );

  const webActivationProps = useMemo((): {
    tabIndex?: 0 | -1;
    onKeyDown?: (event: { key?: string; preventDefault?: () => void }) => void;
    onClick?: (event: { detail?: number }) => void;
  } => {
    if (!isWeb) return {};
    return {
      tabIndex: 0,
      onKeyDown: (event) => {
        if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
          event.preventDefault?.();
          onTapNewWorkspace();
        }
      },
      // Assistive / programmatic clicks have detail === 0 and bypass pointer gesture handlers.
      onClick: (event) => {
        if (event.detail === 0) {
          onTapNewWorkspace();
        }
      },
    };
  }, [onTapNewWorkspace]);

  const gesture = useMemo(() => {
    const pan = Gesture.Pan()
      .activateAfterLongPress(LONG_PRESS_ACTIVATE_MS)
      .shouldCancelWhenOutside(false)
      .maxPointers(1)
      .blocksExternalGesture(...panelGestures)
      .onTouchesDown(() => {
        isPressed.value = 1;
      })
      .onTouchesUp(() => {
        isPressed.value = 0;
      })
      .onTouchesCancelled(() => {
        isPressed.value = 0;
      })
      .onStart(() => {
        isPressed.value = 0;
        const count = comboCount.value;
        if (count <= 0) {
          return;
        }
        isOpen.value = 1;
        activeIndex.value = -1;
        openProgress.value = withSpring(1, OPEN_SPRING);
        scrimProgress.value = withTiming(1, { duration: SCRIM_OPEN_MS });
        const bottomIndex = count - 1;
        // Animate all three pill slots so a background refresh adding a 2nd or 3rd combo mid-hold
        // renders visibly instead of creating an invisible selectable slot.
        pillProgress0.value = withDelay(
          Math.max(0, bottomIndex - 0) * PILL_STAGGER_MS,
          withSpring(1, OPEN_SPRING),
        );
        pillProgress1.value = withDelay(
          Math.max(0, bottomIndex - 1) * PILL_STAGGER_MS,
          withSpring(1, OPEN_SPRING),
        );
        pillProgress2.value = withDelay(
          Math.max(0, bottomIndex - 2) * PILL_STAGGER_MS,
          withSpring(1, OPEN_SPRING),
        );
        scheduleOnRN(triggerOpenHaptic);
      })
      .onUpdate((event) => {
        if (isOpen.value !== 1) return;
        const next = hitTestFloatingPill({
          x: event.x,
          y: event.y,
          pillCount: comboCount.value,
          maxPillWidth: maxPillWidthSV.value,
          direction: directionSV.value,
          horizontalOffset: horizontalOffsetSV.value,
          launcherWidth: launcherWidth.value,
        });
        if (next !== activeIndex.value) {
          activeIndex.value = next;
          if (next >= 0) {
            scheduleOnRN(triggerSelectionHaptic);
          }
        }
      })
      .onEnd((event, success) => {
        if (isOpen.value !== 1) return;
        const finalIndex = success
          ? hitTestFloatingPill({
              x: event.x,
              y: event.y,
              pillCount: comboCount.value,
              maxPillWidth: maxPillWidthSV.value,
              direction: directionSV.value,
              horizontalOffset: horizontalOffsetSV.value,
              launcherWidth: launcherWidth.value,
            })
          : -1;
        if (finalIndex >= 0) {
          scheduleOnRN(launchComboAtIndex, finalIndex);
        }
      })
      .onFinalize(() => {
        isPressed.value = 0;
        if (isOpen.value === 1) {
          isOpen.value = 0;
          activeIndex.value = -1;
          openProgress.value = withTiming(0, CLOSE_TIMING);
          scrimProgress.value = withTiming(0, CLOSE_TIMING);
          pillProgress0.value = withTiming(0, CLOSE_TIMING);
          pillProgress1.value = withTiming(0, CLOSE_TIMING);
          pillProgress2.value = withTiming(0, CLOSE_TIMING);
        }
      });

    const tap = Gesture.Tap()
      .maxDistance(24)
      .onEnd((_event, success) => {
        if (success) {
          scheduleOnRN(onTapNewWorkspace);
        }
      })
      .onFinalize(() => {
        isPressed.value = 0;
      });

    return Gesture.Exclusive(pan, tap);
  }, [
    activeIndex,
    comboCount,
    directionSV,
    horizontalOffsetSV,
    isOpen,
    isPressed,
    launchComboAtIndex,
    launcherWidth,
    maxPillWidthSV,
    onTapNewWorkspace,
    openProgress,
    panelGestures,
    pillProgress0,
    pillProgress1,
    pillProgress2,
    scrimProgress,
  ]);

  const scrimAnimatedStyle = useAnimatedStyle(() => ({
    opacity: scrimProgress.value,
  }));

  const peerDimStyle = useAnimatedStyle(() => ({
    opacity: 1 - scrimProgress.value * 0.5,
  }));

  const plusPressedStyle = useAnimatedStyle(() => ({
    opacity: isPressed.value === 1 && isOpen.value === 0 ? 1 : 0,
  }));

  const plusGlyphStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${openProgress.value * 45}deg` }],
  }));

  const buttonBottom = bottomSafeArea + FLOATING_GAP;

  const buttonAnchorStyle = useMemo(
    () => [rnStyles.buttonAnchor, inlineUnistylesStyle({ bottom: buttonBottom })],
    [buttonBottom],
  );
  const pillStackAnchorStyle = useMemo(
    () => [
      rnStyles.pillStack,
      direction === "right" ? rnStyles.pillStackStart : rnStyles.pillStackEnd,
      inlineUnistylesStyle({ bottom: pillStackBottom }),
    ],
    [direction, pillStackBottom],
  );
  const pillProgressValues = useMemo(
    () => [pillProgress0, pillProgress1, pillProgress2] as const,
    [pillProgress0, pillProgress1, pillProgress2],
  );

  const plusButton = (
    <PillSurface
      tone="primary"
      pressedOverlayStyle={plusPressedStyle}
      style={showLabel ? styles.labeledSurface : styles.plusButtonSurface}
    >
      <GestureDetector gesture={gesture}>
        <View
          ref={plusButtonRef}
          onLayout={inVerticalBar || showLabel ? measureLauncher : undefined}
          accessible
          collapsable={false}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityActions={ACTIVATE_ACCESSIBILITY_ACTIONS}
          onAccessibilityAction={handleAccessibilityAction}
          {...webActivationProps}
          style={[styles.plusButtonInner, showLabel && styles.labeledInner]}
          testID="sidebar-global-new-workspace"
        >
          <Animated.View style={plusGlyphStyle}>
            <Icon name={builtinSidebarNavIcon("new-workspace")} size="lg" tone="accentForeground" />
          </Animated.View>
          {showLabel ? (
            <Text style={styles.launcherLabel} numberOfLines={1}>
              {accessibilityLabel}
            </Text>
          ) : null}
        </View>
      </GestureDetector>
    </PillSurface>
  );

  return (
    <>
      {combos.length > 0 ? (
        <Animated.View pointerEvents="none" style={[rnStyles.scrim, scrimAnimatedStyle]}>
          <View style={styles.scrimFill} />
        </Animated.View>
      ) : null}

      {children ? (
        children(plusButton, peerDimStyle)
      ) : (
        <View style={buttonAnchorStyle} pointerEvents="box-none">
          {plusButton}
        </View>
      )}

      {combos.length > 0 ? (
        <View pointerEvents="none" style={pillStackAnchorStyle} testID="floating-pill-stack">
          {combos.map((combo, index) => {
            const progress = pillProgressValues[index];
            if (!progress) return null;
            return (
              <FloatingLauncherPill
                key={combo.key}
                combo={combo}
                index={index}
                totalCount={combos.length}
                direction={direction}
                maxPillWidth={maxPillWidth}
                hostBadgeMaxWidth={hostBadgeMaxWidth}
                pillProgress={progress}
                activeIndex={activeIndex}
              />
            );
          })}
        </View>
      ) : null}
    </>
  );
}

const FloatingLauncherPill = memo(function FloatingLauncherPill({
  combo,
  index,
  totalCount,
  direction,
  maxPillWidth,
  hostBadgeMaxWidth,
  pillProgress,
  activeIndex,
}: {
  combo: RecentProjectComboViewModel;
  index: number;
  totalCount: number;
  direction: FloatingPillDirection;
  maxPillWidth: number;
  hostBadgeMaxWidth: number;
  pillProgress: SharedValue<number>;
  activeIndex: SharedValue<number>;
}) {
  const activeScaleProgress = useDerivedValue(() =>
    withSpring(activeIndex.value === index ? 1 : 0, ACTIVE_SPRING),
  );
  const activeFillProgress = useDerivedValue(() =>
    withTiming(activeIndex.value === index ? 1 : 0, ACTIVE_HIGHLIGHT_TIMING),
  );

  const motionStyle = useAnimatedStyle(() => {
    const p = pillProgress.value;
    const active = activeScaleProgress.value;
    const fromBottom = totalCount - 1 - index;
    const translateY = (1 - p) * (24 + fromBottom * 16);
    const sign = direction === "right" ? -1 : 1;
    const translateX = sign * ((1 - p) * 16 - active * 4);
    const scale = (0.65 + p * 0.35) * (1 + active * 0.03);
    const opacity = Math.min(1, Math.max(0, p * 2.2));
    return {
      opacity,
      transform: [{ translateY }, { translateX }, { scale }],
    };
  });

  const activeOverlayStyle = useAnimatedStyle(() => ({
    opacity: activeFillProgress.value,
  }));

  const pillMaxWidthStyle = useMemo(
    () => inlineUnistylesStyle({ maxWidth: maxPillWidth }),
    [maxPillWidth],
  );
  const hostBadgeMaxWidthStyle = useMemo(
    () => inlineUnistylesStyle({ maxWidth: hostBadgeMaxWidth }),
    [hostBadgeMaxWidth],
  );

  return (
    <Animated.View
      pointerEvents="none"
      style={[
        direction === "right" ? rnStyles.pillMotionStart : rnStyles.pillMotionEnd,
        motionStyle,
      ]}
    >
      <PillSurface
        interactive={false}
        elevated
        highlightedOverlayStyle={activeOverlayStyle}
        style={[styles.pillSurface, pillMaxWidthStyle]}
        testID={`floating-pill-${combo.key}`}
      >
        <ProjectStatusIndicator
          iconDataUri={combo.iconDataUri}
          displayName={combo.projectName}
          projectViewKey={combo.projectViewKey}
          statusBucket={null}
          backdrop="surfaceSidebar"
          testID={`floating-pill-icon-${combo.key}`}
        />
        <Text style={styles.pillProjectName} numberOfLines={1} ellipsizeMode="tail">
          {combo.projectName}
        </Text>
        {combo.hostBadge ? (
          <View style={[styles.pillHostBadgeSlot, hostBadgeMaxWidthStyle]}>
            <HostBadge badge={combo.hostBadge} />
          </View>
        ) : null}
      </PillSurface>
    </Animated.View>
  );
});

// Plain React Native styles for Reanimated `Animated.View` hosts and dynamic anchors (Unistyles
// dynamic stylesheets must never be applied directly to `Animated.View`; see docs/unistyles.md).
const rnStyles = RNStyleSheet.create({
  scrim: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  pillStack: {
    position: "absolute",
    gap: FLOATING_GAP,
  },
  pillStackEnd: {
    right: FLOATING_RAIL,
    alignItems: "flex-end",
  },
  pillStackStart: {
    left: FLOATING_RAIL,
    alignItems: "flex-start",
  },
  buttonAnchor: {
    position: "absolute",
    right: FLOATING_RAIL,
  },
  pillMotionEnd: {
    alignItems: "flex-end",
  },
  pillMotionStart: {
    alignItems: "flex-start",
  },
});

const styles = StyleSheet.create((theme) => ({
  scrimFill: {
    flex: 1,
    backgroundColor: theme.colorScheme === "light" ? "rgba(0, 0, 0, 0.28)" : "rgba(0, 0, 0, 0.5)",
  },
  plusButtonSurface: {
    width: FLOATING_CONTROL_SIZE,
    height: FLOATING_CONTROL_SIZE,
  },
  labeledSurface: {
    height: FLOATING_CONTROL_SIZE,
    minWidth: FLOATING_CONTROL_SIZE,
    flexShrink: 1,
  },
  labeledInner: {
    flexDirection: "row",
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[2],
  },
  launcherLabel: {
    color: theme.colors.accentForeground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
  },
  plusButtonInner: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  pillSurface: {
    height: FLOATING_CONTROL_SIZE,
    paddingLeft: 14,
    paddingRight: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    position: "relative",
  },
  pillProjectName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    fontWeight: theme.fontWeight.medium,
    flexShrink: 1,
    minWidth: 0,
  },
  pillHostBadgeSlot: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 0,
  },
}));
