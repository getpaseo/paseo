import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test as base, type Page } from "../support/fixtures";
import {
  beginWorkspaceFromProject,
  createWorkspaceWithoutAgent,
  expectProjectContainsWorkspaces,
  expectProjectSettingsName,
  expectProjectWorkspaceCountForHost,
  expectSeparateProjects,
  openGroupedProjectSettings,
  openGroupedProjectWorkspace,
  expectWorkspaceHost,
  openProjectsForSettingsHost,
  openProjectDirectory,
  openProjectDirectoryWithHosts,
  renameProject,
  selectWorkspaceHost,
} from "../support/helpers/project-grouping";
import {
  type IsolatedHostDaemon,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { gotoAppShell } from "../support/helpers/app";
import {
  addConnectedHostsAndReload,
  openSidebarHostFilter,
  toggleHostFilter,
  waitForConnectedHost,
} from "../support/helpers/hosts";
import {
  connectSeedClient,
  seedWorkspace,
  type SeedDaemonClient,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { selectSettingsHost } from "../support/helpers/settings";
import {
  closeSidebarDisplayPreferences,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebar,
  openSidebarProjectFilter,
  toggleProjectFilter,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { openProjectSettings, returnToProjectsList } from "../support/helpers/project-settings";
import { buildProjectSettingsRoute, buildProjectsSettingsRoute } from "@/utils/host-routes";

const PRIMARY_HOST_LABEL = "Primary Host";
const SECONDARY_HOST_LABEL = "Secondary Host";
const LEGACY_PRIMARY_HOST_LABEL = "Legacy Primary Host";
const LEGACY_SECONDARY_HOST_LABEL = "Legacy Secondary Host";
const GROUPED_PROJECT_NAME = "paseo-e2e/grouped-project";
const SHARED_REMOTE_URL = "https://github.com/paseo-e2e/grouped-project.git";
const SUBDIRECTORY = path.join("packages", "app");
const REPO_FILES = [{ path: path.join(SUBDIRECTORY, "package.json"), content: "{}\n" }];

interface HostConnection {
  serverId: string;
  label: string;
  port: number;
}

interface ProjectDirectoryScenario {
  hosts: HostConnection[];
  primaryLabel?: string;
}

interface CrossHostProjectScenario extends ProjectDirectoryScenario {
  hosts: [secondary: HostConnection];
  primaryProjectId: string;
  primaryProjectKey: string;
  primaryProjectPath: string;
  secondaryProjectId: string;
  secondaryProjectPath: string;
}

interface PersistedLocalProjectLink {
  id: string;
  members: Array<{ serverId: string; projectId: string }>;
  identity: { repository: string; subdirectory: string };
}

interface CreatedProject {
  projectId: string;
}

async function createProject(
  client: SeedDaemonClient,
  input: {
    projectPath: string;
    serverId: string;
    workspaceName: string;
    projectName?: string;
  },
): Promise<CreatedProject> {
  const created = await client.createWorkspace({
    source: { kind: "directory", path: input.projectPath },
    title: input.workspaceName,
  });
  if (!created.workspace) {
    throw new Error(created.error ?? `Failed to create project on ${input.serverId}`);
  }
  if (input.projectName) {
    await client.renameProject(created.workspace.projectId, input.projectName);
  }
  return { projectId: created.workspace.projectId };
}

async function removePersistedProjectKeys(host: IsolatedHostDaemon): Promise<void> {
  const projectsPath = path.join(host.paseoHome, "projects", "projects.json");
  const projects = JSON.parse(await readFile(projectsPath, "utf8")) as Array<
    Record<string, unknown>
  >;
  for (const project of projects) delete project.projectKey;
  await writeFile(projectsPath, JSON.stringify(projects));
}

const test = base.extend<{
  crossHostSecondaryRemote: string;
  crossHostProject: CrossHostProjectScenario;
  unrelatedProject: SeededWorkspace;
  reconciledCrossHostProject: ProjectDirectoryScenario;
  rootAndSubdirectoryProjects: ProjectDirectoryScenario;
  crossHostSubdirectoryProject: ProjectDirectoryScenario;
  sameHostClones: ProjectDirectoryScenario;
}>({
  crossHostSecondaryRemote: [SHARED_REMOTE_URL, { option: true }],
  crossHostProject: async ({ page: _page, crossHostSecondaryRemote }, provide) => {
    const secondaryHost = await startIsolatedHostDaemon("project-grouping-secondary");
    const primaryRepo = await createTempGitRepo("grouped-primary-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const secondaryRepo = await createTempGitRepo("grouped-secondary-", {
      originUrl: crossHostSecondaryRemote,
    });
    const primaryClient = await connectSeedClient();
    const secondaryClient = await connectSeedClient({ port: secondaryHost.port });
    let primary: CreatedProject | null = null;
    let secondary: CreatedProject | null = null;

    try {
      primary = await createProject(primaryClient, {
        projectPath: primaryRepo.path,
        serverId: getServerId(),
        workspaceName: "Primary workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      secondary = await createProject(secondaryClient, {
        projectPath: secondaryRepo.path,
        serverId: secondaryHost.serverId,
        workspaceName: "Secondary workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      const primaryProjectId = primary.projectId;
      const { projects } = await primaryClient.listProjects();
      const primaryProjectKey = projects.find(
        (project) => project.projectId === primaryProjectId,
      )?.projectKey;
      if (!primaryProjectKey) throw new Error("Expected a project key for the primary project");
      await provide({
        primaryLabel: PRIMARY_HOST_LABEL,
        primaryProjectId,
        primaryProjectKey,
        primaryProjectPath: primaryRepo.path,
        secondaryProjectId: secondary.projectId,
        secondaryProjectPath: secondaryRepo.path,
        hosts: [
          {
            serverId: secondaryHost.serverId,
            label: SECONDARY_HOST_LABEL,
            port: secondaryHost.port,
          },
        ],
      });
    } finally {
      if (primary) await primaryClient.removeProject(primary.projectId).catch(() => undefined);
      if (secondary)
        await secondaryClient.removeProject(secondary.projectId).catch(() => undefined);
      await primaryClient.close().catch(() => undefined);
      await secondaryClient.close().catch(() => undefined);
      await primaryRepo.cleanup().catch(() => undefined);
      await secondaryRepo.cleanup().catch(() => undefined);
      await secondaryHost.close().catch(() => undefined);
    }
  },

  unrelatedProject: async ({ page: _page }, provide) => {
    const workspace = await seedWorkspace({ repoPrefix: "other-filtered-project-" });
    try {
      await provide(workspace);
    } finally {
      await workspace.cleanup();
    }
  },

  reconciledCrossHostProject: async ({ page: _page }, provide) => {
    const primaryHost = await startIsolatedHostDaemon("project-grouping-legacy-primary");
    const secondaryHost = await startIsolatedHostDaemon("project-grouping-legacy-secondary");
    const primaryRepo = await createTempGitRepo("grouped-legacy-primary-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const secondaryRepo = await createTempGitRepo("grouped-legacy-secondary-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const primaryClient = await connectSeedClient({
      port: primaryHost.port,
      projectOwnership: "host",
    });
    const secondaryClient = await connectSeedClient({
      port: secondaryHost.port,
      projectOwnership: "host",
    });

    try {
      await createProject(primaryClient, {
        projectPath: primaryRepo.path,
        serverId: primaryHost.serverId,
        workspaceName: "Recovered primary workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      await createProject(secondaryClient, {
        projectPath: secondaryRepo.path,
        serverId: secondaryHost.serverId,
        workspaceName: "Recovered secondary workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      await primaryClient.close();
      await secondaryClient.close();
      await removePersistedProjectKeys(primaryHost);
      await removePersistedProjectKeys(secondaryHost);
      await Promise.all([primaryHost.restart(), secondaryHost.restart()]);

      await provide({
        hosts: [
          {
            serverId: primaryHost.serverId,
            label: LEGACY_PRIMARY_HOST_LABEL,
            port: primaryHost.port,
          },
          {
            serverId: secondaryHost.serverId,
            label: LEGACY_SECONDARY_HOST_LABEL,
            port: secondaryHost.port,
          },
        ],
      });
    } finally {
      await primaryClient.close().catch(() => undefined);
      await secondaryClient.close().catch(() => undefined);
      await primaryHost.close().catch(() => undefined);
      await secondaryHost.close().catch(() => undefined);
      await primaryRepo.cleanup().catch(() => undefined);
      await secondaryRepo.cleanup().catch(() => undefined);
    }
  },

  rootAndSubdirectoryProjects: async ({ page: _page }, provide) => {
    const repo = await createTempGitRepo("grouped-root-subdir-", {
      originUrl: SHARED_REMOTE_URL,
      files: REPO_FILES,
    });
    const client = await connectSeedClient();
    const projects: CreatedProject[] = [];

    try {
      projects.push(
        await createProject(client, {
          projectPath: repo.path,
          serverId: getServerId(),
          workspaceName: "Repository root workspace",
          projectName: "Repository root project",
        }),
      );
      projects.push(
        await createProject(client, {
          projectPath: path.join(repo.path, SUBDIRECTORY),
          serverId: getServerId(),
          workspaceName: "App package workspace",
          projectName: "App package project",
        }),
      );
      await provide({ hosts: [] });
    } finally {
      for (const project of projects) {
        await client.removeProject(project.projectId).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  },

  crossHostSubdirectoryProject: async ({ page: _page }, provide) => {
    const secondaryHost = await startIsolatedHostDaemon("project-grouping-subdir-secondary");
    const primaryRepo = await createTempGitRepo("grouped-subdir-primary-", {
      originUrl: SHARED_REMOTE_URL,
      files: REPO_FILES,
    });
    const secondaryRepo = await createTempGitRepo("grouped-subdir-secondary-", {
      originUrl: SHARED_REMOTE_URL,
      files: REPO_FILES,
    });
    const primaryClient = await connectSeedClient();
    const secondaryClient = await connectSeedClient({ port: secondaryHost.port });
    let primary: CreatedProject | null = null;
    let secondary: CreatedProject | null = null;

    try {
      primary = await createProject(primaryClient, {
        projectPath: path.join(primaryRepo.path, SUBDIRECTORY),
        serverId: getServerId(),
        workspaceName: "Primary app workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      secondary = await createProject(secondaryClient, {
        projectPath: path.join(secondaryRepo.path, SUBDIRECTORY),
        serverId: secondaryHost.serverId,
        workspaceName: "Secondary app workspace",
        projectName: GROUPED_PROJECT_NAME,
      });
      await provide({
        primaryLabel: PRIMARY_HOST_LABEL,
        hosts: [
          {
            serverId: secondaryHost.serverId,
            label: SECONDARY_HOST_LABEL,
            port: secondaryHost.port,
          },
        ],
      });
    } finally {
      if (primary) await primaryClient.removeProject(primary.projectId).catch(() => undefined);
      if (secondary)
        await secondaryClient.removeProject(secondary.projectId).catch(() => undefined);
      await primaryClient.close().catch(() => undefined);
      await secondaryClient.close().catch(() => undefined);
      await primaryRepo.cleanup().catch(() => undefined);
      await secondaryRepo.cleanup().catch(() => undefined);
      await secondaryHost.close().catch(() => undefined);
    }
  },

  sameHostClones: async ({ page: _page }, provide) => {
    const firstRepo = await createTempGitRepo("grouped-clone-first-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const secondRepo = await createTempGitRepo("grouped-clone-second-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const client = await connectSeedClient();
    const projects: CreatedProject[] = [];

    try {
      projects.push(
        await createProject(client, {
          projectPath: firstRepo.path,
          serverId: getServerId(),
          workspaceName: "First clone workspace",
          projectName: "First clone",
        }),
      );
      projects.push(
        await createProject(client, {
          projectPath: secondRepo.path,
          serverId: getServerId(),
          workspaceName: "Second clone workspace",
          projectName: "Second clone",
        }),
      );
      await provide({ hosts: [] });
    } finally {
      for (const project of projects) {
        await client.removeProject(project.projectId).catch(() => undefined);
      }
      await client.close().catch(() => undefined);
      await firstRepo.cleanup().catch(() => undefined);
      await secondRepo.cleanup().catch(() => undefined);
    }
  },
});

async function openScenario(
  page: Parameters<typeof openProjectDirectory>[0],
  scenario: ProjectDirectoryScenario,
): Promise<void> {
  if (scenario.hosts.length === 0) {
    await openProjectDirectory(page);
    return;
  }
  await openProjectDirectoryWithHosts(page, scenario);
}

function localProjectLinkFor(scenario: CrossHostProjectScenario): PersistedLocalProjectLink {
  const [secondaryHost] = scenario.hosts;
  return {
    id: "project-link-e2e",
    members: [
      { serverId: getServerId(), projectId: scenario.primaryProjectId },
      { serverId: secondaryHost.serverId, projectId: scenario.secondaryProjectId },
    ],
    identity: {
      repository: "github.com/paseo-e2e/grouped-project",
      subdirectory: "",
    },
  };
}

async function reloadWithLocalProjectLinks(
  page: Page,
  scenario: ProjectDirectoryScenario,
  links: PersistedLocalProjectLink[],
): Promise<void> {
  await page.evaluate((storedLinks) => {
    const seedNonce = localStorage.getItem("@paseo:e2e-seed-nonce");
    if (!seedNonce)
      throw new Error("Expected e2e seed nonce before restoring local project links.");
    localStorage.setItem(
      "local-project-links",
      JSON.stringify({ state: { links: storedLinks }, version: 0 }),
    );
    localStorage.setItem("@paseo:e2e-disable-default-seed-once", seedNonce);
  }, links);
  await page.reload();
  for (const host of scenario.hosts) {
    await waitForConnectedHost(page, {
      serverId: host.serverId,
      endpoint: `localhost:${host.port}`,
    });
  }
  await waitForSidebarHydration(page);
}

async function openProjectsSettings(page: Page, serverId: string): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await selectSettingsHost(page, serverId);
  await page.getByRole("button", { name: "Projects", exact: true }).click();
}

function projectUnlinkTestId(serverId: string, projectId: string): string {
  return `project-unlink-${JSON.stringify([serverId, projectId])}`;
}

function readPersistedProjectFilters(page: Page) {
  return page.evaluate(() => {
    const saved = localStorage.getItem("sidebar-view");
    return saved ? JSON.parse(saved).state.projectFilters : [];
  });
}

test.describe("Sidebar project grouping", () => {
  test.describe.configure({ timeout: 120_000 });

  test("groups projects with the same Git remote across hosts", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);
    await expectProjectContainsWorkspaces(page, {
      projectName: GROUPED_PROJECT_NAME,
      workspaceNames: ["Primary workspace", "Secondary workspace"],
    });
  });

  test("keeps a legacy project filter selected when switching hosts", async ({
    page,
    crossHostProject,
  }) => {
    const primaryServerId = getServerId();
    const [secondaryHost] = crossHostProject.hosts;
    const unrelated = await seedWorkspace({
      port: secondaryHost.port,
      repoPrefix: "other-secondary-project-",
      title: "Unrelated secondary workspace",
    });
    try {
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
        { serverId: primaryServerId, projectKey: crossHostProject.primaryProjectKey },
      );
      await addConnectedHostsAndReload(page, crossHostProject.hosts, {
        primaryLabel: crossHostProject.primaryLabel,
      });
      const primaryWorkspace = page.getByText("Primary workspace", { exact: true });
      const secondaryWorkspace = page.getByText("Secondary workspace", { exact: true });
      const unrelatedRow = page.getByTestId(
        `sidebar-workspace-row-${secondaryHost.serverId}:${unrelated.workspaceId}`,
      );
      await expect(primaryWorkspace).toBeVisible();
      await expect(secondaryWorkspace).toHaveCount(0);
      await expect
        .poll(() => readPersistedProjectFilters(page), { timeout: 30_000 })
        .toEqual(
          expect.arrayContaining([
            { serverId: primaryServerId, projectId: crossHostProject.primaryProjectId },
            { serverId: secondaryHost.serverId, projectId: crossHostProject.secondaryProjectId },
          ]),
        );

      await openSidebarHostFilter(page);
      await toggleHostFilter(page, secondaryHost.serverId);
      await toggleHostFilter(page, primaryServerId);
      await closeSidebarDisplayPreferences(page);
      await expect(secondaryWorkspace).toBeVisible();
      await expect(primaryWorkspace).toHaveCount(0);
      await expect(unrelatedRow).toHaveCount(0);

      await openSidebarProjectFilter(page);
      await toggleProjectFilter(page, crossHostProject.primaryProjectKey);
      await closeSidebarDisplayPreferences(page);
      await expect(unrelatedRow).toBeVisible();
    } finally {
      await unrelated.cleanup();
    }
  });

  test.describe("Project links in the sidebar menu", () => {
    test.use({
      crossHostSecondaryRemote: "ssh://git@ssh.github.com:443/paseo-e2e/grouped-project.git",
    });

    test("links from the desktop context menu and manages the link from the compact menu", async ({
      page,
      crossHostProject,
      unrelatedProject,
    }) => {
      await openScenario(page, crossHostProject);
      await openGroupedProjectWorkspace(page, GROUPED_PROJECT_NAME, "Primary workspace");
      const workspaceUrl = page.url();
      const unrelatedRow = page.getByTestId(
        `sidebar-workspace-row-${getServerId()}:${unrelatedProject.workspaceId}`,
      );
      const secondaryGroup = page
        .getByRole("group", { name: GROUPED_PROJECT_NAME, exact: true })
        .filter({ hasText: "Secondary workspace" });
      await expect(secondaryGroup).toBeVisible();
      await openSidebarProjectFilter(page);
      await toggleProjectFilter(page, crossHostProject.primaryProjectKey);
      await toggleProjectFilter(page, unrelatedProject.projectKey);
      await closeSidebarDisplayPreferences(page);
      await expect(unrelatedRow).toBeVisible();
      await expect(secondaryGroup).toHaveCount(0);

      const primaryGroup = page
        .getByRole("group", { name: GROUPED_PROJECT_NAME, exact: true })
        .filter({ hasText: "Primary workspace" });
      const projectRow = primaryGroup.locator('[data-testid^="sidebar-project-row-"]');
      await projectRow.click({ button: "right" });
      await page.getByText("Link projects…", { exact: true }).click();

      const sheet = page.getByTestId("project-links-sheet");
      await expect(sheet).toContainText("Verified matches");
      await sheet.getByRole("button", { name: "Link 2 projects", exact: true }).click();
      await expect(sheet).toContainText("Linked projects");
      await expect(page).toHaveURL(workspaceUrl);
      await sheet.getByTestId("project-links-close").click();
      await expectProjectContainsWorkspaces(page, {
        projectName: GROUPED_PROJECT_NAME,
        workspaceNames: ["Primary workspace", "Secondary workspace"],
      });
      await expect(unrelatedRow).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await openMobileAgentSidebar(page);
      await expectMobileAgentSidebarVisible(page);
      await primaryGroup.locator('[data-testid^="sidebar-project-kebab-"]').click();
      await page.getByText("Project links…", { exact: true }).click();
      await expect(page.getByText("Linked projects", { exact: true })).toBeVisible();
      await page
        .getByTestId(projectUnlinkTestId(getServerId(), crossHostProject.primaryProjectId))
        .click();
      await expect(page.getByText("Verified matches", { exact: true })).toBeVisible();
      const backdrop = page.getByRole("button", { name: "Bottom sheet backdrop", exact: true });
      await expect(backdrop).toHaveCount(1);
      await backdrop.press("Enter");
      await expect(sheet).toBeHidden();
      await expect(backdrop).toHaveCount(0);
      await expect(primaryGroup).toBeVisible();
      await expect(secondaryGroup).toHaveCount(0);
      await expect(unrelatedRow).toBeVisible();
      await expect(page).toHaveURL(workspaceUrl);
    });
  });

  test("reviews and unlinks a device-local cross-host link from project settings", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);
    const savedLink = localProjectLinkFor(crossHostProject);
    await reloadWithLocalProjectLinks(page, crossHostProject, [
      savedLink,
      {
        id: "unrelated-project-link",
        members: savedLink.members.map(({ serverId }) => ({
          serverId,
          projectId: "unrelated-project",
        })),
        identity: { repository: "github.com/paseo-e2e/unrelated-project", subdirectory: "" },
      },
    ]);
    await openGroupedProjectSettings(page, {
      serverId: getServerId(),
      projectName: GROUPED_PROJECT_NAME,
    });

    const entry = page.getByRole("button", { name: "Link projects", exact: true });
    await entry.click();

    const sheet = page.getByTestId("project-links-sheet");
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText("github.com/paseo-e2e/grouped-project");
    await expect(sheet).toContainText(PRIMARY_HOST_LABEL);
    await expect(sheet).toContainText(SECONDARY_HOST_LABEL);
    await expect(sheet).toContainText(crossHostProject.primaryProjectPath);
    await expect(sheet).toContainText(crossHostProject.secondaryProjectPath);
    await expect(sheet).not.toContainText("github.com/paseo-e2e/unrelated-project");

    await page
      .getByTestId(projectUnlinkTestId(getServerId(), crossHostProject.primaryProjectId))
      .click();
    await expect(sheet.getByTestId("project-links-no-matches")).toBeVisible();

    await page.getByTestId("project-links-close").click();
    await expect(entry).toBeVisible();
  });

  test("keeps saved project links reachable after their host project is removed", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);
    const primaryClient = await connectSeedClient();
    try {
      await primaryClient.removeProject(crossHostProject.primaryProjectId);
    } finally {
      await primaryClient.close();
    }
    await reloadWithLocalProjectLinks(page, crossHostProject, [
      localProjectLinkFor(crossHostProject),
    ]);
    await openProjectsSettings(page, getServerId());

    await expect(page.getByText("No projects yet", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Link projects across hosts", exact: true }).click();

    const sheet = page.getByTestId("project-links-sheet");
    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByText("This project is not currently available.", { exact: true }),
    ).toBeVisible();
    await page
      .getByTestId(projectUnlinkTestId(getServerId(), crossHostProject.primaryProjectId))
      .click();
    await expect(sheet.getByTestId("project-links-no-matches")).toBeVisible();
  });

  test("groups persisted projects missing project keys after boot", async ({
    page,
    reconciledCrossHostProject,
  }) => {
    await openScenario(page, reconciledCrossHostProject);
    await expectProjectContainsWorkspaces(page, {
      projectName: GROUPED_PROJECT_NAME,
      workspaceNames: ["Recovered primary workspace", "Recovered secondary workspace"],
    });
  });

  test("keeps a repository root and its subdirectory as separate projects", async ({
    page,
    rootAndSubdirectoryProjects,
  }) => {
    await openScenario(page, rootAndSubdirectoryProjects);
    await expectSeparateProjects(page, [
      { projectName: "Repository root project", workspaceName: "Repository root workspace" },
      { projectName: "App package project", workspaceName: "App package workspace" },
    ]);
  });

  test("groups the same repository subdirectory across hosts", async ({
    page,
    crossHostSubdirectoryProject,
  }) => {
    await openScenario(page, crossHostSubdirectoryProject);
    await expectProjectContainsWorkspaces(page, {
      projectName: GROUPED_PROJECT_NAME,
      workspaceNames: ["Primary app workspace", "Secondary app workspace"],
    });
  });

  test("keeps two clones of the same repository on one host separate", async ({
    page,
    sameHostClones,
  }) => {
    await openScenario(page, sameHostClones);
    await expectSeparateProjects(page, [
      { projectName: "First clone", workspaceName: "First clone workspace" },
      { projectName: "Second clone", workspaceName: "Second clone workspace" },
    ]);
  });

  test("renames only the selected host's grouped project", async ({ page, crossHostProject }) => {
    await openScenario(page, crossHostProject);
    await openProjectsSettings(page, getServerId());
    const projectsList = page.getByTestId("projects-list");
    const groupedProjectRow = projectsList.getByRole("button", {
      name: `Edit ${GROUPED_PROJECT_NAME}`,
      exact: true,
    });
    await expect(groupedProjectRow.getByText(GROUPED_PROJECT_NAME, { exact: true })).toBeVisible();
    await expect(groupedProjectRow.getByRole("button")).toHaveCount(0);
    await openProjectSettings(page, GROUPED_PROJECT_NAME);
    await expect(page).toHaveURL(
      buildProjectSettingsRoute(getServerId(), crossHostProject.primaryProjectId),
    );
    await renameProject(page, "Primary-only project name");
    await expectProjectSettingsName(page, "Primary-only project name");
    await returnToProjectsList(page);
    await expect(
      projectsList.getByRole("button", { name: "Edit Primary-only project name", exact: true }),
    ).toBeVisible();

    const [secondaryHost] = crossHostProject.hosts;
    await openProjectsForSettingsHost(page, {
      serverId: secondaryHost.serverId,
      projectName: GROUPED_PROJECT_NAME,
    });
    await expect(page).toHaveURL(
      buildProjectSettingsRoute(secondaryHost.serverId, crossHostProject.secondaryProjectId),
    );
    await expectProjectSettingsName(page, GROUPED_PROJECT_NAME);
    await page.goBack();
    await expect(page).toHaveURL(buildProjectsSettingsRoute(secondaryHost.serverId));
    await expect(groupedProjectRow).toBeVisible();
    await expect(
      projectsList.getByRole("button", { name: "Edit Primary-only project name", exact: true }),
    ).toHaveCount(0);
  });

  test("creates a workspace on the selected host from a grouped project", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);
    await beginWorkspaceFromProject(page, GROUPED_PROJECT_NAME);
    await selectWorkspaceHost(page, SECONDARY_HOST_LABEL);
    await createWorkspaceWithoutAgent(page);
    await expectProjectWorkspaceCountForHost(page, {
      projectName: GROUPED_PROJECT_NAME,
      hostName: SECONDARY_HOST_LABEL,
      count: 2,
    });
  });
  test("creates grouped project workspaces on the active workspace host", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);
    await openGroupedProjectWorkspace(page, GROUPED_PROJECT_NAME, "Secondary workspace");
    await beginWorkspaceFromProject(page, GROUPED_PROJECT_NAME);
    await expectWorkspaceHost(page, SECONDARY_HOST_LABEL);
    await createWorkspaceWithoutAgent(page);
    await expectProjectWorkspaceCountForHost(page, {
      projectName: GROUPED_PROJECT_NAME,
      hostName: SECONDARY_HOST_LABEL,
      count: 2,
    });

    await openGroupedProjectWorkspace(page, GROUPED_PROJECT_NAME, "Primary workspace");
    await beginWorkspaceFromProject(page, GROUPED_PROJECT_NAME);
    await expectWorkspaceHost(page, PRIMARY_HOST_LABEL);
    await createWorkspaceWithoutAgent(page);
    await expectProjectWorkspaceCountForHost(page, {
      projectName: GROUPED_PROJECT_NAME,
      hostName: PRIMARY_HOST_LABEL,
      count: 2,
    });
  });
});
