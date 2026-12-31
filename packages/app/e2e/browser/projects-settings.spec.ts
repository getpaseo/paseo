import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test as base, type Page } from "../support/fixtures";
import { connectSeedClient, seedWorkspace } from "../support/helpers/seed-client";
import {
  blockPaseoConfigWrites,
  bumpPaseoConfigOnDisk,
  chooseProjectIconImage,
  clickReloadProjectSettings,
  clickRetryProjectSettingsSave,
  clickSaveProjectSettings,
  commitPaseoConfig,
  corruptPaseoConfig,
  editWorktreeSetup,
  expectEmptyScriptList,
  expectProjectHostContextHidden,
  expectProjectSettingsOffline,
  expectNoProjectSettingsError,
  expectNoUncommittedSetupWarning,
  expectProjectEditFailed,
  expectProjectEditName,
  expectProjectEditSaved,
  expectProjectEditsSaveDisabled,
  expectProjectSettingsError,
  expectProjectSettingsFormHidden,
  expectProjectSettingsFormVisible,
  expectProjectTitle,
  expectProjectSettingsHistoryRoundTrip,
  expectSaveButtonDisabled,
  expectScriptRowCount,
  expectWriteFailedCalloutActions,
  expectUncommittedSetupWarning,
  fillProjectIconUrl,
  fillProjectName,
  installDaemonConnectionGate,
  installReadTransportFailure,
  navigateToProjectSettings,
  openProjectEditSheet,
  openProjectSettings,
  openProjects,
  removeProjectScript,
  restorePaseoConfig,
  returnToProjectsList,
  saveProjectEdits,
  unblockPaseoConfigWrites,
} from "../support/helpers/project-settings";
import { expectPencilTouchTarget } from "../support/helpers/title-pencil";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { openProjectContextMenu } from "../support/helpers/sidebar";
import {
  expectCompactHostPages,
  openCompactSettings,
  openCompactSettingsHost,
} from "../support/helpers/settings";
import { addProjectFlowInput, openAddProjectFlow } from "../support/helpers/add-project-flow";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  buildNewWorkspaceRoute,
  buildProjectsSettingsRoute,
  buildSettingsRoute,
} from "@/utils/host-routes";
import { getServerId } from "../support/helpers/server-id";
import { TEST_HOST_LABEL } from "../support/helpers/daemon-registry";
import { installLocalDesktopHost } from "../support/helpers/local-desktop-host";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  openProjectDirectoryWithHosts,
  openProjectsForSettingsHost,
} from "../support/helpers/project-grouping";
import type { OpenDesktopTargetInput } from "@/workspace/desktop-open-targets";

const updatedSetup = ["npm install", "npm run build"];

// Smallest valid square PNG the daemon will accept as a custom project icon.
const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

interface ProjectsSettingsProject {
  name: string;
  path: string;
}

interface ProjectsSettingsFixtures {
  editableProject: ProjectsSettingsProject;
  gitlabRemoteProject: ProjectsSettingsProject;
}

const initialPaseoConfig = {
  worktree: {
    setup: ["echo initial setup"],
    teardown: "echo cleanup",
    customWorktreeField: "preserved",
  },
  scripts: {
    dev: {
      command: "npm run dev",
      type: "server",
      port: 3000,
      customScriptField: "preserved",
    },
  },
  customTopLevelField: "preserved",
};

const test = base.extend<ProjectsSettingsFixtures>({
  editableProject: async ({ page: _page }, provide) => {
    const workspace = await seedWorkspace({
      repoPrefix: "projects-settings-",
      repo: { paseoConfig: initialPaseoConfig },
    });

    await provide({
      name: workspace.projectDisplayName,
      path: workspace.repoPath,
    });

    // Defensive: restore directory write permission in case the test left it blocked
    // (write_failed test), so that cleanup can remove files inside.
    await chmod(workspace.repoPath, 0o755).catch(() => undefined);
    await workspace.cleanup();
  },
  gitlabRemoteProject: async ({ page: _page }, provide) => {
    const workspace = await seedWorkspace({
      repoPrefix: "projects-settings-gitlab-",
      repo: {
        paseoConfig: initialPaseoConfig,
        originUrl: "https://gitlab.com/acme/app.git",
      },
    });

    await provide({
      name: workspace.projectDisplayName,
      path: workspace.repoPath,
    });

    await workspace.cleanup();
  },
});

