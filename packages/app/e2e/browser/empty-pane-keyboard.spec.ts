import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

function visibleNewTabPanel(page: Page): Locator {
  return page.getByTestId("workspace-new-tab-panel").filter({ visible: true });
}

async function expectLauncherSelection(launcher: Locator, name: string): Promise<void> {
  await expect(launcher.getByRole("button", { name, exact: true })).toBeFocused();
}

const MODIFIER = process.platform === "darwin" ? "Meta" : "Control";

function explorerSidebar(page: Page): Locator {
  return page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
}

async function expectChangesTree(page: Page): Promise<void> {
  const explorer = explorerSidebar(page);
  await expect(explorer.getByTestId("workspace-tab-changes_tree")).toBeVisible({ timeout: 30_000 });
  await expect(explorer.getByTestId("changes-tree-panel")).toBeVisible();
}

test.describe("New tab keyboard launcher", () => {
  test("the Changes and Explorer shortcuts reveal the repository Changes tree", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "explorer-keyboard-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await clickNewChat(page);

      await test.step("the Changes shortcut reveals the tree without opening a diff", async () => {
        await page.keyboard.press(`${MODIFIER}+Shift+G`);
        await expectChangesTree(page);
        await expect(page.getByTestId("workspace-tab-working_diff")).toHaveCount(0);
      });

      await test.step("the Explorer shortcut closes it and reveals the tree again", async () => {
        await page.keyboard.press(`${MODIFIER}+E`);
        await expect(explorerSidebar(page)).toHaveCount(0);
        await page.keyboard.press(`${MODIFIER}+E`);
        await expectChangesTree(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("a new split pane focuses its launcher and supports arrow navigation", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "empty-pane-split-keyboard-" });

    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await clickNewChat(page);
      await runWorkspaceActionFromCommandCenter(page, "Split pane right");

      const launcher = visibleNewTabPanel(page);
      await expect(launcher).toBeVisible({ timeout: 30_000 });
      await expectLauncherSelection(launcher, "Agent");

      await page.keyboard.press("ArrowDown");
      await expectLauncherSelection(launcher, "Terminal");
      await page.keyboard.press("ArrowDown");
      await expectLauncherSelection(launcher, "Diff");
      await page.keyboard.press("Enter");

      await expect(page.getByTestId("working-diff-panel").filter({ visible: true })).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await workspace.cleanup();
    }
  });
});
