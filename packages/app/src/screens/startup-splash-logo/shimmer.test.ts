import { describe, expect, test } from "vitest";
import {
  DESKTOP_SPLASH_LOGO_SIZE,
  MOBILE_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
  SPLASH_SHIMMER_TROUGH_ALPHA,
  type SplashShimmerStop,
  buildSplashShimmerGradient,
  buildWebSplashShimmerGradient,
  getSplashShimmerStrip,
} from "./shimmer";

/** Evaluates the piecewise-linear alpha of numeric gradient stops at `stripX` in `[0, stripWidth]`. */
function sampleStopsAlpha(stops: readonly SplashShimmerStop[], stripWidth: number, stripX: number) {
  const pct = (stripX / stripWidth) * 100;
  if (pct <= stops[0]!.positionPercent) return stops[0]!.alpha;
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1]!;
    const next = stops[i]!;
    if (pct <= next.positionPercent) {
      const span = next.positionPercent - prev.positionPercent;
      if (span <= 0) return next.alpha;
      const t = (pct - prev.positionPercent) / span;
      return prev.alpha + (next.alpha - prev.alpha) * t;
    }
  }
  return stops[stops.length - 1]!.alpha;
}

describe("startup splash logo shimmer", () => {
  test("matches desktop and mobile splash dimensions and cycle duration", () => {
    expect(DESKTOP_SPLASH_LOGO_SIZE).toBe(96);
    expect(MOBILE_SPLASH_LOGO_SIZE).toBe(182);
    expect(SPLASH_SHIMMER_PEAK_WIDTH).toBe(120);
    expect(SPLASH_SHIMMER_DURATION_MS).toBe(1800);
  });

  test("produces seamless solid loop boundaries and a centered peak framed by troughs across logo sizes", () => {
    for (const logoSize of [64, DESKTOP_SPLASH_LOGO_SIZE, 120]) {
      const strip = getSplashShimmerStrip(logoSize, SPLASH_SHIMMER_PEAK_WIDTH);
      expect(strip.stops.length).toBeGreaterThanOrEqual(5);

      // Stops stay monotonically ordered across the full 0..100% span.
      expect(strip.stops[0]!.positionPercent).toBe(0);
      expect(strip.stops[strip.stops.length - 1]!.positionPercent).toBe(100);
      for (let i = 1; i < strip.stops.length; i += 1) {
        expect(strip.stops[i]!.positionPercent).toBeGreaterThanOrEqual(
          strip.stops[i - 1]!.positionPercent,
        );
      }

      // Visible logo pixels [0, logoSize] must be solid (alpha === 1) at both t=0 (fromX) and t=1 (toX).
      for (const translateX of [strip.fromX, strip.toX]) {
        for (let logoX = 0; logoX <= logoSize; logoX += 4) {
          const stripX = logoX - translateX;
          expect(sampleStopsAlpha(strip.stops, strip.stripWidth, stripX)).toBeCloseTo(1, 5);
        }
      }

      // At mid-cycle, the visible center sits on the bright peak, framed on left and right by
      // strictly dimmer troughs inside the wave region.
      const midTranslateX = (strip.fromX + strip.toX) / 2;
      const midCenterStripX = logoSize / 2 - midTranslateX;
      const leftSamples: number[] = [];
      const rightSamples: number[] = [];
      for (let offset = 0.5; offset <= strip.waveWidth / 2; offset += 0.5) {
        leftSamples.push(sampleStopsAlpha(strip.stops, strip.stripWidth, midCenterStripX - offset));
        rightSamples.push(
          sampleStopsAlpha(strip.stops, strip.stripWidth, midCenterStripX + offset),
        );
      }
      expect(sampleStopsAlpha(strip.stops, strip.stripWidth, midCenterStripX)).toBeCloseTo(1, 5);
      expect(Math.min(...leftSamples)).toBeCloseTo(SPLASH_SHIMMER_TROUGH_ALPHA, 2);
      expect(Math.min(...rightSamples)).toBeCloseTo(SPLASH_SHIMMER_TROUGH_ALPHA, 2);
    }
  });

  test("formats valid linear-gradient CSS for theme hex colors and rejects invalid colors", () => {
    const strip = getSplashShimmerStrip(DESKTOP_SPLASH_LOGO_SIZE, SPLASH_SHIMMER_PEAK_WIDTH);
    for (const foreground of ["#fafafa", "#1a1a1e", "#dad7cb", "#1a1a1eff"]) {
      expect(buildWebSplashShimmerGradient(foreground)).toMatch(/^linear-gradient\(90deg, .+\)$/);
      expect(buildSplashShimmerGradient(foreground, strip)).toMatch(
        /^linear-gradient\(90deg, .+\)$/,
      );
    }

    expect(() => buildWebSplashShimmerGradient("currentColor")).toThrow();
    expect(() => buildSplashShimmerGradient("currentColor", strip)).toThrow();
  });
});
