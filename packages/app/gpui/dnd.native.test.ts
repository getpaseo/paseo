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

interface Point {
  x: number;
  y: number;
}

interface Telemetry {
  drops: Array<{
    zone: string;
    payload: Record<string, unknown>;
    localPoint: Point;
  }>;
  cancels: number;
  handlePresses: number;
  bodyPresses: number;
  tabPresses: number;
  sidebarPresses: string[];
  previewRenders: number;
  siblingRenders: number;
  sortableReorders: number;
  sortableOrder: string[];
  sidebarReorders: number;
  sidebarOrder: string[];
  unhandledEscapes: number;
}

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !dndScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

async function boxOf(testID: string, options?: { includeHidden?: boolean }): Promise<Box> {
  return vi.waitFor(
    async () => {
      for (const match of await driver.query("testID", testID, {
        exact: true,
        includeHidden: options?.includeHidden,
      })) {
        if (match.frame && match.frame.width > 0 && match.frame.height > 0) {
          return match.frame;
        }
      }
      throw new Error(`${testID} has no laid-out frame yet`);
    },
    { timeout: 5_000 },
  );
}

const center = (box: Box): Point => ({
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

async function startTabDrag(from: Point): Promise<void> {
  await driver.request("mouseMove", { ...from });
  await driver.request("mouseDown", { ...from });
  await driver.request("mouseMove", { x: from.x + 10, y: from.y, button: "left" });
  await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(true);
}

async function dragSortablePointer(
  from: Point,
  thresholdY: number,
  targetY: number,
): Promise<void> {
  await driver.request("mouseMove", { ...from });
  await driver.request("mouseDown", { ...from });
  await driver.request("mouseMove", { x: from.x, y: thresholdY, button: "left" });
  // Wait for JS to arm the drag and attach native PointerDrag capture before moving/releasing.
  await expect.poll(() => hasView("dnd-overlay-preview"), { timeout: 5_000 }).toBe(true);
  await driver.request("mouseMove", { x: from.x, y: targetY, button: "left" });
  await expect
    .poll(
      async () => {
        const preview = await boxOf("dnd-overlay-preview");
        return Math.abs(preview.y - targetY) <= 4;
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  await driver.request("mouseUp", { x: from.x, y: targetY });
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
    const scroller = await boxOf("dnd-scroll-container");
    const scrollVisible = await boxOf("dnd-scroll-visible");
    const scrollClipped = await boxOf("dnd-scroll-clipped", { includeHidden: true });
    const before = await readTelemetry();
    const tabStart = center(tab);

    // 1. Drag tab onto nested inner-tab DropZone (suppresses Pressable onPress).
    const innerTarget = center(inner);
    await startTabDrag(tabStart);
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

    // 2. Drag tab onto visible ScrollScope DropZone, then verify clipped child center rejects drops.
    const scrollTarget = center(scrollVisible);
    await startTabDrag(tabStart);
    await driver.request("mouseMove", { ...scrollTarget, button: "left" });
    await driver.request("mouseUp", { ...scrollTarget });

    await expect
      .poll(async () => (await readTelemetry()).drops.length, { timeout: 5_000 })
      .toBe(before.drops.length + 2);
    expect((await readTelemetry()).drops.at(-1)?.zone).toBe("scroll-visible");

    const clippedPoint = center(scrollClipped);
    expect(clippedPoint.y).toBeGreaterThan(scroller.y + scroller.height);
    const cancelsBeforeClip = (await readTelemetry()).cancels;
    await startTabDrag(tabStart);
    await driver.request("mouseMove", { ...clippedPoint, button: "left" });
    await driver.request("mouseUp", { ...clippedPoint });
    await expect
      .poll(async () => (await readTelemetry()).cancels, { timeout: 5_000 })
      .toBe(cancelsBeforeClip + 1);
    expect((await readTelemetry()).drops.length).toBe(before.drops.length + 2);

    // 3. Escape mid-drag cancels without calling onDrop.
    const cancelsBeforeEscape = (await readTelemetry()).cancels;
    await startTabDrag(tabStart);
    await driver.request("mouseMove", { ...innerTarget, button: "left" });
    await driver.pressKey("escape");
    await expect.poll(() => hasView("dnd-tab-preview"), { timeout: 5_000 }).toBe(false);
    await driver.request("mouseUp", { ...innerTarget });

    await expect
      .poll(async () => (await readTelemetry()).cancels, { timeout: 5_000 })
      .toBe(cancelsBeforeEscape + 1);
    const afterEscape = await readTelemetry();
    expect(afterEscape.drops.length).toBe(before.drops.length + 2);
    expect(afterEscape.tabPresses).toBe(before.tabPresses);
  },
  30_000,
);

test.skipIf(!endpoint || !dndScene)(
  "SortableList DragHandle supports GPUI focus, keyboard lift/move/commit, blur cancel, and mouse reorder",
  async () => {
    const readLiveRegion = async () => {
      const [live] = await driver.query("testID", "gpui-sortable-live-region", {
        exact: true,
        includeHidden: true,
      });
      return live ? await driver.getText(live.tag) : "";
    };
    const handle1 = await boxOf("sortable-handle-s1");
    const blurBox = await boxOf("sortable-blur-target");

    // 1. Focus s1 handle, lift with Space, move down once, commit with Enter -> [s2, s1, s3].
    await driver.clickAt(center(handle1));
    await driver.pressKey("space");
    await expect.poll(readLiveRegion).toContain("Picked up");
    await driver.pressKey("down");
    await driver.pressKey("enter");
    await expect
      .poll(async () => (await readTelemetry()).sortableOrder, { timeout: 5_000 })
      .toEqual(["s2", "s1", "s3"]);

    // 2. Lift s2 handle, move down, then blur focus to another focusable view -> cancels without committing.
    const handle2 = await boxOf("sortable-handle-s2");
    await driver.clickAt(center(handle2));
    await driver.pressKey("space");
    await driver.pressKey("down");
    await driver.clickAt(center(blurBox));
    await expect.poll(readLiveRegion).toContain("cancelled");
    expect((await readTelemetry()).sortableOrder).toEqual(["s2", "s1", "s3"]);

    // 3. Lift s2 handle, move down, press Escape -> cancels reorder without letting Escape
    //    fall through to KeyboardRoot (second Escape reaches KeyboardRoot).
    const escapesBefore = (await readTelemetry()).unhandledEscapes;
    const handle2ForEsc = await boxOf("sortable-handle-s2");
    await driver.clickAt(center(handle2ForEsc));
    await driver.pressKey("space");
    await driver.pressKey("down");
    await driver.pressKey("escape");
    await expect.poll(readLiveRegion).toContain("cancelled");
    expect((await readTelemetry()).sortableOrder).toEqual(["s2", "s1", "s3"]);
    expect((await readTelemetry()).unhandledEscapes).toBe(escapesBefore);
    await driver.pressKey("escape");
    await expect
      .poll(async () => (await readTelemetry()).unhandledEscapes, { timeout: 5_000 })
      .toBe(escapesBefore + 1);

    // 4. Mouse drag s3 handle upward past s2 -> commits [s3, s2, s1].
    const handle3 = await boxOf("sortable-handle-s3");
    const topTarget = center(await boxOf("sortable-handle-s2"));
    const from3 = center(handle3);
    await dragSortablePointer(from3, from3.y - 10, topTarget.y - 4);
    await expect
      .poll(async () => (await readTelemetry()).sortableOrder, { timeout: 5_000 })
      .toEqual(["s3", "s2", "s1"]);
  },
  30_000,
);

test.skipIf(!endpoint || !dndScene)(
  "container DragHandle wrapping Pressable supports normal click and pointer drag reorder on GPUI",
  async () => {
    const row1 = await boxOf("sidebar-row-sb1");
    const row3 = await boxOf("sidebar-row-sb3");

    // 1. Plain click on the nested Pressable opens/activates the row without reordering.
    await driver.clickAt(center(row1));
    await expect
      .poll(async () => (await readTelemetry()).sidebarPresses, { timeout: 5_000 })
      .toEqual(["sb1"]);
    expect((await readTelemetry()).sidebarOrder).toEqual(["sb1", "sb2", "sb3"]);

    // 2. Dragging the nested Pressable past row 3 reorders [sb2, sb3, sb1] without firing a second press.
    const from = center(row1);
    const to = center(row3);
    await dragSortablePointer(from, from.y + 10, to.y + 4);

    await expect
      .poll(async () => (await readTelemetry()).sidebarOrder, { timeout: 5_000 })
      .toEqual(["sb2", "sb3", "sb1"]);
    expect((await readTelemetry()).sidebarPresses).toEqual(["sb1"]);
  },
  30_000,
);
