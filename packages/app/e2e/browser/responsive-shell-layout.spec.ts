import { expect, test } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
} from "../support/helpers/composer";
import { clickNewChat, gotoWorkspace } from "../support/helpers/launcher";
import { capturePersistentShellNodes } from "../support/helpers/responsive-shell";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  ensureExplorerSidebar,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

test("keeps the composer draft and shell mounted across wide, portrait, and compact layouts", async ({
  page,
}) => {
  const workspace = await seedWorkspace({ repoPrefix: "responsive-resize-identity-" });
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await gotoWorkspace(page, workspace.workspaceId);
    await waitForWorkspaceTabsVisible(page);
    await ensureExplorerSidebar(page);
    await clickNewChat(page);
    await expectComposerVisible(page);

    const draftText = "Persistent draft across layouts";
    await composerLocator(page).fill(draftText);
    await expectComposerText(page, draftText);
    const persistentNodes = await capturePersistentShellNodes(page);

    const tabSwitcher = page
      .getByTestId("workspace-tab-switcher-trigger")
      .filter({ visible: true });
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
