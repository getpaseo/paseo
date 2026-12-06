import { expect, test } from "../support/fixtures";
import { clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { renameModalInput, renameModalSubmit } from "../support/helpers/rename";
import { seedWorkspace } from "../support/helpers/seed-client";
import { expectTerminalCloseControl, terminalTab } from "../support/helpers/workspace-tabs";

test("a renamed terminal tab drops its close button when the pointer is no longer on it", async ({
  page,
}) => {
  const workspace = await seedWorkspace({
    repoPrefix: "terminal-tab-close-rename-",
    git: false,
  });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    await clickNewTerminal(page);
    const list = () =>
      workspace.client.listTerminals(workspace.repoPath, undefined, {
        workspaceId: workspace.workspaceId,
      });
    await expect.poll(async () => (await list()).terminals.length).toBe(1);
    const terminalId = (await list()).terminals[0]!.id;
    const tab = terminalTab(page, terminalId);

    await test.step("hovering the tab reveals its close button", async () => {
      await tab.hover();
      await expectTerminalCloseControl(page, terminalId, "shown");
    });

    await test.step("renaming from the tab menu leaves the pointer outside the tab", async () => {
      await tab.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
      const modal = `workspace-tab-rename-modal-terminal-${terminalId}`;
      await renameModalInput(page, modal).fill("ci");
      await renameModalSubmit(page, modal).click();
      await expect(renameModalInput(page, modal)).toHaveCount(0);
    });

    await test.step("the close button is gone even though the pointer never crossed the tab", async () => {
      await expectTerminalCloseControl(page, terminalId, "hidden");
    });
  } finally {
    await workspace.cleanup();
  }
});
