import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free @/dnd pointer-driver scene in the compiled GPUI binary.
// Bundle dnd-regression.fixture.js, launch the driver-enabled binary with RN_GPUI_BUNDLE
// pointing at it, and pass its loopback URL, token, and PASEO_GPUI_TEST_SCENE=dnd.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const dndScene = process.env.PASEO_GPUI_TEST_SCENE === "dnd";

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Telemetry {
  drops: Array<{
    zone: string;
    payload: Record<string, unknown>;
    localPoint: { x: number; y: number };
  }>;
  cancels: number;
  handlePresses: number;
  bodyPresses: number;
  tabPresses: number;
  previewRenders: number;
  siblingRenders: number;
}

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !dndScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

async function boxOf(testID: string): Promise<Box> {
  return vi.waitFor(
    async () => {
      for (const match of await driver.query("testID", testID, { exact: true })) {
        if (match.frame && match.frame.width > 0 && match.frame.height > 0) {
          return match.frame;
        }
      }
      throw new Error(`${testID} has no laid-out frame yet`);
    },
    { timeout: 5_000 },
  );
}

const center = (box: Box) => ({
  x: Math.round(box.x + box.width / 2),
  y: Math.round(box.y + box.height / 2),
});

async function readTelemetry(): Promise<Telemetry> {
  const [node] = await driver.query("testID", "dnd-telemetry", { exact: true });
  if (!node) throw new Error("dnd-telemetry node missing");
  return JSON.parse(await driver.getText(node.tag)) as Telemetry;
}

async function hasView(testID: string): Promise<boolean> {
  return (await driver.query("testID", testID, { exact: true })).length > 0;
}

test.skipIf(!endpoint || !dndScene)(
  "handleOnly drag activates at 6px, suppresses Pressable onPress, falls through nested DropZone with exact localPoint, and causes 0 preview/sibling re-renders on move",
  async () => {
    const handle = await boxOf("dnd-file-handle");
    const body = await boxOf("dnd-file-body");
    const outer = await boxOf("dnd-outer-drop");
    const inner = await boxOf("dnd-inner-drop");

    // 1. Plain click (< 6px) on the handle fires Pressable onPress without starting drag.
    await driver.clickAt(center(handle));
    await expect.poll(async () => (await readTelemetry()).handlePresses).toBe(1);

    // 2. Dragging the handleOnly body does not arm a drag.
    const bodyStart = center(body);
    const dropPoint = center(inner);
    await driver.request("mouseMove", { ...bodyStart });
    await driver.request("mouseDown", { ...bodyStart });
    await driver.request("mouseMove", { x: bodyStart.x + 12, y: bodyStart.y, button: "left" });
    await driver.request("mouseMove", { ...dropPoint, button: "left" });
    await driver.request("mouseUp", { ...dropPoint });
    expect(await hasView("dnd-file-preview")).toBe(false);
    expect((await readTelemetry()).drops).toHaveLength(0);

    // 3. Dragging the handle: 4px stays idle, >= 6px mounts preview, 15 moves trigger 0 re-renders,
    //    drop over nested tab-only DropZone falls through to outer-file DropZone with exact localPoint,
    //    and Pressable onPress is suppressed.
    const from = center(handle);
    await driver.request("mouseMove", { ...from });
    await driver.request("mouseDown", { ...from });
    await driver.request("mouseMove", { x: from.x + 4, y: from.y, button: "left" });
    expect(await hasView("dnd-file-preview")).toBe(false);

    await driver.request("mouseMove", { x: from.x + 10, y: from.y, button: "left" });
    await expect.poll(() => hasView("dnd-file-preview"), { timeout: 5_000 }).toBe(true);

    for (let step = 1; step <= 15; step += 1) {
      await driver.request("mouseMove", {
        x: Math.round(from.x + 10 + ((dropPoint.x - from.x - 10) * step) / 15),
        y: Math.round(from.y + ((dropPoint.y - from.y) * step) / 15),
        button: "left",
      });
    }
    // Verify the Reanimated SharedValue moved the floating overlay preview to the pointer.
    await expect
      .poll(
        async () => {
          const preview = await boxOf("dnd-overlay-preview");
          return Math.abs(preview.x - dropPoint.x) <= 4 && Math.abs(preview.y - dropPoint.y) <= 4;
        },
        { timeout: 5_000 },
      )
      .toBe(true);
    await driver.request("mouseUp", { ...dropPoint });

    await expect.poll(async () => (await readTelemetry()).drops.length, { timeout: 5_000 }).toBe(1);
    const telemetry = await readTelemetry();
    expect(telemetry.handlePresses).toBe(1);
    expect(telemetry.previewRenders).toBe(1);
    expect(telemetry.siblingRenders).toBe(1);
    expect(telemetry.drops[0]?.zone).toBe("outer-file");
    expect(telemetry.drops[0]?.payload).toEqual({
      kind: "workspace-file",
      serverId: "srv-gpui",
      workspaceId: "ws-1",
      path: "src/dnd/pointer-driver.gpui.tsx",
      selection: { kind: "whole_file" },
    });
    expect(
      Math.abs(telemetry.drops[0]!.localPoint.x - (dropPoint.x - outer.x)),
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(telemetry.drops[0]!.localPoint.y - (dropPoint.y - outer.y)),
    ).toBeLessThanOrEqual(2);
  },
  30_000,
);

