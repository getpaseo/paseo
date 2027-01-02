import path from "node:path";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { test, expect, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { openProjectContextMenu } from "../support/helpers/sidebar";
import {
  addProjectFlowInput,
  addProjectFlowSubmit,
  openAddProjectFlow,
} from "../support/helpers/add-project-flow";
import {
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { expectOpenedProject } from "../support/helpers/project-picker-ui";
import { connectSeedClient, seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { createTempGitRepo } from "../support/helpers/workspace";
import { answerArchiveWarning } from "../support/helpers/workspace-archive-undo";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { openChangesTreePanel } from "../support/helpers/workspace-tabs";

function workspaceRowTestId(workspaceId: string): string {
  return `sidebar-workspace-row-${getServerId()}:${workspaceId}`;
}

async function archiveWorkspaceFromSidebar(page: Page, workspaceId: string): Promise<void> {
  const serverId = getServerId();
  const row = page.getByTestId(workspaceRowTestId(workspaceId));
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.hover();

  const kebab = page.getByTestId(`sidebar-workspace-kebab-${serverId}:${workspaceId}`);
  await expect(kebab).toBeVisible({ timeout: 10_000 });
  await kebab.click();

  const archiveItem = page.getByTestId(`sidebar-workspace-menu-archive-${serverId}:${workspaceId}`);
  await expect(archiveItem).toBeVisible({ timeout: 10_000 });
  await archiveItem.click();
}

async function clickRemoveProjectMenuItem(page: Page, projectViewKey: string): Promise<void> {
  const projectRow = page.getByTestId(`sidebar-project-row-${projectViewKey}`);
  await expect(projectRow).toBeVisible({ timeout: 30_000 });
  await openProjectContextMenu(page, projectViewKey);

  const removeItem = page.getByTestId(`sidebar-project-menu-remove-${projectViewKey}`);
  await expect(removeItem).toBeVisible({ timeout: 10_000 });
  await removeItem.click();
}

async function answerRemoveProjectWarning(
  page: Page,
  projectViewKey: string,
  action: "accept" | "dismiss",
) {
  return await answerArchiveWarning(page, action, () =>
    clickRemoveProjectMenuItem(page, projectViewKey),
  );
}

async function hostListsProject(
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>,
  projectId: string,
): Promise<boolean> {
  const { projects } = await client.listProjects();
  return projects.some((entry) => entry.projectId === projectId);
}

async function waitForDirectoryRemoved(directoryPath: string): Promise<void> {
  await expect.poll(() => existsSync(directoryPath), { timeout: 30_000 }).toBe(false);
}

async function removeProjectFromSidebar(page: Page, projectViewKey: string): Promise<void> {
  // Removing a project raises a browser confirm; accept it so the
  // user-confirmed removal proceeds deterministically.
  await answerRemoveProjectWarning(page, projectViewKey, "accept");
}

async function addProjectFromPicker(page: Page, projectPath: string): Promise<string> {
  await openAddProjectFlow(page);

  const input = addProjectFlowInput(page);
  await input.fill(projectPath);
  await page.keyboard.press("Enter");

  const projectRow = page
    .locator('[data-testid^="sidebar-project-row-"]')
    .filter({ hasText: path.basename(projectPath) })
    .first();
  await expect(projectRow).toBeVisible({ timeout: 30_000 });

  const testId = await projectRow.getAttribute("data-testid");
  expect(testId).not.toBeNull();
  return testId!.replace("sidebar-project-row-", "");
}

async function waitForSidebarProjectListReady(page: Page): Promise<void> {
  await page
    .locator('[data-testid="sidebar-project-empty-state"], [data-testid^="sidebar-project-row-"]')
    .first()
    .waitFor({ state: "visible", timeout: 60_000 });
}

test.describe("Project picker search", () => {
  test("opens a project from a fuzzy directory-name search", async ({
    page,
    projectPickerFixture,
  }) => {
    await gotoAppShell(page);
    await waitForSidebarProjectListReady(page);
    await openAddProjectFlow(page);

    const input = addProjectFlowInput(page);
    await input.fill(projectPickerFixture.fuzzyQuery);

    const suggestion = page.getByText(projectPickerFixture.projectName, { exact: false }).first();
    await expect(suggestion).toBeVisible({ timeout: 30_000 });
    await suggestion.click();
    await addProjectFlowSubmit(page).click();

    const projectId = await expectOpenedProject(page, projectPickerFixture.projectName);
    projectPickerFixture.rememberProjectId(projectId);
  });

  test("shows a loading state after typing while directory suggestions are pending", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await waitForSidebarProjectListReady(page);
    await openAddProjectFlow(page);

    const input = addProjectFlowInput(page);
    await input.fill("paseo-loading-state-no-match");

    await expect(page.getByText("Searching...", { exact: true })).toBeVisible();
  });
});

// Projects are parents in the sidebar. Archiving the last workspace leaves the
// project row in place with a ghost "+ New workspace" child row.
test.describe("Project with no workspaces persists", () => {
  test("adding a project starts with only a new-workspace child row", async ({ page }) => {
    const repo = await createTempGitRepo("empty-project-add-");
    const client = await connectSeedClient();
    let projectId: string | null = null;

    try {
      await gotoAppShell(page);
      await waitForSidebarProjectListReady(page);

      projectId = await addProjectFromPicker(page, repo.path);
      const projectRow = page.getByTestId(`sidebar-project-row-${projectId}`);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(projectRow).toContainText(path.basename(repo.path));
      await expect(page.getByTestId(`sidebar-workspace-list-${projectId}`)).toHaveCount(0);

      const newWorkspaceRow = page.getByTestId(`sidebar-project-new-workspace-row-${projectId}`);
      await expect(newWorkspaceRow).toBeVisible({ timeout: 30_000 });
      await expect(newWorkspaceRow).toContainText("New workspace");

      const workspaces = await client.fetchWorkspaces({ filter: { projectId } });
      expect(workspaces.entries).toEqual([]);
    } finally {
      if (projectId) {
        await client.removeProject(projectId).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  });

  test("archiving the only workspace keeps the project row with creation still reachable", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "empty-project-persists-" });

    try {
      const projectViewKey = projectEquivalenceViewKey(workspace.projectKey);
      const projectRow = page.getByTestId(`sidebar-project-row-${projectViewKey}`);
      const newWorkspaceRow = page.getByTestId(
        `sidebar-project-new-workspace-row-${projectViewKey}`,
      );
      const globalNewWorkspace = page.getByTestId("sidebar-global-new-workspace");

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      const workspaceRow = page.getByTestId(workspaceRowTestId(workspace.workspaceId));
      await expect(workspaceRow).toBeVisible({
        timeout: 30_000,
      });
      await workspaceRow.click();
      await openChangesTreePanel(page);
      const actions = page.getByTestId("changes-actions-menu-trigger");
      await expect(actions).toBeVisible();
      await actions.click();
      const menu = page.getByTestId("changes-primary-cta-menu");
      await expect(menu.getByTestId("changes-menu-commit")).toBeVisible();
      await expect(menu.getByTestId("changes-menu-fetch")).toHaveCount(0);
      await page.keyboard.press("Escape");

      await archiveWorkspaceFromSidebar(page, workspace.workspaceId);

      // The workspace row goes away, but its project parent stays and exposes a
      // child row for creating the next workspace.
      await expect(page.getByTestId(workspaceRowTestId(workspace.workspaceId))).toHaveCount(0, {
        timeout: 30_000,
      });
      expect(existsSync(workspace.repoPath)).toBe(true);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(newWorkspaceRow).toBeVisible({ timeout: 30_000 });
      await expect(newWorkspaceRow).toContainText("New workspace");
      await expect(globalNewWorkspace).toBeVisible({ timeout: 30_000 });

      // The project survives a reload after its last workspace is archived.
      await page.reload();
      await waitForSidebarHydration(page);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(newWorkspaceRow).toBeVisible({ timeout: 30_000 });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Project remove", () => {
  test("removing a project from project actions removes it from the sidebar", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "project-remove-sidebar-" });
    let readdedProjectId: string | null = null;

    try {
      const projectViewKey = projectEquivalenceViewKey(workspace.projectKey);
      const projectRow = page.getByTestId(`sidebar-project-row-${projectViewKey}`);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(workspaceRowTestId(workspace.workspaceId))).toBeVisible({
        timeout: 30_000,
      });

      await removeProjectFromSidebar(page, projectViewKey);

      await expect(page.getByTestId(workspaceRowTestId(workspace.workspaceId))).toHaveCount(0, {
        timeout: 30_000,
      });
      await expect(projectRow).toHaveCount(0, { timeout: 30_000 });

      await page.reload();
      await waitForSidebarProjectListReady(page);
      await expect(projectRow).toHaveCount(0, { timeout: 30_000 });

      const readded = await workspace.client.addProject(workspace.repoPath);
      expect(readded.error).toBeNull();
      expect(readded.project).not.toBeNull();
      readdedProjectId = readded.project?.projectId ?? "";
      const readdedProjectKey = readded.project?.projectKey ?? "";
      expect(readdedProjectId).not.toBe(workspace.projectId);
      expect(readdedProjectKey).toBe(workspace.projectKey);
      expect(readded.project?.projectDisplayName).toBe(workspace.projectDisplayName);

      await page.reload();
      await waitForSidebarHydration(page);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(projectRow).toContainText(workspace.projectDisplayName);
      await expect(projectRow).not.toContainText(workspace.repoPath);
      await expect(
        page.getByTestId(
          `sidebar-project-new-workspace-row-${projectEquivalenceViewKey(readdedProjectKey)}`,
        ),
      ).toBeVisible({ timeout: 30_000 });
    } finally {
      if (readdedProjectId) {
        await workspace.client.removeProject(readdedProjectId).catch(() => undefined);
      }
      await workspace.cleanup();
    }
  });

  test("removing a project with a dirty worktree warns from the host, Cancel keeps it, and Confirm deletes the worktree", async ({
    page,
  }) => {
    const repo = await createTempGitRepo("project-remove-dirty-wt-");
    const client = await connectNewWorkspaceDaemonClient();
    let projectId: string | null = null;

    try {
      const opened = await openProjectViaDaemon(client, repo.path);
      projectId = opened.projectId;
      const worktree = await createWorktreeViaDaemon(client, {
        cwd: repo.path,
        slug: `dirty-proj-wt-${Date.now()}`,
      });
      const dirtyFile = path.join(worktree.workspaceDirectory, "DIRTY.md");
      await writeFile(dirtyFile, "# do not lose\n");
      expect(existsSync(dirtyFile)).toBe(true);

      const projects = await client.listProjects();
      const projectRecord = projects.projects.find((entry) => entry.projectId === projectId);
      const projectKey = projectRecord?.projectKey;
      expect(projectKey).toBeDefined();
      const projectViewKey = projectEquivalenceViewKey(projectKey!);
      const projectRow = page.getByTestId(`sidebar-project-row-${projectViewKey}`);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await expect(projectRow).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(workspaceRowTestId(worktree.workspaceId))).toBeVisible({
        timeout: 30_000,
      });

      await test.step("Cancel leaves the project, worktree, and uncommitted file intact", async () => {
        const canceled = await answerRemoveProjectWarning(page, projectViewKey, "dismiss");
        expect(canceled.type()).toBe("confirm");
        expect(canceled.message()).toContain(
          `${worktree.workspaceName}: 1 uncommitted file will be permanently deleted`,
        );

        await expect(projectRow).toBeVisible();
        await expect(page.getByTestId(workspaceRowTestId(worktree.workspaceId))).toBeVisible();
        expect(existsSync(dirtyFile)).toBe(true);
        expect(await hostListsProject(client, projectId!)).toBe(true);
      });

      await test.step("Confirm removes the project and deletes its Paseo worktree from disk", async () => {
        const confirmed = await answerRemoveProjectWarning(page, projectViewKey, "accept");
        expect(confirmed.message()).toContain(
          `${worktree.workspaceName}: 1 uncommitted file will be permanently deleted`,
        );

        await expect(projectRow).toHaveCount(0, { timeout: 30_000 });
        await expect(page.getByTestId(workspaceRowTestId(worktree.workspaceId))).toHaveCount(0, {
          timeout: 30_000,
        });
        await waitForDirectoryRemoved(worktree.workspaceDirectory);
        expect(existsSync(repo.path)).toBe(true);
        projectId = null;
      });
    } finally {
      if (projectId) {
        await client.removeProject(projectId, { force: true }).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  });
});
