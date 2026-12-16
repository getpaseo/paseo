import { expect, test } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { closeCommandCenter } from "../support/helpers/command-center";
import { openSettingsSection } from "../support/helpers/settings";
import { runCommand } from "../support/helpers/plugin-sidebar-items";
import {
  activateList,
  closeDialogWithEscape,
  closeRecentDecisions,
  expectInboxOpen,
  expectSelection,
  expectSubmitted,
  findCommandCenterRow,
  focusDecisionPane,
  installShortcutsExample,
  installShortcutsExampleOnTwoHosts,
  expectInboxOpenOn,
  showScreenOnHost,
  decisionList,
  openHelpDialog,
  openRecentDecisions,
  searchField,
  SHORTCUTS_PLUGIN_NAME,
} from "../support/helpers/plugin-shortcuts";
import {
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";

// Linux Chromium is not mac: the example's Mod+Shift+I is Ctrl+Shift+I here.
test.describe("Plugin shortcuts", () => {
  test("the example's keys open its screen, move the active list and submit the focused pane", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const example = await installShortcutsExample(page);
    try {
      await test.step("Ctrl+Shift+I opens the Inbox from a workspace", async () => {
        await page.keyboard.press("Control+Shift+I");
        await expectInboxOpen(page);
        await expectSelection(page, "Open", "Approve the migration");
      });

      await test.step("J moves the active list only", async () => {
        await page.keyboard.press("j");
        await expectSelection(page, "Open", "Merge the docs");

        await activateList(page, "Done");
        await page.keyboard.press("j");
        await expectSelection(page, "Done", "Rename the CLI");
        await expectSelection(page, "Open", "Merge the docs");
      });

      await test.step("typing j in the search field types it", async () => {
        await searchField(page).click();
        await page.keyboard.press("j");
        await expect(searchField(page)).toHaveValue("j");
        await expectSelection(page, "Done", "Rename the CLI");
        await searchField(page).fill("");
      });

      await test.step("a dialog over the list stops K, and closing it gives K back", async () => {
        const dialog = await openHelpDialog(page);
        await page.keyboard.press("k");
        await expectSelection(page, "Done", "Rename the CLI");
        await closeDialogWithEscape(page, dialog);

        await page.keyboard.press("k");
        await expectSelection(page, "Done", "Pick a logo");
      });

      await test.step("a popover over the list takes J, and closing it gives J back", async () => {
        await openRecentDecisions(page);
        await page.keyboard.press("j");
        await expectSelection(page, "Recent", "Open the beta");
        await expectSelection(page, "Done", "Pick a logo");
        await closeRecentDecisions(page);

        await page.keyboard.press("j");
        await expectSelection(page, "Done", "Rename the CLI");
      });

      await test.step("the Next decision row in the Command Center moves the active list", async () => {
        await activateList(page, "Open");
        await (await findCommandCenterRow(page, "Next decision")).click();
        await expectSelection(page, "Open", "Ship the release");
      });

      await test.step("the Command Center row and the popover badge show the keys", async () => {
        const row = await findCommandCenterRow(page, "Open Inbox");
        await expect(row).toContainText("Ctrl+Shift+I");
        await closeCommandCenter(page);

        await openRecentDecisions(page);
        await expect(page.getByRole("button", { name: /^Open Inbox/ })).toContainText(
          "Ctrl+Shift+I",
        );
        await closeRecentDecisions(page);
      });

      await test.step("Ctrl+Enter submits the decision in the focused pane only", async () => {
        await example.openWorkspace();
        await runCommand(page, "Compare decisions");
        await expectSubmitted(page, "Approve the migration", false);
        await expectSubmitted(page, "Ship the release", false);

        await focusDecisionPane(page, "Ship the release");
        await page.keyboard.press("Control+Enter");
        await expectSubmitted(page, "Ship the release", true);
        await expectSubmitted(page, "Approve the migration", false);

        await focusDecisionPane(page, "Approve the migration");
        await page.keyboard.press("Control+Enter");
        await expectSubmitted(page, "Approve the migration", true);
      });

      await test.step("Settings lists the actions under the plugin's name, and a new key replaces the old", async () => {
        await openShortcutSettings(page);
        await expect(page.getByText(SHORTCUTS_PLUGIN_NAME, { exact: true })).toBeVisible();
        await expect(shortcutRow(page, "Open Inbox")).toContainText("Ctrl+Shift+I");
        await expect(shortcutRow(page, "Next decision")).toContainText("J");

        await startRebinding(page, "Open Inbox");
        await pressCapturedKeys(page, "Control+Shift+U");
        await saveRebinding(page, "Open Inbox");
        await expect(shortcutRow(page, "Open Inbox")).toContainText("Ctrl+Shift+U");

        await page.keyboard.press("Control+Shift+U");
        await expectInboxOpen(page);

        const row = await findCommandCenterRow(page, "Open Inbox");
        await expect(row).toContainText("Ctrl+Shift+U");
        await closeCommandCenter(page);
      });
    } finally {
      await example.close();
    }
  });

  test("a plugin on two hosts has one Settings row and keeps its shortcut when one host goes offline", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const hosts = await installShortcutsExampleOnTwoHosts(page);
    try {
      await test.step("Settings lists each action once", async () => {
        await openSettings(page);
        await openSettingsSection(page, "shortcuts");
        await expect(shortcutRow(page, "Open Inbox")).toHaveCount(1);
        await expect(shortcutRow(page, "Next decision")).toHaveCount(1);
      });

      await test.step("Ctrl+Shift+I opens the Inbox, and the user moves it to Secondary", async () => {
        await page.keyboard.press("Control+Shift+I");
        await expect(decisionList(page, "Open")).toBeVisible();
        await showScreenOnHost(page, "Secondary");
        await expectInboxOpenOn(page, hosts.secondaryServerId);
      });

      await test.step("with Secondary offline, Ctrl+Shift+I opens the Inbox on Primary", async () => {
        await hosts.disconnectSecondary();
        await page.keyboard.press("Control+Shift+I");
        await expectInboxOpenOn(page, hosts.primaryServerId);
      });
    } finally {
      await hosts.close();
    }
  });
});
