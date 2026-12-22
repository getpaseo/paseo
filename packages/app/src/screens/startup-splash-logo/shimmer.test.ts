import { describe, expect, test } from "vitest";
import {
  DESKTOP_SPLASH_LOGO_SIZE,
  MOBILE_SPLASH_LOGO_SIZE,
  SPLASH_SHIMMER_DURATION_MS,
  SPLASH_SHIMMER_PEAK_WIDTH,
  buildSplashShimmerGradient,
  getSplashShimmerStrip,
  withColorAlpha,
} from "./shimmer";

describe("startup splash logo shimmer", () => {
  test("matches Electron's 96px desktop logo size and mobile's 182px launch splash size", () => {
    expect(DESKTOP_SPLASH_LOGO_SIZE).toBe(96);
    expect(MOBILE_SPLASH_LOGO_SIZE).toBe(182);
    expect(SPLASH_SHIMMER_PEAK_WIDTH).toBe(120);
    expect(SPLASH_SHIMMER_DURATION_MS).toBe(1800);
  });

  test("computes a seamless left-to-right sweep strip centered on the logo at mid-cycle", () => {
    const strip = getSplashShimmerStrip(DESKTOP_SPLASH_LOGO_SIZE, SPLASH_SHIMMER_PEAK_WIDTH);

    expect(strip.waveWidth).toBe(336);
    expect(strip.stripWidth).toBe(432);
    expect(strip.fromX).toBe(-336);
    expect(strip.toX).toBe(0);
    // Mid-cycle translateX puts the strip center (stripWidth / 2) at logoSize / 2.
    const midTranslateX = (strip.fromX + strip.toX) / 2;
    expect(strip.stripWidth / 2 + midTranslateX).toBe(DESKTOP_SPLASH_LOGO_SIZE / 2);
  });

  test("applies trough alpha cleanly to 6-digit hex, 3-digit hex, and rgb colors", () => {
    expect(withColorAlpha("#fafafa", 0.533)).toBe("rgba(250, 250, 250, 0.533)");
    expect(withColorAlpha("#1a1a1e", 0.533)).toBe("rgba(26, 26, 30, 0.533)");
    expect(withColorAlpha("#fff", 0.5)).toBe("rgba(255, 255, 255, 0.5)");
    expect(withColorAlpha("rgb(218, 215, 203)", 0.533)).toBe("rgba(218, 215, 203, 0.533)");
    expect(withColorAlpha("rgba(26, 26, 30, 0.8)", 0.5)).toBe("rgba(26, 26, 30, 0.4)");
  });

  test("builds a seamless 90deg shimmer gradient matching the dark and light web sweep", () => {
    const darkGradient = buildSplashShimmerGradient("#fafafa");
    expect(darkGradient).toContain("linear-gradient(90deg,");
    expect(darkGradient).toContain("rgba(250, 250, 250, 1) 0%");
    expect(darkGradient).toContain("rgba(250, 250, 250, 0.533)");
    expect(darkGradient).toContain("rgba(250, 250, 250, 1) 50%");
    expect(darkGradient).toContain("rgba(250, 250, 250, 1) 100%");

    const lightGradient = buildSplashShimmerGradient("#1a1a1e");
    expect(lightGradient).toContain("rgba(26, 26, 30, 1) 0%");
    expect(lightGradient).toContain("rgba(26, 26, 30, 0.533)");
    expect(lightGradient).toContain("rgba(26, 26, 30, 1) 50%");
  });
});
