import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { clickNewChat } from "../support/helpers/launcher";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import {
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";

const LEGACY_ID = "workspace-pane-focus-left-cmd-shift-left";
const STORAGE_KEY = "@paseo:keyboard-shortcut-overrides";
const ACTION = "paseo/workspace.pane.focus.left";
const LABEL = "Focus pane left";

async function expectHelpShortcut(page: Page, text: string) {
  await page.keyboard.press("Shift+?");
  const sheet = page.getByTestId("keyboard-shortcuts-dialog");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId(`shortcut-help-row-${ACTION}`)).toContainText(text);
  await page.keyboard.press("Escape");
  await expect(sheet).not.toBeVisible();
}

async function rowAction(page: Page, action: "clear" | "reset") {
  await page.getByRole("button", { name: `Actions for ${LABEL}`, exact: true }).click();
  await page.getByTestId(`shortcut-${action}-${ACTION}`).click();
}

for (const saved of ["Alt+H", null]) {
  test(`macOS web preserves a saved ${saved ?? "unassignment"} and allows independent edits and reset`, async ({
    page,
    withWorkspace,
  }, testInfo) => {
    await page.addInitScript(
      ({ id, value, storageKey }) => {
        Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
        // Seed once: reloads must read the choices written through Settings.
        if (!sessionStorage.getItem("pane-shortcut-seeded")) {
          localStorage.setItem(storageKey, JSON.stringify({ [id]: value }));
          sessionStorage.setItem("pane-shortcut-seeded", "true");
        }
      },
      { id: LEGACY_ID, value: saved, storageKey: STORAGE_KEY },
    );
    await page.setViewportSize({ width: 1600, height: 1000 });
    const workspace = await withWorkspace({ prefix: "pane-shortcut-upgrade-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    await runWorkspaceActionFromCommandCenter(page, "Split pane right");
    await page
      .getByTestId("workspace-new-tab-panel")
      .filter({ visible: true })
      .getByRole("button", { name: "Agent", exact: true })
      .click();
    const inputs = page
      .getByRole("textbox", { name: "Message agent..." })
      .filter({ visible: true });
    await expect(inputs).toHaveCount(2);
    await expect(inputs.nth(1)).toBeFocused();
    await page.keyboard.press("Alt+H");
    await expect(inputs.nth(saved === null ? 1 : 0)).toBeFocused();

    await openShortcutSettings(page);
    await expect(shortcutRow(page, LABEL)).toContainText(saved === null ? "Not set" : "⌥H");
    await expectHelpShortcut(page, saved === null ? "Not set" : "⌥H");
    await shortcutRow(page, LABEL).screenshot({
      path: testInfo.outputPath("inherited-pane-shortcut.png"),
      animations: "disabled",
    });
    // An inherited choice must offer Reset, even without a new-id storage entry.
    await page.getByRole("button", { name: `Actions for ${LABEL}`, exact: true }).click();
    await expect(page.getByTestId(`shortcut-reset-${ACTION}`)).toBeVisible();
    await page.keyboard.press("Escape");
    await startRebinding(page, LABEL);
    await pressCapturedKeys(page, "Alt+J");
    await saveRebinding(page, LABEL);
    await expect(shortcutRow(page, LABEL)).toContainText("⌥J");
    await page.reload();
    await expect(shortcutRow(page, LABEL)).toContainText("⌥J");
    await expectHelpShortcut(page, "⌥J");

    await workspace.navigateTo();
    await expect(inputs).toHaveCount(2);
    await inputs.nth(1).focus();
    await page.keyboard.press("Alt+J");
    await expect(inputs.nth(0)).toBeFocused();
    await openShortcutSettings(page);
    await rowAction(page, "clear");
    await expect(shortcutRow(page, LABEL)).toContainText("Not set");
    await page.reload();
    await expect(shortcutRow(page, LABEL)).toContainText("Not set");
    await expectHelpShortcut(page, "Not set");
    await rowAction(page, "reset");
    await expect(shortcutRow(page, LABEL)).toContainText("⇧⌘←");
    await page.reload();
    await expect(shortcutRow(page, LABEL)).toContainText("⇧⌘←");
    await expectHelpShortcut(page, "⇧⌘←");
    await shortcutRow(page, LABEL).screenshot({
      path: testInfo.outputPath("reset-pane-shortcut.png"),
      animations: "disabled",
    });
    const stored = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
      STORAGE_KEY,
    );
    expect(stored[LEGACY_ID]).toBe(saved);

    await workspace.navigateTo();
    await expect(inputs).toHaveCount(2);
    await inputs.nth(1).focus();
    await page.keyboard.press("Meta+Shift+ArrowLeft");
    await expect(inputs.nth(1)).toBeFocused();
    await inputs.nth(1).blur();
    await page.keyboard.press("Meta+Shift+ArrowLeft");
    await expect(inputs.nth(0)).toBeFocused();
  });
}
