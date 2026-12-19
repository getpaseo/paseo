import { afterAll, beforeAll, expect, test } from "vitest";
import sharp from "sharp";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free pane-surface scene in the compiled GPUI app. Bundle
// pane-surface-regression.fixture.js, start the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass its loopback URL and token here.
//
// The driver's `getProps` does not report a node's cursor yet, so the cursor test reads the
// renderer's own debug log instead: launch the app with RUST_LOG=react_native_gpui::style=debug,
// send its output to a file, and name the file in PASEO_GPUI_TEST_APP_LOG. It is the exact proof
// the renderer exposes today. Replace it with a driver query once `getProps` returns `cursor`.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const appLog = process.env.PASEO_GPUI_TEST_APP_LOG;
const paneSurfaceScene = process.env.PASEO_GPUI_TEST_SCENE === "pane-surface";
const screenshotName = process.env.PASEO_GPUI_TEST_SHOT_NAME ?? "after";
const screenshotDirectory = path.resolve(
  import.meta.dirname,
  "../../../.artifacts/gpui/pane-surface",
);

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !paneSurfaceScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

async function capture(testID: string) {
  const node = await driver.nodeWithId(testID, true);
  // Layout can exist before the renderer has a frame it can capture, so retry until one is ready.
  let png: string | undefined;
  await expect
    .poll(
      async () => {
        try {
          png = (await driver.request<{ png: string }>("screenshot", { tag: node.tag })).png;
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 10_000, interval: 100 },
    )
    .toBe(true);
  const bytes = Buffer.from(png as string, "base64");
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  /** The pixel at a fraction of the element, so the check does not depend on the display scale. */
  const pixelAt = (x: number, y: number) => {
    const column = Math.floor(x * (info.width - 1));
    const row = Math.floor(y * (info.height - 1));
    const offset = (row * info.width + column) * info.channels;
    return [...data.subarray(offset, offset + 3)];
  };
  return { bytes, pixelAt };
}

test.skipIf(!endpoint || !paneSurfaceScene)(
  "the pane page paints surface0 pixels that differ from a surface1 launcher row",
  async () => {
    // Saved first so a failing run still leaves the picture of what was painted.
    const scene = await capture("scene");
    mkdirSync(screenshotDirectory, { recursive: true });
    writeFileSync(path.join(screenshotDirectory, `${screenshotName}.png`), scene.bytes);

    const surface0 = (await capture("surface0-reference")).pixelAt(0.5, 0.5);
    const surface1 = (await capture("surface1-reference")).pixelAt(0.5, 0.5);
    const pane = await capture("pane-surface");
    const row = await capture("launcher-row");

    // The row has a margin, so the pane's top-left corner shows the page and nothing else.
    expect(pane.pixelAt(0.002, 0.002)).toEqual(surface0);
    expect(row.pixelAt(0.5, 0.5)).toEqual(surface1);
    expect(surface0).not.toEqual(surface1);
  },
  30_000,
);

test.skipIf(!endpoint || !paneSurfaceScene || !appLog)(
  "the sidebar resize handle resolves the column resize cursor",
  async () => {
    await driver.nodeWithId("sidebar-resize-handle", true);

    // The scene gives a cursor to the resize handle alone.
    await expect
      .poll(() => readFileSync(appLog!, "utf8"), { timeout: 10_000 })
      .toMatch(/\[style\] cursor ordinal \d+ -> ResizeColumn/);
  },
  30_000,
);