async function expectProjectConfigSaved(project: ProjectsSettingsProject): Promise<void> {
  await expect
    .poll(
      async () => {
        const contents = await readProjectConfigFile(project);
        return JSON.parse(contents) as unknown;
      },
      {
        timeout: 30_000,
      },
    )
    .toMatchObject({
      worktree: {
        setup: updatedSetup,
        teardown: initialPaseoConfig.worktree.teardown,
        customWorktreeField: initialPaseoConfig.worktree.customWorktreeField,
      },
      scripts: {
        dev: {
          command: initialPaseoConfig.scripts.dev.command,
          type: initialPaseoConfig.scripts.dev.type,
          port: initialPaseoConfig.scripts.dev.port,
          customScriptField: initialPaseoConfig.scripts.dev.customScriptField,
        },
      },
      customTopLevelField: initialPaseoConfig.customTopLevelField,
    });

  const savedConfig = await readProjectConfigFile(project);
  expect(savedConfig).toBe(`${JSON.stringify(JSON.parse(savedConfig), null, 2)}\n`);
}

async function readProjectConfigFile(project: ProjectsSettingsProject): Promise<string> {
  return readFile(path.join(project.path, "paseo.json"), "utf8");
}

function blockClipboardWrites(): void {
  navigator.clipboard.writeText = () =>
    Promise.reject(new DOMException("Denied", "NotAllowedError"));
  // Expo falls back to the legacy copy command when the Clipboard API is denied.
  document.execCommand = () => {
    throw new DOMException("Denied", "NotAllowedError");
  };
}

async function installFinderTarget(
  page: Page,
  open: (input: OpenDesktopTargetInput) => void,
): Promise<void> {
  await page.exposeFunction("openTestFinderTarget", open);
  await page.evaluate(() => {
    const desktop = window.paseoDesktop;
    if (!desktop) throw new Error("Test desktop bridge is missing");
    const openTarget = (
      window as typeof window & {
        openTestFinderTarget: (input: OpenDesktopTargetInput) => Promise<void>;
      }
    ).openTestFinderTarget;
    desktop.editor = {
      listTargets: async () => [
        {
          id: "finder",
          label: "Finder",
          kind: "file-manager",
          icon: { kind: "symbol", name: "folder" },
        },
      ],
      openTarget,
    };
  });
}

