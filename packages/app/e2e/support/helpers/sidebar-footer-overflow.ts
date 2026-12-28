import { expect, type Locator, type Page } from "@playwright/test";

/** Every footer control that can sit in the icon line, caret included. */
const FOOTER_LINE_TEST_IDS = [
  "sidebar-add-project",
  "sidebar-usage-icon",
  "sidebar-hosts-trigger",
  "sidebar-schedules",
  "sidebar-archived",
  "sidebar-plugins",
  "sidebar-help",
  "sidebar-footer-overflow",
  "sidebar-settings",
];

/** Open the app with the docked sidebar at `width`, as if the user had dragged it there. */
export async function seedDockedSidebarWidth(page: Page, width: number): Promise<void> {
  await page.addInitScript((sidebarWidth) => {
    localStorage.setItem("panel-state", JSON.stringify({ version: 17, state: { sidebarWidth } }));
  }, width);
}

function footerLine(page: Page): Locator {
  return page.locator('[data-testid="sidebar-footer-bottom-line"]:visible');
}

export function footerOverflowMenu(page: Page): Locator {
  return page.getByTestId("sidebar-footer-overflow-menu");
}

/** The icon line shows exactly `testIDs`, in order, and every expected control is visible. */
export async function expectFooterActionsInline(page: Page, testIDs: string[]): Promise<void> {
  const line = footerLine(page);
  await expect(line).toHaveCount(1);
  await expect
    .poll(async () =>
      line
        .locator(
          FOOTER_LINE_TEST_IDS.map((testID) => `[data-testid="${testID}"]:visible`).join(","),
        )
        .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid"))),
    )
    .toEqual(testIDs);
}

export async function openFooterOverflow(page: Page): Promise<void> {
  await footerLine(page).getByTestId("sidebar-footer-overflow").click();
  await expect(footerOverflowMenu(page)).toBeVisible();
}

/** The overflow menu lists exactly these actions, in row order. */
export async function expectFooterOverflowActions(page: Page, names: string[]): Promise<void> {
  await expect(footerOverflowMenu(page).getByRole("menuitem")).toHaveText(names);
}

export async function chooseFooterOverflowAction(page: Page, name: string): Promise<void> {
  await footerOverflowMenu(page).getByRole("menuitem", { name }).click();
}
