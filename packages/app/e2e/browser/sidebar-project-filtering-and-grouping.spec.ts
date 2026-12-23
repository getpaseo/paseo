import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import {
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import {
  connectNoProjectHost,
  expectNoProjectGroupExpanded,
  noProjectGroup,
  toggleNoProjectGroup,
} from "../support/helpers/no-project";
import { openFilesPanel } from "../support/helpers/workspace-tabs";
import { sidebarRow } from "../support/helpers/sidebar-sections";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test as base } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  addOfflineHostAndReload,
  addConnectedHostAndReload,
  waitForConnectedHost,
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
  createWorkspaceWithoutAgent,
  expectProjectContainsWorkspaces,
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
  openMobileAgentSidebar,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  selectSidebarGrouping,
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

  test("Cmd-K lists a grouped project once and reveals it from either host", async ({
    page,
    crossHostProject,
  }, testInfo) => {
    await openScenario(page, crossHostProject);
    const project = {
      projectName: GROUPED_PROJECT_NAME,
      workspaceNames: ["Primary workspace", "Secondary workspace"],
    };
    await expectProjectContainsWorkspaces(page, project);
    await openGroupedProjectWorkspace(page, GROUPED_PROJECT_NAME, "Primary workspace");
    const originalUrl = page.url();
    const header = page
      .locator('[data-testid^="sidebar-project-row-"]')
      .filter({ hasText: GROUPED_PROJECT_NAME });
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill("grouped-project");
    const results = panel.locator('[data-testid^="command-center-project-"]');
    await expect(results).toHaveCount(1);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(results).toHaveCount(1);
    await expect(results).toContainText("Primary Host · Secondary Host");
    await panel.screenshot({ path: testInfo.outputPath("grouped-search.png") });
    await page.keyboard.press("F2");
    await page.getByRole("menuitem", { name: SECONDARY_HOST_LABEL, exact: true }).click();
    await expect(results).toHaveCount(1);
    await expect(results).toContainText(SECONDARY_HOST_LABEL);
    await expect(results).not.toContainText(PRIMARY_HOST_LABEL);
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expectProjectContainsWorkspaces(page, project);
    await expect(page).toHaveURL(originalUrl);
    await page
      .getByTestId("sidebar-project-workspace-list-scroll")
      .screenshot({ path: testInfo.outputPath("grouped-reveal.png") });
  });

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

async function requireBox(locator: Locator): Promise<{ y: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator.toString()} has no box`);
  return box;
}

async function expectInsideFlyout(flyout: Locator, row: Locator): Promise<void> {
  const surface = await requireBox(flyout);
  const box = await requireBox(row);
  expect(box.y).toBeGreaterThanOrEqual(surface.y);
  expect(box.y + box.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
}
test("a workspace jump opens its project and scrolls the row into the sidebar", async ({
  page,
}) => {
  const projects = await seedManyProjects();
  const subject = await seedWorkspace({ repoPrefix: "sidebar-jump-", title: "Navigation target" });
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await gotoAppShell(page);
    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    const header = page.getByTestId(
      `sidebar-project-row-${projectEquivalenceViewKey(subject.projectKey)}`,
    );
    if ((await header.getAttribute("aria-expanded")) === "true") await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    // Start at the opposite end regardless of the directory's sort order.
    await expect(scroll.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(
      FILTER_SCROLL_PROJECT_COUNT + 1,
    );
    const start = await requireBox(scroll);
    const heading = await requireBox(header);
    await scroll.evaluate((node, relativeY) => {
      const position = node.scrollTop + relativeY;
      node.scrollTop = position < node.scrollHeight / 2 ? node.scrollHeight : 0;
    }, heading.y - start.y);
    await expect(header).not.toBeInViewport();
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill("Navigation target");
    await expect(panel.getByText("Navigation target", { exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(async () => {
      const row = await requireBox(sidebarRow(page, subject.workspaceId));
      expect(Math.abs(row.y - (await requireBox(scroll)).y)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 10000 });

    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    const peek = sidebarRow(page, subject.workspaceId);
    await peek.scrollIntoViewIfNeeded();
    await expectInsideFlyout(scroll, peek);
    const previousOffset = await scroll.evaluate((node) => node.scrollTop);
    await openCommandCenterWithShortcut(page);
    await panel.getByTestId("command-center-input").fill("Navigation target");
    await panel
      .getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`)
      .click();
    await expect(panel).toBeHidden();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    expect(await scroll.evaluate((node) => node.scrollTop)).toBe(previousOffset);
  } finally {
    await subject.cleanup();
    await projects.cleanup();
  }
});

