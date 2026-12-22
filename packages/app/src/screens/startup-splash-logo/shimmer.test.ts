import { describe, expect, test } from "vitest";
import {
  DESKTOP_SPLASH_LOGO_SIZE,
  MOBILE_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
  SPLASH_SHIMMER_TROUGH_ALPHA,
  buildSplashShimmerGradient,
  buildWebSplashShimmerGradient,
  getSplashShimmerStrip,
} from "./shimmer";

interface ParsedStop {
  alpha: number;
  percent: number;
}

function parseGradientStops(gradient: string): ParsedStop[] {
  const matches = [...gradient.matchAll(/rgba\(\d+,\s*\d+,\s*\d+,\s*([0-9.]+)\)\s+([0-9.]+)%/g)];
  return matches.map((match) => ({
    alpha: Number(match[1]),
    percent: Number(match[2]),
  }));
}

/** Evaluates the piecewise-linear alpha of a parsed gradient at `stripX` within `[0, stripWidth]`. */
function sampleGradientAlpha(stops: readonly ParsedStop[], stripWidth: number, stripX: number) {
  const pct = (stripX / stripWidth) * 100;
  if (pct <= stops[0]!.percent) return stops[0]!.alpha;
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1]!;
    const next = stops[i]!;
    if (pct <= next.percent) {
      const span = next.percent - prev.percent;
      if (span <= 0) return next.alpha;
      const t = (pct - prev.percent) / span;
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
      const stops = parseGradientStops(buildSplashShimmerGradient("#fafafa", strip));
      expect(stops.length).toBeGreaterThanOrEqual(5);

      // Visible logo pixels [0, logoSize] must be solid (alpha === 1) at both t=0 (fromX) and t=1 (toX).
      for (const translateX of [strip.fromX, strip.toX]) {
        for (let logoX = 0; logoX <= logoSize; logoX += 4) {
          const stripX = logoX - translateX;
          expect(sampleGradientAlpha(stops, strip.stripWidth, stripX)).toBeCloseTo(1, 5);
        }
      }

      // At mid-cycle, the visible center must sit on the bright peak, framed on left and right by
      // strictly dimmer troughs inside the wave region.
      const midTranslateX = (strip.fromX + strip.toX) / 2;
      const midCenterStripX = logoSize / 2 - midTranslateX;
      const leftSamples: number[] = [];
      const rightSamples: number[] = [];
      for (let offset = 0.5; offset <= strip.waveWidth / 2; offset += 0.5) {
        leftSamples.push(sampleGradientAlpha(stops, strip.stripWidth, midCenterStripX - offset));
        rightSamples.push(sampleGradientAlpha(stops, strip.stripWidth, midCenterStripX + offset));
      }
      expect(sampleGradientAlpha(stops, strip.stripWidth, midCenterStripX)).toBeCloseTo(1, 5);
      expect(Math.min(...leftSamples)).toBeCloseTo(SPLASH_SHIMMER_TROUGH_ALPHA, 2);
      expect(Math.min(...rightSamples)).toBeCloseTo(SPLASH_SHIMMER_TROUGH_ALPHA, 2);
    }
  });

  test("shares trough opacity and wave contrast between web and GPUI gradients and rejects invalid colors", () => {
    const strip = getSplashShimmerStrip(DESKTOP_SPLASH_LOGO_SIZE, SPLASH_SHIMMER_PEAK_WIDTH);
    for (const foreground of ["#fafafa", "#1a1a1e", "#dad7cb", "#1a1a1eff"]) {
      const webStops = parseGradientStops(buildWebSplashShimmerGradient(foreground));
      const gpuiStops = parseGradientStops(buildSplashShimmerGradient(foreground, strip));
      expect(Math.min(...gpuiStops.map((stop) => stop.alpha))).toBeCloseTo(
        Math.min(...webStops.map((stop) => stop.alpha)),
        3,
      );
      expect(Math.max(...gpuiStops.map((stop) => stop.alpha))).toBeCloseTo(
        Math.max(...webStops.map((stop) => stop.alpha)),
        3,
      );
    }

    expect(() => buildWebSplashShimmerGradient("currentColor")).toThrow();
    expect(() => buildSplashShimmerGradient("currentColor", strip)).toThrow();
  });
});
