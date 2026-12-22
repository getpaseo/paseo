import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  captureNode,
  connectGpuiDriver,
  type ElementCapture,
  type GpuiDriver,
} from "./driver-client";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const splashScene = process.env.PASEO_GPUI_TEST_SCENE === "splash-screen";
const screenshotDirectory = path.resolve(
  import.meta.dirname,
  "../../../.artifacts/gpui/splash-screen",
);

const CORNER_PROBES: ReadonlyArray<readonly [number, number]> = [
  [0.02, 0.02],
  [0.98, 0.02],
  [0.02, 0.98],
  [0.98, 0.98],
];

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !splashScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

function rgbDistance(a: readonly [number, number, number], b: readonly [number, number, number]) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function collectLogoMetrics(image: ElementCapture, bg: readonly [number, number, number]) {
  let glyphPixels = 0;
  let maxDist = 0;
  for (let i = 0; i < image.data.length; i += image.channels) {
    const dist = rgbDistance([image.data[i]!, image.data[i + 1]!, image.data[i + 2]!], bg);
    if (dist > 15) {
      glyphPixels += 1;
      maxDist = Math.max(maxDist, dist);
    }
  }
  return { glyphPixels, maxDist };
}

/** Counts pixels belonging to the masked glyph whose color shifted visibly between captures. */
function countModulatedGlyphPixels(
  baseline: ElementCapture,
  current: ElementCapture,
  bg: readonly [number, number, number],
): number {
  let modulated = 0;
  for (let i = 0; i < baseline.data.length; i += baseline.channels) {
    const a: [number, number, number] = [
      baseline.data[i]!,
      baseline.data[i + 1]!,
      baseline.data[i + 2]!,
    ];
    const b: [number, number, number] = [
      current.data[i]!,
      current.data[i + 1]!,
      current.data[i + 2]!,
    ];
    if (rgbDistance(a, bg) <= 15 && rgbDistance(b, bg) <= 15) continue;
    if (rgbDistance(a, b) > 20) {
      modulated += 1;
    }
  }
  return modulated;
}

function expectMaskedCornersMatch(
  frame: Awaited<ReturnType<typeof captureNode>>,
  bg: readonly [number, number, number],
): void {
  for (const [cx, cy] of CORNER_PROBES) {
    expect(rgbDistance(frame.pixelAt(cx, cy), bg)).toBeLessThanOrEqual(3);
  }
}

test.skipIf(!endpoint || !splashScene)(
  "GPUI splash renders a centered 96x96 masked logo with animated shimmer in dark and light themes",
  async () => {
    mkdirSync(screenshotDirectory, { recursive: true });

    const splash = await driver.nodeWithId("startup-splash", true);
    const logo = await driver.nodeWithId("startup-splash-logo", true);

    expect(logo.frame).toBeDefined();
    expect(splash.frame).toBeDefined();
    expect(Math.abs(logo.frame![2] - 96)).toBeLessThanOrEqual(1);
    expect(Math.abs(logo.frame![3] - 96)).toBeLessThanOrEqual(1);

    // Centered horizontally and vertically inside the splash container.
    const splashCenterX = splash.frame![0] + splash.frame![2] / 2;
    const splashCenterY = splash.frame![1] + splash.frame![3] / 2;
    const logoCenterX = logo.frame![0] + logo.frame![2] / 2;
    const logoCenterY = logo.frame![1] + logo.frame![3] / 2;
    expect(Math.abs(logoCenterX - splashCenterX)).toBeLessThanOrEqual(1.5);
    expect(Math.abs(logoCenterY - splashCenterY)).toBeLessThanOrEqual(1.5);

    const verifyTheme = async (themeName: "dark" | "light") => {
      const bg = (await captureNode(driver, "surface0-reference")).pixelAt(0.5, 0.5);
      const sceneShot = await captureNode(driver, "scene");
      writeFileSync(path.join(screenshotDirectory, `splash-${themeName}.png`), sceneShot.bytes);

      const baseline = await captureNode(driver, "startup-splash-logo");
      writeFileSync(path.join(screenshotDirectory, `logo-${themeName}-base.png`), baseline.bytes);
      expectMaskedCornersMatch(baseline, bg);
      const baseMetrics = collectLogoMetrics(baseline, bg);
      expect(baseMetrics.glyphPixels).toBeGreaterThan(200);
      expect(baseMetrics.maxDist).toBeGreaterThan(80);

      // Poll until the sweeping shimmer visibly modulates a broad region of the masked glyph,
      // while corners outside the butterfly stroke remain untouched at surface0.
      let shiftedFrame: Awaited<ReturnType<typeof captureNode>> | null = null;
      await expect
        .poll(
          async () => {
            const current = await captureNode(driver, "startup-splash-logo");
            expectMaskedCornersMatch(current, bg);
            const metrics = collectLogoMetrics(current, bg);
            expect(metrics.glyphPixels).toBeGreaterThan(200);
            const modulated = countModulatedGlyphPixels(baseline, current, bg);
            if (modulated >= 50) shiftedFrame = current;
            return modulated;
          },
          { timeout: 5_000, interval: 100 },
        )
        .toBeGreaterThanOrEqual(50);

      if (shiftedFrame) {
        writeFileSync(
          path.join(screenshotDirectory, `logo-${themeName}-shifted.png`),
          (shiftedFrame as Awaited<ReturnType<typeof captureNode>>).bytes,
        );
      }
    };

    await verifyTheme("dark");

    // Switch to light theme and verify light mode parity + shimmer too.
    const toggle = await driver.nodeWithId("toggle-theme", true);
    await driver.click(toggle.tag);
    await expect
      .poll(async () => {
        const bg = (await captureNode(driver, "surface0-reference")).pixelAt(0.5, 0.5);
        return bg[0] > 240 && bg[1] > 240 && bg[2] > 240;
      })
      .toBe(true);

    await verifyTheme("light");
  },
  60_000,
);
