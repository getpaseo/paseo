import path from "node:path";
import { expect, type Dialog, type Page } from "@playwright/test";
import { test } from "../support/fixtures";
import { openAgentRoute, seedRunningMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  clickArchiveWorkspaceMenuItem,
  expectWorkspaceAbsentFromSidebar,
  openProjectContextMenu,
} from "../support/helpers/sidebar";
import { workspaceRow } from "../support/helpers/workspace-archive-undo";

function captureNextDialog(page: Page, action: "accept" | "dismiss"): () => string | null {
  let capturedMessage: string | null = null;
  page.once("dialog", (dialog: Dialog) => {
    capturedMessage = dialog.message();
    if (action === "accept") {
      void dialog.accept();
    } else {
      void dialog.dismiss();
    }
  });
  return () => capturedMessage;
}

test.describe("Destructive confirmations for running work", () => {
  test.describe.configure({ timeout: 90_000 });

  test("confirms before archiving a local-directory workspace with a running agent", async ({
    page,
  }) => {
    const workspace = await seedRunningMockAgentWorkspace({
      repoPrefix: "confirm-archive-running-",
      title: "Running turn during archive",
      model: "five-minute-stream",
      initialPrompt: "Keep working during archive confirmation",
    });

    try {
      await openAgentRoute(page, workspace);
      await expect(workspaceRow(page, workspace.workspaceId)).toBeVisible({ timeout: 30_000 });

      const readCancelMessage = captureNextDialog(page, "dismiss");
      await clickArchiveWorkspaceMenuItem(page, workspace.workspaceId);
      await expect.poll(readCancelMessage).not.toBeNull();
      expect(readCancelMessage()).toContain('Archive "');
      expect(readCancelMessage()).toContain(
        "1 running agent will be stopped (Undo cannot resume a stopped turn)",
      );

      await expect(workspaceRow(page, workspace.workspaceId)).toBeVisible();
      const fetchedAfterCancel = await workspace.client.fetchAgent({ agentId: workspace.agentId });
      expect(fetchedAfterCancel?.agent.status).toBe("running");

      const readConfirmMessage = captureNextDialog(page, "accept");
      await clickArchiveWorkspaceMenuItem(page, workspace.workspaceId);
      await expect.poll(readConfirmMessage).not.toBeNull();

      await expectWorkspaceAbsentFromSidebar(page, workspace.workspaceId);
    } finally {
      await workspace.cleanup();
    }
  });

  test("confirms with workspace and running-agent counts before removing a project", async ({
    page,
  }) => {
    const workspace = await seedRunningMockAgentWorkspace({
      repoPrefix: "confirm-remove-project-",
      title: "Running turn during project remove",
      model: "five-minute-stream",
      initialPrompt: "Keep working during remove project confirmation",
    });

    try {
      await openAgentRoute(page, workspace);
      const projectName = path.basename(workspace.cwd);
      const projectRow = page
        .locator('[data-testid^="sidebar-project-row-"]')
        .filter({ hasText: projectName })
        .first();
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      const testId = await projectRow.getAttribute("data-testid");
      expect(testId).not.toBeNull();
      const projectViewKey = testId!.replace("sidebar-project-row-", "");

      const readCancelMessage = captureNextDialog(page, "dismiss");
      await openProjectContextMenu(page, projectViewKey);
      await page.getByTestId(`sidebar-project-menu-remove-${projectViewKey}`).click();
      await expect.poll(readCancelMessage).not.toBeNull();
      const cancelMessage = readCancelMessage() ?? "";
      expect(cancelMessage).toContain(`Remove "${projectName}"?`);
      expect(cancelMessage).not.toContain("from the sidebar");
      expect(cancelMessage).toContain("1 workspace");
      expect(cancelMessage).toContain("1 agent");
      expect(cancelMessage).toContain("close terminals");
      expect(cancelMessage).toContain("remove Paseo worktrees");
      expect(cancelMessage).toContain("Your project folder will not be changed.");
      expect(cancelMessage).toContain(
        "1 running agent will be stopped (Undo cannot resume a stopped turn)",
      );

      await expect(projectRow).toBeVisible();
      await expect(workspaceRow(page, workspace.workspaceId)).toBeVisible();
      const fetchedAfterCancel = await workspace.client.fetchAgent({ agentId: workspace.agentId });
      expect(fetchedAfterCancel?.agent.status).toBe("running");

      const readConfirmMessage = captureNextDialog(page, "accept");
      await openProjectContextMenu(page, projectViewKey);
      await page.getByTestId(`sidebar-project-menu-remove-${projectViewKey}`).click();
      await expect.poll(readConfirmMessage).not.toBeNull();

      await expectWorkspaceAbsentFromSidebar(page, workspace.workspaceId);
      await expect(projectRow).toHaveCount(0, { timeout: 30_000 });
    } finally {
      await workspace.cleanup();
    }
  });
});
