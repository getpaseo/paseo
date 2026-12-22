import { hexColorWithAlpha } from "@/utils/color";

export const DESKTOP_SPLASH_LOGO_SIZE = 96;
// On iOS/Android this screen sits under the launch splash and takes over when it fades, so its logo
// matches the launch logo: 135dp wide, which the glyph reaches at this SVG size.
export const MOBILE_SPLASH_LOGO_SIZE = 182;
export const SPLASH_SHIMMER_PEAK_WIDTH = 120;
export const SPLASH_SHIMMER_DURATION_MS = 1800;

// Matches the web shimmer's `#rrggbb88` trough alpha (0x88 / 0xff ≈ 0.533) and ±10% wave offset.
const TROUGH_ALPHA = 0.533;
const WAVE_TROUGH_OFFSET_RATIO = 0.1;

export interface SplashShimmerStop {
  positionPercent: number;
  alpha: number;
}

export interface SplashShimmerStrip {
  waveWidth: number;
  stripWidth: number;
  fromX: number;
  toX: number;
  stops: readonly SplashShimmerStop[];
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Computes a seamless horizontal gradient strip and its stop positions for a logo of `logoSize`:
 * `[0, logoSize]` and `[waveWidth, stripWidth]` are solid foreground color, while the shimmer
 * wave sits centered in the middle. Translating `fromX` (`-waveWidth`) -> `toX` (`0`) sweeps the
 * wave left-to-right across the logo with identical endpoints so looping never jumps.
 */
export function getSplashShimmerStrip(
  logoSize: number,
  peakWidth: number = SPLASH_SHIMMER_PEAK_WIDTH,
): SplashShimmerStrip {
  const waveWidth = logoSize + peakWidth * 2;
  const stripWidth = logoSize + waveWidth;
  const capPct = roundPercent((logoSize / stripWidth) * 100);
  const troughOffsetPct = roundPercent(((waveWidth * WAVE_TROUGH_OFFSET_RATIO) / stripWidth) * 100);
  return {
    waveWidth,
    stripWidth,
    fromX: -waveWidth,
    toX: 0,
    stops: [
      { positionPercent: 0, alpha: 1 },
      { positionPercent: capPct, alpha: 1 },
      { positionPercent: roundPercent(50 - troughOffsetPct), alpha: TROUGH_ALPHA },
      { positionPercent: 50, alpha: 1 },
      { positionPercent: roundPercent(50 + troughOffsetPct), alpha: TROUGH_ALPHA },
      { positionPercent: roundPercent(100 - capPct), alpha: 1 },
      { positionPercent: 100, alpha: 1 },
    ],
  };
}

/**
 * Builds the 90deg linear-gradient string for the seamless GPUI shimmer strip directly from
 * `strip.stops`, matching Web/Electron on both dark and light themes.
 */
export function buildSplashShimmerGradient(color: string, strip: SplashShimmerStrip): string {
  const renderedStops = strip.stops.map(
    (stop) => `${hexColorWithAlpha(color, stop.alpha)} ${stop.positionPercent}%`,
  );
  return `linear-gradient(90deg, ${renderedStops.join(", ")})`;
}
