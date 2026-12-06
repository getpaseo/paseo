import { expect, type Page } from "@playwright/test";
import { pressNewTabShortcut } from "./launcher";
import { panWorkspaceTabsWithWheel } from "./workspace-tabs";
import type { CreatedWorkspace } from "./with-workspace";

const OVERFLOWING_TABS_VIEWPORT = { width: 1100, height: 800 };
const OVERFLOWING_TABS_COUNT = 24;

/** Open a narrow workspace with enough tabs to exercise the horizontal strip. */
export async function openOverflowingWorkspaceTabs(
  page: Page,
  workspace: CreatedWorkspace,
): Promise<void> {
  await page.setViewportSize(OVERFLOWING_TABS_VIEWPORT);
  await workspace.navigateTo();

  await createWorkspaceTabs(page, OVERFLOWING_TABS_COUNT);
}

export async function createWorkspaceTabs(page: Page, count: number) {
  for (let index = 0; index < count; index += 1) {
    await pressNewTabShortcut(page);
  }
}

export { panWorkspaceTabsWithWheel };

function workspaceTabs(page: Page) {
  return page
    .getByTestId("workspace-tabs-scroll")
    .getByRole("button")
    .and(page.locator("[aria-selected]"));
}

export async function openWorkspaceTabTarget(page: Page, target: "Diff" | "Agent") {
  await page
    .getByTestId("workspace-new-tab-panel")
    .filter({ visible: true })
    .getByRole("button", { name: target, exact: true })
    .click();
}

export async function selectFirstWorkspaceTab(page: Page) {
  await workspaceTabs(page).first().click();
}

export async function switchWorkspaceTab(page: Page, direction: "previous" | "next", steps = 1) {
  const shortcut = direction === "previous" ? "Alt+Shift+BracketLeft" : "Alt+Shift+BracketRight";
  for (let step = 0; step < steps; step += 1) {
    await page.keyboard.press(shortcut);
  }
}

export async function expectSelectedWorkspaceTabInView(
  page: Page,
  { index, count, label }: { index: number; count: number; label: string },
) {
  const tabs = workspaceTabs(page);
  await expect(tabs).toHaveCount(count);
  const tab = tabs.nth(index);
  await expect(tab).toHaveText(label);
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect.soft(tab).toBeInViewport({ ratio: 0.99, timeout: 3_000 });
}
