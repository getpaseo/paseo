import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { runCommandCenterItem } from "../support/helpers/command-center";
import {
  composerLocator,
  enterComposerFullscreen,
  exitComposerFullscreen,
  expectComposerText,
  resizeComposerViewport,
  typeInComposerAndClickBeforeRender,
} from "../support/helpers/composer";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { addConnectedHostsAndReload } from "../support/helpers/hosts";
import {
  type IsolatedHostDaemon,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import {
  assertNewWorkspaceSidebarAndHeader,
  chooseProjectWithKeyboard,
  connectNewWorkspaceDaemonClient,
  delayBrowserWorkspaceCreatedResponse,
  expectNewWorkspaceControlsEnabled,
  expectNewWorkspaceDraft,
  expectNewWorkspaceProjectSelected,
  expectWorkspaceIsolationSelected,
  fillNewWorkspaceDraft,
  openGlobalNewWorkspaceComposer,
  openMissingProjectNewWorkspaceComposer,
  openNewWorkspaceComposer,
  openNewWorkspaceProjectPickerWithShortcut,
  openStartingRefPicker,
  selectBranchInPicker,
  selectNewWorkspaceHost,
  selectNewWorkspaceProject,
  selectWorkspaceIsolation,
  watchBrowserBranchSuggestions,
} from "../support/helpers/new-workspace";
import { verifyDelayedWorkspaceCreation } from "../support/helpers/new-workspace-navigation";
import { openProjectDirectoryWithHosts } from "../support/helpers/project-grouping";
import {
  projectEquivalenceViewKey,
  projectPlacementViewKey,
} from "../support/helpers/project-view-key";
import { escapeRegex } from "../support/helpers/regex";
import {
  connectSeedClient,
  seedWorkspace,
  type SeedDaemonClient,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { seedSavedSettingsHosts } from "../support/helpers/settings";
import {
  clickArchiveWorkspaceMenuItem,
  expectWorkspaceAbsentFromSidebar,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";
import { LAST_WORKSPACE_SELECTION_STORAGE_KEY } from "@/stores/last-workspace-selection";
import { buildHostWorkspaceRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";

// The New workspace form: how you reach it, what it preselects, what it keeps while you
// change your mind, and what it remembers after you create.

const DRAFT = `Please investigate the workspace startup failure.

Trace the request from the app through the daemon, preserve the existing behavior, and explain the root cause before making changes.`;

const LATE_FIRST_LINE = "Submit this before the composer has rendered it.";
const LATE_LAST_LINE = "The agent must still receive every line.";
const LATE_DRAFT = `${LATE_FIRST_LINE}\n\n${LATE_LAST_LINE}`;

const OFFLINE_SERVER_IDS = [
  "srv_e2e_preselect_offline_1",
  "srv_e2e_preselect_offline_2",
  "srv_e2e_preselect_offline_3",
];

const MANY_BRANCHES = Array.from(
  { length: 12 },
  (_, index) => `feat/branch-${String(index + 1).padStart(2, "0")}`,
);

const PRIMARY_HOST_LABEL = "Primary host";
const SECONDARY_HOST_LABEL = "Secondary host";
const SHARED_PROJECT_NAME = "Paseo";
const SHARED_REMOTE_URL = "https://github.com/getpaseo/paseo.git";

interface CreatedProject {
  projectId: string;
  projectKey: string;
  workspaceId: string;
}

interface CrossHostProjectScenario {
  contextWorkspaceId: string;
  primarySharedWorkspaceId: string;
  selectedProjectViewKey: string;
  sharedProjectKey: string;
  secondaryHost: {
    serverId: string;
    label: string;
    port: number;
  };
}

async function createCrossHostProject(
  client: SeedDaemonClient,
  input: { projectPath: string; projectName: string; workspaceName: string },
): Promise<CreatedProject> {
  const created = await client.createWorkspace({
    source: { kind: "directory", path: input.projectPath },
    title: input.workspaceName,
  });
  if (!created.workspace) {
    throw new Error(created.error ?? `Failed to create project ${input.projectName}`);
  }

  await client.renameProject(created.workspace.projectId, input.projectName);
  const listed = await client.listProjects();
  const project = listed.projects.find(
    (candidate) => candidate.projectId === created.workspace?.projectId,
  );
  if (!project?.projectKey) {
    throw new Error(`Created project ${created.workspace.projectId} has no project key`);
  }

  return {
    projectId: created.workspace.projectId,
    projectKey: project.projectKey,
    workspaceId: created.workspace.id,
  };
}

async function createCrossHostProjectScenario(): Promise<{
  scenario: CrossHostProjectScenario;
  cleanup: () => Promise<void>;
}> {
  const secondaryDaemon: IsolatedHostDaemon = await startIsolatedHostDaemon(
    "new-workspace-project-preservation-secondary",
  );
  const contextRepo = await createTempGitRepo("new-workspace-context-");
  const primarySharedRepo = await createTempGitRepo("new-workspace-paseo-primary-", {
    originUrl: SHARED_REMOTE_URL,
  });
  const primaryDuplicateRepo = await createTempGitRepo("new-workspace-paseo-duplicate-", {
    originUrl: SHARED_REMOTE_URL,
  });
  const secondaryFallbackRepo = await createTempGitRepo("new-workspace-fallback-");
  const secondarySharedRepo = await createTempGitRepo("new-workspace-paseo-secondary-", {
    originUrl: SHARED_REMOTE_URL,
  });
  const primaryClient = await connectSeedClient();
  const secondaryClient = await connectSeedClient({ port: secondaryDaemon.port });
  const primaryProjects: CreatedProject[] = [];
  const secondaryProjects: CreatedProject[] = [];

  const cleanup = async () => {
    for (const project of primaryProjects) {
      await primaryClient.removeProject(project.projectId).catch(() => undefined);
    }
    for (const project of secondaryProjects) {
      await secondaryClient.removeProject(project.projectId).catch(() => undefined);
    }
    await primaryClient.close().catch(() => undefined);
    await secondaryClient.close().catch(() => undefined);
    await contextRepo.cleanup().catch(() => undefined);
    await primarySharedRepo.cleanup().catch(() => undefined);
    await primaryDuplicateRepo.cleanup().catch(() => undefined);
    await secondaryFallbackRepo.cleanup().catch(() => undefined);
    await secondarySharedRepo.cleanup().catch(() => undefined);
    await secondaryDaemon.close().catch(() => undefined);
  };

  try {
    const contextProject = await createCrossHostProject(primaryClient, {
      projectPath: contextRepo.path,
      projectName: "Context project",
      workspaceName: "Context workspace",
    });
    primaryProjects.push(contextProject);
    const primarySharedProject = await createCrossHostProject(primaryClient, {
      projectPath: primarySharedRepo.path,
      projectName: SHARED_PROJECT_NAME,
      workspaceName: "Primary Paseo workspace",
    });
    primaryProjects.push(primarySharedProject);
    const primaryDuplicateProject = await createCrossHostProject(primaryClient, {
      projectPath: primaryDuplicateRepo.path,
      projectName: "Paseo duplicate",
      workspaceName: "Duplicate Paseo workspace",
    });
    primaryProjects.push(primaryDuplicateProject);
    secondaryProjects.push(
      await createCrossHostProject(secondaryClient, {
        projectPath: secondaryFallbackRepo.path,
        projectName: "Aardvark project",
        workspaceName: "Secondary fallback workspace",
      }),
    );
    const secondarySharedProject = await createCrossHostProject(secondaryClient, {
      projectPath: secondarySharedRepo.path,
      projectName: SHARED_PROJECT_NAME,
      workspaceName: "Secondary Paseo workspace",
    });
    secondaryProjects.push(secondarySharedProject);

    if (
      primarySharedProject.projectKey !== primaryDuplicateProject.projectKey ||
      primarySharedProject.projectKey !== secondarySharedProject.projectKey
    ) {
      throw new Error("Expected the Paseo clones to have the same equivalence key");
    }

    return {
      scenario: {
        contextWorkspaceId: contextProject.workspaceId,
        primarySharedWorkspaceId: primarySharedProject.workspaceId,
        selectedProjectViewKey: projectPlacementViewKey(
          getServerId(),
          primarySharedProject.projectId,
        ),
        sharedProjectKey: primarySharedProject.projectKey,
        secondaryHost: {
          serverId: secondaryDaemon.serverId,
          label: SECONDARY_HOST_LABEL,
          port: secondaryDaemon.port,
        },
      },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function projectRow(page: Page, project: SeededWorkspace) {
  return page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(project.projectKey)}`);
}

function workspaceComposer(page: Page) {
  return page.getByRole("textbox", { name: "Message agent..." });
}

/** The route, sidebar row and header all name one new workspace, checked out elsewhere. */
async function expectNewWorktreeOpened(page: Page, project: SeededWorkspace): Promise<void> {
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  try {
    const created = await assertNewWorkspaceSidebarAndHeader(page, {
      serverId: getServerId(),
      client,
      previousWorkspaceId: project.workspaceId,
      projectDisplayName: project.projectDisplayName,
    });
    expect(created.workspaceDirectory).not.toBe(project.workspaceDirectory);
  } finally {
    await client.close();
  }
}

async function visitWorkspace(page: Page, project: SeededWorkspace): Promise<void> {
  await switchWorkspaceViaSidebar({
    page,
    serverId: getServerId(),
    workspaceId: project.workspaceId,
  });
}

async function pressNewWorkspaceShortcut(page: Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+n`);
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
}

async function closeProjectPicker(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder("Search projects")).toBeHidden();
}

/** Saves three unreachable hosts ahead of the connected one. Reloads the app on "/". */
async function saveOfflineHostsFirst(
  page: Page,
  remembered: { serverId: string; workspaceId: string },
): Promise<void> {
  await seedSavedSettingsHosts(page, [
    ...OFFLINE_SERVER_IDS.map((serverId, index) => ({
      serverId,
      label: `Offline host ${index + 1}`,
      endpoint: `127.0.0.1:${index + 1}`,
    })),
    {
      serverId: getServerId(),
      label: "Connected host",
      endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
    },
  ]);
  await page.evaluate(
    ({ storageKey, selection }) => {
      localStorage.setItem(storageKey, JSON.stringify(selection));
    },
    { storageKey: LAST_WORKSPACE_SELECTION_STORAGE_KEY, selection: remembered },
  );
}

async function coldRestoreWorkspace(page: Page, project: SeededWorkspace): Promise<void> {
  const route = buildHostWorkspaceRoute(getServerId(), project.workspaceId);
  await saveOfflineHostsFirst(page, {
    serverId: getServerId(),
    workspaceId: project.workspaceId,
  });
  await page.goto("/");
  await expect(page).toHaveURL(route, { timeout: 60_000 });
  await waitForSidebarHydration(page);
}

// The short timeouts are the point: preselection must not wait for offline hosts to give up.
async function expectConnectedHostPreselected(page: Page, projectName: RegExp): Promise<void> {
  await expect(page.getByTestId("host-picker-trigger")).toContainText("Connected host", {
    timeout: 8_000,
  });
  await expect(page.getByRole("button", { name: "Workspace project" })).toContainText(projectName, {
    timeout: 8_000,
  });
}

test.describe("New workspace form", () => {
  test.describe.configure({ timeout: 240_000 });

  test("entry points, project choice, isolation and the in-progress form on one host", async ({
    page,
  }) => {
    const projectA = await seedWorkspace({ repoPrefix: "form-a-" });
    const projectB = await seedWorkspace({ repoPrefix: "form-b-" });
    // Sorts after A, so falling back to the first project would be visible.
    const projectC = await seedWorkspace({ repoPrefix: "form-c-" });
    const plainDirectory = await seedWorkspace({ repoPrefix: "form-nongit-", git: false });
    const composer = workspaceComposer(page);

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      for (const project of [projectA, projectB, projectC, plainDirectory]) {
        await expect(projectRow(page, project)).toBeVisible({ timeout: 30_000 });
      }

      await test.step("pressing New workspace twice reuses one screen, and Back returns", async () => {
        await visitWorkspace(page, projectA);
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        await openGlobalNewWorkspaceComposer(page);
        await openGlobalNewWorkspaceComposer(page);
        await expect(page.getByTestId("new-workspace-project-picker-trigger")).toHaveCount(1);
        await page.goBack();
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
      });

      await test.step("Ctrl+P opens the project picker with search focused", async () => {
        await openGlobalNewWorkspaceComposer(page);
        await openNewWorkspaceProjectPickerWithShortcut(page);
        await closeProjectPicker(page);
      });

      await test.step("the Command Center's New workspace row opens the project picker", async () => {
        await runCommandCenterItem(page, "New workspace");
        await expect(page.getByPlaceholder("Search projects")).toBeVisible();
        await closeProjectPicker(page);
      });

      await test.step("Ctrl+N opens the project picker after a trip through Settings", async () => {
        await openSettings(page);
        await page.goBack();
        await openNewWorkspaceProjectPickerWithShortcut(page, "Control+N");
        await closeProjectPicker(page);
      });

      await test.step("choosing a project returns focus to the composer, however the picker opened", async () => {
        await page.getByTestId("new-workspace-project-picker-trigger").click();
        await chooseProjectWithKeyboard(page, projectB.projectDisplayName);
        await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);
        await expect(composer).toBeFocused();

        await page.keyboard.press("Control+N");
        await chooseProjectWithKeyboard(page, projectA.projectDisplayName);
        await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
        await expect(composer).toBeFocused();
      });

      await test.step("the draft survives a project change", async () => {
        await fillNewWorkspaceDraft(page, DRAFT);
        await selectNewWorkspaceProject(page, projectB);
        await expectNewWorkspaceDraft(page, DRAFT);
      });

      await test.step("Isolation is absent for a non-git project and shown for a git one", async () => {
        await selectNewWorkspaceProject(page, plainDirectory);
        await expect(page.getByTestId("workspace-create-isolation-trigger")).toHaveCount(0);
        await selectNewWorkspaceProject(page, projectA);
        await expect(page.getByTestId("workspace-create-isolation-trigger")).toBeVisible({
          timeout: 30_000,
        });
      });

      await test.step("a project row's button preselects it over an earlier manual choice", async () => {
        await openNewWorkspaceComposer(page, projectA);
        await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
        await selectNewWorkspaceProject(page, projectC);
        await openNewWorkspaceComposer(page, projectB);
        await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);
      });

      await test.step("Cmd+N preselects the project you are looking at", async () => {
        for (const project of [projectB, projectA]) {
          await visitWorkspace(page, project);
          await pressNewWorkspaceShortcut(page);
          await expectNewWorkspaceProjectSelected(page, project.projectDisplayName);
        }
      });

      await test.step("the New workspace button preselects the project you are looking at", async () => {
        for (const project of [projectB, projectA]) {
          await visitWorkspace(page, project);
          await openGlobalNewWorkspaceComposer(page);
          await expectNewWorkspaceProjectSelected(page, project.projectDisplayName);
        }
      });

      await test.step("a stale project route keeps the controls enabled", async () => {
        await openMissingProjectNewWorkspaceComposer(page, {
          serverId: getServerId(),
          projectId: "missing-project",
          sourceDirectory: "/tmp/missing-project",
        });
        await expectNewWorkspaceControlsEnabled(page);
      });

      await test.step("the only saved host still has a selector that offers Add host", async () => {
        await gotoAppShell(page);
        await waitForSidebarHydration(page);
        await openGlobalNewWorkspaceComposer(page);
        const hostTrigger = page.getByTestId("host-picker-trigger");
        await expect(hostTrigger).toContainText("localhost", { timeout: 30_000 });
        const originalUrl = page.url();
        await hostTrigger.click();
        await page.getByTestId("new-workspace-host-picker-add-host").click();
        await expect(
          page.getByRole("button", { name: "Direct connection", exact: true }),
        ).toBeVisible();
        await expect(page).toHaveURL(originalUrl);
      });

      await test.step("archiving the remembered workspace elsewhere keeps the in-progress form", async () => {
        await gotoAppShell(page);
        await waitForSidebarHydration(page);
        await visitWorkspace(page, projectC);
        await page.goto(buildNewWorkspaceRoute({ serverId: getServerId() }));
        await expectNewWorkspaceProjectSelected(page, projectC.projectDisplayName);
        await expect(composer).toBeEditable({ timeout: 30_000 });
        await composer.fill("keep this new workspace draft");

        await clickArchiveWorkspaceMenuItem(page, projectC.workspaceId);
        await expectWorkspaceAbsentFromSidebar(page, projectC.workspaceId);

        await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
        await expectComposerText(composer, "keep this new workspace draft");
        await expectNewWorkspaceProjectSelected(page, projectC.projectDisplayName);
      });
    } finally {
      await plainDirectory.cleanup();
      await projectC.cleanup();
      await projectB.cleanup();
      await projectA.cleanup();
    }
  });

  test("a second, offline host adds no chooser step and keeps the draft when picked", async ({
    page,
  }) => {
    const project = await seedWorkspace({ repoPrefix: "form-two-hosts-" });

    try {
      await seedSavedSettingsHosts(page, [
        {
          serverId: getServerId(),
          label: "localhost",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: "secondary-new-workspace-host",
          label: "Secondary host",
          endpoint: "127.0.0.1:9",
        },
      ]);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await visitWorkspace(page, project);

      await test.step("the global button opens the form directly", async () => {
        await openGlobalNewWorkspaceComposer(page);
        await expect(page.getByTestId("host-chooser")).toHaveCount(0);
        await expect(
          page
            .getByRole("button", { name: "Workspace project" })
            .getByText(project.projectDisplayName, { exact: true }),
        ).toBeVisible({ timeout: 30_000 });
        await expect(
          page
            .getByRole("button", { name: "Host", exact: true })
            .getByText("localhost", { exact: true }),
        ).toBeVisible({ timeout: 30_000 });
      });

      await test.step("the draft survives a host change", async () => {
        await fillNewWorkspaceDraft(page, DRAFT);
        await selectNewWorkspaceHost(page, "Secondary host");
        await expectNewWorkspaceDraft(page, DRAFT);
      });
    } finally {
      await project.cleanup();
    }
  });

  test("offline saved hosts listed first never take the preselected host or project", async ({
    page,
  }) => {
    const projectA = await seedWorkspace({ repoPrefix: "preselect-a-" });
    const projectB = await seedWorkspace({ repoPrefix: "preselect-b-" });
    const eitherProject = new RegExp(
      [projectA, projectB].map((project) => escapeRegex(project.projectDisplayName)).join("|"),
    );
    const onlyProjectB = new RegExp(escapeRegex(projectB.projectDisplayName));
    const staleSelection = { serverId: OFFLINE_SERVER_IDS[0]!, workspaceId: "wks_stale_offline" };

    try {
      await test.step("a plain /new ignores a remembered offline host", async () => {
        await saveOfflineHostsFirst(page, staleSelection);
        await page.goto(buildNewWorkspaceRoute());
        await expect(page.getByTestId("host-picker-trigger")).toBeVisible({ timeout: 60_000 });
        await expectConnectedHostPreselected(page, eitherProject);
      });

      await test.step("visiting a connected workspace replaces the stale selection", async () => {
        await saveOfflineHostsFirst(page, staleSelection);
        const route = buildHostWorkspaceRoute(getServerId(), projectB.workspaceId);
        await page.goto(route);
        await expect(page).toHaveURL(route, { timeout: 60_000 });
        await waitForSidebarHydration(page);
        await openGlobalNewWorkspaceComposer(page);
        await expectConnectedHostPreselected(page, onlyProjectB);
      });

      await test.step("after a cold restore, Cmd+N preselects the restored project", async () => {
        await coldRestoreWorkspace(page, projectB);
        await pressNewWorkspaceShortcut(page);
        await expectConnectedHostPreselected(page, onlyProjectB);
      });

      await test.step("after a cold restore, the button preselects the restored project", async () => {
        await coldRestoreWorkspace(page, projectB);
        await openGlobalNewWorkspaceComposer(page);
        await expectConnectedHostPreselected(page, onlyProjectB);
      });
    } finally {
      await projectB.cleanup();
      await projectA.cleanup();
    }
  });

  test("creating: a pending submit stays locked, the worktree choice sticks, the draft is spent", async ({
    page,
  }) => {
    const project = await seedWorkspace({
      repoPrefix: "form-create-",
      repo: { branches: ["main", "dev"] },
    });
    const creation = await delayBrowserWorkspaceCreatedResponse(page);
    const composer = composerLocator(page);
    const createButton = page.getByRole("button", { name: "Create", exact: true });
    const spinner = page.getByRole("progressbar");

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, project);

      await test.step("choose a new worktree from dev; the form opened on Project directory", async () => {
        await expectWorkspaceIsolationSelected(page, "local");
        await selectWorkspaceIsolation(page, "worktree");
        await expectWorkspaceIsolationSelected(page, "worktree");
        await openStartingRefPicker(page);
        await selectBranchInPicker(page, "dev");
      });

      await test.step("a fullscreen submit returns inline with the draft, locked and spinning", async () => {
        await resizeComposerViewport(page, "portrait");
        await fillNewWorkspaceDraft(page, DRAFT);
        await enterComposerFullscreen(page);
        await createButton.click();
        await creation.waitForCreateRequest();

        await expect(page.getByTestId("composer-fullscreen")).toHaveCount(0);
        await expectComposerText(page, DRAFT);
        await expect(composer).not.toBeEditable();
        await expect(createButton).toBeDisabled();
        await expect(spinner).toBeVisible();
      });

      await test.step("reopening fullscreen while pending neither unlocks nor resubmits", async () => {
        await enterComposerFullscreen(page);
        await expect(page.getByTestId("composer-fullscreen")).toBeVisible();
        await expectComposerText(page, DRAFT);
        await expect(composer).not.toBeEditable();
        await expect(createButton).toBeDisabled();
        await expect(spinner).toBeVisible();
        await exitComposerFullscreen(page);
      });

      await test.step("releasing the response opens one worktree workspace with an empty composer", async () => {
        creation.release();
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        await expectComposerText(page, "");
        await expect(composer).toBeEditable();
        expect(creation.agentRequests).toHaveLength(1);
        await resizeComposerViewport(page, "landscape");
        await expectNewWorktreeOpened(page, project);
      });

      await test.step("the next New workspace remembers the worktree and has no draft", async () => {
        await openNewWorkspaceComposer(page, project);
        await expectWorkspaceIsolationSelected(page, "worktree");
        await expectNewWorkspaceDraft(page, "");
      });

      await test.step("a submit that outruns rendering is delivered and never restored", async () => {
        const submit = page.getByTestId("workspace-create-submit");
        await expect(workspaceComposer(page)).toBeEditable({ timeout: 30_000 });
        await expect(submit).toBeEnabled({ timeout: 30_000 });
        await typeInComposerAndClickBeforeRender(workspaceComposer(page), {
          edit: { text: LATE_DRAFT },
          click: submit,
        });

        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        // New workspace also creates with an empty prompt, so the agent must have received the draft.
        const delivered = page.getByTestId("user-message").filter({ hasText: LATE_FIRST_LINE });
        await expect(delivered).toBeVisible({ timeout: 30_000 });
        await expect(delivered).toContainText(LATE_LAST_LINE);
        await openGlobalNewWorkspaceComposer(page);
        await expectNewWorkspaceDraft(page, "");
      });
    } finally {
      creation.release();
      await project.cleanup();
    }
  });

  test("starting ref popover lists prefetched branches, switches to Pull requests, and fits a short window", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({
      repoPrefix: "new-workspace-ref-picker-",
      repo: { branches: MANY_BRANCHES },
    });
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      const branchSuggestions = await watchBrowserBranchSuggestions(page, { hold: true });
      const popover = page.getByTestId("combobox-desktop-container");
      const lastBranch = page.getByTestId("new-workspace-ref-picker-branch-feat/branch-12");

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: workspace.projectKey,
        projectDisplayName: workspace.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");

      await test.step("opens before the branches arrive, then lists them", async () => {
        await branchSuggestions.waitForFirstResponse();
        await openStartingRefPicker(page);
        await expect(popover).toBeVisible();
        await expect(lastBranch).toHaveCount(0);

        branchSuggestions.release();
        await expect(lastBranch).toBeVisible();
      });

      await test.step("switches to Pull requests", async () => {
        await page.getByTestId("new-workspace-ref-picker-tab-pull-requests").click();
        await expect(lastBranch).toHaveCount(0);
        await expect(popover.getByPlaceholder("Search pull requests")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popover).toBeHidden();
      });

      await test.step("reopens with the branches already listed", async () => {
        // With the daemon's replies held, only branches the app already has can appear.
        branchSuggestions.hold();
        await openStartingRefPicker(page);
        await expect(lastBranch).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(popover).toBeHidden();
      });

      await test.step("stays inside a short window", async () => {
        await page.setViewportSize({ width: 1280, height: 500 });
        await openStartingRefPicker(page);
        await expect(popover).toBeInViewport({ ratio: 1 });
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("preserves the equivalent or active project when switching hosts", async ({ page }) => {
    const { scenario, cleanup } = await createCrossHostProjectScenario();
    try {
      await test.step("keeps the equivalent project selected when one host has another clone", async () => {
        await openProjectDirectoryWithHosts(page, {
          hosts: [scenario.secondaryHost],
          primaryLabel: PRIMARY_HOST_LABEL,
        });
        await expect(
          page.getByTestId(`sidebar-project-row-${scenario.selectedProjectViewKey}`),
        ).toBeVisible();
        await switchWorkspaceViaSidebar({
          page,
          serverId: getServerId(),
          workspaceId: scenario.contextWorkspaceId,
        });
        await openGlobalNewWorkspaceComposer(page);
        await expectNewWorkspaceProjectSelected(page, "Context project");

        await selectNewWorkspaceProject(page, {
          projectKey: scenario.sharedProjectKey,
          projectViewKey: scenario.selectedProjectViewKey,
          projectDisplayName: SHARED_PROJECT_NAME,
        });
        await selectNewWorkspaceHost(page, SECONDARY_HOST_LABEL);

        await expectNewWorkspaceProjectSelected(page, SHARED_PROJECT_NAME);
      });

      await test.step("keeps the active workspace project selected when switching hosts and reloading", async () => {
        await openProjectDirectoryWithHosts(page, {
          hosts: [scenario.secondaryHost],
          primaryLabel: PRIMARY_HOST_LABEL,
        });
        await switchWorkspaceViaSidebar({
          page,
          serverId: getServerId(),
          workspaceId: scenario.primarySharedWorkspaceId,
        });
        await openGlobalNewWorkspaceComposer(page);
        await expectNewWorkspaceProjectSelected(page, SHARED_PROJECT_NAME);

        await selectNewWorkspaceHost(page, SECONDARY_HOST_LABEL);

        await expectNewWorkspaceProjectSelected(page, SHARED_PROJECT_NAME);

        await addConnectedHostsAndReload(page, [scenario.secondaryHost], {
          primaryLabel: PRIMARY_HOST_LABEL,
        });
        await expectNewWorkspaceProjectSelected(page, SHARED_PROJECT_NAME);
        await selectNewWorkspaceHost(page, SECONDARY_HOST_LABEL);

        await expectNewWorkspaceProjectSelected(page, SHARED_PROJECT_NAME);
      });
    } finally {
      await cleanup();
    }
  });

  // Exercise each submit handler's navigation guard. Checkout isolation shares
  // those handlers; ordinary successful launches live in the creation journeys.
  test("chat worktree creation keeps the workspace chosen while it was pending", async ({
    page,
  }) => {
    await verifyDelayedWorkspaceCreation(page, "chat", "leave", "worktree");
  });

  test("terminal creation keeps the workspace chosen while it was pending", async ({ page }) => {
    await verifyDelayedWorkspaceCreation(page, "terminal", "leave");
  });

  test("empty creation keeps the workspace chosen while it was pending", async ({ page }) => {
    await verifyDelayedWorkspaceCreation(page, "empty", "leave");
  });

  test("preserves a newer draft opened while creation is pending", async ({ page }) => {
    await verifyDelayedWorkspaceCreation(page, "chat", "new-draft");
  });
});