test.skipIf(!endpoint || !dndScene)(
  "nested DropZone, ScrollScope target, and Escape cancel mid-drag work on the real GPUI binary",
  async () => {
    const tab = await boxOf("dnd-tab-source");
    const inner = await boxOf("dnd-inner-drop");
    const scrollVisible = await boxOf("dnd-scroll-visible");
    const before = await readTelemetry();

    // 1. Drag tab onto nested inner-tab DropZone (suppresses Pressable onPress).
    const tabStart = center(tab);
    const innerTarget = center(inner);
    await driver.request("mouseMove", { ...tabStart });
    await driver.request("mouseDown", { ...tabStart });
    await driver.request("mouseMove", { x: tabStart.x + 10, y: tabStart.y, button: "left" });
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(true);
    await driver.request("mouseMove", { ...innerTarget, button: "left" });
    await driver.request("mouseUp", { ...innerTarget });

    await expect
      .poll(async () => (await readTelemetry()).drops.length, { timeout: 5_000 })
      .toBe(before.drops.length + 1);
    const afterInner = await readTelemetry();
    const innerDrop = afterInner.drops.at(-1)!;
    expect(innerDrop.zone).toBe("inner-tab");
    expect(innerDrop.payload).toEqual({
      kind: "workspace-tab",
      paneId: "pane-left",
      tabId: "tab-42",
    });
    expect(Math.abs(innerDrop.localPoint.x - (innerTarget.x - inner.x))).toBeLessThanOrEqual(2);
    expect(Math.abs(innerDrop.localPoint.y - (innerTarget.y - inner.y))).toBeLessThanOrEqual(2);
    expect(afterInner.tabPresses).toBe(before.tabPresses);

    // 2. Drag tab onto DropZone inside ScrollScope, and verify clipped ScrollScope child rejects drops.
    const scroller = await boxOf("dnd-scroll-container");
    const scrollTarget = center(scrollVisible);
    await driver.request("mouseMove", { ...tabStart });
    await driver.request("mouseDown", { ...tabStart });
    await driver.request("mouseMove", { x: tabStart.x + 10, y: tabStart.y, button: "left" });
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(true);
    await driver.request("mouseMove", { ...scrollTarget, button: "left" });
    await driver.request("mouseUp", { ...scrollTarget });

    await expect
      .poll(async () => (await readTelemetry()).drops.length, { timeout: 5_000 })
      .toBe(before.drops.length + 2);
    expect((await readTelemetry()).drops.at(-1)?.zone).toBe("scroll-visible");

    const clippedPoint = {
      x: Math.round(scroller.x + scroller.width / 2),
      y: Math.round(scroller.y + scroller.height + 160),
    };
    const cancelsBeforeClip = (await readTelemetry()).cancels;
    await driver.request("mouseMove", { ...tabStart });
    await driver.request("mouseDown", { ...tabStart });
    await driver.request("mouseMove", { x: tabStart.x + 10, y: tabStart.y, button: "left" });
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(true);
    await driver.request("mouseMove", { ...clippedPoint, button: "left" });
    await driver.request("mouseUp", { ...clippedPoint });
    await expect
      .poll(async () => (await readTelemetry()).cancels, { timeout: 5_000 })
      .toBe(cancelsBeforeClip + 1);
    expect((await readTelemetry()).drops.length).toBe(before.drops.length + 2);

    // 3. Escape mid-drag cancels without calling onDrop.
    const cancelsBefore = (await readTelemetry()).cancels;
    await driver.request("mouseMove", { ...tabStart });
    await driver.request("mouseDown", { ...tabStart });
    await driver.request("mouseMove", { x: tabStart.x + 10, y: tabStart.y, button: "left" });
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(true);
    await driver.request("mouseMove", { ...innerTarget, button: "left" });
    await driver.pressKey("escape");
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(false);
    await driver.request("mouseUp", { ...innerTarget });

    await expect
      .poll(async () => (await readTelemetry()).cancels, { timeout: 5_000 })
      .toBe(cancelsBefore + 1);
    const afterEscape = await readTelemetry();
    expect(afterEscape.drops.length).toBe(before.drops.length + 2);
    expect(afterEscape.tabPresses).toBe(before.tabPresses);
  },
  30_000,
);
