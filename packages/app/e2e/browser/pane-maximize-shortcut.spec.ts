import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { expectComposerText } from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

const ACTION = "Toggle maximize pane";
const DEFAULT_SHORTCUT = process.platform === "darwin" ? "Meta+Shift+Enter" : "Control+Shift+Enter";
const REBOUND_SHORTCUT = "Alt+Shift+M";

async function openChat(page: Page, workspaceId: string): Promise<void> {
  await gotoWorkspace(page, workspaceId);
  await waitForWorkspaceTabsVisible(page);
  await clickNewChat(page);
}

/** Splits right and returns both panes: the chat, and the new one that takes focus. */
async function splitChatRight(page: Page) {
  await runWorkspaceActionFromCommandCenter(page, "Split pane right");
  const panes = page.locator('[data-testid^="workspace-pane-"]');
  const paneWith = async (testId: string) => {
    const pane = panes.filter({ has: page.getByTestId(testId) });
    await expect(pane).toBeVisible({ timeout: 30_000 });
    return page.getByTestId((await pane.getAttribute("data-testid"))!);
  };
  return {
    chat: await paneWith("message-input-root"),
    focused: await paneWith("workspace-new-tab-panel"),
  };
}

async function expectMaximized(pane: Locator, hidden: Locator): Promise<void> {
  await expect(pane.getByRole("button", { name: "Restore pane" })).toBeVisible();
  await expect(hidden).toBeHidden();
}

async function expectSplit(first: Locator, second: Locator): Promise<void> {
  await expect(first.getByRole("button", { name: "Maximize pane" })).toBeVisible();
  await expect(second.getByRole("button", { name: "Maximize pane" })).toBeVisible();
}

async function rebindMaximizeShortcut(page: Page, keys: string): Promise<void> {
  await openShortcutSettings(page);
  await expect(shortcutRow(page, ACTION)).toBeVisible();
  await startRebinding(page, ACTION);
  await pressCapturedKeys(page, keys);
  await saveRebinding(page, ACTION);
}

test("the focused split pane is maximized and restored from the keyboard", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const workspace = await seedWorkspace({ repoPrefix: "pane-maximize-shortcut-" });

  try {
    await openChat(page, workspace.workspaceId);

    await test.step("does nothing with a single pane", async () => {
      await page.keyboard.press(DEFAULT_SHORTCUT);

      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("pane");
      // Wait for the pane rows, so the absent one is not an unpopulated list.
      await expect(panel.getByRole("button", { name: /^Split pane right/ })).toBeVisible();
      await expect(panel.getByRole("button", { name: ACTION })).toHaveCount(0);
      await page.keyboard.press("Escape");
    });

    const { chat, focused } = await splitChatRight(page);
    await expectSplit(chat, focused);

    await test.step("maximizes the focused pane and restores it", async () => {
      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectMaximized(focused, chat);

      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectSplit(chat, focused);
    });

    await test.step("restores the maximized pane after pane focus has moved away", async () => {
      const composer = chat.getByRole("textbox", { name: "Message agent..." });
      await composer.click();
      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectMaximized(chat, focused);
      await expectComposerText(composer, "");

      await runWorkspaceActionFromCommandCenter(page, "Focus pane right");
      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectSplit(chat, focused);

      // Focus did move to the hidden pane: the next toggle maximizes that one.
      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectMaximized(focused, chat);
      await page.keyboard.press(DEFAULT_SHORTCUT);
      await expectSplit(chat, focused);
    });

    await test.step("shows the shortcut on the toolbar button", async () => {
      await focused.getByRole("button", { name: "Maximize pane" }).hover();
      const tooltip = page.getByRole("tooltip").filter({ hasText: "Maximize pane" });
      await expect(tooltip).toContainText(/Enter|⏎/);
    });

    await test.step("runs from the Command Center", async () => {
      await runWorkspaceActionFromCommandCenter(page, ACTION);
      await expectMaximized(focused, chat);
      await runWorkspaceActionFromCommandCenter(page, ACTION);
      await expectSplit(chat, focused);
    });

    await test.step("follows the shortcut the user records in Settings", async () => {
      await rebindMaximizeShortcut(page, REBOUND_SHORTCUT);
      await gotoWorkspace(page, workspace.workspaceId);

      await page.keyboard.press(REBOUND_SHORTCUT);
      await expect(page.getByRole("button", { name: "Restore pane" })).toBeVisible();
      await page.keyboard.press(REBOUND_SHORTCUT);
      await expect(page.getByRole("button", { name: "Restore pane" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Maximize pane" })).toHaveCount(2);
    });
  } finally {
    await workspace.cleanup();
  }
});
