export const DESKTOP_SPLASH_LOGO_SIZE = 96;
// On iOS/Android this screen sits under the launch splash and takes over when it fades, so its logo
// matches the launch logo: 135dp wide, which the glyph reaches at this SVG size.
export const MOBILE_SPLASH_LOGO_SIZE = 182;
export const SPLASH_SHIMMER_PEAK_WIDTH = 120;
export const SPLASH_SHIMMER_DURATION_MS = 1800;

// Matches the web shimmer's `#rrggbb88` trough alpha (0x88 / 0xff ≈ 0.533).
const TROUGH_ALPHA = 0.533;

export interface SplashShimmerStrip {
  waveWidth: number;
  stripWidth: number;
  fromX: number;
  toX: number;
}

/**
 * Computes a seamless horizontal gradient strip for a logo of `logoSize`:
 * `[0, logoSize]` and `[waveWidth, stripWidth]` are solid foreground color, while the
 * shimmer wave sits centered in the middle. Translating `fromX` (`-waveWidth`) -> `toX` (`0`)
 * sweeps the wave left-to-right across the logo with identical endpoints so looping never jumps.
 */
export function getSplashShimmerStrip(
  logoSize: number,
  peakWidth: number = SPLASH_SHIMMER_PEAK_WIDTH,
): SplashShimmerStrip {
  const waveWidth = logoSize + peakWidth * 2;
  return {
    waveWidth,
    stripWidth: logoSize + waveWidth,
    fromX: -waveWidth,
    toX: 0,
  };
}

function roundAlpha(alpha: number): number {
  return Math.round(Math.max(0, Math.min(1, alpha)) * 1000) / 1000;
}

/** Applies a multiplicative opacity to a hex or rgb(a) theme color string. */
export function withColorAlpha(color: string, alpha: number): string {
  const trimmed = color.trim();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    if (hex.length === 3) {
      const r = Number.parseInt(hex[0] + hex[0], 16);
      const g = Number.parseInt(hex[1] + hex[1], 16);
      const b = Number.parseInt(hex[2] + hex[2], 16);
      return `rgba(${r}, ${g}, ${b}, ${roundAlpha(alpha)})`;
    }
    const r = Number.parseInt(hex.slice(0, 2), 16);
    const g = Number.parseInt(hex.slice(2, 4), 16);
    const b = Number.parseInt(hex.slice(4, 6), 16);
    const baseAlpha = hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return `rgba(${r}, ${g}, ${b}, ${roundAlpha(baseAlpha * alpha)})`;
  }

  const rgbMatch =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/iu.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Math.round(Number(rgbMatch[1]));
    const g = Math.round(Number(rgbMatch[2]));
    const b = Math.round(Number(rgbMatch[3]));
    const baseAlpha = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
    return `rgba(${r}, ${g}, ${b}, ${roundAlpha(baseAlpha * alpha)})`;
  }

  return trimmed;
}

/**
 * Builds the 90deg linear-gradient string for the seamless GPUI shimmer strip:
 * solid foreground on both endcaps (`[0..22.22%]` and `[77.78%..100%]`), dipping to the
 * 53.3% trough around a bright 100% center glint at `50%` — matching Web/Electron on both
 * dark and light themes.
 */
export function buildSplashShimmerGradient(color: string): string {
  const solid = withColorAlpha(color, 1);
  const trough = withColorAlpha(color, TROUGH_ALPHA);
  return `linear-gradient(90deg, ${solid} 0%, ${solid} 22.22%, ${trough} 42%, ${solid} 50%, ${trough} 58%, ${solid} 77.78%, ${solid} 100%)`;
}
