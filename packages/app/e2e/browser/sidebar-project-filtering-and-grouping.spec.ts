import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test as base } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  addOfflineHostAndReload,
  expectHostFilterRow,
  openSidebarHostFilter,
  selectAllHostsFilter,
  toggleHostFilter,
} from "../support/helpers/hosts";
import {
  type IsolatedHostDaemon,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import {
  beginWorkspaceFromProject,
  captureProjectSidebar,
  createWorkspaceWithoutAgent,
  enableProjectNesting,
  expectProjectContainsWorkspaces,
  expectProjectHidden,
  expectProjectNestedUnder,
  expectProjectSettingsName,
  expectProjectWorkspaceCountForHost,
  expectSeparateProjects,
  expectWorkspaceHost,
  openGroupedProjectSettings,
  openGroupedProjectWorkspace,
  openProjectDirectory,
  openProjectDirectoryWithHosts,
  openProjectsForSettingsHost,
  renameProject,
  selectWorkspaceHost,
  toggleProjectCollapsed,
} from "../support/helpers/project-grouping";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import {
  connectSeedClient,
  type SeedDaemonClient,
  type SeededWorkspace,
  seedWorkspace,
} from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  closeSidebarDisplayPreferences,
  openSidebarProjectFilter,
  pinWorkspaceFromSidebar,
  selectAllProjectsFilter,
  selectSidebarStatusGrouping,
  toggleProjectFilter,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";

const PRIMARY_HOST_LABEL = "Primary Host";
const SECONDARY_HOST_LABEL = "Secondary Host";
const LEGACY_PRIMARY_HOST_LABEL = "Legacy Primary Host";
const LEGACY_SECONDARY_HOST_LABEL = "Legacy Secondary Host";
const GROUPED_PROJECT_NAME = "paseo-e2e/grouped-project";
const SHARED_REMOTE_URL = "https://github.com/paseo-e2e/grouped-project.git";
const SUBDIRECTORY = path.join("packages", "app");
const REPO_FILES = [{ path: path.join(SUBDIRECTORY, "package.json"), content: "{}\n" }];

const FILTER_SCROLL_PROJECT_COUNT = 36;
const LAST_SCROLL_PROJECT_NAME = `Project ${String(FILTER_SCROLL_PROJECT_COUNT - 1).padStart(2, "0")}`;

interface HostConnection {
  serverId: string;
  label: string;
  port: number;
}

interface ProjectDirectoryScenario {
  hosts: HostConnection[];
  primaryLabel?: string;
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

async function seedManyProjects(): Promise<{ cleanup(): Promise<void> }> {
  const parentDirectory = await mkdtemp(path.join(tmpdir(), "paseo-e2e-project-filter-"));
  const client = await connectSeedClient();
  try {
    const directoryPaths = Array.from({ length: FILTER_SCROLL_PROJECT_COUNT }, (_, index) =>
      path.join(parentDirectory, `Project ${String(index).padStart(2, "0")}`),
    );
    await Promise.all(directoryPaths.map((directoryPath) => mkdir(directoryPath)));
    const addedProjectIds = await Promise.all(
      directoryPaths.map(async (directoryPath) => {
        const added = await client.addProject(directoryPath);
        if (!added.project) throw new Error(`The daemon did not add ${directoryPath}`);
        return added.project.projectId;
      }),
    );
    return {
      cleanup: async () => {
        await Promise.all(
          addedProjectIds.map((projectId) =>
            client.removeProject(projectId).catch(() => undefined),
          ),
        );
        await client.close().catch(() => undefined);
        await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function seedProjectNamedWithTrailingSpace(): Promise<{
  projectKey: string;
  cleanup(): Promise<void>;
}> {
  const parentDirectory = await mkdtemp(path.join(tmpdir(), "paseo-e2e-trailing-space-"));
  const directoryPath = path.join(parentDirectory, `Reklamation-${randomUUID().slice(0, 8)} `);
  await mkdir(directoryPath);
  await writeFile(path.join(directoryPath, "README.md"), "# Trailing space\n");

  const client = await connectSeedClient();
  const removeParentDirectory = () => rm(parentDirectory, { recursive: true, force: true });
  try {
    const added = await client.addProject(directoryPath);
    expect(added.error).toBeNull();
    expect(added.project?.projectRootPath).toBe(directoryPath);
    const project = added.project;
    if (!project?.projectKey) {
      throw new Error(`The daemon added ${directoryPath} without a project key`);
    }
    return {
      projectKey: project.projectKey,
      cleanup: async () => {
        await client.removeProject(project.projectId).catch(() => undefined);
        await client.close().catch(() => undefined);
        await removeParentDirectory().catch(() => undefined);
      },
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    await removeParentDirectory().catch(() => undefined);
    throw error;
  }
}

function viewportHeight(page: Page): number {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The page has no viewport");
  return viewport.height;
}

/** The anchored project filter popover must fit inside the viewport without clipping past the bottom. */
async function expectFlyoutInsideViewport(flyout: Locator, height: number): Promise<void> {
  await expect(async () => {
    const box = await flyout.boundingBox();
    if (!box) throw new Error("Project filter flyout has no bounding box");
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    expect(box.height).toBeLessThan(height);
  }).toPass({ timeout: 10_000 });
}

async function scrollFlyoutToRow(page: Page, flyout: Locator, row: Locator): Promise<void> {
  await flyout.hover();
  await expect(async () => {
    await page.mouse.wheel(0, 2_000);
    await expect(row).toBeInViewport();
  }).toPass({ timeout: 10_000 });
}

const test = base.extend<{
  crossHostProject: ProjectDirectoryScenario;
  reconciledCrossHostProject: ProjectDirectoryScenario;
  rootAndSubdirectoryProjects: ProjectDirectoryScenario;
  crossHostSubdirectoryProject: ProjectDirectoryScenario;
  sameHostClones: ProjectDirectoryScenario;
}>({
  crossHostProject: async ({ page: _page }, provide) => {
    const secondaryHost = await startIsolatedHostDaemon("project-grouping-secondary");
    const primaryRepo = await createTempGitRepo("grouped-primary-", {
      originUrl: SHARED_REMOTE_URL,
    });
    const secondaryRepo = await createTempGitRepo("grouped-secondary-", {
      originUrl: SHARED_REMOTE_URL,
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

test.describe("Sidebar project and host filtering", () => {
  test.describe.configure({ timeout: 180_000 });

  test("project and host filters isolate workspaces across grouping modes, pinning, and reload", async ({
    page,
  }) => {
    const serverId = getServerId();
    const alpha = await seedWorkspace({ repoPrefix: "project-filter-alpha-", title: "Alpha work" });
    const alphaRow = page.getByTestId(`sidebar-workspace-row-${serverId}:${alpha.workspaceId}`);
    let beta: SeededWorkspace | null = null;

    try {
      await gotoAppShell(page);
      await expect(alphaRow).toBeVisible({ timeout: 30_000 });

      await test.step("hides the Project filter row when only one project exists", async () => {
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await expect(page.getByTestId("sidebar-display-preferences-content")).toBeVisible();
        await expect(page.getByTestId("sidebar-display-project-filter")).toHaveCount(0);
        await closeSidebarDisplayPreferences(page);
      });

      beta = await seedWorkspace({ repoPrefix: "project-filter-beta-", title: "Beta work" });
      const betaRow = page.getByTestId(`sidebar-workspace-row-${serverId}:${beta.workspaceId}`);
      await expect(betaRow).toBeVisible({ timeout: 30_000 });

      await test.step("project filter pins one project across Project and Status grouping and survives reload", async () => {
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await expect(page.getByRole("menuitem")).toHaveText([
          /^Grouping/,
          /^Sort/,
          "Nest projects by directory",
          /^Title/,
          "Show",
          "Project",
          "Show background",
        ]);
        await closeSidebarDisplayPreferences(page);

        await openSidebarProjectFilter(page);
        await expect(page.getByTestId("sidebar-project-filter-all")).toBeVisible();
        await toggleProjectFilter(page, alpha.projectKey);
        await closeSidebarDisplayPreferences(page);

        await expect(alphaRow).toBeVisible();
        await expect(betaRow).toHaveCount(0, { timeout: 10_000 });

        await page.getByTestId("sidebar-display-preferences-menu").click();
        const filterTrigger = page.getByTestId("sidebar-display-project-filter");
        await expect(filterTrigger).toBeVisible();
        await expect(filterTrigger.getByTestId("menu-sub-indicator")).toBeVisible();
        await closeSidebarDisplayPreferences(page);

        await selectSidebarStatusGrouping(page);
        await closeSidebarDisplayPreferences(page);
        await expect(alphaRow).toBeVisible({ timeout: 15_000 });
        await expect(betaRow).toHaveCount(0);

        await page.reload();
        await expect(alphaRow).toBeVisible({ timeout: 30_000 });
        await expect(betaRow).toHaveCount(0);

        await openSidebarProjectFilter(page);
        await selectAllProjectsFilter(page);
        await closeSidebarDisplayPreferences(page);
        await expect(alphaRow).toBeVisible();
        await expect(betaRow).toBeVisible({ timeout: 15_000 });
      });

      await test.step("keeps the display menu reachable when pinning swallows the filtered project", async () => {
        await openSidebarProjectFilter(page);
        await toggleProjectFilter(page, alpha.projectKey);
        await closeSidebarDisplayPreferences(page);

        await pinWorkspaceFromSidebar(page, alpha.workspaceId);
        await expect(alphaRow).toBeVisible();
        await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible();

        await openSidebarProjectFilter(page);
        await selectAllProjectsFilter(page);
        await closeSidebarDisplayPreferences(page);
        await expect(betaRow).toBeVisible({ timeout: 15_000 });
      });

      await test.step("multi-select host filter pins multiple hosts and restores All hosts", async () => {
        const secondaryHostId = "host-filter-secondary";
        await addOfflineHostAndReload(page, {
          serverId: secondaryHostId,
          label: "Secondary Host",
        });
        await expect(alphaRow).toBeVisible({ timeout: 30_000 });

        await openSidebarHostFilter(page);
        await expectHostFilterRow(page, serverId);
        await expectHostFilterRow(page, secondaryHostId);

        await toggleHostFilter(page, serverId);
        await expect(alphaRow).toBeVisible();

        await toggleHostFilter(page, secondaryHostId);
        await expect(alphaRow).toBeVisible();

        await toggleHostFilter(page, serverId);
        await expect(alphaRow).toHaveCount(0, { timeout: 10_000 });

        await selectAllHostsFilter(page);
        await expect(alphaRow).toBeVisible({ timeout: 10_000 });
      });
    } finally {
      await beta?.cleanup();
      await alpha.cleanup();
    }
  });

  test("project filter flyout fits inside the viewport and scrolls to the last project", async ({
    page,
  }) => {
    const projects = await seedManyProjects();

    try {
      await page.setViewportSize({ width: 1280, height: 720 });
      await gotoAppShell(page);
      await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible({
        timeout: 30_000,
      });
      await openSidebarProjectFilter(page);

      const flyout = page.getByTestId("sidebar-display-preferences-content-projectFilter");
      await expect(flyout).toBeVisible();
      const lastRow = flyout.getByText(LAST_SCROLL_PROJECT_NAME, { exact: true });

      await test.step("flyout stays inside a 720px window and scrolls to the last project", async () => {
        await expectFlyoutInsideViewport(flyout, viewportHeight(page));
        await expect(lastRow).not.toBeInViewport();
        await scrollFlyoutToRow(page, flyout, lastRow);
      });

      await test.step("shrinking to 540px keeps the flyout inside the viewport and scrollable", async () => {
        await page.setViewportSize({ width: 1280, height: 540 });
        await expectFlyoutInsideViewport(flyout, viewportHeight(page));
        await scrollFlyoutToRow(page, flyout, lastRow);
        await closeSidebarDisplayPreferences(page);
      });
    } finally {
      await projects.cleanup();
    }
  });
});

test.describe("Sidebar project grouping and naming", () => {
  test.describe.configure({ timeout: 120_000 });

  test("cross-host grouped projects unify workspaces, inherit active host, target selected host, and rename per host", async ({
    page,
    crossHostProject,
  }) => {
    await openScenario(page, crossHostProject);

    await test.step("groups projects with the same Git remote across hosts", async () => {
      await expectProjectContainsWorkspaces(page, {
        projectName: GROUPED_PROJECT_NAME,
        workspaceNames: ["Primary workspace", "Secondary workspace"],
      });
    });

    await test.step("creates grouped project workspaces on the active workspace host", async () => {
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

    await test.step("creates a workspace on an explicitly selected host", async () => {
      await beginWorkspaceFromProject(page, GROUPED_PROJECT_NAME);
      await selectWorkspaceHost(page, SECONDARY_HOST_LABEL);
      await createWorkspaceWithoutAgent(page);
      await expectProjectWorkspaceCountForHost(page, {
        projectName: GROUPED_PROJECT_NAME,
        hostName: SECONDARY_HOST_LABEL,
        count: 3,
      });
    });

    await test.step("renames only the selected host's grouped project", async () => {
      await openGroupedProjectSettings(page, {
        serverId: getServerId(),
        projectName: GROUPED_PROJECT_NAME,
      });
      await renameProject(page, "Primary-only project name");
      await expectProjectSettingsName(page, "Primary-only project name");
      const secondaryHost = crossHostProject.hosts[0];
      if (!secondaryHost) throw new Error("Expected a secondary host");
      await openProjectsForSettingsHost(page, {
        serverId: secondaryHost.serverId,
        projectName: GROUPED_PROJECT_NAME,
      });
      await expectProjectSettingsName(page, GROUPED_PROJECT_NAME);
    });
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

  test("nests a subdirectory project and folds it with its parent", async ({
    page,
    rootAndSubdirectoryProjects,
  }, testInfo) => {
    await openScenario(page, rootAndSubdirectoryProjects);
    await expectSeparateProjects(page, [
      { projectName: "Repository root project", workspaceName: "Repository root workspace" },
      { projectName: "App package project", workspaceName: "App package workspace" },
    ]);
    await captureProjectSidebar(page, testInfo.outputPath("flat-projects.png"));

    await enableProjectNesting(page);
    await expectProjectNestedUnder({
      page,
      parentName: "Repository root project",
      childName: "App package project",
    });
    await captureProjectSidebar(page, testInfo.outputPath("nested-projects.png"));

    await toggleProjectCollapsed(page, "Repository root project");
    await expectProjectHidden(page, "App package project");
    await toggleProjectCollapsed(page, "Repository root project");
    await expectProjectNestedUnder({
      page,
      parentName: "Repository root project",
      childName: "App package project",
    });
    await page.reload();
    await expectProjectNestedUnder({
      page,
      parentName: "Repository root project",
      childName: "App package project",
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

  test("renders a project whose folder name ends in a space without error", async ({ page }) => {
    const project = await seedProjectNamedWithTrailingSpace();

    try {
      await gotoAppShell(page);
      await expect(
        page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(project.projectKey)}`),
      ).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("Paseo ran into a problem.")).toHaveCount(0);
    } finally {
      await project.cleanup();
    }
  });
});
