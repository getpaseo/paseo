import { forwardRef, type ComponentType, type Ref } from "react";
import { type ColorValue, type View, type ViewProps } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import {
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
} from "./floating-control";
import {
  pillGlassThemeProps,
  resolvePillMaterial,
  type PillGlassColorScheme,
  type PillGroupProps,
  type PillMaterial,
  type PillSurfaceProps,
} from "./pill-surface-model";
import { PillHighlightOverlay, SolidPillGroup, SolidPillSurface } from "./pill-surface.solid";

export interface GlassViewAdapterProps extends ViewProps {
  glassEffectStyle?: "regular" | "clear" | "none";
  isInteractive?: boolean;
  tintColor?: ColorValue;
  colorScheme?: PillGlassColorScheme;
  ref?: Ref<View>;
}

export interface GlassContainerAdapterProps extends ViewProps {
  spacing?: number;
  ref?: Ref<View>;
}

export interface GlassSurfaceAdapter {
  isLiquidGlassAvailable: () => boolean;
  GlassView: ComponentType<GlassViewAdapterProps>;
  GlassContainer: ComponentType<GlassContainerAdapterProps>;
}

const neutralGlassMapping = (theme: Theme) => pillGlassThemeProps(theme, "raised");
const accentTintGlassMapping = (theme: Theme) => pillGlassThemeProps(theme, "primary");

/**
 * Builds the iOS `PillSurface`, `PillGroup`, and `getPillMaterial` primitives over an injected
 * Liquid Glass adapter so production binds `expo-glass-effect` while tests inject a typed fake.
 */
export function createGlassPillSurface(adapter: GlassSurfaceAdapter) {
  const RawGlassView = forwardRef<View, GlassViewAdapterProps>(function RawGlassView(
    {
      children,
      style,
      isInteractive,
      glassEffectStyle,
      tintColor,
      colorScheme,
      pointerEvents,
      testID,
    },
    ref,
  ) {
    return (
      <adapter.GlassView
        ref={ref}
        style={style}
        isInteractive={isInteractive}
        glassEffectStyle={glassEffectStyle}
        tintColor={tintColor}
        colorScheme={colorScheme}
        pointerEvents={pointerEvents}
        testID={testID}
      >
        {children}
      </adapter.GlassView>
    );
  });
  const ThemedGlassView = withUnistyles(RawGlassView);
  const { GlassContainer } = adapter;

  function getPillMaterial(): PillMaterial {
    return resolvePillMaterial(adapter.isLiquidGlassAvailable());
  }

  const PillSurface = forwardRef<View, PillSurfaceProps>(function PillSurface(props, ref) {
    if (getPillMaterial() !== "glass") {
      return <SolidPillSurface ref={ref} {...props} />;
    }
    const {
      children,
      tone = "raised",
      interactive = true,
      highlightedOverlayStyle,
      disabled = false,
      pointerEvents,
      style,
      testID,
    } = props;
    return (
      <ThemedGlassView
        ref={ref}
        glassEffectStyle="regular"
        isInteractive={interactive && !disabled}
        uniProps={tone === "primary" ? accentTintGlassMapping : neutralGlassMapping}
        pointerEvents={pointerEvents}
        style={[styles.glass, disabled && styles.disabled, style]}
        testID={testID}
      >
        {highlightedOverlayStyle ? (
          <PillHighlightOverlay animatedStyle={highlightedOverlayStyle} />
        ) : null}
        {children}
      </ThemedGlassView>
    );
  });

  const PillGroup = forwardRef<View, PillGroupProps>(function PillGroup(props, ref) {
    if (getPillMaterial() !== "glass") {
      return <SolidPillGroup ref={ref} {...props} />;
    }
    const { children, spacing = FLOATING_GAP, pointerEvents, style, testID } = props;
    return (
      <GlassContainer
        ref={ref}
        spacing={spacing}
        pointerEvents={pointerEvents}
        style={style}
        testID={testID}
      >
        {children}
      </GlassContainer>
    );
  });

  return { getPillMaterial, PillSurface, PillGroup };
}

const styles = StyleSheet.create((theme) => ({
  glass: {
    borderRadius: FLOATING_CONTROL_SIZE / 2,
    // Keep the same 1px box-model inset as SolidPillSurface's hairline border while drawing no
    // visible border, so capsule insets and edge-aligned overlays match across materials.
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: "transparent",
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