async function addProjectFromSidebar(page: Page, projectPath: string): Promise<string> {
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

async function openProjectSettingsFromSidebar(page: Page, projectId: string): Promise<void> {
  const projectRow = page.getByTestId(`sidebar-project-row-${projectId}`);
  await expect(projectRow).toBeVisible({ timeout: 30_000 });
  await openProjectContextMenu(page, projectId);

  const openSettingsItem = page.getByTestId(`sidebar-project-menu-open-settings-${projectId}`);
  await expect(openSettingsItem).toBeVisible({ timeout: 10_000 });
  await openSettingsItem.click();
}

test.describe("Projects settings", () => {
  test("opens the source directory in Finder on the local desktop", async ({
    page,
    editableProject,
  }) => {
    const opened: OpenDesktopTargetInput[] = [];
    let failOpen = false;
    await installLocalDesktopHost(page, editableProject.path);
    await openProjects(page);
    await installFinderTarget(page, (target) => {
      if (failOpen) throw new Error("Unable to open directory");
      opened.push(target);
    });
    await openProjectSettings(page, editableProject.name);

    const details = page.getByTestId("project-details-section");
    const worktreeHeading = page.getByText("Worktree lifecycle hooks", { exact: true });
    const groupFontSize = await worktreeHeading.evaluate((heading) => {
      return getComputedStyle(heading).fontSize;
    });
    await expect(details.getByText("Project details", { exact: true })).toHaveCSS(
      "font-size",
      groupFontSize,
    );

    const open = details.getByRole("button", { name: "Open in Finder" });
    await open.click();
    await expect
      .poll(() => opened)
      .toEqual([{ editorId: "finder", workspacePath: editableProject.path }]);

    failOpen = true;
    await open.click();
    await expect(page.getByText("Couldn't open folder", { exact: true })).toBeVisible();
  });

  test("keeps only the copy action for a project on another host", async ({
    page,
    editableProject,
  }) => {
    await installLocalDesktopHost(page, editableProject.path, { serverId: "srv_other_desktop" });
    await openProjects(page);
    await installFinderTarget(page, () => {
      throw new Error("Should not open a path from a remote host");
    });
    await openProjectSettings(page, editableProject.name);

    const details = page.getByTestId("project-details-section");
    await expect(details.getByRole("button", { name: "Copy source directory" })).toBeVisible();
    await expect(details.getByRole("button", { name: "Open in Finder" })).toHaveCount(0);
  });

  test("freshly-added project with no workspace is editable from the sidebar without a reload", async ({
    page,
  }) => {
    const repo = await createTempGitRepo("projects-settings-empty-", {
      originUrl: "https://gitlab.com/acme/empty-project.git",
    });
    const client = await connectSeedClient();
    let projectId: string | undefined;

    try {
      await gotoAppShell(page);

      const projectViewKey = await addProjectFromSidebar(page, repo.path);
      projectId = (await client.listProjects()).projects.find(
        (entry) => entry.projectKey === projectViewKey,
      )?.projectId;
      expect(projectId).toEqual(expect.any(String));
      await openProjectSettingsFromSidebar(page, projectViewKey);

      await expectProjectSettingsFormVisible(page);
      const projectSettingsUrl = page.url();
      const details = page.getByTestId("project-details-section");
      await expect(details.getByText(repo.path, { exact: true })).toBeVisible();
      const repository = details.getByRole("link", { name: "Repository" });
      await expect(repository).toBeVisible();
      await expect(
        details.getByText("https://gitlab.com/acme/empty-project", { exact: true }),
      ).toBeVisible();
      await expect(page.getByTestId("project-settings-back-button")).not.toBeVisible();

      await returnToProjectsList(page);
      execFileSync(
        "git",
        ["remote", "set-url", "origin", "https://gitlab.com/acme/moved-project.git"],
        {
          cwd: repo.path,
        },
      );
      await openProjectSettings(page, path.basename(repo.path));
      await expect(page).toHaveURL(projectSettingsUrl);
      await expect(details).toHaveCount(1);
      await expect(
        details.getByText("https://gitlab.com/acme/moved-project", { exact: true }),
      ).toBeVisible();
      await expect(repository).toBeVisible();
    } finally {
      if (projectId) {
        await client.removeProject(projectId);
        expect(
          (await client.listProjects()).projects.map((entry) => entry.projectId),
        ).not.toContain(projectId);
      }
      await client.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  });

  test("reopens workspace-less Project Details with the selected host's SSH repository link", async ({
    page,
  }) => {
    const repo = await createTempGitRepo("projects-settings-ssh-", {
      originUrl: "https://gitlab.com/acme/empty-project.git",
    });
    const sshBin = path.join(repo.path, ".git", "fixture-bin");
    await mkdir(sshBin);
    // Only the selected daemon knows this alias. The fixture never connects over SSH.
    await writeFile(
      path.join(sshBin, "ssh"),
      '#!/bin/sh\n[ "$1" = -G ] && [ "$2" = github-work ] || exit 1\necho \'hostname github.com\'\n',
      { mode: 0o755 },
    );
    const host = await startIsolatedHostDaemon("project-details-ssh-host", {
      environment: {
        NODE_ENV: "development",
        PATH: [sshBin, process.env.PATH].filter(Boolean).join(path.delimiter),
      },
    });
    const client = await connectSeedClient({ port: host.port });
    try {
      const { project, error } = await client.addProject(repo.path);
      if (!project) throw new Error(error ?? "Expected a project on the selected host");
      expect(
        (await client.fetchWorkspaces({ filter: { projectId: project.projectId } })).entries,
      ).toEqual([]);

      const hostLabel = "Work Git Host";
      await openProjectDirectoryWithHosts(page, {
        hosts: [{ serverId: host.serverId, label: hostLabel, port: host.port }],
      });
      await openSettings(page);
      await page.getByRole("button", { name: "Projects", exact: true }).click();
      await openProjectsForSettingsHost(page, {
        serverId: host.serverId,
        projectName: project.projectDisplayName,
      });
      const settingsUrl = page.url();
      const details = page.getByTestId("project-details-section");
      await expect(details.getByText(hostLabel, { exact: true })).toBeVisible();
      await expect(details.getByRole("link", { name: "Repository" })).toBeVisible();
      await expect(details.getByText("https://gitlab.com/acme/empty-project")).toBeVisible();

      await page.getByRole("button", { name: "Back to projects", exact: true }).click();
      await expect(page).toHaveURL(buildProjectsSettingsRoute(host.serverId));
      execFileSync(
        "git",
        ["remote", "set-url", "origin", "git@github-work:acme/moved-project.git"],
        {
          cwd: repo.path,
        },
      );
      await openProjectSettings(page, project.projectDisplayName);
      await expect(page).toHaveURL(settingsUrl);
      await expect(details).toHaveCount(1);
      await expect(details.getByText("https://github.com/acme/moved-project")).toBeVisible();
      await expect(details.getByRole("link", { name: "Repository" })).toBeVisible();
    } finally {
      await client.close().catch(() => undefined);
      await host.close();
      await repo.cleanup();
    }
  });

  test("edits worktree setup, navigates within the host, and removes a script", async ({
    page,
    editableProject,
  }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);
    const details = page.getByTestId("project-details-section");
    await expect(details.getByText(TEST_HOST_LABEL, { exact: true })).toBeVisible();
    await expect(details.getByText(editableProject.path, { exact: true })).toBeVisible();
    await expect(details.getByRole("link", { name: "Repository" })).toHaveCount(0);
    await expectNoUncommittedSetupWarning(page);
    await editWorktreeSetup(page, updatedSetup);
    await clickSaveProjectSettings(page);
    await expectProjectConfigSaved(editableProject);
    await expectUncommittedSetupWarning(page);

    commitPaseoConfig(editableProject.path);
    await returnToProjectsList(page);
    await openProjectSettings(page, editableProject.name);
    await expectNoUncommittedSetupWarning(page);

    await test.step("navigation stays inside the selected host", async () => {
      await expectProjectHostContextHidden(page);
      await returnToProjectsList(page);
      await openProjectSettings(page, editableProject.name);
      await expectProjectSettingsHistoryRoundTrip(page, editableProject.name);
    });

    await test.step("removing a script leaves the committed setup unchanged", async () => {
      await expectScriptRowCount(page, 1);
      await removeProjectScript(page, "dev");
      await expectScriptRowCount(page, 0);
      await expectEmptyScriptList(page);
      await clickSaveProjectSettings(page);
      await expectNoUncommittedSetupWarning(page);
    });
  });

  test("opens the GitLab repository, copies the source directory, and edits worktree setup", async ({
    page,
    context,
    gitlabRemoteProject,
  }) => {
    expect(gitlabRemoteProject.name).toBe(path.basename(gitlabRemoteProject.path));
    await openProjects(page);
    await openProjectSettings(page, gitlabRemoteProject.name);

    const details = page.getByTestId("project-details-section");
    const repositoryUrl = "https://gitlab.com/acme/app";
    await expect(details.getByText(repositoryUrl, { exact: true })).toBeVisible();
    await context.route(repositoryUrl, (route) => route.fulfill({ body: "GitLab repository" }));
    const popupPromise = page.waitForEvent("popup");
    await details.getByRole("link", { name: "Repository" }).click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL(repositoryUrl);
    await popup.close();

    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await details.getByRole("button", { name: "Copy source directory" }).click();
    const readClipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await expect.poll(readClipboard).toBe(gitlabRemoteProject.path);

    await editWorktreeSetup(page, updatedSetup);
    await clickSaveProjectSettings(page);
    await expectProjectConfigSaved(gitlabRemoteProject);

    await page.evaluate(blockClipboardWrites);
    await details.getByRole("button", { name: "Copy source directory" }).click();
    await expect(page.getByText("Unable to copy", { exact: true })).toBeVisible();
  });

  test("renames a project, reopens the saved edit sheet, and adds an icon", async ({
    page,
    editableProject,
  }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);
    await openProjectEditSheet(page);
    await fillProjectName(page, "Renamed project");
    await saveProjectEdits(page);

    await expectProjectEditSaved(page);
    await expectProjectTitle(page, "Renamed project");

    await test.step("reopening seeds the saved name with no unsaved changes", async () => {
      await openProjectEditSheet(page);
      await expectProjectEditName(page, "Renamed project");
      await expectProjectEditsSaveDisabled(page);
    });

    await test.step("an icon can be saved without another name change", async () => {
      await chooseProjectIconImage(page, {
        name: "logo.png",
        mimeType: "image/png",
        buffer: PNG_1X1,
      });
      await saveProjectEdits(page);
      await expectProjectEditSaved(page);
      await expectProjectTitle(page, "Renamed project");
    });
  });

  test("user sets a project name and icon in one save", async ({ page, editableProject }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);
    await openProjectEditSheet(page);
    await fillProjectName(page, "Both at once");
    await chooseProjectIconImage(page, {
      name: "logo.png",
      mimeType: "image/png",
      buffer: PNG_1X1,
    });
    await saveProjectEdits(page);

    await expectProjectEditSaved(page);
    await expectProjectTitle(page, "Both at once");
  });

  test("project edit keeps a rejected icon URL actionable", async ({ page, editableProject }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);
    await openProjectEditSheet(page);
    await fillProjectIconUrl(page, "file:///etc/passwd");
    await saveProjectEdits(page);

    await expectProjectEditFailed(page, "URL must use HTTP or HTTPS without credentials");
  });
});

