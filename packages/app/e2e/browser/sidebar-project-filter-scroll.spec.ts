import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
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
    const viewport = page.viewportSize();
    if (!viewport) throw new Error("The page has no viewport");
    const beforeScroll = await flyout.boundingBox();
    if (!beforeScroll) throw new Error("The project filter has no layout box");
    expect(beforeScroll.y).toBeGreaterThanOrEqual(0);
    expect(beforeScroll.y + beforeScroll.height).toBeLessThanOrEqual(viewport.height);
    expect(beforeScroll.height).toBeLessThan(viewport.height);

    const lastRow = flyout.getByText(LAST_PROJECT_NAME, { exact: true });
    const lastRowBeforeScroll = await lastRow.boundingBox();
    if (!lastRowBeforeScroll) throw new Error("The last project row has no layout box");
    expect(lastRowBeforeScroll.y).toBeGreaterThan(viewport.height);

    // Drive the flyout with the wheel, the way a user reaches the rows below the fold. The first
    // wheel can land before the pointer's hover state has settled, so repeat until the row shows.
    await flyout.hover();
    await page.waitForTimeout(200);
    let afterScroll = beforeScroll;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await page.mouse.wheel(0, 2_000);
      await page.waitForTimeout(150);
      afterScroll = (await flyout.boundingBox()) ?? afterScroll;
      const row = await lastRow.boundingBox();
      if (row && row.y + row.height <= afterScroll.y + afterScroll.height) break;
    }

    const scroller = await flyout.evaluate((root) => {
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
    const lastRowAfterScroll = await lastRow.boundingBox();
    if (!lastRowAfterScroll) throw new Error("The scrolled rows have no box");
    expect(scroller).toBeGreaterThan(0);
    expect(lastRowAfterScroll.y).toBeGreaterThanOrEqual(afterScroll.y);
    expect(lastRowAfterScroll.y + lastRowAfterScroll.height).toBeLessThanOrEqual(
      afterScroll.y + afterScroll.height,
    );

    await page.screenshot({ path: "/tmp/paseo-project-filter-scroll.png" });
  } finally {
    await projects.cleanup();
  }
});
