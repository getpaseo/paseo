import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The phone sidebar's floating controls: Search, Settings and More in a capsule, and the New
 * workspace plus. The sidebar drawer has to be open.
 */
export function phoneFloatingControls(page: Page): Locator {
  return page.locator('[data-testid="sidebar-floating-controls"]:visible');
}

/** Opens the Hosts picker from the compact sidebar's top-right capsule using its button role. */
export async function openPhoneHostsPicker(page: Page): Promise<void> {
  await page
    .getByTestId("sidebar-phone-top-capsule")
    .getByRole("button", { name: "Hosts", exact: true })
    .click();
}

export function phoneMoreSheet(page: Page): Locator {
  // The menu engine puts a sheet's testID on its content, suffixed `-content`.
  return page.getByTestId("sidebar-more-sheet-content");
}

/** Opens the More sheet from the floating capsule. */
export async function openPhoneMoreSheet(page: Page): Promise<Locator> {
  await phoneFloatingControls(page).getByTestId("sidebar-more").click();
  const sheet = phoneMoreSheet(page);
  await expect(sheet).toBeVisible();
  return sheet;
}

/** A row of the More sheet, by its label: "Archived", "Hosts", "Add project". */
export function phoneMoreRow(page: Page, name: string): Locator {
  return phoneMoreSheet(page).getByRole("menuitem", { name, exact: true });
}

/** Opens the More sheet and chooses one of its rows. */
export async function chooseFromPhoneMore(page: Page, name: string): Promise<void> {
  await openPhoneMoreSheet(page);
  await phoneMoreRow(page, name).click();
}

/** The More sheet lists exactly these rows, in order. */
export async function expectPhoneMoreRows(page: Page, names: readonly string[]): Promise<void> {
  await expect(phoneMoreSheet(page).getByRole("menuitem")).toHaveText([...names]);
}

/** Archived opens from More as the Command Center's Archived list. */
export async function openArchivedFromPhoneMore(page: Page): Promise<Locator> {
  await chooseFromPhoneMore(page, "Archived");
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible();
  return panel;
}

/** The phone list's visible parts named by `testIDs` read in exactly this order, top to bottom. */
export async function expectPhoneListOrder(page: Page, testIDs: readonly string[]): Promise<void> {
  const parts = page.locator(testIDs.map((id) => `[data-testid="${id}"]:visible`).join(", "));
  await expect(parts).toHaveCount(testIDs.length);
  await expect
    .poll(() => parts.evaluateAll((elements) => elements.map((element) => element.dataset.testid)))
    .toEqual(testIDs);
}

export function phonePluginsHeader(page: Page): Locator {
  return page.locator('[data-testid="sidebar-plugins-header"]:visible');
}

/** Folds or unfolds the phone list's Plugins group from its header. */
export async function togglePhonePlugins(page: Page): Promise<void> {
  await phonePluginsHeader(page).click();
}

export async function expectPhonePluginsFolded(page: Page, folded: boolean): Promise<void> {
  await expect(phonePluginsHeader(page)).toHaveAttribute("aria-expanded", String(!folded));
  const rows = page.locator('[data-testid="sidebar-plugins"]:visible');
  await expect(rows).toHaveCount(folded ? 0 : 1);
}