test.describe("Projects settings — compact navigation", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("project Back returns through Projects, the host and Settings without reopening the project", async ({
    page,
    editableProject,
  }) => {
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));
    await openCompactSettingsHost(page, getServerId());
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(page).toHaveURL(buildProjectsSettingsRoute(getServerId()));

    await openProjectSettings(page, editableProject.name);
    const details = page.getByTestId("project-details-section");
    await expect(details.getByText(editableProject.path, { exact: true })).toBeVisible();
    await expect(details.getByRole("button", { name: "Copy source directory" })).toBeInViewport();
    await expect(page.getByRole("button", { name: "Back", exact: true })).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Back to projects", exact: true })).toHaveCount(
      0,
    );
    await expectPencilTouchTarget(
      page.getByRole("button", { name: "Edit project", exact: true }),
      page.getByRole("main").getByText(editableProject.name, { exact: true }),
    );

    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page).toHaveURL(buildProjectsSettingsRoute(getServerId()));

    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expectCompactHostPages(page, getServerId());

    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page).toHaveURL(buildSettingsRoute());
    await expect(page.getByTestId("settings-sidebar")).toBeVisible();
  });

  test("remove project deletes the project from Paseo and returns to Projects", async ({
    page,
    editableProject,
  }) => {
    await gotoAppShell(page);
    await openCompactSettings(page, buildNewWorkspaceRoute({ serverId: getServerId() }));
    await openCompactSettingsHost(page, getServerId());
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await expect(page).toHaveURL(buildProjectsSettingsRoute(getServerId()));

    await openProjectSettings(page, editableProject.name);
    const removeButton = page.getByTestId("project-settings-remove-button");
    await removeButton.scrollIntoViewIfNeeded();
    await expect(removeButton).toBeVisible();

    page.once("dialog", (dialog) => dialog.accept());
    await removeButton.click();

    await expect(page).toHaveURL(buildProjectsSettingsRoute(getServerId()));
    await expect(
      page.getByRole("button", { name: `Edit ${editableProject.name}`, exact: true }),
    ).toHaveCount(0);
  });
});

