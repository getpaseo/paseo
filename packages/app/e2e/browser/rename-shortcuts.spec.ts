import { expect, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { expectComposerText } from "../support/helpers/composer";
import { openCommandCenter } from "../support/helpers/command-center";
import { openAgentChat, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";

const RENAME_WORKSPACE_KEYS = "Alt+Shift+N";
const RENAME_TAB_KEYS = "Alt+Shift+R";

async function recordKeys(page: Page, action: string, keys: string): Promise<void> {
  await expect(shortcutRow(page, action).getByText("Not set", { exact: true })).toBeVisible();
  await startRebinding(page, action);
  await pressCapturedKeys(page, keys);
  await saveRebinding(page, action);
  await expect(shortcutRow(page, action).getByText("Not set", { exact: true })).toHaveCount(0);
}

async function submitRename(page: Page, modal: string, from: string, to: string): Promise<void> {
  const input = page.getByTestId(`${modal}-input`);
  await expect(input).toBeFocused({ timeout: 15_000 });
  await expect(input).toHaveValue(from);
  await input.fill(to);
  await page.getByTestId(`${modal}-submit`).click();
  await expect(input).toHaveCount(0, { timeout: 15_000 });
}

test("the workspace and the tab are renamed with the keys recorded in Settings", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "rename-shortcuts-",
    title: "First title",
  });

  try {
    await test.step("Settings lists both without keys and records new ones", async () => {
      await openShortcutSettings(page);
      await recordKeys(page, "Rename workspace", RENAME_WORKSPACE_KEYS);
      await recordKeys(page, "Rename tab", RENAME_TAB_KEYS);
    });

    await openAgentChat(page, agent);
    const composer = page.getByRole("textbox", { name: "Message agent..." });
    await composer.fill("draft");

    await test.step("renames the tab while the composer has focus", async () => {
      await page.keyboard.press(RENAME_TAB_KEYS);
      await submitRename(
        page,
        `workspace-tab-rename-modal-agent-${agent.agentId}`,
        "First title",
        "Second title",
      );
      await expect(page.getByTestId(`workspace-tab-agent_${agent.agentId}`).first()).toContainText(
        "Second title",
      );
    });

    await test.step("renames the workspace while the composer has focus", async () => {
      const title = page.getByTestId("workspace-header-title");
      const before = await title.innerText();
      await composer.click();
      await page.keyboard.press(RENAME_WORKSPACE_KEYS);
      await submitRename(page, "workspace-rename-modal-global", before, "Renamed workspace");
      await expect(title).toHaveText("Renamed workspace");
      await expectComposerText(composer, "draft");
    });

    await test.step("the Command Center shows the recorded keys", async () => {
      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("rename");
      await expect(panel.getByRole("button", { name: /^Rename workspace/ })).toHaveText(/N$/);
      await expect(panel.getByRole("button", { name: /^Rename agent/ })).toHaveText(/R$/);
    });
  } finally {
    await agent.cleanup();
  }
});
