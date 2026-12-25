import { expect, type Page } from "@playwright/test";

/** A provider's header, on its page or in its sheet: the status line and the ⋮ menu. */

export async function openProviderMenu(page: Page): Promise<void> {
  await page.getByTestId("provider-menu").click();
}

export async function chooseProviderAction(page: Page, action: string): Promise<void> {
  await openProviderMenu(page);
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

/** What a provider's kind decides about its menu. The order is pinned where the items are. */
export async function expectProviderActions(
  page: Page,
  { offers, withholds }: { offers: string[]; withholds: string[] },
): Promise<void> {
  await openProviderMenu(page);
  for (const name of offers) {
    await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
  }
  for (const name of withholds) {
    await expect(page.getByRole("menuitem", { name, exact: true })).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

/** The menu offers this action and it can be chosen. */
export async function expectProviderActionEnabled(page: Page, action: string): Promise<void> {
  await openProviderMenu(page);
  await expect(page.getByRole("menuitem", { name: action, exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

export async function expectProviderStatus(page: Page, status: string): Promise<void> {
  await expect(page.getByTestId("provider-status")).toContainText(status, { timeout: 30_000 });
}

/** Opens the host's whole error from the status line. */
export async function openProviderError(page: Page): Promise<void> {
  await page.getByTestId("provider-status").click();
  await expect(page.getByTestId("provider-error")).toBeVisible();
}

/** Opens the host's whole error from the status line, reads it, and closes it. */
export async function expectProviderError(page: Page, message: string): Promise<void> {
  await openProviderError(page);
  await expect(page.getByTestId("provider-error")).toContainText(message);
  // On a compact layout this ID marks the sheet's header, which holds Close but not the message.
  const sheet = page.getByTestId("provider-error-sheet");
  await sheet.getByLabel("Close", { exact: true }).click();
  await expect(sheet).toBeHidden();
}