test.describe("Projects settings — error UX", () => {
  test("stale-write callout appears on save, disables save, and reload clears it", async ({
    page,
    editableProject,
  }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);

    // Bump the file on disk so the daemon detects a revision mismatch on save.
    await bumpPaseoConfigOnDisk(editableProject.path);

    await clickSaveProjectSettings(page);

    await expectProjectSettingsError(page, "stale");
    await expectSaveButtonDisabled(page);

    await clickReloadProjectSettings(page);

    await expectNoProjectSettingsError(page, "stale");
    await expectProjectSettingsFormVisible(page);
  });

  test("invalid paseo.json shows read-error callout, reload after fix shows form", async ({
    page,
    editableProject,
  }) => {
    await corruptPaseoConfig(editableProject.path);

    await openProjects(page);
    await navigateToProjectSettings(page, editableProject.name);

    await expectProjectSettingsError(page, "invalid");
    await expectProjectSettingsFormHidden(page);

    // Restore a valid config so the reload succeeds.
    await restorePaseoConfig(editableProject.path, initialPaseoConfig);

    await clickReloadProjectSettings(page);

    await expectNoProjectSettingsError(page, "invalid");
    await expectProjectSettingsFormVisible(page);
  });

  test("write_failed callout appears on save with blocked directory, retry re-attempts, reload clears it", async ({
    page,
    editableProject,
  }) => {
    await openProjects(page);
    await openProjectSettings(page, editableProject.name);

    await blockPaseoConfigWrites(editableProject.path);

    await clickSaveProjectSettings(page);

    await expectProjectSettingsError(page, "write_failed");
    await expectWriteFailedCalloutActions(page);

    await clickRetryProjectSettingsSave(page);
    await expectProjectSettingsError(page, "write_failed");

    await unblockPaseoConfigWrites(editableProject.path);
    await clickReloadProjectSettings(page);
    await expectNoProjectSettingsError(page, "write_failed");
    await expectProjectSettingsFormVisible(page);
  });

  test("read-transport failure shows callout, reload recovers", async ({
    page,
    editableProject,
  }) => {
    // Reject read_project_config_request calls until the user clicks Reload.
    // This keeps automatic reconnect refetches from racing past the callout.
    const transportFailure = await installReadTransportFailure(page);

    await openProjects(page);
    await navigateToProjectSettings(page, editableProject.name);

    await expectProjectSettingsError(page, "transport");
    await expectProjectSettingsFormHidden(page);

    // Retry Reload until the refetch wins any in-flight error-state rendering.
    transportFailure.allowRecovery();
    await expect(async () => {
      await clickReloadProjectSettings(page);
      await expectNoProjectSettingsError(page, "transport", 3_000);
    }).toPass({ timeout: 15_000 });
    await expectProjectSettingsFormVisible(page);
  });

  test("project settings keeps loaded config visible with offline alert when daemon connection drops", async ({
    page,
    editableProject,
  }) => {
    const gate = await installDaemonConnectionGate(page);

    await openProjects(page);
    await openProjectSettings(page, editableProject.name);
    await expectProjectSettingsFormVisible(page);

    // Closing with code 1001 (Going Away) transitions DaemonClient to "error" state.
    // Cached project settings stay visible with an offline alert and disabled host actions.
    await gate.drop();

    await expectProjectSettingsOffline(page);
  });
});
