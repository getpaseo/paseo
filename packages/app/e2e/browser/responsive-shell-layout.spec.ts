import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";
import { expect, test } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
} from "../support/helpers/composer";
import { clickNewChat } from "../support/helpers/launcher";
import { capturePersistentShellNodes } from "../support/helpers/responsive-shell";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";

test("keeps the composer draft and shell mounted across wide, portrait, and compact layouts", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "responsive-resize-identity-" });
  try {
    await page.setViewportSize({ width: 800, height: 1280 });
    // Portrait has the tab switcher instead of the tab bar `gotoWorkspace` waits for.
    await page.goto(buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    const tabSwitcher = page
      .getByTestId("workspace-tab-switcher-trigger")
      .filter({ visible: true });
    await expect(tabSwitcher).toBeVisible({ timeout: 30_000 });
    const explorer = page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
    await expect(explorer).toHaveCount(0);
    await page.getByRole("button", { name: "Open Explorer sidebar" }).click();
    await expect(explorer).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
    await waitForWorkspaceTabsVisible(page);
    await clickNewChat(page);
    await expectComposerVisible(page);

    const draftText = "Persistent draft across layouts";
    await composerLocator(page).fill(draftText);
    await expectComposerText(page, draftText);
    const persistentNodes = await capturePersistentShellNodes(page);
    await test.step("portrait", async () => {
      await page.setViewportSize({ width: 800, height: 1280 });
      await expect(tabSwitcher).toBeVisible();
      await expectComposerText(page, draftText);
    });

    await test.step("compact", async () => {
      await page.setViewportSize({ width: 480, height: 800 });
      await expect(page.getByTestId("compact-shell")).toBeVisible();
      await expectComposerText(page, draftText);
    });

    await test.step("wide again", async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await expect(page.getByTestId("wide-shell")).toBeVisible();
      await expect(tabSwitcher).toHaveCount(0);
      await expectComposerText(page, draftText);
    });

    await persistentNodes.expectUnchanged(page);
  } finally {
    await workspace.cleanup();
  }
});
