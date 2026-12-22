import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const splashScene = process.env.PASEO_GPUI_TEST_SCENE === "splash-screen";
const screenshotDirectory = path.resolve(
  import.meta.dirname,
  "../../../.artifacts/gpui/splash-screen",
);

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !splashScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

function rgbDistance(a: number[], b: number[]): number {
  return Math.max(Math.abs(a[0]! - b[0]!), Math.abs(a[1]! - b[1]!), Math.abs(a[2]! - b[2]!));
}

async function capture(testID: string) {
  const node = await driver.nodeWithId(testID, true);
  const image = await driver.captureElement(node.tag);
  const pixelAt = (x: number, y: number) => {
    const column = Math.floor(x * (image.width - 1));
    const row = Math.floor(y * (image.height - 1));
    const offset = (row * image.width + column) * image.channels;
    return [image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!];
  };
  return { node, ...image, pixelAt };
}

function collectLogoMetrics(
  image: { data: Buffer; width: number; height: number; channels: number },
  bg: number[],
) {
  let glyphPixels = 0;
  let maxDist = 0;
  let sumLuminance = 0;
  for (let i = 0; i < image.data.length; i += image.channels) {
    const r = image.data[i]!;
    const g = image.data[i + 1]!;
    const b = image.data[i + 2]!;
    const dist = rgbDistance([r, g, b], bg);
    if (dist > 15) {
      glyphPixels += 1;
      maxDist = Math.max(maxDist, dist);
      sumLuminance += 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }
  return {
    glyphPixels,
    maxDist,
    meanLuminance: glyphPixels > 0 ? sumLuminance / glyphPixels : 0,
  };
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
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
      const bg = (await capture("surface0-reference")).pixelAt(0.5, 0.5);
      const sceneShot = await capture("scene");
      writeFileSync(path.join(screenshotDirectory, `splash-${themeName}.png`), sceneShot.bytes);

      const frames: Array<Awaited<ReturnType<typeof capture>>> = [];
      for (let i = 0; i < 6; i += 1) {
        const frame = await capture("startup-splash-logo");
        frames.push(frame);
        writeFileSync(
          path.join(screenshotDirectory, `logo-${themeName}-frame-${i}.png`),
          frame.bytes,
        );
        await waitMs(180);
      }

      // Every frame must mask cleanly: corners outside the butterfly stroke stay at surface0.
      for (const frame of frames) {
        for (const [cx, cy] of [
          [0.02, 0.02],
          [0.98, 0.02],
          [0.02, 0.98],
          [0.98, 0.98],
        ] as const) {
          expect(rgbDistance(frame.pixelAt(cx, cy), bg)).toBeLessThanOrEqual(3);
        }
        const metrics = collectLogoMetrics(frame, bg);
        expect(metrics.glyphPixels).toBeGreaterThan(200);
        expect(metrics.maxDist).toBeGreaterThan(80);
      }

      // Across the 6 frames (~900ms of an 1800ms cycle), pixels inside the butterfly glyph must
      // visibly modulate as the shimmer trough/peak sweeps across the logo.
      let maxPixelDelta = 0;
      const first = frames[0]!;
      for (let f = 1; f < frames.length; f += 1) {
        const current = frames[f]!;
        for (let i = 0; i < first.data.length; i += first.channels) {
          const delta = rgbDistance(
            [first.data[i]!, first.data[i + 1]!, first.data[i + 2]!],
            [current.data[i]!, current.data[i + 1]!, current.data[i + 2]!],
          );
          if (delta > maxPixelDelta) maxPixelDelta = delta;
        }
      }
      expect(maxPixelDelta).toBeGreaterThan(20);
    };

    await verifyTheme("dark");

    // Switch to light theme and verify light mode parity + shimmer too.
    const toggle = await driver.nodeWithId("toggle-theme", true);
    await driver.click(toggle.tag);
    await expect
      .poll(async () => {
        const bg = (await capture("surface0-reference")).pixelAt(0.5, 0.5);
        return bg[0]! > 240 && bg[1]! > 240 && bg[2]! > 240;
      })
      .toBe(true);

    await verifyTheme("light");
  },
  60_000,
);
