import { expect, type Locator, type Page } from "@playwright/test";
import { openProviderMenu } from "./provider-header";

/** A provider's row in the Providers list and the ⋮ menu on it. */

// Scoped to the list: a provider's page open beside it has a menu of the same name.
export function providerList(page: Page): Locator {
  return page.getByTestId("provider-list").filter({ visible: true });
}

export function providerListRow(page: Page, name: string): Locator {
  return providerList(page).getByRole("button", { name: `${name} provider details`, exact: true });
}

export function rowMenuButton(page: Page, name: string): Locator {
  return providerList(page).getByRole("button", { name: `${name} actions`, exact: true });
}

/** The line under a provider's name, with the rest of its row. */
export function providerRowText(page: Page, providerId: string): Locator {
  return providerList(page).getByTestId(`provider-row-${providerId}`);
}

export function providerRowSwitch(page: Page, name: string): Locator {
  return providerList(page).getByRole("switch", { name: `Enable ${name}`, exact: true });
}

/** The Enabled switch in the header of the open provider's page. */
export function providerPageSwitch(page: Page, name: string): Locator {
  return page
    .getByTestId("provider-detail-page")
    .filter({ visible: true })
    .getByRole("switch", { name: `Enable ${name}`, exact: true });
}

/** Records each value a switch is drawn with from now on, including one that lasts a frame. */
export async function watchSwitch(control: Locator): Promise<() => Promise<(string | null)[]>> {
  const seen = await control.evaluateHandle((element) => {
    const values = [element.getAttribute("aria-checked")];
    new MutationObserver(() => {
      const value = element.getAttribute("aria-checked");
      if (value !== values.at(-1)) values.push(value);
    }).observe(element, { attributes: true, attributeFilter: ["aria-checked"] });
    return values;
  });
  return () => seen.jsonValue();
}

export async function openRowMenu(page: Page, name: string): Promise<void> {
  await providerListRow(page, name).hover();
  await rowMenuButton(page, name).click();
}

export async function chooseRowAction(page: Page, name: string, action: string): Promise<void> {
  await openRowMenu(page, name);
  await page.getByRole("menuitem", { name: action, exact: true }).click();
}

async function readOpenMenuItems(page: Page): Promise<string[]> {
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  const items = await page.getByRole("menuitem").allInnerTexts();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  return items.map((item) => item.trim());
}

/** What the ⋮ on a provider's row lists, in order. */
export async function readRowMenuItems(page: Page, name: string): Promise<string[]> {
  await openRowMenu(page, name);
  return readOpenMenuItems(page);
}

/** What the ⋮ in the header of the open provider's page lists, in order. */
export async function readHeaderMenuItems(page: Page): Promise<string[]> {
  await openProviderMenu(page);
  return readOpenMenuItems(page);
}

// A row's controls keep their places while hidden, so only opacity says whether one shows.
export function isDrawn(control: Locator): Promise<boolean> {
  return control.evaluate((element) => element.checkVisibility({ opacityProperty: true }));
}

export async function expectRowMenuShown(page: Page, name: string): Promise<void> {
  await expect.poll(() => isDrawn(rowMenuButton(page, name))).toBe(true);
}

export async function expectRowMenuHidden(page: Page, name: string): Promise<void> {
  await expect.poll(() => isDrawn(rowMenuButton(page, name))).toBe(false);
}
