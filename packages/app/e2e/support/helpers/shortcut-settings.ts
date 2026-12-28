import { expect, type Locator, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";
import { openSettingsSection } from "./settings";

/** Settings → Shortcuts, opened through the sidebar like a user would. */
export async function openShortcutSettings(page: Page): Promise<void> {
  await gotoAppShell(page);
  await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 30_000 });
  // A hardware keyboard has to be detected before Settings lists shortcuts.
  await page.keyboard.press("Shift");
  await openSettings(page);
  await openSettingsSection(page, "shortcuts");
}

export function shortcutRow(page: Page, action: string): Locator {
  return page
    .getByTestId(/^shortcut-row-/)
    .filter({ has: page.getByText(action, { exact: true }) });
}

export async function startRebinding(page: Page, action: string): Promise<void> {
  await page.getByRole("button", { name: `Actions for ${action}` }).click();
  await page.getByTestId(/^shortcut-bind-/).click();
  await expect(shortcutRow(page, action).getByText("Press shortcut...")).toBeVisible();
}

export async function pressCapturedKeys(page: Page, ...keys: string[]): Promise<void> {
  for (const key of keys) {
    await page.keyboard.press(key);
  }
}

export async function saveRebinding(page: Page, action: string): Promise<void> {
  await shortcutRow(page, action).getByRole("button", { name: "Done" }).click();
}

export async function cancelRebinding(page: Page, action: string): Promise<void> {
  await shortcutRow(page, action).getByRole("button", { name: "Cancel" }).click();
}
