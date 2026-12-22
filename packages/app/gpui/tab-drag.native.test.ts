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

/** Presses where the view is on screen, as a pointer does. */
async function click(target: Box): Promise<void> {
  const at = center(target);
  await driver.request("mouseMove", { ...at });
  await driver.request("mouseDown", { ...at });
  await driver.request("mouseUp", { ...at });
}

/** Drags from one point to another, releasing once the drop preview shows. */
async function drag(from: Point, to: Point): Promise<void> {
  await driver.request("mouseMove", { ...from });
  await driver.request("mouseDown", { ...from });
  for (let step = 1; step <= 10; step += 1) {
    await driver.request("mouseMove", {
      x: from.x + ((to.x - from.x) * step) / 10,
      y: from.y + ((to.y - from.y) * step) / 10,
      button: "left",
    });
  }
  // Drop zones mount once React has rendered the drag; a release before that lands on nothing.
  await expect
    .poll(async () => {
      await driver.request("mouseMove", { ...to, button: "left" });
      return (await boxes((id) => id === "split-drop-preview")).length;
    })
    .toBeGreaterThan(0);
  await driver.request("mouseUp", { ...to });
}

/** Opens the first workspace and returns its one pane's tabs, at least two of them. */
async function openTwoTabs(): Promise<string[]> {
  // A fresh profile opens with the sidebar closed. Rows load after the sidebar opens, so an open
  // sidebar is recognised by its own controls.
  const has = async (testID: string) => (await boxes((id) => id === testID)).length > 0;
  await expect
    .poll(async () => (await has("sidebar-global-new-workspace")) || (await has("menu-button")), {
      timeout: 15_000,
    })
    .toBe(true);
  if (!(await has("sidebar-global-new-workspace"))) {
    await click(await boxOf(withTestID("menu-button")));
  }
  await click(await boxOf((id) => id.startsWith("sidebar-workspace-row-"), 15_000));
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
  "a dragged tab lands where it is dropped, on a pane edge and back on the pane",
  async () => {
    const tabs = await openTwoTabs();
    const dragged = tabs.at(-1)!;
    const staying = tabs.slice(0, -1);

    const only = (await panes())[0]!;
    await drag(center(await boxOf(withTestID(dragged))), {
      x: only.left + only.width - 20,
      y: center(only).y,
    });
    await expect.poll(tabsByPane).toEqual([staying, [dragged]]);

    const left = (await panes()).sort((a, b) => a.left - b.left)[0]!;
    await drag(center(await boxOf(withTestID(dragged))), center(left));
    await expect.poll(tabsByPane).toEqual([[...staying, dragged]]);
  },
  60_000,
);
