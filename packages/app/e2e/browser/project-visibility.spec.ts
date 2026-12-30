import { expect, test as base } from "../support/fixtures";
import {
  closeCommandCenter,
  openCommandCenter,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import { gotoWorkspace, openWorkspaceRoute } from "../support/helpers/launcher";
import {
  expectNewWorkspaceProject,
  openProjectPicker,
  sidebarRow,
} from "../support/helpers/no-project";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { openMobileAgentSidebar } from "../support/helpers/sidebar";
import {
  buildNewWorkspaceRoute,
  buildProjectSettingsRoute,
  buildProjectsSettingsRoute,
} from "@/utils/host-routes";

const test = base.extend<{ project: SeededWorkspace }>({
  project: async ({ page: _page }, provide) => {
    const project = await seedWorkspace({ repoPrefix: "visibility-project-" });
    try {
      await provide(project);
    } finally {
      await project.cleanup();
    }
  },
});

test.use({ e2eDaemonEnvironment: { PASEO_E2E_SUITE: "project-visibility" } });

test("hides a pinned workspace and a project from creation without interrupting its agent", async ({
  page,
  project,
}) => {
  const other = await seedWorkspace({ repoPrefix: "visibility-other-" });
  const serverId = getServerId();
  const projectRow = page.getByTestId(`sidebar-project-row-${project.projectKey}`);
  const sidebarProjects = page.locator('[data-testid^="sidebar-project-row-"]:visible');
  const pinnedRow = sidebarRow(page.getByTestId("sidebar-pinned-section"), project);
  const projectOption = page.getByTestId(
    `new-workspace-project-picker-option-${project.projectKey}`,
  );
  const visibility = page.getByRole("switch", { name: "Show in the sidebar and New workspace" });
  const projectsRoute = buildProjectsSettingsRoute(serverId);
  let agentId: string | undefined;
  try {
    await project.client.setWorkspacePinned(project.workspaceId, true);
    await gotoWorkspace(page, project.workspaceId);
    await expect(projectRow).toBeVisible();
    await expect(pinnedRow).toBeVisible();
    await expect(sidebarProjects).toHaveCount(2);
    const projectOrder = await sidebarProjects.evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-testid")),
    );

    await page.goto(buildProjectSettingsRoute(serverId, project.projectId));
    await expect(visibility).toBeChecked();
    const worktreeGroup = page.getByTestId("worktree-group");
    await expect(worktreeGroup).toBeVisible();
    const visibilityRow = (await page.getByTestId("project-visibility-setting").boundingBox())!;
    const worktree = (await worktreeGroup.boundingBox())!;
    const gapBelowVisibility = worktree.y - (visibilityRow.y + visibilityRow.height);
    expect(
      gapBelowVisibility,
      "The next settings section has its standard spacing",
    ).toBeGreaterThanOrEqual(24);

    const agent = await project.client.createAgent({
      provider: "mock",
      cwd: project.repoPath,
      workspaceId: project.workspaceId,
      modeId: "load-test",
      model: "one-minute-stream",
      initialPrompt: "Draft project notes",
    });
    agentId = agent.id;
    await project.client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "running");
    await visibility.focus();
    await expect(visibility).toBeFocused();
    await expect(visibility).not.toHaveCSS("outline-style", "none");
    await visibility.press("Space");
    await expect(visibility).not.toBeChecked();
    expect((await project.client.fetchAgent({ agentId: agent.id }))?.agent.status).toBe("running");
    await project.client.cancelAgent(agent.id);
    agentId = undefined;

    await gotoWorkspace(page, project.workspaceId);
    await expect(page.getByTestId(`sidebar-project-row-${other.projectKey}`)).toBeVisible();
    await expect(projectRow).toHaveCount(0);
    await expect(pinnedRow).toHaveCount(0);

    const search = await openCommandCenter(page);
    await selectCommandCenterTab(search, "Workspaces");
    await search.getByTestId("command-center-input").fill(project.projectDisplayName);
    await expect(
      search.getByTestId(`command-center-workspace-${serverId}:${project.workspaceId}`),
    ).toBeVisible();
    await closeCommandCenter(page);

    await page.getByTestId("sidebar-global-new-workspace").filter({ visible: true }).click();
    await expect(page).toHaveURL(buildNewWorkspaceRoute({ serverId }));
    await expectNewWorkspaceProject(page, other.projectDisplayName);
    await openProjectPicker(page);
    await expect(projectOption).toHaveCount(0);
    await page.reload();
    await expectNewWorkspaceProject(page, other.projectDisplayName);

    const projectTarget = {
      serverId,
      projectId: project.projectId,
      sourceDirectory: project.repoPath,
    };
    await page.goto(buildNewWorkspaceRoute({ ...projectTarget, projectAsDefault: true }));
    await expectNewWorkspaceProject(page, other.projectDisplayName);

    await page.goto(buildNewWorkspaceRoute(projectTarget));
    await expectNewWorkspaceProject(page, project.projectDisplayName);
    await openProjectPicker(page);
    await expect(projectOption).toHaveCount(0);

    await page.goto(projectsRoute);
    const projectSettingsRow = page.getByTestId(`project-row-${project.projectKey}`);
    await expect(projectSettingsRow).toContainText("Hidden");
    await projectSettingsRow
      .getByRole("button", { name: `Show ${project.projectDisplayName}` })
      .click();
    await expect(projectSettingsRow).not.toContainText("Hidden");
    await expect(page).toHaveURL(projectsRoute);

    await page.goto(buildNewWorkspaceRoute({ serverId }));
    await openProjectPicker(page);
    await expect(projectOption).toBeVisible();
    await expect(projectRow).toBeVisible();
    await expect(pinnedRow).toBeVisible();
    expect(
      await sidebarProjects.evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-testid")),
      ),
    ).toEqual(projectOrder);
  } finally {
    if (agentId) await project.client.cancelAgent(agentId).catch(() => undefined);
    await other.cleanup();
  }
});

