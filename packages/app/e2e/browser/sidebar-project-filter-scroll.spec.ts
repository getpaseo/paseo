import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { connectSeedClient } from "../support/helpers/seed-client";

const PROJECT_COUNT = 36;
const LAST_PROJECT_NAME = `Project ${String(PROJECT_COUNT - 1).padStart(2, "0")}`;

interface SeededProjects {
  cleanup(): Promise<void>;
}

/**
 * Adds enough projects to overflow the display-preferences popover. Each project
 * owns its own directory under one temporary parent, removed with the daemon
 * records in `cleanup`.
 */
async function seedManyProjects(): Promise<SeededProjects> {
  const parentDirectory = await mkdtemp(path.join(tmpdir(), "paseo-e2e-project-filter-"));
  const client = await connectSeedClient();
  const addedProjectIds: string[] = [];
  try {
    for (let index = 0; index < PROJECT_COUNT; index += 1) {
      const directoryPath = path.join(parentDirectory, `Project ${String(index).padStart(2, "0")}`);
      await mkdir(directoryPath);
      const added = await client.addProject(directoryPath);
      if (!added.project) throw new Error(`The daemon did not add ${directoryPath}`);
      addedProjectIds.push(added.project.projectId);
    }
    return {
      cleanup: async () => {
        await Promise.all(
          addedProjectIds.map((projectId) =>
            client.removeProject(projectId).catch(() => undefined),
          ),
        );
        await client.close().catch(() => undefined);
        await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function projectFilterFlyout(page: Page) {
  return page.getByTestId("sidebar-display-preferences-content-projectFilter");
}

function viewportHeight(page: Page): number {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The page has no viewport");
  return viewport.height;
}

async function openProjectFilter(page: Page): Promise<void> {
  await gotoAppShell(page);
  const trigger = page.getByTestId("sidebar-display-preferences-menu");
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();

  const projectRow = page.getByTestId("sidebar-display-project-filter");
  await expect(projectRow).toBeVisible();
  await projectRow.click();

  await expect(projectFilterFlyout(page)).toBeVisible();
  // The flyout paints off-screen until it has measured its anchor and content.
  await expect
    .poll(async () => (await projectFilterFlyout(page).boundingBox())?.y ?? -9999)
    .toBeGreaterThan(0);
}

async function requireBox(locator: Locator): Promise<{ y: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator.toString()} has no box`);
  return box;
}

/** The flyout must sit entirely inside the window, not run past its bottom edge. */
async function expectProjectFilterInsideWindow(flyout: Locator, height: number): Promise<void> {
  const box = await requireBox(flyout);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
  expect(box.height).toBeLessThan(height);
}

/** The row exists in the list but starts below the visible window. */
async function expectBelowWindow(row: Locator, height: number): Promise<void> {
  const box = await requireBox(row);
  expect(box.y).toBeGreaterThan(height);
}

/** The row is reachable inside the flyout's viewport after scrolling. */
async function expectInsideFlyout(flyout: Locator, row: Locator): Promise<void> {
  const surface = await requireBox(flyout);
  const box = await requireBox(row);
  expect(box.y).toBeGreaterThanOrEqual(surface.y);
  expect(box.y + box.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
}

function scrollTopOf(flyout: Locator): Promise<number | null> {
  return flyout.evaluate((root) => {
    const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
    const found = candidates.find((candidate) => {
      const overflowY = getComputedStyle(candidate).overflowY;
      return (
        (overflowY === "auto" || overflowY === "scroll") &&
        candidate.scrollHeight > candidate.clientHeight + 1
      );
    });
    return found ? found.scrollTop : null;
  });
}

/**
 * Drives the flyout with the mouse wheel, the way a user reaches the rows below the fold. The
 * first wheel can land before the pointer's hover state settles, so retry until the row shows.
 */
async function scrollToLastProject(page: Page, flyout: Locator, lastRow: Locator): Promise<void> {
  await flyout.hover();
  await page.waitForTimeout(200);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await page.mouse.wheel(0, 2_000);
    await page.waitForTimeout(150);
    const surface = await flyout.boundingBox();
    const row = await lastRow.boundingBox();
    if (surface && row && row.y + row.height <= surface.y + surface.height) {
      expect(await scrollTopOf(flyout)).toBeGreaterThan(0);
      return;
    }
  }
  throw new Error("The project filter did not scroll the last row into view");
}

// #9182: with more projects than fit in the window, the project filter grew past
// the bottom edge and had no scroll container, so the rows below the fold could
// not be reached or toggled.
test("the project filter stays inside the window and scrolls to its last row", async ({ page }) => {
  // Seeding and tearing down three dozen project records is I/O on a shared worker daemon.
  test.setTimeout(180_000);
  const projects = await seedManyProjects();

  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await openProjectFilter(page);

    const flyout = projectFilterFlyout(page);
    const height = viewportHeight(page);
    await expectProjectFilterInsideWindow(flyout, height);

    const lastRow = flyout.getByText(LAST_PROJECT_NAME, { exact: true });
    await expectBelowWindow(lastRow, height);

    await scrollToLastProject(page, flyout, lastRow);
    await expectInsideFlyout(flyout, lastRow);
  } finally {
    await projects.cleanup();
  }
});
