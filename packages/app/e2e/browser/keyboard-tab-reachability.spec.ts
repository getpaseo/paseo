import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { composerLocator } from "../support/helpers/composer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openSettingsSection } from "../support/helpers/settings";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true }).first();
}

/** Steps back off `target` and Tabs forward again, so a control left out of the tab order fails. */
async function expectReachableByTab(page: Page, target: Locator): Promise<void> {
  await expect(target).toBeVisible();
  await target.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(target).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

test.describe("Keyboard Tab reachability", () => {
  test("Tab from the composer reaches the model and mode selectors", async ({ page }) => {
    const session = await seedMockAgentWorkspace({
      repoPrefix: "tab-reach-composer-",
      title: "Composer Tab reachability",
    });
    try {
      await openAgentRoute(page, session);
      await composerLocator(page).click();

      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Add attachment" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: /^Select model/ })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: /^Select agent mode/ })).toBeFocused();
    } finally {
      await session.cleanup();
    }
  });

  test("Tab reaches the header, New tab panel, and settings icon controls", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "tab-reach-icons-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);

      await expectReachableByTab(page, visible(page, "workspace-header-menu-trigger"));
      await expectReachableByTab(page, visible(page, "workspace-explorer-toggle"));
      await expectReachableByTab(page, visible(page, "workspace-new-tab-edit-terminal-profiles"));

      await openSettings(page);
      await openSettingsSection(page, "chat");
      await expectReachableByTab(page, page.getByRole("switch", { name: "Chat outline" }));
    } finally {
      await workspace.cleanup();
    }
  });
});
