import { expect, type Locator, type Page } from "@playwright/test";

/** A provider's header, on its page or in its sheet: its name, the status line and the ⋮ menu. */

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

function nameField(page: Page): Locator {
  return page.getByRole("textbox", { name: "Name", exact: true });
}

function descriptionField(page: Page): Locator {
  return page.getByRole("textbox", { name: "Description for agents", exact: true });
}

/** The pencil beside a duplicate's name. */
export function renamePencil(page: Page, providerName: string): Locator {
  return page.getByRole("button", { name: `Rename ${providerName}`, exact: true });
}

export async function openRenameByPencil(page: Page, providerName: string): Promise<void> {
  await renamePencil(page, providerName).click();
  await expect(nameField(page)).toBeVisible();
}

export async function openRenameByMenu(page: Page): Promise<void> {
  await chooseProviderAction(page, "Rename");
  await expect(nameField(page)).toBeVisible();
}

/** The sheet opens with the whole name selected, so typing replaces it. */
export async function expectTypingReplacesName(page: Page): Promise<void> {
  await expect(nameField(page)).toBeFocused();
  await page.keyboard.type("Typed over");
  await expect(nameField(page)).toHaveValue("Typed over");
}

/** On a wide page the breadcrumb's chevron, drawn before the icon, is as wide as it is tall. */
export async function expectBreadcrumbChevronUndistorted(page: Page): Promise<void> {
  const chevron = page
    .getByTestId("provider-detail-title")
    .locator("xpath=preceding::*[local-name()='svg'][2]");
  await expect(chevron).toBeVisible();
  const box = (await chevron.boundingBox())!;
  expect(box.width).toBeCloseTo(box.height, 0);
}

/** A provider's icon, the last drawing before its name on its page, is as wide as it is tall. */
export async function expectProviderIconUndistorted(page: Page): Promise<void> {
  const icon = page
    .getByTestId("provider-detail-title")
    .locator("xpath=preceding::*[local-name()='svg'][1]");
  await expect(icon).toBeVisible();
  const box = (await icon.boundingBox())!;
  expect(box.width).toBeCloseTo(box.height, 0);
}

export async function expectRenameFields(
  page: Page,
  { name, description }: { name: string; description: string },
): Promise<void> {
  await expect(nameField(page)).toHaveValue(name);
  await expect(descriptionField(page)).toHaveValue(description);
}

export async function fillRenameFields(
  page: Page,
  { name, description }: { name: string; description: string },
): Promise<void> {
  await nameField(page).fill(name);
  await descriptionField(page).fill(description);
}

export async function saveRename(page: Page): Promise<void> {
  await page.getByTestId("provider-rename-save").click();
  await expect(nameField(page)).toHaveCount(0);
}

export async function cancelRename(page: Page): Promise<void> {
  await page.getByTestId("provider-rename-cancel").click();
  await expect(nameField(page)).toHaveCount(0);
}