test("Cmd-K reveals an empty project while keeping the active workspace", async ({ page }) => {
  const projects = await seedManyProjects();
  const title = "Drawer return target";
  const subject = await seedWorkspace({ repoPrefix: "current-chat-", title });
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), subject.workspaceId));
    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    const candidates = scroll
      .locator('[data-testid^="sidebar-project-row-"]')
      .filter({ hasText: /Project [0-9]{2}/ });
    await expect(candidates).toHaveCount(FILTER_SCROLL_PROJECT_COUNT);
    const target = await candidates.evaluateAll((nodes) => {
      const heading = nodes.find(
        (node) =>
          node.getBoundingClientRect().top > window.innerHeight ||
          node.getBoundingClientRect().bottom < 0,
      );
      if (!heading) throw new Error("Expected an offscreen project");
      return {
        id: heading.getAttribute("data-testid")!,
        name: heading.textContent!.match(/Project [0-9]{2}/)![0],
      };
    });
    await selectSidebarGrouping(page, "status");
    const originalUrl = page.url();
    await page.setViewportSize({ width: 390, height: 844 });
    await expectMobileAgentSidebarHidden(page);
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(target.name);
    await expect(
      panel.getByTestId(target.id.replace("sidebar-project-row-", "command-center-project-")),
    ).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expect(async () => {
      await expectInsideFlyout(scroll, page.getByTestId(target.id));
      const heading = await requireBox(page.getByTestId(target.id));
      const controls = await requireBox(page.getByTestId("sidebar-search"));
      expect(heading.y + heading.height).toBeLessThanOrEqual(controls.y + 1);
    }).toPass({ timeout: 10000 });
    expect(page.url()).toBe(originalUrl);
    await expectMobileAgentSidebarVisible(page);

    // Open a workspace from the drawer. It closes as usual and follows the route when reopened.
    const switcher = await openCommandCenter(page);
    await switcher.getByTestId("command-center-input").fill(title);
    await switcher
      .getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`)
      .click();
    await expectMobileAgentSidebarHidden(page);
    await openMobileAgentSidebar(page);
    await expect(async () => {
      await expectInsideFlyout(scroll, sidebarRow(page, subject.workspaceId));
    }).toPass({ timeout: 10000 });
  } finally {
    await subject.cleanup();
    await projects.cleanup();
  }
});

test("Cmd-K shows the project overlay when Explorer leaves too little room for a dock", async ({
  page,
}) => {
  const subject = await seedWorkspace({ repoPrefix: "overlay-jump-" });
  try {
    await page.setViewportSize({ width: 780, height: 844 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), subject.workspaceId));
    await openFilesPanel(page);
    await expect(page.getByTestId("workspace-explorer-sidebar")).toBeVisible();
    const key = projectEquivalenceViewKey(subject.projectKey);
    const header = page.getByTestId(`sidebar-project-row-${key}`);
    await expect(header).not.toBeInViewport();
    const url = page.url();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(path.basename(subject.repoPath));
    await expect(panel.getByTestId(`command-center-project-${key}`)).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expectMobileAgentSidebarVisible(page);
    await expect(header).toBeInViewport();
    expect(page.url()).toBe(url);
  } finally {
    await subject.cleanup();
  }
});

test("Cmd-K in Settings offers matching workspaces and omits project jumps", async ({ page }) => {
  const subject = await seedWorkspace({ repoPrefix: "settings-jump-" });
  try {
    await page.goto("/settings/appearance");
    await expect(page.getByTestId("settings-detail-pane")).toBeVisible();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(path.basename(subject.repoPath));
    const workspace = panel.getByTestId(
      `command-center-workspace-${getServerId()}:${subject.workspaceId}`,
    );
    await expect(workspace).toBeVisible();
    await expect(panel.locator('[data-testid^="command-center-project-"]')).toHaveCount(0);
    await workspace.click();
    await expect(page).toHaveURL(new RegExp(subject.workspaceId));
  } finally {
    await subject.cleanup();
  }
});

test("Cmd-K reveals a workspace from a folded offscreen No project group", async ({
  page,
}, testInfo) => {
  const host = await connectNoProjectHost();
  const projects = await seedManyProjects();
  const current = await seedWorkspace({
    repoPrefix: "current-project-",
    title: "Billing dashboard",
  });
  try {
    const subject = await host.createWorkspace("Invoice notes");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), current.workspaceId));

    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    await expect(scroll.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(
      FILTER_SCROLL_PROJECT_COUNT + 1,
    );
    await toggleNoProjectGroup(page, false);
    // The web modal restores focus to its opener. Open it outside the scrolling list.
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill(subject.title);
    await expect(
      panel.getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`),
    ).toBeVisible();
    await scroll.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(noProjectGroup(page)).not.toBeInViewport();
    await page.keyboard.press("Enter");

    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(new RegExp(subject.workspaceId));
    const row = sidebarRow(page, subject.workspaceId);
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expectNoProjectGroupExpanded(page, true);
    await expect(async () => {
      const target = await requireBox(row);
      expect(Math.abs(target.y - (await requireBox(scroll)).y)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 10_000 });
    const screenshot = testInfo.outputPath("sidebar-jump-no-project.png");
    await scroll.screenshot({ path: screenshot, animations: "disabled" });
    await testInfo.attach("Sidebar jump to a workspace without a project", {
      path: screenshot,
      contentType: "image/png",
    });
  } finally {
    await current.cleanup();
    await projects.cleanup();
    await host.close();
  }
});

