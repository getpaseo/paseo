import { expect, type Locator, type Page } from "@playwright/test";

/** The light theme's `surfaceSelected` fill, which marks the setting that search opened. */
const HIGHLIGHT_FILL = "rgb(233, 233, 233)";

export function settingsSearchField(page: Page): Locator {
  return page.locator('[data-testid="settings-search-input"]:visible');
}

export async function searchSettings(page: Page, query: string): Promise<void> {
  await settingsSearchField(page).fill(query);
}

export async function expectSettingsSearchResults(page: Page, names: string[]): Promise<void> {
  const results = page.getByTestId("settings-search-results").getByRole("button");
  await expect(results).toHaveCount(names.length);
  for (const [index, name] of names.entries()) {
    await expect(results.nth(index)).toHaveAccessibleName(name);
  }
}

export async function readSettingsSearchResults(page: Page): Promise<string[]> {
  const results = page.getByTestId("settings-search-results").getByRole("button");
  await expect(results.first()).toBeVisible();
  return results.evaluateAll((rows) => rows.map((row) => row.getAttribute("aria-label") ?? ""));
}

export async function openSettingsSearchResult(page: Page, name: string): Promise<void> {
  await page
    .getByTestId("settings-search-results")
    .getByRole("button", { name, exact: true })
    .click();
}

/** Whether the visible text `label` sits on a filled highlight. */
async function isHighlighted(page: Page, label: string): Promise<boolean> {
  const texts = await page.getByText(label, { exact: true }).filter({ visible: true }).all();
  const fills = await Promise.all(
    texts.map((text) =>
      text.evaluate((node, fill) => {
        for (let element: Element | null = node; element; element = element.parentElement) {
          const background = getComputedStyle(element).backgroundColor;
          if (background === fill) return true;
          if (background !== "rgba(0, 0, 0, 0)") return false;
        }
        return false;
      }, HIGHLIGHT_FILL),
    ),
  );
  return fills.includes(true);
}

/** The setting is on screen, marked, and loses its mark again. */
export async function expectSettingRevealed(page: Page, label: string): Promise<void> {
  await expect
    .poll(() => isHighlighted(page, label), { message: `${label} is highlighted` })
    .toBe(true);
  await expect(
    page.getByText(label, { exact: true }).filter({ visible: true }).last(),
  ).toBeInViewport();
}

export async function expectSettingHighlightGone(page: Page, label: string): Promise<void> {
  await expect.poll(() => isHighlighted(page, label)).toBe(false);
}
