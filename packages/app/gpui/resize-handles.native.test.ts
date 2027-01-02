import { afterAll, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free resize-handles scene in the compiled GPUI app. Bundle
// resize-handles-regression.fixture.js, start the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=resize-handles.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const resizeHandlesScene = process.env.PASEO_GPUI_TEST_SCENE === "resize-handles";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !resizeHandlesScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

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

test.runIf(endpoint && resizeHandlesScene)(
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
