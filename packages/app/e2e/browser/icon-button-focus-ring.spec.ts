import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

const HEADER_ICON_BUTTONS = ["workspace-header-menu-trigger", "workspace-explorer-toggle"];

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true }).first();
}

async function tabUntilFocused(page: Page, target: Locator): Promise<void> {
  // Start from the preceding tabbable sibling so Tab naturally lands on target,
  // or step back and Tab forward onto target.
  await target.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

async function expectNoShortcutFocusRing(page: Page, testId: string): Promise<void> {
  const button = visible(page, testId);
  await page.keyboard.press("Shift");
  await button.focus();
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "none");

  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${mod}+K`);
  await expect(page.getByTestId("command-center-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("command-center-panel")).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "none");
}

async function expectTabFocusRing(page: Page, testId: string): Promise<void> {
  const button = visible(page, testId);
  await tabUntilFocused(page, button);
  await expect(button).toHaveCSS("outline-style", "solid");
  await expect(button).toHaveCSS("outline-width", "2px");
  // Header rows clip overflow; an outset ring would lose its top and bottom edges.
  await expect(button).toHaveCSS("outline-offset", "-2px");
}

async function expectNoPointerFocusRing(page: Page, testId: string): Promise<void> {
  const button = visible(page, testId);
  if (testId === "workspace-header-menu-trigger") {
    await button.click();
    const backdrop = page.getByTestId("workspace-header-menu-backdrop");
    await expect(backdrop).toBeVisible();
    await backdrop.click();
    await expect(backdrop).toHaveCount(0);
    await expect(button).toHaveCSS("outline-style", "none");
    return;
  }
  // Toggle twice so the layout ends where it started.
  await button.click();
  await button.click();
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("outline-style", "none");
}

test.describe("Icon button focus ring", () => {
  test("header icon buttons show the focus ring for Tab navigation only", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const workspace = await seedWorkspace({ repoPrefix: "icon-button-focus-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      for (const testId of HEADER_ICON_BUTTONS) {
        await expectNoShortcutFocusRing(page, testId);
        await expectTabFocusRing(page, testId);
        await expectNoPointerFocusRing(page, testId);
        await expectNoShortcutFocusRing(page, testId);
      }
    } finally {
      await workspace.cleanup();
    }
  });
});
