import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  clickNewTerminal,
  gotoWorkspace,
  openNewTabMenuWithShortcut,
} from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

function visibleTerminalTabs(page: Page) {
  return page.locator('[data-testid^="workspace-tab-terminal_"]').filter({ visible: true });
}

// The browser owns Cmd+Shift+brackets for its own tabs, so web keeps
// Alt+Shift+brackets on every OS. Desktop bindings live in the desktop suite.
test("web switches to the previous and next tab with Alt+Shift+[ and ]", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "tab-relative-web-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    const terminalTabs = visibleTerminalTabs(page);
    await clickNewTerminal(page);
    await expect(terminalTabs).toHaveCount(1, { timeout: 30_000 });
    await clickNewTerminal(page);
    await expect(terminalTabs).toHaveCount(2, { timeout: 30_000 });
    const first = terminalTabs.nth(0);
    const second = terminalTabs.nth(1);
    await expect(second).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+Shift+BracketLeft");
    await expect(first).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+Shift+BracketRight");
    await expect(second).toHaveAttribute("aria-selected", "true");
  } finally {
    await workspace.cleanup();
  }
});

async function openBlankTabAfterTerminal(page: Page) {
  await clickNewTerminal(page);
  // Shells such as Ubuntu bash emit an OSC window title on startup, renaming
  // the tab away from "Terminal 1" before focus runs.
  const terminalTab = visibleTerminalTabs(page).first();
  await expect(terminalTab).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused({
    timeout: 30_000,
  });
  await terminalTab.focus();
  await openNewTabMenuWithShortcut(page);
  return page
    .getByRole("button", { name: "New tab", exact: true })
    .and(page.locator('[aria-selected="true"]'));
}

async function middleClickWithoutDefaultMouseUp(tab: Locator) {
  const release = await tab.evaluateHandle((element) => {
    const result = { event: null as Event | null };
    element.addEventListener(
      "mouseup",
      (event) => {
        result.event = event;
      },
      { once: true },
    );
    return result;
  });
  await tab.click({ button: "middle" });
  await expect(tab).toHaveCount(0);
  // Chromium uses the mouseup default action to paste the X11 selection.
  expect(await release.evaluate(({ event }) => event?.defaultPrevented)).toBe(true);
}

test("middle-clicking a tab cancels the mouse release before returning to a terminal", async ({
  page,
  withWorkspace,
}) => {
  const workspace = await withWorkspace({ prefix: "tab-middle-click-" });
  await workspace.navigateTo();
  const tab = await openBlankTabAfterTerminal(page);

  await test.step("close the blank tab without the browser's default middle-button action", async () => {
    await middleClickWithoutDefaultMouseUp(tab);
    await expect(page.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  });
});
