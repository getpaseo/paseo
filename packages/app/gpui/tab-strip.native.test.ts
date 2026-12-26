import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";
import { SPLIT_STRIPS } from "./tab-strip-regression-scene";

// Runs the daemon-free tab strip scene in the compiled GPUI app. Bundle
// tab-strip-regression.fixture.js, start the driver-enabled binary with RN_GPUI_BUNDLE pointing at
// it, and pass its loopback URL and token here.
//
// Only Yoga can reproduce this: React Native lays out with `YGErrataAll`, where a `flexGrow` child
// takes the free space of a content-sized parent up to its `maxWidth`. CSS flexbox does not, so the
// browser tests of the same component pass either way.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const tabStripScene = process.env.PASEO_GPUI_TEST_SCENE === "tab-strip";
const screenshotName = process.env.PASEO_GPUI_TEST_SHOT_NAME ?? "after";
const screenshotDirectory = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/tab-strip");

const TAB_MIN_WIDTH = 64;
const TAB_MAX_WIDTH = 160;
/** The margin on each side of a chip, summed between two chips. */
const TAB_GAP = 4;
/** How long the app has to draw and measure the layout a check expects. */
const LAYOUT_WAIT = { timeout: 5_000 };

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !tabStripScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

/**
 * Polls for a drawn `testID` whose box, in window coordinates, `accepts`. Returns the element and box
 * that the successful observation saw.
 */
async function drawn(testID: string, accepts: (box: Box) => boolean = () => true) {
  return vi.waitFor(async () => {
    // Exact, because `strip-split` is also the start of `strip-splitwide`.
    for (const { tag, frame } of await driver.query("testID", testID, { exact: true })) {
      if (frame && accepts(frame)) return { tag, box: frame };
    }
    throw new Error(`${testID} is not drawn where expected`);
  }, LAYOUT_WAIT);
}

/** One snapshot of the node tree, which also has the chips scrolled out of view. */
async function chipWidths<Tab extends string>(strip: string, tabs: readonly Tab[]) {
  const nodes = await driver.nodes();
  const entries = tabs.map((tab) => {
    const node = nodes.find((item) => item.testID === `workspace-tab-${strip}-${tab}`);
    return [tab, node?.frame[2] ?? 0] as const;
  });
  return Object.fromEntries(entries) as Record<Tab, number>;
}

/** The short chips hug their labels, down to the minimum pill and no further. */
function expectContentWidths(widths: Record<"hi" | "files" | "changes", number>): void {
  expect(widths.hi).toBeCloseTo(TAB_MIN_WIDTH, 0);
  expect(widths.files).toBeGreaterThanOrEqual(TAB_MIN_WIDTH);
  expect(widths.files).toBeLessThan(100);
  expect(widths.changes).toBeGreaterThan(widths.files);
  expect(widths.changes).toBeLessThan(120);
}

/** The box of the `testID` drawn inside one strip, for the IDs every strip repeats. */
async function drawnIn(strip: Box, testID: string): Promise<Box> {
  const match = await drawn(testID, (box) => box.y >= strip.y && box.y < strip.y + strip.height);
  return match.box;
}

/**
 * Reads every workspace view's box in one query, so boxes compared with each other come from the
 * same layout pass. Returns a lookup for the views drawn inside `strip`.
 */
async function snapshotIn(strip: Box) {
  const views = await driver.query("testID", "workspace-");
  return (testID: string): Box => {
    for (const { testID: id, frame } of views) {
      if (id !== testID || !frame) continue;
      if (frame.y >= strip.y && frame.y < strip.y + strip.height) return frame;
    }
    throw new Error(`${testID} is not drawn in the strip`);
  };
}

/** `inner` lies within `outer`, give or take the pixel grid. */
function expectWithin(inner: Box, outer: Box): void {
  expect(inner.x).toBeGreaterThanOrEqual(outer.x - 1);
  expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 1);
}

async function saveScreenshot(): Promise<void> {
  mkdirSync(screenshotDirectory, { recursive: true });
  writeFileSync(
    path.join(screenshotDirectory, `${screenshotName}.png`),
    (await driver.captureWindow()).bytes,
  );
}

