import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import {
  StyleSheet as RNStyleSheet,
  Text,
  View,
  type AccessibilityActionEvent,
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
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { scheduleOnRN } from "react-native-worklets";
import { ProjectStatusIndicator } from "@/components/sidebar/project-leading-visual";
import {
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  FLOATING_RAIL,
} from "@/components/ui/floating-control";
import { useIconButtonChromeGlyphSize } from "@/components/ui/icon-button-chrome";
import { getPillMaterial, PillSurface } from "@/components/ui/pill-surface";
import { isWeb } from "@/constants/platform";
import { supportsTouchHaptics } from "@/constants/touch-timing";
import { HostBadge } from "@/hosts/host-badge";
import { useMobilePanelGestureRefs } from "@/mobile-panels/provider";
import { useLeadingRegionLayout } from "@/shell-layout/provider";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { builtinSidebarNavIcon } from "@/sidebar-nav";
import type { Theme } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";
import { hitTestFloatingPill } from "./floating-pill-geometry";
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

const ThemedPlus = withUnistyles(builtinSidebarNavIcon("new-workspace"));

const accentForegroundColorMapping = (theme: Theme) => ({
  color: theme.colors.accentForeground,
});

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
  accessibilityLabel,
  onTapNewWorkspace,
  onBeforeNavigate,
  children,
}: {
  bottomSafeArea: number;
  accessibilityLabel: string;
  onTapNewWorkspace: () => void;
  onBeforeNavigate: () => void;
  /**
   * Optional bar renderer that places the `+` button in flex flow (e.g. inside `FloatingBarRow`)
   * so it never overlaps sibling controls on narrow viewports while still receiving the dim style
   * for peer controls.
   */
  children?: (plusButton: ReactNode, peerDimStyle: AnimatedStyle<ViewStyle>) => ReactNode;
}) {
  const combos = useRecentProjectCombos();
  const { width: viewportWidth } = useViewportSnapshot();
  const { width: leadingWidth } = useLeadingRegionLayout();
  const panelGestures = useMobilePanelGestureRefs();
  const glyphSize = useIconButtonChromeGlyphSize("floating", true);

  const containerWidth = leadingWidth > 0 ? Math.min(viewportWidth, leadingWidth) : viewportWidth;
  const maxPillWidth = Math.max(FLOATING_CONTROL_SIZE, containerWidth - 2 * FLOATING_RAIL);
  const hostBadgeMaxWidth = Math.max(72, Math.round(maxPillWidth * 0.45));

  const combosRef = useRef(combos);
  combosRef.current = combos;

  // All gesture + animation state lives in Reanimated shared values so opening, scrubbing,
  // highlighting, and closing require zero React re-renders.
  const comboCount = useSharedValue(combos.length);
  const maxPillWidthSV = useSharedValue(maxPillWidth);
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
  }, [maxPillWidth, maxPillWidthSV]);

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
    isOpen,
    isPressed,
    launchComboAtIndex,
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
  const pillStackBottom = buttonBottom + FLOATING_CONTROL_SIZE + FLOATING_GAP;

  const buttonAnchorStyle = useMemo(
    () => [rnStyles.buttonAnchor, inlineUnistylesStyle({ bottom: buttonBottom })],
    [buttonBottom],
  );
  const pillStackAnchorStyle = useMemo(
    () => [rnStyles.pillStack, inlineUnistylesStyle({ bottom: pillStackBottom })],
    [pillStackBottom],
  );
  const pillProgressValues = useMemo(
    () => [pillProgress0, pillProgress1, pillProgress2] as const,
    [pillProgress0, pillProgress1, pillProgress2],
  );

  const isGlass = getPillMaterial() === "glass";
  const plusButton = (
    <PillSurface tone="primary" style={styles.plusButtonSurface}>
      <GestureDetector gesture={gesture}>
        <View
          accessible
          collapsable={false}
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityActions={ACTIVATE_ACCESSIBILITY_ACTIONS}
          onAccessibilityAction={handleAccessibilityAction}
          {...webActivationProps}
          style={styles.plusButtonInner}
          testID="sidebar-global-new-workspace"
        >
          {!isGlass ? (
            <Animated.View
              pointerEvents="none"
              style={[rnStyles.plusPressedOverlay, plusPressedStyle]}
            >
              <View style={styles.plusButtonPressedFill} />
            </Animated.View>
          ) : null}
          <Animated.View style={plusGlyphStyle}>
            <ThemedPlus size={glyphSize} uniProps={accentForegroundColorMapping} />
          </Animated.View>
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
  maxPillWidth,
  hostBadgeMaxWidth,
  pillProgress,
  activeIndex,
}: {
  combo: RecentProjectComboViewModel;
  index: number;
  totalCount: number;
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
    const translateX = (1 - p) * 16 - active * 4;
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

  const isGlass = getPillMaterial() === "glass";

  return (
    <Animated.View pointerEvents="none" style={[rnStyles.pillMotion, motionStyle]}>
      <PillSurface
        interactive={false}
        style={[styles.pillSurface, !isGlass && styles.pillSurfaceShadow, pillMaxWidthStyle]}
        testID={`floating-pill-${combo.key}`}
      >
        <Animated.View
          pointerEvents="none"
          style={[
            isGlass ? rnStyles.pillActiveOverlayGlass : rnStyles.pillActiveOverlay,
            activeOverlayStyle,
          ]}
        >
          <View style={styles.pillActiveFill} />
        </Animated.View>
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
    right: FLOATING_RAIL,
    alignItems: "flex-end",
    gap: FLOATING_GAP,
  },
  buttonAnchor: {
    position: "absolute",
    right: FLOATING_RAIL,
  },
  pillMotion: {
    alignItems: "flex-end",
  },
  pillActiveOverlay: {
    position: "absolute",
    top: -FLOATING_CHROME_BORDER_WIDTH,
    left: -FLOATING_CHROME_BORDER_WIDTH,
    right: -FLOATING_CHROME_BORDER_WIDTH,
    bottom: -FLOATING_CHROME_BORDER_WIDTH,
  },
  pillActiveOverlayGlass: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  plusPressedOverlay: {
    position: "absolute",
    top: -FLOATING_CHROME_BORDER_WIDTH,
    left: -FLOATING_CHROME_BORDER_WIDTH,
    right: -FLOATING_CHROME_BORDER_WIDTH,
    bottom: -FLOATING_CHROME_BORDER_WIDTH,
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
  plusButtonInner: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  plusButtonPressedFill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentBright,
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: theme.colors.accentBright,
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
  pillSurfaceShadow: {
    ...theme.shadow.md,
  },
  pillActiveFill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface4,
    borderWidth: 1.5,
    borderColor: theme.colors.borderFocus,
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
