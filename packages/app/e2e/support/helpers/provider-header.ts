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

/** The menu lists this action, which cannot be chosen now. */
export async function expectProviderActionDisabled(page: Page, action: string): Promise<void> {
  await openProviderMenu(page);
  await expect(page.getByRole("menuitem", { name: action, exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

export async function expectProviderStatus(page: Page, status: string): Promise<void> {
  await expect(page.getByTestId("provider-status")).toContainText(status, { timeout: 30_000 });
}

/** Opens the host's whole error from the status line. */
export async function openProviderError(page: Page): Promise<void> {
  const status = page.getByTestId("provider-status");
  await expect(status).toHaveRole("button", { timeout: 30_000 });
  await status.click();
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

async function readHeaderGlyphSize(page: Page, part: "title-icon" | "title-chevron") {
  const glyph = page.getByTestId("provider-detail-page").getByTestId(part).locator("svg");
  await expect(glyph).toBeVisible();
  const { width, height } = (await glyph.boundingBox())!;
  return { width, height };
}

/** The drawn size of the provider's icon before its name. */
export function readProviderIconSize(page: Page) {
  return readHeaderGlyphSize(page, "title-icon");
}

/** The drawn size of the breadcrumb's chevron, on a wide window whose page replaced its list. */
export function readBreadcrumbChevronSize(page: Page) {
  return readHeaderGlyphSize(page, "title-chevron");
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
