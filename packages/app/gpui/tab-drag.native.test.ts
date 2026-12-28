import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Drags tabs in the compiled GPUI app. It proves what the unit tests cannot: that the renderer
// reports a drop before the dragged view's drag end, so the tab lands instead of snapping back.
// It rearranges tabs, so point the app's isolated daemon at a disposable workspace, listed first
// in the sidebar, and start from a single pane.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const tabDragScene = process.env.PASEO_GPUI_TEST_SCENE === "tab-drag";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !tabDragScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

interface Point {
  x: number;
  y: number;
}

interface Box {
  id: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The visible views whose testID matches, in window coordinates. */
async function boxes(matches: (testID: string) => boolean): Promise<Box[]> {
  const ids = new Set((await driver.nodes()).map((node) => node.testID).filter(matches));
  const found = await Promise.all(
    [...ids].map(async (id) => {
      const [match] = await driver.query("testID", id);
      if (!match?.frame) return null;
      const { x, y, width, height } = match.frame;
      return { id, left: x, top: y, width, height };
    }),
  );
  return found.filter((view): view is Box => view !== null && view.width > 0 && view.height > 0);
}

const panes = () => boxes((id) => id.startsWith("workspace-pane-"));

function contains(pane: Box, view: Box): boolean {
  const x = view.left + view.width / 2;
  const y = view.top + view.height / 2;
  return (
    x >= pane.left && x < pane.left + pane.width && y >= pane.top && y < pane.top + pane.height
  );
}

/** Tab ids per pane, panes read left to right and tabs in rail order. */
async function tabsByPane(): Promise<string[][]> {
  // Tab chips only: their ghost, tooltip and modified dot share the prefix.
  const tabs = await boxes(
    (id) => id.startsWith("workspace-tab-") && !/^workspace-tab-(drag|tooltip|modified)-/.test(id),
  );
  return (await panes())
    .sort((a, b) => a.left - b.left)
    .map((pane) =>
      tabs
        .filter((tab) => contains(pane, tab))
        .sort((a, b) => a.left - b.left)
        .map((tab) => tab.id),
    );
}

/** The first visible view that matches, as returned by the read that found it. */
async function boxOf(matches: (testID: string) => boolean, timeout = 1_000): Promise<Box> {
  return vi.waitFor(
    async () => {
      const [found] = await boxes(matches);
      if (!found) throw new Error("No matching view is visible yet");
      return found;
    },
    { timeout },
  );
}

const withTestID = (testID: string) => (id: string) => id === testID;

const center = (target: Box): Point => ({
  x: target.left + target.width / 2,
  y: target.top + target.height / 2,
});

/** Drags from one point to another, waiting for `previewTestID` before releasing (or cancelling with Escape). */
async function drag(
  from: Point,
  to: Point,
  options: { previewTestID?: string; cancelWithEscape?: boolean } = {},
): Promise<void> {
  const previewTestID = options.previewTestID ?? "split-drop-preview";
  await driver.request("mouseMove", { ...from });
  await driver.request("mouseDown", { ...from });
  for (let step = 1; step <= 10; step += 1) {
    await driver.request("mouseMove", {
      x: from.x + ((to.x - from.x) * step) / 10,
      y: from.y + ((to.y - from.y) * step) / 10,
      button: "left",
    });
  }
  await expect
    .poll(async () => {
      await driver.request("mouseMove", { ...to, button: "left" });
      return (await boxes((id) => id === previewTestID)).length;
    })
    .toBeGreaterThan(0);
  if (options.cancelWithEscape) {
    await driver.pressKey("escape");
    await expect.poll(async () => (await boxes((id) => id === previewTestID)).length).toBe(0);
  }
  await driver.request("mouseUp", { ...to });
}

/** Opens the first workspace and returns its one pane's tabs, at least two of them. */
async function openTwoTabs(): Promise<string[]> {
  // A fresh profile opens with the sidebar closed (translated offscreen while staying mounted).
  // `header-sidebar-pill` is only rendered while the sidebar is collapsed.
  const hasVisible = async (testID: string) =>
    (await boxes((id) => id === testID)).some((box) => box.left >= 0 && box.top >= 0);
  await expect
    .poll(
      async () =>
        (await hasVisible("sidebar-global-new-workspace")) ||
        (await hasVisible("header-sidebar-pill")) ||
        (await hasVisible("menu-button")),
      { timeout: 15_000 },
    )
    .toBe(true);
  if (
    (await hasVisible("header-sidebar-pill")) ||
    !(await hasVisible("sidebar-global-new-workspace"))
  ) {
    await driver.clickAt(center(await boxOf(withTestID("menu-button"))));
  }
  const row = await vi.waitFor(
    async () => {
      const found = (await boxes((id) => id.startsWith("sidebar-workspace-row-"))).find(
        (box) => box.left >= 0 && box.top >= 0,
      );
      if (!found) throw new Error("No on-screen sidebar workspace row yet");
      return found;
    },
    { timeout: 15_000 },
  );
  await driver.clickAt(center(row));
  await expect.poll(async () => (await panes()).length, { timeout: 15_000 }).toBe(1);

  const tabs = async () => (await tabsByPane())[0] ?? [];
  await expect.poll(async () => (await tabs()).length, { timeout: 15_000 }).toBeGreaterThan(0);
  while ((await tabs()).length < 2) {
    const before = await tabs();
    await driver.pressKey("secondary-shift-a");
    await expect.poll(tabs).not.toEqual(before);
  }
  return tabs();
}

test.skipIf(!endpoint || !tabDragScene)(
  "a dragged tab reorders in-strip, splits a pane edge, moves across panes, and cancels cleanly on Escape",
  async () => {
    const tabs = await openTwoTabs();
    const dragged = tabs.at(-1)!;
    const staying = tabs.slice(0, -1);
    const first = staying[0]!;

    // 1. Reorder within the same tab strip: drag last tab before the first tab.
    const firstBox = await boxOf(withTestID(first));
    await drag(
      center(await boxOf(withTestID(dragged))),
      { x: firstBox.left + 4, y: center(firstBox).y },
      { previewTestID: "workspace-tabs-scroll-insertion-indicator" },
    );
    await expect.poll(tabsByPane).toEqual([[dragged, ...staying]]);

    // 2. Escape mid-drag cancels without splitting the pane.
    const onlyBeforeEscape = (await panes())[0]!;
    await drag(
      center(await boxOf(withTestID(dragged))),
      { x: onlyBeforeEscape.left + onlyBeforeEscape.width - 20, y: center(onlyBeforeEscape).y },
      { cancelWithEscape: true },
    );
    await expect.poll(tabsByPane).toEqual([[dragged, ...staying]]);

    // 3. Split on right pane edge -> creates a second pane with `dragged`.
    const only = (await panes())[0]!;
    await drag(center(await boxOf(withTestID(dragged))), {
      x: only.left + only.width - 20,
      y: center(only).y,
    });
    await expect.poll(tabsByPane).toEqual([staying, [dragged]]);

    // 4. Cross-pane tab-strip drop: drag `dragged` from the right pane back into the left pane's strip at slot 0.
    const leftFirstBox = await boxOf(withTestID(first));
    await drag(
      center(await boxOf(withTestID(dragged))),
      { x: leftFirstBox.left + 4, y: center(leftFirstBox).y },
      { previewTestID: "workspace-tabs-scroll-insertion-indicator" },
    );
    await expect.poll(tabsByPane).toEqual([[dragged, ...staying]]);

    // 5. Split again and move back by dropping on the left pane's center body.
    const singleAgain = (await panes())[0]!;
    await drag(center(await boxOf(withTestID(dragged))), {
      x: singleAgain.left + singleAgain.width - 20,
      y: center(singleAgain).y,
    });
    await expect.poll(tabsByPane).toEqual([staying, [dragged]]);

    const left = (await panes()).sort((a, b) => a.left - b.left)[0]!;
    await drag(center(await boxOf(withTestID(dragged))), center(left));
    await expect.poll(tabsByPane).toEqual([[...staying, dragged]]);
  },
  90_000,
);
