import { afterAll, beforeAll, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free pane-surface scene in the compiled GPUI app. Bundle
// pane-surface-regression.fixture.js, start the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass its loopback URL and token here. The driver does not
// report a node's cursor, so the app also runs with RUST_LOG=react_native_gpui::style=debug and
// PASEO_GPUI_TEST_APP_LOG names its log, where the renderer prints each cursor it resolves.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const appLog = process.env.PASEO_GPUI_TEST_APP_LOG;
const paneSurfaceScene = process.env.PASEO_GPUI_TEST_SCENE === "pane-surface";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !paneSurfaceScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 800 });
});

afterAll(() => driver?.close());

async function props(testID: string) {
  const node = await driver.nodeWithId(testID, true);
  return driver.request<Record<string, unknown>>("getProps", { tag: node.tag });
}

test.skipIf(!endpoint || !paneSurfaceScene)(
  "the pane page paints surface0, so a surface1 launcher row stands out from it",
  async () => {
    const pane = await props("pane-surface");
    const row = await props("launcher-row");
    const surface0 = await props("surface0-reference");
    const surface1 = await props("surface1-reference");

    expect(pane.backgroundColor).toBe(surface0.backgroundColor);
    expect(row.backgroundColor).toBe(surface1.backgroundColor);
    expect(pane.backgroundColor).not.toBe(row.backgroundColor);
  },
  30_000,
);

test.skipIf(!endpoint || !paneSurfaceScene || !appLog)(
  "the sidebar resize handle shows the column resize cursor",
  async () => {
    await driver.nodeWithId("sidebar-resize-handle", true);

    // The scene gives the cursor to the resize handle alone.
    await expect
      .poll(() => readFileSync(appLog!, "utf8"), { timeout: 10_000 })
      .toContain("[style] cursor ordinal");
    expect(readFileSync(appLog!, "utf8")).toMatch(/\[style\] cursor ordinal \d+ -> ResizeColumn/);
  },
  30_000,
);
