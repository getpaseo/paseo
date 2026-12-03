import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openFileExplorer } from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openChangesPanel } from "../support/helpers/workspace-tabs";

/**
 * Electron does not clip app-region rects to scroll viewports, so a control scrolled out of a
 * viewport still cuts the titlebar drag area above it. Each scroll viewport here is marked as
 * window content: nothing inside it may emit a window region.
 */
async function expectNoWindowRegions(viewport: Locator): Promise<void> {
  await expect(viewport).toBeVisible({ timeout: 30_000 });
  const regions = await viewport.evaluate((root) =>
    [root, ...root.querySelectorAll<HTMLElement>("*")]
      .map((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region"))
      .filter((region) => region !== "none"),
  );
  expect(regions).toEqual([]);
}

test("sidebar workspace rows emit no window regions", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "titlebar-drag-sidebar-" });
  try {
    await gotoAppShell(page);
    const list = page
      .getByTestId("sidebar-project-workspace-list-scroll")
      .filter({ visible: true });
    await expect(list.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
    await expectNoWindowRegions(list.first());
  } finally {
    await workspace.cleanup();
  }
});

test("Files and Changes panes emit no window regions", async ({ page }) => {
  const workspace = await seedWorkspace({
    repoPrefix: "titlebar-drag-panes-",
    repo: { files: [{ path: "src/index.ts", content: "export const value = 1;\n" }] },
  });
  try {
    writeFileSync(path.join(workspace.repoPath, "changed.txt"), "changed\n");
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoWorkspace(page, workspace.workspaceId);

    await openFileExplorer(page);
    await expectNoWindowRegions(
      page.getByTestId("file-explorer-tree-scroll").filter({ visible: true }).first(),
    );
    await page.getByPlaceholder("Search files").filter({ visible: true }).first().fill("index");
    const results = page.getByTestId("file-filter-results").filter({ visible: true }).first();
    await expect(results.getByText("index.ts", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expectNoWindowRegions(results);

    await openChangesPanel(page);
    await expectNoWindowRegions(
      page.getByTestId("git-diff-scroll").filter({ visible: true }).first(),
    );
  } finally {
    await workspace.cleanup();
  }
});