test.skipIf(!endpoint || !tabStripScene)(
  "chips in a fitting row take their content width between the minimum and maximum",
  async () => {
    try {
      await vi.waitFor(async () => {
        const widths = await chipWidths("fit", ["hi", "files", "changes", "long", "loading"]);
        expectContentWidths(widths);
        expect(widths.long).toBeCloseTo(TAB_MAX_WIDTH, 0);
        // The loading chip hugs its skeleton.
        expect(widths.loading).toBeGreaterThan(TAB_MIN_WIDTH);
        expect(widths.loading).toBeLessThan(TAB_MAX_WIDTH);
      }, LAYOUT_WAIT);
    } finally {
      // Also on failure, so a failing run leaves the picture of what was painted.
      await saveScreenshot();
    }
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "the close button and modified dot stay inside the chip they belong to",
  async () => {
    for (const tab of ["hi", "changes", "long"]) {
      const chip = await drawn(`workspace-tab-fit-${tab}`);
      // The close button is drawn only over the hovered chip.
      await driver.hover(chip.tag);
      const close = await drawn(`workspace-new-tab-close-fit-${tab}`);
      expectWithin(close.box, chip.box);
      expect(close.box.x).toBeGreaterThan(chip.box.x + chip.box.width / 2);
    }
    const chip = await drawn("workspace-tab-fit-changes");
    const dot = await drawn("workspace-tab-modified-fit-changes");
    expectWithin(dot.box, chip.box);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "chips in the horizontal scroll view take their content width and scroll into view",
  async () => {
    await vi.waitFor(async () => {
      const widths = await chipWidths("scroll", ["hi", "files", "changes", "long"]);
      expectContentWidths(widths);
      expect(widths.long).toBeCloseTo(TAB_MAX_WIDTH, 0);
    }, LAYOUT_WAIT);

    const strip = await drawn("strip-scroll");
    const first = await drawn("workspace-tab-scroll-hi");
    await driver.request("scroll", { tag: first.tag, dx: -2_000, dy: 0 });
    const last = await drawn(
      "workspace-tab-scroll-other",
      (box) => box.x + box.width <= strip.box.x + strip.box.width + 1,
    );
    expectWithin(last.box, strip.box);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "long chips shrink in a tight row and leave the add button inside it",
  async () => {
    await vi.waitFor(async () => {
      const widths = await chipWidths("tight", ["hi", "long", "longer"]);
      expect(widths.hi).toBeCloseTo(TAB_MIN_WIDTH, 0);
      for (const width of [widths.long, widths.longer]) {
        expect(width).toBeGreaterThanOrEqual(TAB_MIN_WIDTH);
        expect(width).toBeLessThan(TAB_MAX_WIDTH - 10);
      }
    }, LAYOUT_WAIT);

    const strip = await drawn("strip-tight");
    const row = await drawnIn(strip.box, "workspace-tabs-scroll");
    expectWithin(await drawnIn(strip.box, "workspace-new-tab-button"), row);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene).each(SPLIT_STRIPS)(
  "a narrow split pane fits its chips and add button beside the pane actions: $name",
  async ({ name, tabs, cap }) => {
    const strip = (await drawn(`strip-${name}`, (box) => box.height > 0)).box;
    await vi.waitFor(async () => {
      const boxOf = await snapshotIn(strip);
      const row = boxOf("workspace-tabs-scroll");
      const add = boxOf("workspace-new-tab-button");
      const maximize = boxOf("workspace-maximize-pane");
      expectWithin(add, row);
      expect(add.x + add.width).toBeLessThanOrEqual(maximize.x);

      let previousEnd = row.x;
      const widths: number[] = [];
      for (const tab of tabs) {
        const chip = boxOf(`workspace-tab-${name}-${tab}`);
        expect(chip.width).toBeGreaterThanOrEqual(TAB_MIN_WIDTH - 0.5);
        expect(chip.width).toBeLessThanOrEqual(cap + 0.5);
        expect(chip.x).toBeGreaterThanOrEqual(previousEnd + TAB_GAP - 1);
        previousEnd = chip.x + chip.width;
        widths.push(chip.width);
      }
      // A long title takes the whole share.
      expect(Math.max(...widths)).toBeCloseTo(cap, 0);
      expect(previousEnd).toBeLessThanOrEqual(add.x);
    }, LAYOUT_WAIT);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "a press anywhere on a chip selects its tab",
  async () => {
    const selected = await drawn("selected-tab");
    // The minimum pill, and the far side of a chip at the maximum, short of its close button.
    for (const { tab, fromRight } of [
      { tab: "fit-hi", fromRight: TAB_MIN_WIDTH / 2 },
      { tab: "fit-long", fromRight: 56 },
    ]) {
      const chip = (await drawn(`workspace-tab-${tab}`)).box;
      await driver.clickAt({ x: chip.x + chip.width - fromRight, y: chip.y + chip.height / 2 });
      await vi.waitFor(async () => {
        expect(await driver.getText(selected.tag)).toBe(tab);
      }, LAYOUT_WAIT);
    }
  },
  30_000,
);
