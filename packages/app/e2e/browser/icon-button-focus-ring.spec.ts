import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openSettingsSection } from "../support/helpers/settings";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

const HEADER_ICON_BUTTONS = ["workspace-header-menu-trigger", "workspace-explorer-toggle"];

function visible(page: Page, testId: string): Locator {
  return page.getByTestId(testId).filter({ visible: true }).first();
}

function matchesFocusVisible(target: Locator): Promise<boolean> {
  return target.evaluate((el) => el.matches(":focus-visible"));
}

async function tabUntilFocused(page: Page, target: Locator): Promise<void> {
  // Start from the preceding tabbable sibling so Tab naturally lands on target,
  // or step back and Tab forward onto target.
  await target.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(target).toBeFocused();
}

async function expectTabFocusRing(page: Page, testId: string): Promise<void> {
  const button = visible(page, testId);
  await tabUntilFocused(page, button);
  expect(await matchesFocusVisible(button)).toBe(true);
  await expect(button).toHaveCSS("outline-style", "solid");
  await expect(button).toHaveCSS("outline-width", "2px");
  // Header rows clip overflow; an outset ring would lose its top and bottom edges.
  await expect(button).toHaveCSS("outline-offset", "-2px");
}

async function expectNoPointerFocusRing(page: Page, testId: string): Promise<void> {
  const button = visible(page, testId);
  await button.blur();
  if (testId === "workspace-header-menu-trigger") {
    await button.click();
    const backdrop = page.getByTestId("workspace-header-menu-backdrop");
    await expect(backdrop).toBeVisible();
    await backdrop.click();
    await expect(backdrop).toHaveCount(0);
    expect(await matchesFocusVisible(button)).toBe(false);
    await expect(button).toHaveCSS("outline-style", "none");
    return;
  }
  // Toggle twice so the layout ends where it started.
  await button.click();
  await button.click();
  await expect(button).toBeFocused();
  expect(await matchesFocusVisible(button)).toBe(false);
  await expect(button).toHaveCSS("outline-style", "none");
}

test.describe("Icon button focus ring", () => {
  test("header icon buttons show the focus ring for keyboard :focus-visible only", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const workspace = await seedWorkspace({ repoPrefix: "icon-button-focus-" });
    try {
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      for (const testId of HEADER_ICON_BUTTONS) {
        await expectTabFocusRing(page, testId);
        await expectNoPointerFocusRing(page, testId);
      }

      // Verify the New tab panel edit-terminal-profiles pencil button (#9758) draws a :focus-visible ring.
      const editProfilesButton = visible(page, "workspace-new-tab-edit-terminal-profiles");
      await expect(editProfilesButton).toBeVisible();
      await tabUntilFocused(page, editProfilesButton);
      expect(await matchesFocusVisible(editProfilesButton)).toBe(true);
      await expect(editProfilesButton).toHaveCSS("outline-style", "solid");
      await expect(editProfilesButton).toHaveCSS("outline-width", "2px");
      await editProfilesButton.blur();
      await expect(editProfilesButton).toHaveCSS("outline-style", "none");

      await openSettings(page);
      await openSettingsSection(page, "chat");
      const outlineSwitch = page.getByRole("switch", { name: "Chat outline" });
      await expect(outlineSwitch).toBeVisible();
      await tabUntilFocused(page, outlineSwitch);
      expect(await matchesFocusVisible(outlineSwitch)).toBe(true);
      await expect(outlineSwitch).toHaveCSS("outline-style", "none");
      const switchTrack = outlineSwitch.locator('[data-switch-track="true"]');
      await expect(switchTrack).toHaveCSS("outline-style", "solid");
      await expect(switchTrack).toHaveCSS("outline-width", "2px");
      await outlineSwitch.blur();
      await outlineSwitch.click();
      await outlineSwitch.click();
      expect(await matchesFocusVisible(outlineSwitch)).toBe(false);
      await expect(switchTrack).toHaveCSS("outline-style", "none");
    } finally {
      await workspace.cleanup();
    }
  });
});
