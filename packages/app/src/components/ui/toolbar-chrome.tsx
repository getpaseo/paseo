import { Children, createContext, useContext, useMemo, type ReactNode } from "react";
import { View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { BAR_HEIGHT } from "@/constants/layout";
import { useIsTouchPrimaryPointer } from "@/hooks/pointer-capabilities";
import { FloatingCapsule, type FloatingCapsuleOrientation } from "./floating-action-button";
import { FLOATING_CONTROL_SIZE, FLOATING_GAP } from "./floating-control";
import { IconButtonChromeProvider, type IconButtonChromeScope } from "./icon-button-chrome";
import { PillGroup } from "./pill-surface";

export type ToolbarStyle = "pill" | "bare-icon";

/** Single style gate: strictly driven by primary pointer so desktop stays on bare icons at any width. */
export function resolveToolbarStyle(touchPrimaryPointer: boolean): ToolbarStyle {
  return touchPrimaryPointer ? "pill" : "bare-icon";
}

/** Wide top-row clearance: 36pt on pointer, or 12pt below 48pt pills centered on 44pt touch rows. */
export function resolveWideTopRowClearance(topInset: number, style: ToolbarStyle): number {
  if (style === "bare-icon") {
    return topInset + BAR_HEIGHT.pointer;
  }
  return topInset + BAR_HEIGHT.touch / 2 + FLOATING_CONTROL_SIZE / 2 + FLOATING_GAP;
}

const ToolbarStyleContext = createContext<ToolbarStyle | null>(null);

export function useToolbarStyle(override?: ToolbarStyle): ToolbarStyle {
  const inherited = useContext(ToolbarStyleContext);
  const touchPrimaryPointer = useIsTouchPrimaryPointer();
  if (override !== undefined) return override;
  if (inherited !== null) return inherited;
  return resolveToolbarStyle(touchPrimaryPointer);
}

export interface ToolbarChromeProps {
  children: ReactNode;
  toolbarStyle?: ToolbarStyle;
  bareChromeScope?: Exclude<IconButtonChromeScope, "pill">;
}

/** Establishes pill chrome on touch-primary devices and preserves bare icons on pointer devices. */
export function ToolbarChrome({
  children,
  toolbarStyle,
  bareChromeScope = "default",
}: ToolbarChromeProps) {
  const touchPrimaryPointer = useIsTouchPrimaryPointer();
  const resolvedStyle = toolbarStyle ?? resolveToolbarStyle(touchPrimaryPointer);
  const chromeScope: IconButtonChromeScope = resolvedStyle === "pill" ? "pill" : bareChromeScope;
  return (
    <ToolbarStyleContext.Provider value={resolvedStyle}>
      <IconButtonChromeProvider value={chromeScope}>{children}</IconButtonChromeProvider>
    </ToolbarStyleContext.Provider>
  );
}

export interface ToolbarPillGroupProps {
  children: ReactNode;
  orientation?: FloatingCapsuleOrientation;
  spacing?: number;
  pointerEvents?: ViewProps["pointerEvents"];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** Groups adjacent pills/capsules (`GlassContainer` on iOS 26+, plain `View` elsewhere) with 12pt gap. */
export function ToolbarPillGroup({
  children,
  orientation = "horizontal",
  spacing = FLOATING_GAP,
  pointerEvents,
  style,
  testID,
}: ToolbarPillGroupProps) {
  const toolbarStyle = useToolbarStyle();
  const isVertical = orientation === "vertical";
  const groupStyle = useMemo(
    () => [
      isVertical ? styles.verticalGroup : styles.horizontalGroup,
      toolbarStyle === "pill" ? { gap: spacing } : styles.bareGroup,
      style,
    ],
    [isVertical, spacing, style, toolbarStyle],
  );

  if (toolbarStyle === "pill") {
    return (
      <PillGroup spacing={spacing} pointerEvents={pointerEvents} style={groupStyle} testID={testID}>
        {children}
      </PillGroup>
    );
  }
  return (
    <View pointerEvents={pointerEvents} style={groupStyle} testID={testID}>
      {children}
    </View>
  );
}

export interface ToolbarCapsuleProps {
  children: ReactNode;
  orientation?: FloatingCapsuleOrientation;
  floating?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** Wraps adjacent triggers in a 48pt `FloatingCapsule` (`40pt` pitch) on touch, or bare container on pointer. */
export function ToolbarCapsule({
  children,
  orientation = "horizontal",
  floating = true,
  style,
  testID,
}: ToolbarCapsuleProps) {
  const toolbarStyle = useToolbarStyle();
  const isVertical = orientation === "vertical";
  const bareStyle = useMemo(
    () => [isVertical ? styles.bareVerticalCapsule : styles.bareHorizontalCapsule, style],
    [isVertical, style],
  );

  if (Children.toArray(children).length === 0) return null;
  if (toolbarStyle === "pill") {
    return (
      <IconButtonChromeProvider value="pill">
        <FloatingCapsule
          floating={floating}
          orientation={orientation}
          style={style}
          testID={testID}
        >
          {children}
        </FloatingCapsule>
      </IconButtonChromeProvider>
    );
  }
  return (
    <View style={bareStyle} testID={testID}>
      {children}
    </View>
  );
}

export interface ToolbarPillProps {
  children: ReactNode;
  floating?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** Wraps a standalone icon trigger (Menu, Back, Close) in a 48×48 pill on touch, or bare on pointer. */
export function ToolbarPill({ children, floating = true, style, testID }: ToolbarPillProps) {
  return (
    <ToolbarCapsule floating={floating} style={style} testID={testID}>
      {children}
    </ToolbarCapsule>
  );
}

const styles = StyleSheet.create((theme) => ({
  horizontalGroup: { flexDirection: "row", alignItems: "center" },
  verticalGroup: { flexDirection: "column", alignItems: "center" },
  bareGroup: { gap: theme.spacing[1] },
  bareHorizontalCapsule: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  bareVerticalCapsule: { flexDirection: "column", alignItems: "center", gap: theme.spacing[1] },
}));
