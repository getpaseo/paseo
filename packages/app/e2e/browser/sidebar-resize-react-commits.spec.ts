import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { composerLocator } from "../support/helpers/composer";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  readReactCommits,
  readReactRenders,
  recordReactRenders,
  resetReactRenders,
} from "../support/helpers/react-renders";
import { seedDockedSidebarWidth } from "../support/helpers/sidebar-footer-overflow";
import { seedSidebarFooterPreferences } from "../support/helpers/sidebar-nav-settings";
import { installUsageReportsFixture } from "../support/helpers/usage-reports";
import {
  claudeAndCodexReports,
  expectPinnedUsage,
  pressSidebarOuterEdge,
} from "../support/helpers/usage-sidebar-item";

/*
 * Dragging the left sidebar changes the width of the Usage item and of the whole center column at
 * every pointer step. Anything that copies a measured width into React state would re-render at
 * every step: the Usage item, the pane tree, the composer dock, the chat scrollbar. Each should
 * render only when what it shows changes, and the drag should still end on the right layout.
 */

const DRAG_STEPS = 80;
const START_WIDTH = 300;
const FITS_LABELS = ["31% 5h", "54% wk", "7% 5h", "12% wk"];
const FITS_VALUES = ["31%", "54%", "7%", "12%"];
const COUNTED_COMPONENTS = ["UsageItemButton", "SplitNodeView", "ComposerDock", "OverlayScrollbar"];

/** Moves the sidebar's edge a few pixels per painted frame, the way a pointer drag does. */
async function dragSidebarEdgeBy(page: Page, distance: number): Promise<void> {
  const start = await pressSidebarOuterEdge(page);
  for (let step = 1; step <= DRAG_STEPS; step += 1) {
    await page.mouse.move(start.x + (distance * step) / DRAG_STEPS, start.y);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  }
  await page.mouse.up();
}

/** Set PASEO_QA_SCREENSHOT_DIR to keep a screenshot of the settled layout after each drag. */
async function qaScreenshot(page: Page, name: string): Promise<void> {
  const directory = process.env.PASEO_QA_SCREENSHOT_DIR;
  if (!directory) return;
  await page.waitForTimeout(600);
  await page.addStyleTag({ content: ".__expo_fast_refresh { display: none !important; }" });
  await page.screenshot({ path: path.join(directory, `${name}.png`) });
}

interface DragCost {
  /** React commits other than the dev server's own loading indicator. */
  appCommits: number;
  renders: Record<string, number>;
}

async function measureDrag(page: Page, distance: number): Promise<DragCost> {
  await resetReactRenders(page);
  await dragSidebarEdgeBy(page, distance);
  const renders = await readReactRenders(page);
  const commits = await readReactCommits(page);
  return { appCommits: commits - (renders.DevLoadingView ?? 0), renders };
}

test("a sidebar drag does not re-render the usage item, pane tree, composer or chat scrollbar at every step", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await recordReactRenders(page);
  await installUsageReportsFixture(page, { lists: [() => claudeAndCodexReports()] });
  await seedSidebarFooterPreferences(page, [{ key: "usage", visible: true }]);
  await seedDockedSidebarWidth(page, START_WIDTH);
  await page.setViewportSize({ width: 1440, height: 900 });
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "sidebar-resize-",
    title: "Sidebar resize",
    initialPrompt: "Write a long answer with **markdown**, a list, and `code`.",
    model: "e2e-fast-stream",
  });
  try {
    await openAgentRoute(page, { workspaceId: agent.workspaceId, agentId: agent.agentId });
    await expect(page.getByTestId("assistant-message").first()).toBeVisible({ timeout: 60_000 });
    await expect(composerLocator(page)).toBeVisible();
    // A second pane puts the panes in a group, whose resize handle reads the group's size.
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    await expect(
      page.getByTestId("workspace-split-resize-handle").filter({ visible: true }),
    ).toHaveCount(1);
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expectPinnedUsage(page, FITS_LABELS);

    // Zero renders during a drag only means something if the recorder sees these components render.
    const mounted = await readReactRenders(page);
    for (const component of COUNTED_COMPONENTS) {
      expect(mounted[component] ?? 0, `${component} renders while mounting`).toBeGreaterThan(0);
    }

    const wider = await measureDrag(page, 240);
    await expectPinnedUsage(page, FITS_LABELS);
    await qaScreenshot(page, "wider");
    const backToStart = await measureDrag(page, -240);
    await expectPinnedUsage(page, FITS_LABELS);
    await qaScreenshot(page, "back-to-start");
    const narrower = await measureDrag(page, -150);
    await expectPinnedUsage(page, FITS_VALUES);
    await qaScreenshot(page, "narrower");

    const drags = { wider, backToStart, narrower };
    for (const [name, cost] of Object.entries(drags)) {
      const { renders } = cost;
      test.info().annotations.push({
        type: `drag ${name}`,
        description: `${cost.appCommits} commits; UsageItemButton ${renders.UsageItemButton ?? 0}, SplitNodeView ${renders.SplitNodeView ?? 0}, ComposerDock ${renders.ComposerDock ?? 0}, OverlayScrollbar ${renders.OverlayScrollbar ?? 0}`,
      });
    }
    for (const [name, cost] of Object.entries(drags)) {
      // Presses, releases and the layout change itself render a few times; one per step is 80.
      for (const component of COUNTED_COMPONENTS) {
        expect(
          cost.renders[component] ?? 0,
          `${component} renders while dragging ${name}`,
        ).toBeLessThan(10);
      }
    }
  } finally {
    await agent.cleanup();
  }
});
