import { createContext, useContext, useMemo, type ReactNode } from "react";
import { View, type StyleProp, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useIsTouchPrimaryPointer } from "@/hooks/pointer-capabilities";
import { FloatingCapsule, type FloatingCapsuleOrientation } from "./floating-action-button";
import {
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
  floatingChrome,
} from "./floating-control";
import {
  IconButtonChromeOrientationProvider,
  IconButtonChromeProvider,
  useIconButtonChromeScope,
  type IconButtonChromeScope,
} from "./icon-button-chrome";
import { getPillMaterial, PillGroup } from "./pill-surface";
import {
  resolveToolbarStyle,
  resolveWideTopRowClearance,
  resolveWideTouchTopRowPadding,
  type ToolbarStyle,
} from "./toolbar-chrome-model";

export {
  resolveToolbarStyle,
  resolveWideTopRowClearance,
  resolveWideTouchTopRowPadding,
  type ToolbarStyle,
};

const ToolbarStyleContext = createContext<ToolbarStyle | null>(null);

/** Zero-allocation equivalent of `Children.toArray(node).length > 0`. */
export function hasRenderableChild(node: ReactNode): boolean {
  if (node === null || node === undefined || typeof node === "boolean") return false;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (hasRenderableChild(node[i])) return true;
    }
    return false;
  }
  return true;
}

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

function ToolbarChromeAuto({
  children,
  bareChromeScope,
}: {
  children: ReactNode;
  bareChromeScope: Exclude<IconButtonChromeScope, "pill">;
}) {
  const touchPrimaryPointer = useIsTouchPrimaryPointer();
  const resolvedStyle = resolveToolbarStyle(touchPrimaryPointer);
  const chromeScope: IconButtonChromeScope = resolvedStyle === "pill" ? "pill" : bareChromeScope;
  return (
    <ToolbarStyleContext.Provider value={resolvedStyle}>
      <IconButtonChromeProvider value={chromeScope}>{children}</IconButtonChromeProvider>
    </ToolbarStyleContext.Provider>
  );
}

/** Establishes pill chrome on touch-primary devices and preserves bare icons on pointer devices. */
export function ToolbarChrome({
  children,
  toolbarStyle,
  bareChromeScope = "default",
}: ToolbarChromeProps) {
  if (toolbarStyle !== undefined) {
    const chromeScope: IconButtonChromeScope = toolbarStyle === "pill" ? "pill" : bareChromeScope;
    return (
      <ToolbarStyleContext.Provider value={toolbarStyle}>
        <IconButtonChromeProvider value={chromeScope}>{children}</IconButtonChromeProvider>
      </ToolbarStyleContext.Provider>
    );
  }
  return <ToolbarChromeAuto bareChromeScope={bareChromeScope}>{children}</ToolbarChromeAuto>;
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
  const groupStyle = useMemo(() => {
    let gapStyle: StyleProp<ViewStyle> = styles.bareGroup;
    if (toolbarStyle === "pill") {
      gapStyle = spacing === FLOATING_GAP ? styles.defaultPillGap : { gap: spacing };
    }
    return [isVertical ? styles.verticalGroup : styles.horizontalGroup, gapStyle, style];
  }, [isVertical, spacing, style, toolbarStyle]);

  if (toolbarStyle === "pill" && getPillMaterial() === "glass") {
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

function useToolbarCapsuleElement({
  children,
  orientation = "horizontal",
  floating = true,
  style,
  testID,
}: ToolbarCapsuleProps) {
  const toolbarStyle = useToolbarStyle();
  const chromeScope = useIconButtonChromeScope();
  const isVertical = orientation === "vertical";
  const bareStyle = useMemo(() => {
    const baseStyle = isVertical ? styles.bareVerticalCapsule : styles.bareHorizontalCapsule;
    return style ? [baseStyle, style] : baseStyle;
  }, [isVertical, style]);
  const solidCapsuleStyle = useMemo(
    () => [
      styles.solidSurface,
      !floating && styles.inlineSurface,
      isVertical ? styles.verticalCapsule : styles.horizontalCapsule,
      style,
    ],
    [floating, isVertical, style],
  );

  if (!hasRenderableChild(children)) return null;
  if (toolbarStyle !== "pill") {
    return (
      <View style={bareStyle} testID={testID}>
        {children}
      </View>
    );
  }

  let surface: ReactNode;
  if (getPillMaterial() === "glass") {
    surface = (
      <FloatingCapsule floating={floating} orientation={orientation} style={style} testID={testID}>
        {children}
      </FloatingCapsule>
    );
  } else {
    const content = isVertical ? (
      <IconButtonChromeOrientationProvider value="vertical">
        {children}
      </IconButtonChromeOrientationProvider>
    ) : (
      children
    );
    surface = (
      <View style={solidCapsuleStyle} testID={testID}>
        {content}
      </View>
    );
  }

  return chromeScope === "pill" ? (
    surface
  ) : (
    <IconButtonChromeProvider value="pill">{surface}</IconButtonChromeProvider>
  );
}

/** Wraps adjacent triggers in a 48pt `FloatingCapsule` (`40pt` pitch) on touch, or bare container on pointer. */
export function ToolbarCapsule(props: ToolbarCapsuleProps) {
  return useToolbarCapsuleElement(props);
}

export interface ToolbarPillProps {
  children: ReactNode;
  floating?: boolean;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/** Wraps a standalone icon trigger (Menu, Back, Close) in a 48×48 pill on touch, or bare on pointer. */
export function ToolbarPill({ children, floating = true, style, testID }: ToolbarPillProps) {
  return useToolbarCapsuleElement({ children, floating, style, testID });
}

const styles = StyleSheet.create((theme) => ({
  horizontalGroup: { flexDirection: "row", alignItems: "center" },
  verticalGroup: { flexDirection: "column", alignItems: "center" },
  defaultPillGap: { gap: FLOATING_GAP },
  bareGroup: { gap: theme.spacing[1] },
  bareHorizontalCapsule: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
  bareVerticalCapsule: { flexDirection: "column", alignItems: "center", gap: theme.spacing[1] },
  solidSurface: {
    ...floatingChrome(theme),
  },
  inlineSurface: {
    boxShadow: "none",
    shadowOpacity: 0,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 0 },
    elevation: 0,
  },
  horizontalCapsule: {
    height: FLOATING_CONTROL_SIZE,
    paddingHorizontal: FLOATING_CAPSULE_END_INSET,
    flexDirection: "row",
    alignItems: "center",
  },
  verticalCapsule: {
    width: FLOATING_CONTROL_SIZE,
    paddingVertical: FLOATING_CAPSULE_END_INSET,
    flexDirection: "column",
    alignItems: "center",
  },
}));
