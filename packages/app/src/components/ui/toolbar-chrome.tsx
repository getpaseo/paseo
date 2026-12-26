import { Children, type ReactNode } from "react";
import { View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTouchPrimaryPointer } from "@/hooks/pointer-capabilities";
import { FloatingCapsule } from "./floating-action-button";
import { FLOATING_GAP } from "./floating-control";
import { IconButtonChromeProvider } from "./icon-button-chrome";
import { PillGroup } from "./pill-surface";

/**
 * Toolbar visual style:
 * - `"pill"`: 48pt pills and capsules (Liquid Glass on iOS 26+, solid elsewhere) for touch-primary devices.
 * - `"bare-icon"`: bare circular icons with no pill chrome for pointer-primary devices (desktop, Electron,
 *   GPUI, including narrow desktop windows < 600pt).
 */
export type ToolbarStyle = "pill" | "bare-icon";

/** Decides toolbar icon chrome strictly from primary touch input, never from viewport width. */
export function resolveToolbarStyle(touchPrimaryPointer: boolean): ToolbarStyle {
  return touchPrimaryPointer ? "pill" : "bare-icon";
}

/** Reactive hook returning the current device's toolbar chrome style. */
export function useToolbarStyle(): ToolbarStyle {
  return resolveToolbarStyle(useTouchPrimaryPointer());
}

export interface ToolbarGroupProps {
  children: ReactNode;
  orientation?: "horizontal" | "vertical";
  toolbarStyle?: ToolbarStyle;
  pointerEvents?: ViewProps["pointerEvents"];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Tightly groups adjacent `ToolbarPill` / `ToolbarCapsule` items. On `"pill"` style it wraps
 * two or more sibling pills/capsules in `PillGroup` (`GlassContainer` on iOS 26+) with
 * `FLOATING_GAP` (12pt) spacing; single-item clusters use a plain `View` so `GlassContainer`
 * doesn't add compositor overhead or override a lone pill's theme color scheme. Never wrap wide
 * pass-through spacers with this container because native `GlassContainer` intercepts touches
 * across its bounds.
 */
export function ToolbarGroup({
  children,
  orientation = "horizontal",
  toolbarStyle: toolbarStyleOverride,
  pointerEvents,
  style,
  testID,
}: ToolbarGroupProps) {
  const deviceStyle = useToolbarStyle();
  const resolvedStyle = toolbarStyleOverride ?? deviceStyle;
  const visibleChildCount = Children.toArray(children).length;
  const isVertical = orientation === "vertical";

  if (resolvedStyle === "pill") {
    const pillStyle = isVertical ? styles.pillGroupVertical : styles.pillGroupHorizontal;
    if (visibleChildCount > 1) {
      return (
        <PillGroup
          spacing={FLOATING_GAP}
          pointerEvents={pointerEvents}
          style={[pillStyle, style]}
          testID={testID}
        >
          {children}
        </PillGroup>
      );
    }
    return (
      <View pointerEvents={pointerEvents} style={[pillStyle, style]} testID={testID}>
        {children}
      </View>
    );
  }

  return (
    <View
      pointerEvents={pointerEvents}
      style={[isVertical ? styles.bareGroupVertical : styles.bareGroupHorizontal, style]}
      testID={testID}
    >
      {children}
    </View>
  );
}

export interface ToolbarCapsuleProps {
  children: ReactNode;
  orientation?: "horizontal" | "vertical";
  /** Passed to `FloatingCapsule` (`true` floats over scrolling content; `false` sits inline). */
  floating?: boolean;
  toolbarStyle?: ToolbarStyle;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Wraps one or more real stateful React icon triggers in unified toolbar chrome:
 * - `"pill"`: a 48pt `FloatingCapsule` (`40pt` pitch per trigger, `48×48` circle for a single trigger)
 *   with `IconButtonChromeProvider` in pill mode.
 * - `"bare-icon"`: a plain row/column with `IconButtonChromeProvider` in `"header"` mode (bare icons).
 */
export function ToolbarCapsule({
  children,
  orientation = "horizontal",
  floating = true,
  toolbarStyle: toolbarStyleOverride,
  style,
  testID,
}: ToolbarCapsuleProps) {
  const deviceStyle = useToolbarStyle();
  const resolvedStyle = toolbarStyleOverride ?? deviceStyle;

  if (resolvedStyle === "pill") {
    return (
      <IconButtonChromeProvider value={orientation === "vertical" ? "pill-vertical" : "pill"}>
        <FloatingCapsule
          orientation={orientation}
          floating={floating}
          style={style}
          testID={testID}
        >
          {children}
        </FloatingCapsule>
      </IconButtonChromeProvider>
    );
  }

  return (
    <IconButtonChromeProvider value="header">
      <View
        style={[orientation === "vertical" ? styles.bareVertical : styles.bareHorizontal, style]}
        testID={testID}
      >
        {children}
      </View>
    </IconButtonChromeProvider>
  );
}

export interface ToolbarPillProps {
  children: ReactNode;
  floating?: boolean;
  toolbarStyle?: ToolbarStyle;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** Single-trigger 48×48 pill on touch-primary devices, or bare icon on pointer-primary devices. */
export function ToolbarPill({
  children,
  floating = true,
  toolbarStyle,
  style,
  testID,
}: ToolbarPillProps) {
  return (
    <ToolbarCapsule floating={floating} toolbarStyle={toolbarStyle} style={style} testID={testID}>
      {children}
    </ToolbarCapsule>
  );
}

const styles = StyleSheet.create({
  pillGroupHorizontal: {
    flexDirection: "row",
    alignItems: "center",
    gap: FLOATING_GAP,
  },
  pillGroupVertical: {
    flexDirection: "column",
    alignItems: "center",
    gap: FLOATING_GAP,
  },
  bareGroupHorizontal: {
    flexDirection: "row",
    alignItems: "center",
  },
  bareGroupVertical: {
    flexDirection: "column",
    alignItems: "center",
    gap: 8,
  },
  bareHorizontal: {
    flexDirection: "row",
    alignItems: "center",
  },
  bareVertical: {
    flexDirection: "column",
    alignItems: "center",
    gap: 8,
  },
});
