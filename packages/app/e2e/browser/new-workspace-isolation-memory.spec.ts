import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { drillIntoProvider, openModelPicker } from "../support/helpers/agent-profiles";
import { expectRememberedModel } from "../support/helpers/model-memory";
import {
  archiveLocalWorkspaceFromDaemon,
  archiveWorkspaceFromDaemon,
  assertNewWorkspaceSidebarAndHeader,
  connectNewWorkspaceDaemonClient,
  expectNewWorkspaceProjectSelected,
  expectWorkspaceIsolationSelected,
  openNewWorkspaceComposer,
  openProjectViaDaemon,
  openStartingRefPicker,
  selectBranchInPicker,
} from "../support/helpers/new-workspace";
import { expectNoTruncation } from "../support/helpers/no-truncation";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { createTempGitRepo } from "../support/helpers/workspace";
import { getServerId } from "../support/helpers/server-id";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// Regression for "the local / worktree selection in the new workspace is not
// remembered." The isolation choice persists in the create-form preferences
// (FormPreferences.isolation), so it must survive the create→reopen remount:
// creating a worktree workspace navigates away from /new and unmounts it, and
// reopening New Workspace has to still show "New worktree".
test.describe("New workspace isolation memory", () => {
  let client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  const localWorkspaceIds = new Set<string>();
  const createdWorktreeDirectories = new Set<string>();

  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
  });

  test.afterEach(async () => {
    if (client) {
      for (const workspaceDirectory of createdWorktreeDirectories) {
        await archiveWorkspaceFromDaemon(client, workspaceDirectory).catch(() => undefined);
      }
      for (const workspaceId of localWorkspaceIds) {
        await archiveLocalWorkspaceFromDaemon(client, workspaceId).catch(() => undefined);
      }
    }
    createdWorktreeDirectories.clear();
    localWorkspaceIds.clear();
    await client?.close().catch(() => undefined);
  });

  test("remembers the worktree isolation choice after creating a workspace", async ({ page }) => {
    const serverId = getServerId();
    const tempRepo = await createTempGitRepo("isolation-memory-", { branches: ["main", "dev"] });

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      // First visit: the screen opens on Local, switch it to New worktree and create.
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await expectWorkspaceIsolationSelected(page, "local");
      await page.getByTestId("workspace-create-isolation-trigger").click();
      const isolationPopup = page.getByTestId("combobox-desktop-container").last();
      await expect(isolationPopup).toBeVisible({ timeout: 30_000 });
      await expectNoTruncation(isolationPopup);
      await page.getByTestId("workspace-create-isolation-worktree").click();
      await expectWorkspaceIsolationSelected(page, "worktree");

      await openStartingRefPicker(page);
      await selectBranchInPicker(page, "dev");

      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      // Second visit (fresh mount of /new): the worktree choice must stick.
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await expectWorkspaceIsolationSelected(page, "worktree");
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("remembers isolation and model choices separately per project across switches", async ({
    page,
  }) => {
    const serverId = getServerId();
    const repoA = await createTempGitRepo("project-memory-a-", { branches: ["main"] });
    const repoB = await createTempGitRepo("project-memory-b-", { branches: ["main"] });

    try {
      const projectA = await openProjectViaDaemon(client, repoA.path);
      const projectB = await openProjectViaDaemon(client, repoB.path);
      localWorkspaceIds.add(projectA.workspaceId);
      localWorkspaceIds.add(projectB.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      // Configure Project A: worktree + Five minute stream.
      await openNewWorkspaceComposer(page, {
        projectKey: projectA.projectKey,
        projectDisplayName: projectA.projectDisplayName,
      });
      await page.getByTestId("workspace-create-isolation-trigger").click();
      await page.getByTestId("workspace-create-isolation-worktree").click();
      await expectWorkspaceIsolationSelected(page, "worktree");
      await openModelPicker(page);
      await drillIntoProvider(page, "mock");
      await page
        .getByTestId("combobox-desktop-container")
        .getByText("Five minute stream", { exact: true })
        .click();
      await expectRememberedModel(page, "Five minute stream");

      // Switch to Project B on the same screen and configure: local + Ten second stream.
      const projectTrigger = page.getByTestId("new-workspace-project-picker-trigger");
      await projectTrigger.click();
      await page
        .getByTestId(
          `new-workspace-project-picker-option-${projectEquivalenceViewKey(projectB.projectKey)}`,
        )
        .click();
      await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);

      await page.getByTestId("workspace-create-isolation-trigger").click();
      await page.getByTestId("workspace-create-isolation-local").click();
      await expectWorkspaceIsolationSelected(page, "local");
      await openModelPicker(page);
      await drillIntoProvider(page, "mock");
      await page
        .getByTestId("combobox-desktop-container")
        .getByText("Ten second stream", { exact: true })
        .click();
      await expectRememberedModel(page, "Ten second stream");

      // Switching back to Project A restores A's worktree + model.
      await projectTrigger.click();
      await page
        .getByTestId(
          `new-workspace-project-picker-option-${projectEquivalenceViewKey(projectA.projectKey)}`,
        )
        .click();
      await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
      await expectWorkspaceIsolationSelected(page, "worktree");
      await expectRememberedModel(page, "Five minute stream");

      // Switching to Project B restores B's local + model, and survives creating + remounting /new.
      await projectTrigger.click();
      await page
        .getByTestId(
          `new-workspace-project-picker-option-${projectEquivalenceViewKey(projectB.projectKey)}`,
        )
        .click();
      await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);
      await expectWorkspaceIsolationSelected(page, "local");
      await expectRememberedModel(page, "Ten second stream");

      await page.getByTestId("message-input-root").getByRole("button", { name: "Create" }).click();
      const createdB = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: projectB.workspaceId,
        projectDisplayName: projectB.projectDisplayName,
      });
      localWorkspaceIds.add(createdB.workspaceId);

      await openNewWorkspaceComposer(page, {
        projectKey: projectA.projectKey,
        projectDisplayName: projectA.projectDisplayName,
      });
      await expectWorkspaceIsolationSelected(page, "worktree");
      await expectRememberedModel(page, "Five minute stream");

      await openNewWorkspaceComposer(page, {
        projectKey: projectB.projectKey,
        projectDisplayName: projectB.projectDisplayName,
      });
      await expectWorkspaceIsolationSelected(page, "local");
      await expectRememberedModel(page, "Ten second stream");
    } finally {
      await repoA.cleanup();
      await repoB.cleanup();
    }
  });
});
