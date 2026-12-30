import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { captureNode, connectGpuiDriver, type GpuiDriver } from "./driver-client";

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

test.skipIf(!endpoint || !paneSurfaceScene)(
  "the pane page paints surface0 pixels that differ from a surface1 launcher row",
  async () => {
    // Saved first so a failing run still leaves the picture of what was painted.
    const scene = await captureNode(driver, "scene");
    mkdirSync(screenshotDirectory, { recursive: true });
    writeFileSync(path.join(screenshotDirectory, `${screenshotName}.png`), scene.bytes);

    const surface0 = (await captureNode(driver, "surface0-reference")).pixelAt(0.5, 0.5);
    const surface1 = (await captureNode(driver, "surface1-reference")).pixelAt(0.5, 0.5);
    const pane = await captureNode(driver, "pane-surface");
    const row = await captureNode(driver, "launcher-row");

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

    await expect
      .poll(() => readFileSync(appLog!, "utf8"), { timeout: 10_000 })
      .toMatch(/\[style\] cursor ordinal \d+ -> ResizeColumn/);
  },
  30_000,
);

async function frame(id: string) {
  const [node] = await driver.query("testID", id, { exact: true });
  if (!node?.frame) throw new Error(`Missing layout for ${id}`);
  return node.frame;
}

async function drag(handleId: string, paneId: string, dx: number, heightRatio: number) {
  const handle = await frame(handleId);
  const pane = await frame(paneId);
  const x = handle.x + handle.width / 2;
  const y = pane.y + pane.height * heightRatio;
  const expected = pane.width + (paneId === "explorer" ? -dx : dx);
  const widthError = async () => Math.abs((await frame(paneId)).width - expected);

  await driver.request("mouseMove", { x, y });
  await driver.request("mouseDown", { x, y });
  try {
    for (let step = 1; step <= 4; step++) {
      await driver.request("mouseMove", { x: x + (dx * step) / 4, y, button: "left" });
    }
    await expect.poll(widthError).toBeLessThanOrEqual(1);
  } finally {
    await driver.request("mouseUp", { x: x + dx, y });
  }
  await expect.poll(() => driver.query("testID", "resize-drag-cursor")).toHaveLength(0);
  await expect.poll(widthError).toBeLessThanOrEqual(1);
}

test.runIf(endpoint && paneSurfaceScene)(
  "both dock edges and the pane divider follow the mouse and keep their widths on release",
  async () => {
    await driver.nodeWithId("workspace-split-resize-handle", true);
    for (const [handle, pane, dx] of [
      ["sidebar-resize-handle", "sidebar", 48],
      ["explorer-resize-handle", "explorer", -48],
      ["workspace-split-resize-handle", "pane-surface", 48],
    ] as const) {
      await drag(handle, pane, dx, 0.25);
      await drag(handle, pane, -dx, 0.75);
    }
  },
  30_000,
);
