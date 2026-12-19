import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { connectSeedClient } from "../support/helpers/seed-client";
import {
  closeSidebarDisplayPreferences,
  openSidebarProjectFilter,
} from "../support/helpers/sidebar";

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
  try {
    const directoryPaths = Array.from({ length: PROJECT_COUNT }, (_, index) =>
      path.join(parentDirectory, `Project ${String(index).padStart(2, "0")}`),
    );
    await Promise.all(directoryPaths.map((directoryPath) => mkdir(directoryPath)));
    const addedProjectIds = await Promise.all(
      directoryPaths.map(async (directoryPath) => {
        const added = await client.addProject(directoryPath);
        if (!added.project) throw new Error(`The daemon did not add ${directoryPath}`);
        return added.project.projectId;
      }),
    );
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

function projectFilterFlyout(page: Page): Locator {
  return page.getByTestId("sidebar-display-preferences-content-projectFilter");
}

function viewportHeight(page: Page): number {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The page has no viewport");
  return viewport.height;
}

async function openProjectFilter(page: Page): Promise<Locator> {
  await gotoAppShell(page);
  await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible({
    timeout: 30_000,
  });
  await openSidebarProjectFilter(page);

  const flyout = projectFilterFlyout(page);
  await expect(flyout).toBeVisible();
  // The flyout paints off-screen until it has measured its anchor and content.
  await expect.poll(async () => (await flyout.boundingBox())?.y ?? -9999).toBeGreaterThan(0);
  return flyout;
}

async function requireBox(locator: Locator): Promise<{ y: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator.toString()} has no box`);
  return box;
}

/** The flyout must sit entirely inside the window, not run past its bottom edge. */
async function expectProjectFilterInsideWindow(flyout: Locator, height: number): Promise<void> {
  await expect(async () => {
    const box = await requireBox(flyout);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    expect(box.height).toBeLessThan(height);
  }).toPass({ timeout: 10_000 });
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

/** Drives the flyout with the mouse wheel until the target row lands inside its viewport. */
async function scrollToLastProject(page: Page, flyout: Locator, lastRow: Locator): Promise<void> {
  await flyout.hover();
  await expect(async () => {
    await page.mouse.wheel(0, 2_000);
    const surface = await requireBox(flyout);
    const row = await requireBox(lastRow);
    expect(row.y).toBeGreaterThanOrEqual(surface.y);
    expect(row.y + row.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
    expect(await scrollTopOf(flyout)).toBeGreaterThan(0);
  }).toPass({ timeout: 10_000 });
}

// #9182: with more projects than fit in the window, the project filter grew past
// the bottom edge and had no scroll container, so the rows below the fold could
// not be reached or toggled.
test("the project filter stays inside the window and scrolls to its last row", async ({ page }) => {
  const projects = await seedManyProjects();

  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    const flyout = await openProjectFilter(page);
    const lastRow = flyout.getByText(LAST_PROJECT_NAME, { exact: true });

    await test.step("the flyout fits inside the window while the last project starts below it", async () => {
      const height = viewportHeight(page);
      await expectProjectFilterInsideWindow(flyout, height);
      await expectBelowWindow(lastRow, height);
    });

    await test.step("mouse wheel scrolling reaches the last project inside the flyout", async () => {
      await scrollToLastProject(page, flyout, lastRow);
      await expectInsideFlyout(flyout, lastRow);
    });

    await test.step("shrinking the window keeps the flyout inside the viewport and scrollable", async () => {
      await page.setViewportSize({ width: 1280, height: 540 });
      await expectProjectFilterInsideWindow(flyout, viewportHeight(page));
      await scrollToLastProject(page, flyout, lastRow);
      await expectInsideFlyout(flyout, lastRow);
      await closeSidebarDisplayPreferences(page);
    });
  } finally {
    await projects.cleanup();
  }
});
