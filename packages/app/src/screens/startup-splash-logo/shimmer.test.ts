import { describe, expect, test } from "vitest";
import {
  DESKTOP_SPLASH_LOGO_SIZE,
  MOBILE_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
  buildSplashShimmerGradient,
  getSplashShimmerStrip,
} from "./shimmer";

function parseGradientStops(gradient: string): Array<{ alpha: number; percent: number }> {
  const matches = [...gradient.matchAll(/rgba\(\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\)\s+([0-9.]+)%/g)];
  return matches.map((match) => ({
    alpha: Number(match[1]),
    percent: Number(match[2]),
  }));
}

describe("startup splash logo shimmer", () => {
  test("matches desktop and mobile splash dimensions and cycle duration", () => {
    expect(DESKTOP_SPLASH_LOGO_SIZE).toBe(96);
    expect(MOBILE_SPLASH_LOGO_SIZE).toBe(182);
    expect(SPLASH_SHIMMER_PEAK_WIDTH).toBe(120);
    expect(SPLASH_SHIMMER_DURATION_MS).toBe(1800);
  });

  test("derives seamless loop endcaps and centered wave stops across logo sizes", () => {
    for (const logoSize of [64, DESKTOP_SPLASH_LOGO_SIZE, 120]) {
      const strip = getSplashShimmerStrip(logoSize, SPLASH_SHIMMER_PEAK_WIDTH);
      const stops = strip.stops;

      // Endpoints cover one full logo width at both t=0 (fromX) and t=1 (toX) so reset never jumps.
      const leftCapPx = (stops[1]!.positionPercent / 100) * strip.stripWidth;
      const rightCapStartPx = (stops[5]!.positionPercent / 100) * strip.stripWidth;
      expect(leftCapPx).toBeCloseTo(logoSize, 0);
      expect(strip.stripWidth - rightCapStartPx).toBeCloseTo(logoSize, 0);
      expect(strip.toX - strip.fromX).toBe(strip.stripWidth - logoSize);

      // Mid-cycle translateX centers the bright peak (50% of stripWidth) on logoSize / 2.
      const midTranslateX = (strip.fromX + strip.toX) / 2;
      expect(strip.stripWidth / 2 + midTranslateX).toBe(logoSize / 2);

      // Troughs sit strictly inside the wave region, symmetric around the centered 50% peak.
      expect(stops[2]!.positionPercent).toBeGreaterThan(stops[1]!.positionPercent);
      expect(stops[2]!.positionPercent).toBeLessThan(50);
      expect(stops[4]!.positionPercent).toBeGreaterThan(50);
      expect(stops[4]!.positionPercent).toBeLessThan(stops[5]!.positionPercent);
      expect(50 - stops[2]!.positionPercent).toBeCloseTo(stops[4]!.positionPercent - 50, 2);

      // Trough stops dip below solid endcaps and peak so the highlight reads on dark and light themes.
      expect(stops[0]!.alpha).toBe(1);
      expect(stops[1]!.alpha).toBe(1);
      expect(stops[2]!.alpha).toBeLessThan(0.7);
      expect(stops[3]!.alpha).toBe(1);
      expect(stops[4]!.alpha).toBe(stops[2]!.alpha);
      expect(stops[5]!.alpha).toBe(1);
      expect(stops[6]!.alpha).toBe(1);
    }
  });

  test("renders monotonically ordered stops with dimmed troughs for hex theme colors and rejects invalid colors", () => {
    const strip = getSplashShimmerStrip(DESKTOP_SPLASH_LOGO_SIZE, SPLASH_SHIMMER_PEAK_WIDTH);
    for (const foreground of ["#fafafa", "#1a1a1e", "#dad7cb", "#1a1a1eff"]) {
      const parsed = parseGradientStops(buildSplashShimmerGradient(foreground, strip));
      expect(parsed).toHaveLength(strip.stops.length);
      for (let i = 1; i < parsed.length; i += 1) {
        expect(parsed[i]!.percent).toBeGreaterThan(parsed[i - 1]!.percent);
      }
      expect(parsed[2]!.alpha).toBeLessThan(parsed[3]!.alpha);
      expect(parsed[4]!.alpha).toBeLessThan(parsed[3]!.alpha);
    }

    expect(() => buildSplashShimmerGradient("currentColor", strip)).toThrow();
  });
});
