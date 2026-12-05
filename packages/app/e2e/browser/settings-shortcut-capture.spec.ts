import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import {
  cancelRebinding,
  openShortcutSettings,
  pressCapturedKeys,
  saveRebinding,
  shortcutRow,
  startRebinding,
} from "../support/helpers/shortcut-settings";

// Linux Chromium is not mac: Toggle command center is Ctrl+K, and Toggle
// Explorer sidebar has a row for Ctrl+E and another for its alternate, Ctrl+`.
const COMMAND_CENTER = "Toggle command center";
const EXPLORER_SIDEBAR = "Toggle Explorer sidebar";
const MODE_CYCLE = "Cycle agent mode";

function explorerBackquoteRow(page: Page) {
  return shortcutRow(page, EXPLORER_SIDEBAR).filter({ hasText: "`" });
}

test.describe("Settings → Shortcuts capture", () => {
  test("refuses a key that can never fire, warns on a collision and lets the user's choice win", async ({
    page,
  }) => {
    await openShortcutSettings(page);

    await test.step("refuses a plain key for a shortcut that only works while typing", async () => {
      await startRebinding(page, MODE_CYCLE);
      await pressCapturedKeys(page, "Shift+M");

      const row = shortcutRow(page, MODE_CYCLE);
      await expect(row.getByRole("alert")).toHaveText(
        "This shortcut works while typing, so it needs Ctrl, Cmd or Alt.",
      );
      await expect(row.getByText("End with a number from 1 to 9.")).toBeHidden();
      await expect(row.getByRole("button", { name: "Done" })).toBeDisabled();

      await pressCapturedKeys(page, "Backspace", "Control+M");
      await expect(row.getByRole("alert")).toBeHidden();
      await expect(row.getByRole("button", { name: "Done" })).toBeEnabled();

      await cancelRebinding(page, MODE_CYCLE);
      await expect(row.getByText("Press shortcut...")).toBeHidden();
    });

    await test.step("warns on a collision on both rows and still saves", async () => {
      await startRebinding(page, COMMAND_CENTER);
      await pressCapturedKeys(page, "Control+Backquote");
      await expect(shortcutRow(page, COMMAND_CENTER)).toContainText(
        `Also used by ${EXPLORER_SIDEBAR}`,
      );
      await saveRebinding(page, COMMAND_CENTER);

      await expect(shortcutRow(page, COMMAND_CENTER)).toContainText(
        `Also used by ${EXPLORER_SIDEBAR}`,
      );
      await expect(shortcutRow(page, EXPLORER_SIDEBAR)).toHaveCount(2);
      await expect(
        page.getByRole("button", { name: `Actions for ${EXPLORER_SIDEBAR} (1/2, Ctrl+E)` }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: `Actions for ${EXPLORER_SIDEBAR} (2/2, Ctrl+\`)` }),
      ).toBeVisible();
      await expect(explorerBackquoteRow(page)).toContainText(`Also used by ${COMMAND_CENTER}`);
      await expect(
        shortcutRow(page, EXPLORER_SIDEBAR).filter({ hasNotText: "`" }),
      ).not.toContainText("Also used by");
    });

    await test.step("runs the user's shortcut, not the default it shares keys with", async () => {
      await page.keyboard.press("Control+Backquote");

      await expect(page.getByTestId("command-center-panel")).toBeVisible();
    });
  });
});
