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

test.describe("New workspace starting ref popover", () => {
  let workspace: SeededWorkspace;

  test.beforeEach(async () => {
    workspace = await seedWorkspace({
      repoPrefix: "new-workspace-ref-picker-",
      repo: { branches: MANY_BRANCHES },
    });
  });

  test.afterEach(async () => {
    await workspace?.cleanup();
  });

  test("lists prefetched branches, switches to Pull requests, and fits a short window", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const branchSuggestions = await watchBrowserBranchSuggestions(page, { hold: true });
    const popover = page.getByTestId("combobox-desktop-container");
    const lastBranch = page.getByTestId("new-workspace-ref-picker-branch-feat/branch-12");

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: workspace.projectKey,
      projectDisplayName: workspace.projectDisplayName,
    });
    await selectWorkspaceIsolation(page, "worktree");

    await test.step("opens before the branches arrive, then lists them", async () => {
      await branchSuggestions.waitForFirstResponse();
      await openStartingRefPicker(page);
      await expect(popover).toBeVisible();
      await expect(lastBranch).toHaveCount(0);

      branchSuggestions.release();
      await expect(lastBranch).toBeVisible();
    });

    await test.step("switches to Pull requests", async () => {
      await page.getByTestId("new-workspace-ref-picker-tab-pull-requests").click();
      await expect(lastBranch).toHaveCount(0);
      await expect(popover.getByPlaceholder("Search pull requests")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
    });

    await test.step("reopens with the branches already listed", async () => {
      // With the daemon's replies held, only branches the app already has can appear.
      branchSuggestions.hold();
      await openStartingRefPicker(page);
      await expect(lastBranch).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(popover).toBeHidden();
    });

    await test.step("stays inside a short window", async () => {
      await page.setViewportSize({ width: 1280, height: 500 });
      await openStartingRefPicker(page);
      await expect(popover).toBeInViewport({ ratio: 1 });
    });
  });
});