test.describe("compact layout", () => {
  test.use({ viewport: { width: 375, height: 812 }, colorScheme: "dark" });

  test("recovers a hidden project from the empty sidebar and launcher", async ({
    page,
    project,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const serverId = getServerId();
    const projectsRoute = buildProjectsSettingsRoute(serverId);
    const projectRow = page.getByTestId(`sidebar-project-row-${project.projectKey}`);
    const recentProject = page.getByTestId(`floating-pill-${serverId}:${project.projectId}`);
    await openWorkspaceRoute(page, project.workspaceId);
    await openMobileAgentSidebar(page);
    await expect(projectRow).toBeVisible();
    await expect(recentProject).toHaveCount(1);

    await page.goto(projectsRoute);
    const hide = page.getByRole("button", { name: `Hide ${project.projectDisplayName}` });
    await hide.click();
    await expect(
      page.getByRole("button", { name: `Show ${project.projectDisplayName}` }),
    ).toBeVisible();

    await openWorkspaceRoute(page, project.workspaceId);
    await openMobileAgentSidebar(page);
    const manage = page.getByTestId("sidebar-empty-manage-projects");
    await expect(manage).toContainText("No visible projects");
    await expect(recentProject).toHaveCount(0);
    await manage.click();
    await expect(page).toHaveURL(projectsRoute);

    await page.goto(buildNewWorkspaceRoute({ serverId }));
    await expectNewWorkspaceProject(page, "No project");
    const prompt = page.getByRole("textbox", { name: "Message agent..." });
    await prompt.fill("Draft project notes");
    await openProjectPicker(page);
    await page.getByTestId("new-workspace-project-picker-manage-projects").click();
    await expect(page).toHaveURL(buildProjectsSettingsRoute(serverId, true));
    await page.getByRole("button", { name: `Show ${project.projectDisplayName}` }).click();
    await expect(hide).toBeVisible();
    await page.setViewportSize({ width: 812, height: 375 });
    await expect(hide).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page).toHaveURL(buildNewWorkspaceRoute({ serverId }));
    await expect(prompt).toHaveText("Draft project notes");
    await openProjectPicker(page);
    await expect(
      page.getByTestId(`new-workspace-project-picker-option-${project.projectKey}`),
    ).toBeVisible();
  });
});
