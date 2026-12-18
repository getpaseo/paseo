import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { observeArchivedWorkspaces } from "../support/helpers/archive-head";
import { openCommandCenter, selectCommandCenterTab } from "../support/helpers/command-center";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  expectWorkspaceAbsentFromSidebar,
  selectWorkspaceInSidebar,
} from "../support/helpers/sidebar";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

async function archiveWorkspaceOutsideTheApp(workspace: SeededWorkspace): Promise<void> {
  const result = await workspace.client.archiveWorkspace(workspace.workspaceId);
  expect(result.error).toBeNull();
}

test.describe("Workspace archive cache coherence", () => {
  test("an archived selected workspace cannot return from the durable cache", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-cache-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await selectWorkspaceInSidebar(page, workspace.workspaceId);
      await waitForWorkspaceInReplicaCache(page, workspace.workspaceId);

      await archiveWorkspaceOutsideTheApp(workspace);

      await expectWorkspaceAbsentFromSidebar(page, workspace.workspaceId);
      // The route offers the archived workspace back; the cached one never returns as live.
      await expect(page.getByTestId("workspace-archived-name")).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("a workspace archived elsewhere is listed as archived without asking the host", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-head-" });
    const archive = observeArchivedWorkspaces(page);

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await archiveWorkspaceOutsideTheApp(workspace);
      await archive.expectPushed(workspace.workspaceId);

      const panel = await openCommandCenter(page);
      await selectCommandCenterTab(panel, "Archived");
      await expect(
        panel.getByTestId(`command-center-workspace-${getServerId()}:${workspace.workspaceId}`),
      ).toBeVisible();
      expect(archive.listRequests()).toBe(0);
    } finally {
      await workspace.cleanup();
    }
  });
});
