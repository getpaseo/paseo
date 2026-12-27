import {
  GlassContainer,
  GlassView,
  isGlassEffectAPIAvailable,
  isLiquidGlassAvailable,
} from "expo-glass-effect";
import { createGlassPillSurface } from "./pill-surface.glass";
import {
  resolvePillMaterial,
  type PillGroupProps,
  type PillMaterial,
  type PillSurfaceProps,
  type PillTone,
} from "./pill-surface-model";

export {
  resolvePillMaterial,
  type PillGroupProps,
  type PillMaterial,
  type PillSurfaceProps,
  type PillTone,
};

const iosPillSurface = createGlassPillSurface({
  isLiquidGlassAvailable: () => isGlassEffectAPIAvailable() && isLiquidGlassAvailable(),
  GlassView,
  GlassContainer,
});

/** Current runtime pill surface material (`"glass"` on iOS 26+, `"solid"` on older iOS). */
export const getPillMaterial = iosPillSurface.getPillMaterial;

/** Rounded pill surface: native Liquid Glass on iOS 26+, solid `floatingChrome` on older iOS. */
export const PillSurface = iosPillSurface.PillSurface;

/** Groups adjacent pill surfaces: native `GlassContainer` on iOS 26+, plain `View` on older iOS. */
export const PillGroup = iosPillSurface.PillGroup;
