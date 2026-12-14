import { expect, type Page } from "@playwright/test";
import { pressNewTabShortcut } from "./launcher";

export async function createWorkspaceTabs(page: Page, count: number) {
  for (let index = 0; index < count; index += 1) {
    await pressNewTabShortcut(page);
  }
}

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
