import { Children, forwardRef, type ComponentType, type Ref } from "react";
import {
  useColorScheme,
  type ColorValue,
  type StyleProp,
  type View,
  type ViewProps,
  type ViewStyle,
} from "react-native";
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

type FlatViewStyleEntry = Exclude<
  StyleProp<ViewStyle>,
  readonly unknown[] | false | null | undefined | ""
>;
type NestedViewStyle = StyleProp<ViewStyle> | readonly NestedViewStyle[];

const isStyleArray = (value: NestedViewStyle): value is readonly NestedViewStyle[] =>
  Array.isArray(value);

/**
 * Native `withUnistyles` (`withUnistyles.native.tsx`) calls `styleProps.flat()` once and then
 * `Object.assign`s each entry, turning nested arrays into ignored numeric keys (`"0"`, `"1"`, ...).
 * Recursively flatten array nesting while keeping each style object separate so every entry keeps
 * its own `unistyles_*` metadata and theme dependencies (avoiding `StyleSheet.flatten`'s merge).
 */
function flattenStyleForWithUnistyles(style: StyleProp<ViewStyle>): StyleProp<ViewStyle> {
  if (!isStyleArray(style) || !style.some(isStyleArray)) {
    return style;
  }
  const flat: FlatViewStyleEntry[] = [];
  const collect = (entry: NestedViewStyle): void => {
    if (!entry) {
      return;
    }
    if (isStyleArray(entry)) {
      for (const item of entry) {
        collect(item);
      }
      return;
    }
    flat.push(entry);
  };
  collect(style);
  return flat.length > 0 ? flat : undefined;
}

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
        style={flattenStyleForWithUnistyles([styles.glass, disabled && styles.disabled, style])}
        testID={testID}
      >
        {highlightedOverlayStyle ? (
          <PillHighlightOverlay animatedStyle={highlightedOverlayStyle} />
        ) : null}
        {children}
      </ThemedGlassView>
    );
  });

  const ThemedGlassContainer = withUnistyles(
    forwardRef<View, GlassContainerAdapterProps & { themeColorScheme?: PillGlassColorScheme }>(
      function ThemedGlassContainer(
        { themeColorScheme, children, style, pointerEvents, testID, spacing },
        ref,
      ) {
        const systemColorScheme = useColorScheme();
        // `UIGlassContainerEffect` has no colorScheme override in expo-glass-effect 57.x and inherits
        // OS appearance, darkening/lightening child GlassViews whenever Paseo's explicit theme differs
        // from iOS appearance. Also skip the container when fewer than 2 siblings exist to blend.
        if (
          Children.toArray(children).length < 2 ||
          (systemColorScheme && themeColorScheme && systemColorScheme !== themeColorScheme)
        ) {
          return (
            <SolidPillGroup ref={ref} pointerEvents={pointerEvents} style={style} testID={testID}>
              {children}
            </SolidPillGroup>
          );
        }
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
      },
    ),
    (theme: Theme) => ({ themeColorScheme: theme.colorScheme }),
  );

  const PillGroup = forwardRef<View, PillGroupProps>(function PillGroup(props, ref) {
    if (getPillMaterial() !== "glass") {
      return <SolidPillGroup ref={ref} {...props} />;
    }
    const { children, spacing = FLOATING_GAP, pointerEvents, style, testID } = props;
    return (
      <ThemedGlassContainer
        ref={ref}
        spacing={spacing}
        pointerEvents={pointerEvents}
        style={flattenStyleForWithUnistyles(style)}
        testID={testID}
      >
        {children}
      </ThemedGlassContainer>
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
