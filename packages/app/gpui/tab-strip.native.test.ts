import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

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

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !tabStripScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 800 });
});

afterAll(() => driver?.close());

/** A drawn element's box in window coordinates, once it is drawn. */
async function frame(testID: string) {
  await expect.poll(async () => (await driver.query("testID", testID)).length).toBeGreaterThan(0);
  const [match] = await driver.query("testID", testID);
  return match!.frame!;
}

/** Read from the node tree, which also has the chips scrolled out of view. */
async function chipWidths<Tab extends string>(strip: string, tabs: readonly Tab[]) {
  const entries = await Promise.all(
    tabs.map(async (tab) => {
      const node = await driver.nodeWithId(`workspace-tab-${strip}-${tab}`, true);
      return [tab, node.frame![2]] as const;
    }),
  );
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

test.skipIf(!endpoint || !tabStripScene)(
  "chips in a fitting row take their content width between the minimum and maximum",
  async () => {
    const widths = await chipWidths("fit", ["hi", "files", "changes", "long", "loading"]);
    // Saved before the assertions so a failing run still leaves the picture of what was painted.
    mkdirSync(screenshotDirectory, { recursive: true });
    writeFileSync(
      path.join(screenshotDirectory, `${screenshotName}.png`),
      (await driver.captureWindow()).bytes,
    );

    expectContentWidths(widths);
    expect(widths.long).toBeCloseTo(TAB_MAX_WIDTH, 0);
    // Padding, icon, gap, and the 96px skeleton.
    expect(widths.loading).toBeCloseTo(130, 0);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "the close button and modified dot stay inside the chip they belong to",
  async () => {
    for (const tab of ["hi", "changes", "long"]) {
      const chip = await frame(`workspace-tab-fit-${tab}`);
      // The close button is drawn only over the hovered chip.
      await driver.hover((await driver.nodeWithId(`workspace-tab-fit-${tab}`)).tag);
      const close = await frame(`workspace-new-tab-close-fit-${tab}`);
      // `right: 4`, give or take the pixel grid.
      const inset = chip.x + chip.width - (close.x + close.width);
      expect(inset).toBeGreaterThanOrEqual(3);
      expect(inset).toBeLessThanOrEqual(5);
    }
    const chip = await frame("workspace-tab-fit-changes");
    const dot = await frame("workspace-tab-modified-fit-changes");
    expect(dot.x).toBeGreaterThan(chip.x);
    expect(dot.x + dot.width).toBeLessThanOrEqual(chip.x + chip.width);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "chips in the horizontal scroll view take their content width",
  async () => {
    const widths = await chipWidths("scroll", ["hi", "files", "changes", "long"]);

    expectContentWidths(widths);
    expect(widths.long).toBeCloseTo(TAB_MAX_WIDTH, 0);
  },
  30_000,
);

test.skipIf(!endpoint || !tabStripScene)(
  "long chips shrink in a tight row and leave the add button inside it",
  async () => {
    const widths = await chipWidths("tight", ["hi", "long", "longer"]);

    expect(widths.hi).toBeCloseTo(TAB_MIN_WIDTH, 0);
    for (const width of [widths.long, widths.longer]) {
      expect(width).toBeGreaterThanOrEqual(TAB_MIN_WIDTH);
      expect(width).toBeLessThan(TAB_MAX_WIDTH - 10);
    }
    const strip = await frame("strip-tight");
    const addButtons = await driver.query("testID", "workspace-new-tab-button");
    const tightAddButton = addButtons
      .map((match) => match.frame!)
      .find((box) => box.y >= strip.y && box.y < strip.y + strip.height)!;
    expect(tightAddButton.x + tightAddButton.width).toBeLessThanOrEqual(strip.x + strip.width + 1);
  },
  30_000,
);
