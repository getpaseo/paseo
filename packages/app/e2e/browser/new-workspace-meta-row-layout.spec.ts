import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  openNewWorkspaceComposer,
  openStartingRefPicker,
  selectWorkspaceIsolation,
  watchBrowserBranchSuggestions,
} from "../support/helpers/new-workspace";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const MANY_BRANCHES = Array.from(
  { length: 12 },
  (_, index) => `feat/branch-${String(index + 1).padStart(2, "0")}`,
);

interface PopoverFrameSample {
  t: number;
  opacity: number;
  top: number;
  left: number;
  width: number;
  height: number;
  rowCount: number;
  mainTop: number | null;
}

async function startPopoverFrameSampler(page: import("@playwright/test").Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as unknown as {
      __popoverFrames?: PopoverFrameSample[];
      __popoverSamplerStop?: () => void;
    };
    const samples: PopoverFrameSample[] = [];
    const start = performance.now();
    let stopped = false;
    let rafId = 0;
    const tick = () => {
      if (stopped) return;
      const el = document.querySelector<HTMLElement>('[data-testid="combobox-desktop-container"]');
      if (el) {
        const style = getComputedStyle(el);
        const opacity = Number.parseFloat(style.opacity || "1");
        const rect = el.getBoundingClientRect();
        const rows = el.querySelectorAll("[data-combobox-option-index]");
        const mainEl = el.querySelector<HTMLElement>(
          '[data-testid="new-workspace-ref-picker-branch-main"]',
        );
        samples.push({
          t: Math.round(performance.now() - start),
          opacity,
          top: Math.round(rect.top),
          left: Math.round(rect.left),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          rowCount: rows.length,
          mainTop: mainEl ? Math.round(mainEl.getBoundingClientRect().top) : null,
        });
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    win.__popoverFrames = samples;
    win.__popoverSamplerStop = () => {
      stopped = true;
      cancelAnimationFrame(rafId);
    };
  });
}

async function stopPopoverFrameSampler(
  page: import("@playwright/test").Page,
): Promise<PopoverFrameSample[]> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __popoverFrames?: PopoverFrameSample[];
      __popoverSamplerStop?: () => void;
    };
    win.__popoverSamplerStop?.();
    return win.__popoverFrames ?? [];
  });
}

test.describe("New workspace starting ref popover", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "new-workspace-layout-",
      repo: { branches: MANY_BRANCHES },
    });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("holds height on a cold first open, keeps tab height, and clamps to short viewports", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const branchWatch = await watchBrowserBranchSuggestions(page, { hold: true });

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: workspace.projectKey,
      projectDisplayName: workspace.projectDisplayName,
    });
    await selectWorkspaceIsolation(page, "worktree");

    // Branches prefetch before the user clicks the trigger, held here to verify cold-open stability.
    await branchWatch.waitForResponse();

    await startPopoverFrameSampler(page);
    await openStartingRefPicker(page);

    const popover = page.getByTestId("combobox-desktop-container");
    await expect(popover).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(80);
    const loadingBox = await popover.boundingBox();
    expect(loadingBox).not.toBeNull();

    branchWatch.release();
    await expect(page.getByTestId("new-workspace-ref-picker-branch-feat/branch-12")).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(60);
    const settledBox = await popover.boundingBox();
    expect(settledBox).not.toBeNull();

    const samples = await stopPopoverFrameSampler(page);
    const visibleSamples = samples.filter((s) => s.opacity > 0.9);
    expect(visibleSamples.length).toBeGreaterThan(0);

    const heights = visibleSamples.map((s) => s.height);
    const tops = visibleSamples.map((s) => s.top);
    const mainTops = visibleSamples
      .map((s) => s.mainTop)
      .filter((value): value is number => value !== null);

    expect(
      Math.max(...heights) - Math.min(...heights),
      `popover height shifted across visible frames: ${JSON.stringify(visibleSamples)}`,
    ).toBeLessThanOrEqual(1);
    expect(
      Math.max(...tops) - Math.min(...tops),
      `popover top shifted across visible frames: ${JSON.stringify(visibleSamples)}`,
    ).toBeLessThanOrEqual(1);
    expect(
      mainTops.length > 0 ? Math.max(...mainTops) - Math.min(...mainTops) : 0,
      `main row jumped vertically across visible frames: ${JSON.stringify(visibleSamples)}`,
    ).toBeLessThanOrEqual(1);

    // Switching to Pull requests keeps the same frame height.
    await page.getByTestId("new-workspace-ref-picker-tab-pull-requests").click();
    await page.waitForTimeout(60);
    const prBox = await popover.boundingBox();
    expect(prBox).not.toBeNull();
    expect(Math.abs(prBox!.height - settledBox!.height)).toBeLessThanOrEqual(1);

    // Close and reopen with prefetched branches already cached: rows must appear on the first visible frame.
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden({ timeout: 5_000 });
    await startPopoverFrameSampler(page);
    await openStartingRefPicker(page);
    await expect(page.getByTestId("new-workspace-ref-picker-branch-feat/branch-12")).toBeVisible({
      timeout: 10_000,
    });
    await page.waitForTimeout(60);
    const prefetchedSamples = await stopPopoverFrameSampler(page);
    const firstVisiblePrefetched = prefetchedSamples.find((s) => s.opacity > 0.9);
    expect(firstVisiblePrefetched).toBeDefined();
    expect(
      firstVisiblePrefetched!.rowCount,
      `expected prefetched branches on first visible frame: ${JSON.stringify(prefetchedSamples.slice(0, 6))}`,
    ).toBeGreaterThan(5);

    // Close and verify short viewport clamping keeps the popover inside the window.
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden({ timeout: 5_000 });
    await page.setViewportSize({ width: 1280, height: 500 });
    await openStartingRefPicker(page);
    await expect(popover).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(60);
    const shortBox = await popover.boundingBox();
    expect(shortBox).not.toBeNull();
    expect(shortBox!.y + shortBox!.height).toBeLessThanOrEqual(500);
  });
});