test("Cmd-K lists project placements and filters hosts from the search row", async ({
  page,
}, testInfo) => {
  const root = await mkdtemp(
    path.join(process.platform === "win32" ? tmpdir() : "/tmp", "paseo-demo-"),
  );
  const remote = await startIsolatedHostDaemon("command-center-projects");
  const localClient = await connectSeedClient();
  const remoteClient = await connectSeedClient({ port: remote.port });
  const projects = [];
  try {
    for (const [client, name] of [
      [localClient, "Linux"],
      [remoteClient, "Mac"],
    ] as const) {
      const cwd = path.join(root, name, "Atlas");
      await mkdir(cwd, { recursive: true });
      const { workspace, error } = await client.createWorkspace({
        source: { kind: "directory", path: cwd },
        title: `${name} chat`,
      });
      if (!workspace) throw new Error(error ?? "Expected seeded workspace");
      projects.push({ client, workspace });
    }

    const route = buildHostWorkspaceRoute(getServerId(), projects[0].workspace.id);
    await page.goto(route);
    await addConnectedHostAndReload(page, {
      serverId: remote.serverId,
      port: remote.port,
      label: "Mac Demo",
      primaryLabel: "Linux Demo",
    });
    await waitForConnectedHost(page, {
      serverId: remote.serverId,
      endpoint: `localhost:${remote.port}`,
    });
    await expect(sidebarRow(page, projects[0].workspace.id)).toBeVisible();
    const originalUrl = page.url();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    const input = panel.getByTestId("command-center-input");
    await input.fill("Atlas");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(input).toHaveAttribute("placeholder", "Search projects...");
    const results = panel.locator('[data-testid^="command-center-project-"]');
    await expect(results).toHaveCount(2);
    await expect(results.filter({ hasText: "Linux Demo" })).toHaveCount(1);
    await expect(results.filter({ hasText: "Mac Demo" })).toHaveCount(1);
    await panel.screenshot({ path: testInfo.outputPath("projects-all-hosts.png") });

    await page.keyboard.press("F2");
    await page.getByRole("menuitem", { name: "Mac Demo", exact: true }).click();
    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText("Mac Demo");
    const selector = panel
      .getByTestId("command-center-header")
      .getByTestId("command-center-host-scope");
    await expect(selector).toHaveText("Mac Demo");
    await panel.screenshot({ path: testInfo.outputPath("projects-scoped-desktop.png") });

    const originalViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(selector).toBeInViewport();
    const field = await input.boundingBox();
    const trigger = await selector.boundingBox();
    if (!field || !trigger) throw new Error("Expected the search row to be visible");
    expect(trigger.x).toBeGreaterThanOrEqual(field.x + field.width);
    expect(Math.abs(trigger.y + trigger.height / 2 - field.y - field.height / 2)).toBeLessThan(2);
    await panel.screenshot({ path: testInfo.outputPath("projects-scoped-narrow.png") });
    await page.setViewportSize(originalViewport);

    await page.keyboard.press("Shift+Tab");
    await expect(input).toHaveAttribute("placeholder", "Search workspaces...");
    await input.fill("chat");
    await expect(panel.getByText("Mac chat", { exact: true })).toBeVisible();
    await expect(panel.getByText("Linux chat", { exact: true })).toHaveCount(0);

    await page.keyboard.press("Tab");
    await input.fill("Atlas");
    await expect(results).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(originalUrl);

    await openCommandCenterWithShortcut(page);
    await expect(selector).toHaveText("All hosts");
  } finally {
    await Promise.allSettled(
      projects.map(({ client, workspace }) => client.removeProject(workspace.projectId)),
    );
    await Promise.allSettled([localClient.close(), remoteClient.close(), remote.close()]);
    await rm(root, { force: true, recursive: true });
  }
});
