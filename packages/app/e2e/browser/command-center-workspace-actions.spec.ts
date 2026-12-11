import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openCommandCenter } from "../support/helpers/command-center";
import {
  createTerminalFromCommandCenter,
  expectDefaultWorkspaceActions,
  expectWorkspaceActionsAvailableThroughSearch,
  makeWorkspacePrimaryGitActionCommit,
  openWorkspaceFromCommandCenter,
} from "../support/helpers/command-center-workspace-actions";
import { seedWorkspace } from "../support/helpers/seed-client";

const GROUP_BY_STATUS = "Group by status";
const GROUP_BY_PROJECT = "Group by project";

async function runGroupingEntry(page: Page, label: string, absent: string): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill("group");

  const entry = panel.getByText(label, { exact: true });
  await expect(entry).toBeVisible({ timeout: 30_000 });
  // The entry always names the mode you are not in, so its opposite must never be listed.
  await expect(panel.getByText(absent, { exact: true })).toHaveCount(0);

  await entry.click();
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible({ timeout: 30_000 });
}

test("workspace actions dispatch through the active workspace and grouping flips persist across reload", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const title = "Command Center Workspace Actions";
  const seeded = await seedWorkspace({
    repoPrefix: "command-center-workspace-actions-",
    title,
  });

  try {
    await makeWorkspacePrimaryGitActionCommit(seeded);
    await gotoAppShell(page);

    await test.step("workspace actions use the Git policy and open a terminal", async () => {
      await openWorkspaceFromCommandCenter(page, seeded, title);
      const panel = await openCommandCenter(page);
      // Grouping entries stay query-only and out of the default empty-query list.
      await expect(panel.getByText(GROUP_BY_STATUS, { exact: true })).toHaveCount(0);
      await expect(panel.getByText(GROUP_BY_PROJECT, { exact: true })).toHaveCount(0);
      await expectDefaultWorkspaceActions(panel);
      await expectWorkspaceActionsAvailableThroughSearch(panel);
      await createTerminalFromCommandCenter(page, panel);
    });

    await test.step("sidebar grouping flips through Command Center and persists across reload", async () => {
      const projectList = page.getByTestId("sidebar-project-workspace-list-scroll");
      const statusList = page.getByTestId("sidebar-status-list-scroll");
      await expect(projectList).toBeVisible({ timeout: 30_000 });

      await runGroupingEntry(page, GROUP_BY_STATUS, GROUP_BY_PROJECT);
      await expect(statusList).toBeVisible({ timeout: 30_000 });
      await expect(projectList).toHaveCount(0);

      await page.reload();
      await expect(statusList).toBeVisible({ timeout: 30_000 });

      // Restore default project grouping so persisted state stays clean.
      await runGroupingEntry(page, GROUP_BY_PROJECT, GROUP_BY_STATUS);
      await expect(projectList).toBeVisible({ timeout: 30_000 });
      await expect(statusList).toHaveCount(0);
    });
  } finally {
    await seeded.cleanup();
  }
});
