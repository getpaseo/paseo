import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { closeCommandCenter, openCommandCenter } from "../support/helpers/command-center";

// Where Settings → Keyboard shortcuts persists a rebound shortcut.
const OVERRIDE_STORAGE_KEY = "@paseo:keyboard-shortcut-overrides";
const COMMAND_CENTER_BINDINGS = [
  "command-center-toggle-cmd-k-mac",
  "command-center-toggle-ctrl-k-non-mac",
] as const;

async function rebindCommandCenter(page: Page, combo: string): Promise<void> {
  await page.addInitScript(
    ([key, bindingIds, value]) => {
      const overrides = Object.fromEntries(bindingIds.map((id) => [id, value]));
      window.localStorage.setItem(key, JSON.stringify(overrides));
    },
    [OVERRIDE_STORAGE_KEY, COMMAND_CENTER_BINDINGS, combo] as const,
  );
  await gotoAppShell(page);
  await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 30_000 });
}

async function expectCommandCenterOpen(page: Page): Promise<void> {
  await expect(page.getByTestId("command-center-panel")).toBeVisible({ timeout: 10_000 });
}

async function expectCommandCenterSearchAcceptsKey(
  page: Page,
  panel: Locator,
  key: string,
): Promise<void> {
  const searchInput = panel.getByTestId("command-center-input");
  await expect(searchInput).toBeFocused({ timeout: 10_000 });
  await page.keyboard.press(key);
  await expect(searchInput).toHaveValue(key);
  await expectCommandCenterOpen(page);
}

test.describe("Multi-step shortcut", () => {
  test("completes a chord whose second step is a bare key", async ({ page }) => {
    await rebindCommandCenter(page, "Ctrl+K J");

    await page.keyboard.press("Control+k");
    await page.keyboard.press("j");

    await expectCommandCenterOpen(page);
  });

  // Releasing Ctrl between the steps makes the browser emit a bare `Control`
  // keydown before `Ctrl+J`, which used to reset the chord to its first step.
  test("completes a chord whose second step carries a modifier", async ({ page }) => {
    await rebindCommandCenter(page, "Ctrl+K Ctrl+J");

    await page.keyboard.press("Control+k");
    await page.keyboard.press("Control+j");

    await expectCommandCenterOpen(page);
  });

  test("typing a rebound printable shortcut inside Command Center enters text instead of toggling it closed", async ({
    page,
  }) => {
    await rebindCommandCenter(page, "J");

    const commandCenter = await openCommandCenter(page);
    await expectCommandCenterSearchAcceptsKey(page, commandCenter, "j");

    await closeCommandCenter(page);
    await page.keyboard.press("j");
    await expectCommandCenterOpen(page);
  });
});
