import { expect, type Locator, type Page } from "@playwright/test";
import { gotoAppShell } from "./app";
import {
  addConnectedHostsAndReload,
  openSidebarHostFilter,
  toggleHostFilter,
  waitForConnectedHost,
} from "./hosts";
import { openProjectSettings } from "./project-settings";
import {
  goBackInSettings,
  openCompactSidebarOverSettings,
  openSettingsFromCompactSidebar,
  selectSettingsHost,
} from "./settings";
import {
  closeSidebarDisplayPreferences,
  expectMobileAgentSidebarVisible,
  expectWorkspaceListed,
  openMobileAgentSidebar,
  openSidebarProjectFilter,
  toggleProjectFilter,
} from "./sidebar";
import { waitForSidebarHydration } from "./workspace-ui";
import { buildProjectsSettingsRoute } from "@/utils/host-routes";
import type { ProjectLinkPlacementRef } from "@/projects/local-project-links";

const PROJECT_VISIBILITY_TIMEOUT = 30_000;

function projectGroup(page: Page, projectName: string): Locator {
  return page.getByRole("group", { name: projectName, exact: true });
}

function projectGroupWithWorkspace(
  page: Page,
  projectName: string,
  workspaceName: string,
): Locator {
  return projectGroup(page, projectName).filter({ hasText: workspaceName });
}

export async function openProjectDirectory(page: Page): Promise<void> {
  await gotoAppShell(page);
  await waitForSidebarHydration(page);
}

export async function openProjectDirectoryInAnotherTab(page: Page): Promise<Page> {
  const otherTab = await page.context().newPage();
  await openProjectDirectory(otherTab);
  return otherTab;
}

export async function openProjectDirectoryWithHosts(
  page: Page,
  input: {
    hosts: Array<{ serverId: string; label: string; port: number }>;
    primaryLabel?: string;
  },
): Promise<void> {
  await gotoAppShell(page);
  await addConnectedHostsAndReload(page, input.hosts, { primaryLabel: input.primaryLabel });
  for (const host of input.hosts) {
    await waitForConnectedHost(page, {
      serverId: host.serverId,
      endpoint: `localhost:${host.port}`,
    });
  }
  await waitForSidebarHydration(page);
}

export async function openWithLegacyProjectFilter(
  page: Page,
  input: Parameters<typeof openProjectDirectoryWithHosts>[1] & {
    serverId: string;
    projectKey: string;
  },
): Promise<void> {
  await gotoAppShell(page);
  await page.evaluate(
    ({ serverId, projectKey }) => {
      localStorage.setItem(
        "sidebar-view",
        JSON.stringify({
          state: { groupMode: "none", hostFilters: [serverId], projectFilters: [projectKey] },
          version: 8,
        }),
      );
    },
    { serverId: input.serverId, projectKey: input.projectKey },
  );
  await addConnectedHostsAndReload(page, input.hosts, { primaryLabel: input.primaryLabel });
}

async function readSavedProjectFilters(page: Page) {
  return page.evaluate(() => {
    const saved = localStorage.getItem("sidebar-view");
    return saved ? JSON.parse(saved).state.projectFilters : [];
  });
}

export async function expectProjectFilterIncludesPlacements(
  page: Page,
  placements: readonly ProjectLinkPlacementRef[],
): Promise<void> {
  await expect
    .poll(() => readSavedProjectFilters(page), { timeout: PROJECT_VISIBILITY_TIMEOUT })
    .toEqual(expect.arrayContaining([...placements]));
}

export async function switchSidebarHost(
  page: Page,
  fromServerId: string,
  toServerId: string,
): Promise<void> {
  await openSidebarHostFilter(page);
  await toggleHostFilter(page, toServerId);
  await toggleHostFilter(page, fromServerId);
  await closeSidebarDisplayPreferences(page);
}

export async function filterSidebarToHost(page: Page, serverId: string): Promise<void> {
  await openSidebarHostFilter(page);
  await toggleHostFilter(page, serverId);
  await closeSidebarDisplayPreferences(page);
}

export async function toggleSidebarProjectFilters(
  page: Page,
  projectKeys: readonly string[],
): Promise<void> {
  await openSidebarProjectFilter(page);
  for (const key of projectKeys) await toggleProjectFilter(page, key);
  await closeSidebarDisplayPreferences(page);
}

export async function openSelectedSidebarProjectFilter(
  page: Page,
  projectKey: string,
): Promise<void> {
  await openSidebarProjectFilter(page);
  await expect(page.getByTestId(`sidebar-project-filter-${projectKey}`)).toHaveAttribute(
    "aria-checked",
    "true",
  );
}

export async function expectSidebarProjectWorkspaces(
  page: Page,
  { visible, hidden }: { visible: readonly string[]; hidden: readonly string[] },
): Promise<void> {
  for (const name of visible) await expectWorkspaceListed(page, name);
  for (const name of hidden) {
    await expect(
      page.locator('[data-testid^="sidebar-workspace-row-"]').filter({ hasText: name }),
    ).toHaveCount(0);
  }
}

