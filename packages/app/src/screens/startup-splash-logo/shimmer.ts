import { hexColorWithAlpha } from "@/utils/color";

export const DESKTOP_SPLASH_LOGO_SIZE = 96;
// On iOS/Android this screen sits under the launch splash and takes over when it fades, so its logo
// matches the launch logo: 135dp wide, which the glyph reaches at this SVG size.
export const MOBILE_SPLASH_LOGO_SIZE = 182;
export const SPLASH_SHIMMER_PEAK_WIDTH = 120;
export const SPLASH_SHIMMER_DURATION_MS = 1800;

// Shared desktop shimmer wave contrast and spacing (trough at ~53.3% opacity, ±10% around peak).
export const SPLASH_SHIMMER_TROUGH_ALPHA = 0.533;
export const SPLASH_SHIMMER_WAVE_TROUGH_OFFSET_RATIO = 0.1;

export interface StartupSplashLogoProps {
  color: string;
}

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

function ceilPercent(value: number): number {
  return Math.ceil(value * 100) / 100;
}

function roundPercent(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatLinearGradient(color: string, stops: readonly SplashShimmerStop[]): string {
  const renderedStops = stops.map(
    (stop) => `${hexColorWithAlpha(color, stop.alpha)} ${stop.positionPercent}%`,
  );
  return `linear-gradient(90deg, ${renderedStops.join(", ")})`;
}

export function getSplashShimmerWaveWidth(
  logoSize: number,
  peakWidth: number = SPLASH_SHIMMER_PEAK_WIDTH,
): number {
  return logoSize + peakWidth * 2;
}

export const DESKTOP_SPLASH_SHIMMER_WAVE_WIDTH = getSplashShimmerWaveWidth(
  DESKTOP_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_PEAK_WIDTH,
);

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
  const waveWidth = getSplashShimmerWaveWidth(logoSize, peakWidth);
  const stripWidth = logoSize + waveWidth;
  // Round up so each solid endcap always covers at least one full logo width at the loop boundary.
  const capPct = ceilPercent((logoSize / stripWidth) * 100);
  const troughOffsetPct = roundPercent(
    ((waveWidth * SPLASH_SHIMMER_WAVE_TROUGH_OFFSET_RATIO) / stripWidth) * 100,
  );
  return {
    waveWidth,
    stripWidth,
    fromX: -waveWidth,
    toX: 0,
    stops: [
      { positionPercent: 0, alpha: 1 },
      { positionPercent: capPct, alpha: 1 },
      { positionPercent: roundPercent(50 - troughOffsetPct), alpha: SPLASH_SHIMMER_TROUGH_ALPHA },
      { positionPercent: 50, alpha: 1 },
      { positionPercent: roundPercent(50 + troughOffsetPct), alpha: SPLASH_SHIMMER_TROUGH_ALPHA },
      { positionPercent: roundPercent(100 - capPct), alpha: 1 },
      { positionPercent: 100, alpha: 1 },
    ],
  };
}

/** Builds the 90deg linear-gradient string for the Web/Electron CSS background-position sweep. */
export function buildWebSplashShimmerGradient(color: string): string {
  const troughOffsetPct = roundPercent(SPLASH_SHIMMER_WAVE_TROUGH_OFFSET_RATIO * 100);
  return formatLinearGradient(color, [
    { positionPercent: 0, alpha: 1 },
    { positionPercent: roundPercent(50 - troughOffsetPct), alpha: SPLASH_SHIMMER_TROUGH_ALPHA },
    { positionPercent: 50, alpha: 1 },
    { positionPercent: roundPercent(50 + troughOffsetPct), alpha: SPLASH_SHIMMER_TROUGH_ALPHA },
    { positionPercent: 100, alpha: 1 },
  ]);
}

/**
 * Builds the 90deg linear-gradient string for the seamless GPUI shimmer strip directly from
 * `strip.stops`, sharing wave contrast and spacing with Web/Electron.
 */
export function buildSplashShimmerGradient(color: string, strip: SplashShimmerStrip): string {
  return formatLinearGradient(color, strip.stops);
}
