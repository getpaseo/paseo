import type { Page } from "@playwright/test";
import { expect, test } from "../../app/e2e/support/fixtures";
import { gotoAppShell, openSettings } from "../../app/e2e/support/helpers/app";
import { clickNewChat } from "../../app/e2e/support/helpers/launcher";
import { runWorkspaceActionFromCommandCenter } from "../../app/e2e/support/helpers/command-center-workspace-actions";
import { openSettingsSection } from "../../app/e2e/support/helpers/settings";
import { shortcutRow } from "../../app/e2e/support/helpers/shortcut-settings";

// Exercise the real app and daemon with the same desktop bridge boundary used
// by keyboard-shortcut-unassign.spec.ts. This is not a packaged Electron test.
async function installMacDesktopBridge(page: Page) {
  await page.addInitScript(() => {
    window.paseoDesktop = {
      platform: "darwin",
      events: { on: () => () => {} },
      invoke: async (command: string) => {
        if (command === "desktop_daemon_status") {
          return { status: "stopped", desktopManaged: false, ownedByDesktop: false };
        }
        if (command === "desktop_daemon_logs") return { logPath: "", contents: "" };
        if (command === "check_app_update") return { hasUpdate: false, readyToInstall: false };
        if (command === "get_cli_install_status") return { installed: false };
        if (command === "desktop_get_system_idle_time") return 0;
        if (command === "get_desktop_settings") {
          return {
            releaseChannel: "stable",
            daemon: { manageBuiltInDaemon: false, keepRunningAfterQuit: true },
          };
        }
        return null;
      },
    };
  });
}

for (const { split, forward, backward } of [
  { split: "right", forward: "Right", backward: "Left" },
  { split: "down", forward: "Down", backward: "Up" },
]) {
  test(`default pane focus keeps working after the ${split} composer autofocuses`, async ({
    page,
    withWorkspace,
  }, testInfo) => {
    await installMacDesktopBridge(page);
    await page.setViewportSize({ width: 1600, height: 1000 });
    const workspace = await withWorkspace({ prefix: "pane-focus-default-" });
    await workspace.navigateTo();
    await clickNewChat(page);
    const inputs = page
      .getByRole("textbox", { name: "Message agent..." })
      .filter({ visible: true });
    await expect(inputs).toHaveCount(1);
    await runWorkspaceActionFromCommandCenter(page, `Split pane ${split}`);
    // The empty pane's launcher creates a draft composer without starting an agent.
    await page
      .getByTestId("workspace-new-tab-panel")
      .filter({ visible: true })
      .getByRole("button", { name: "Agent", exact: true })
      .click();
    await expect(inputs).toHaveCount(2);
    const first = inputs.nth(0);
    const second = inputs.nth(1);
    await expect(second).toBeFocused();
    for (let hop = 0; hop < 3; hop++) {
      await page.keyboard.press(`Meta+Alt+Arrow${backward}`);
      await expect(first).toBeFocused();
      await page.keyboard.press(`Meta+Alt+Arrow${forward}`);
      await expect(second).toBeFocused();
    }
    await second.fill("Keep native text selection");
    await page.keyboard.press("Meta+ArrowRight");
    await second.evaluate((input) => {
      input.addEventListener("keydown", function observeSelection(event) {
        if (event.key !== "ArrowLeft" || !event.metaKey || !event.shiftKey) return;
        input.dataset.selectionDefaultPrevented = String(event.defaultPrevented);
        input.removeEventListener("keydown", observeSelection);
      });
    });
    await page.keyboard.press("Meta+Shift+ArrowLeft");
    await expect(second).toHaveAttribute("data-selection-default-prevented", "false");
    await expect(second).toBeFocused();
    // Linux Chromium delivers the key but does not implement macOS selection.
    if (process.platform === "darwin") {
      await expect
        .poll(() =>
          second.evaluate(
            (input: HTMLTextAreaElement) => input.selectionEnd - input.selectionStart,
          ),
        )
        .toBeGreaterThan(0);
    }
    await page.screenshot({
      path: testInfo.outputPath("pane-focus-selection.png"),
      animations: "disabled",
    });
  });
}

test("Settings and the shortcut sheet show Option+Command arrows", async ({ page }, testInfo) => {
  await installMacDesktopBridge(page);
  await gotoAppShell(page);
  await openSettings(page);
  await openSettingsSection(page, "shortcuts");
  await shortcutRow(page, "Focus pane down").scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("pane-focus-settings.png"),
    animations: "disabled",
  });
  for (const [direction, symbol] of [
    ["left", "←"],
    ["right", "→"],
    ["up", "↑"],
    ["down", "↓"],
  ]) {
    await expect(shortcutRow(page, `Focus pane ${direction}`)).toContainText(`⌥⌘${symbol}`);
  }
  await page.keyboard.press("Shift+?");
  const sheet = page.getByTestId("keyboard-shortcuts-dialog");
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveCSS("opacity", "1");
  await sheet
    .getByTestId("shortcut-help-row-paseo/workspace.pane.focus.down")
    .scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath("pane-focus-sheet.png"),
    animations: "disabled",
  });
  for (const [direction, symbol] of [
    ["left", "←"],
    ["right", "→"],
    ["up", "↑"],
    ["down", "↓"],
  ]) {
    await expect(
      sheet.getByTestId(`shortcut-help-row-paseo/workspace.pane.focus.${direction}`),
    ).toContainText(`⌥⌘${symbol}`);
  }
});