export async function openProjectLinksFromSidebar(
  page: Page,
  project: { projectName: string; workspaceName: string },
): Promise<void> {
  await projectGroupWithWorkspace(page, project.projectName, project.workspaceName)
    .locator('[data-testid^="sidebar-project-row-"]')
    .click({ button: "right" });
  await page.getByText("Link projects…", { exact: true }).click();
}

export async function expectProjectContainsWorkspaces(
  page: Page,
  input: { projectName: string; workspaceNames: string[] },
): Promise<void> {
  const group = projectGroup(page, input.projectName);
  await expect(group).toHaveCount(1, { timeout: PROJECT_VISIBILITY_TIMEOUT });
  for (const workspaceName of input.workspaceNames) {
    await expect(group.getByRole("button").filter({ hasText: workspaceName })).toBeVisible({
      timeout: PROJECT_VISIBILITY_TIMEOUT,
    });
  }
}

export async function expectSeparateProjects(
  page: Page,
  projects: Array<{ projectName: string; workspaceName: string }>,
): Promise<void> {
  for (const project of projects) {
    await expect(
      projectGroupWithWorkspace(page, project.projectName, project.workspaceName),
    ).toHaveCount(1, { timeout: PROJECT_VISIBILITY_TIMEOUT });
  }
}

export async function beginWorkspaceFromProject(page: Page, projectName: string): Promise<void> {
  const group = projectGroup(page, projectName);
  await expect(group).toBeVisible({ timeout: PROJECT_VISIBILITY_TIMEOUT });
  // The button shows while the pointer is on the project's name, not on the rows under it.
  await group.getByText(projectName, { exact: true }).hover();
  await group.getByLabel(`Create a new workspace for ${projectName}`).click();
  await expect(page.getByRole("button", { name: "Workspace project", exact: true })).toContainText(
    projectName,
    { timeout: PROJECT_VISIBILITY_TIMEOUT },
  );
}

export async function selectWorkspaceHost(page: Page, hostName: string): Promise<void> {
  await page.getByRole("button", { name: "Host", exact: true }).click();
  await page.getByRole("option", { name: hostName, exact: true }).click();
  await expect(page.getByRole("button", { name: "Host", exact: true })).toContainText(hostName);
}

export async function createWorkspaceWithoutAgent(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Create", exact: true }).click();
}

export async function expectProjectWorkspaceCountForHost(
  page: Page,
  input: { projectName: string; hostName: string; count: number },
): Promise<void> {
  const group = projectGroup(page, input.projectName);
  await expect(group.getByRole("button").filter({ hasText: input.hostName })).toHaveCount(
    input.count,
    { timeout: PROJECT_VISIBILITY_TIMEOUT },
  );
}

export async function renameProject(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Edit project", exact: true }).click();
  await page.getByRole("textbox", { name: "Project name", exact: true }).fill(name);
  await page.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByText("Project updated", { exact: true })).toBeVisible({
    timeout: PROJECT_VISIBILITY_TIMEOUT,
  });
}

export async function openGroupedProjectSettings(
  page: Page,
  input: { serverId: string; projectName: string },
): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/general$/);
  await openHostProjectsSettings(page, input.serverId);
  await openProjectSettings(page, input.projectName);
}

export async function openHostProjectsSettings(page: Page, serverId: string): Promise<void> {
  await selectSettingsHost(page, serverId);
  await page.locator('[data-testid="settings-host-section-projects"]:visible').click();
  await expect(page).toHaveURL(/\/settings\/hosts\/[^/]+\/projects$/);
}

export async function openCompactProjectSettings(
  page: Page,
  input: { serverId: string; projectName: string },
): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await openMobileAgentSidebar(page);
  await expectMobileAgentSidebarVisible(page);
  await openSettingsFromCompactSidebar(page);
  await openHostProjectsSettings(page, input.serverId);
  await openProjectSettings(page, input.projectName);
}

export async function returnToCompactSidebarFromProjectSettings(
  page: Page,
  serverId: string,
): Promise<void> {
  await goBackInSettings(page);
  await expect(page).toHaveURL(buildProjectsSettingsRoute(serverId));
  await goBackInSettings(page);
  await openCompactSidebarOverSettings(page);
}

export async function openProjectsForSettingsHost(
  page: Page,
  input: { serverId: string; projectName: string },
): Promise<void> {
  await selectSettingsHost(page, input.serverId);
  await expect(page).toHaveURL(buildProjectsSettingsRoute(input.serverId));
  await openProjectSettings(page, input.projectName);
}

export async function expectProjectSettingsName(page: Page, projectName: string): Promise<void> {
  await expect(page.getByRole("main").getByText(projectName, { exact: true })).toBeVisible({
    timeout: PROJECT_VISIBILITY_TIMEOUT,
  });
}

export async function openGroupedProjectWorkspace(
  page: Page,
  projectName: string,
  workspaceName: string,
): Promise<void> {
  await projectGroup(page, projectName)
    .getByRole("button")
    .filter({ hasText: workspaceName })
    .click();
  await expect(page).toHaveURL(/\/workspace\//);
}

export async function expectWorkspaceHost(page: Page, hostName: string): Promise<void> {
  await expect(page.getByRole("button", { name: "Host", exact: true })).toContainText(hostName);
}
