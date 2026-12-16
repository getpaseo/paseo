import { readdirSync } from "node:fs";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { expectWorkspaceBranch, openChangesPanel } from "../support/helpers/branch-switcher";
import {
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import { createTerminalFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import {
  connectNoProjectHost,
  expectCommandCenterRowWithoutProject,
  expectInNoProjectGroup,
  expectNoProjectGroupExpanded,
  noProjectGroup,
  sidebarRow,
  toggleNoProjectGroup,
  type NoProjectHost,
  type NoProjectWorkspace,
} from "../support/helpers/no-project";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  clearSidebarLabelFilter,
  copyBranchNameFromSidebar,
  filterSidebarByLabel,
  pinWorkspaceFromSidebar,
  expectWorkspaceAbsentFromSidebar,
} from "../support/helpers/sidebar";
import {
  archivedResult,
  openArchivedTabFromSidebarFooter,
} from "../support/helpers/sidebar-archived";
import { unarchiveFromArchivedScreen } from "../support/helpers/workspace-recovery";
import { openChangesTreePanel, openFilesPanel } from "../support/helpers/workspace-tabs";
import {
  expectDirectoryPresence,
  pressArchiveShortcut,
  pressArchiveShortcutAnswering,
  recordDialogs,
  undoButton,
} from "../support/helpers/workspace-archive-undo";

async function openFromSidebar(page: Page, workspace: NoProjectWorkspace): Promise<void> {
  await sidebarRow(page, workspace).click();
  await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
    workspace.title,
    { timeout: 30_000 },
  );
}

// Workspaces created here stay on the daemon as archived, so this spec gets a daemon of its own
// and other specs never see a No project group they did not seed.
test.use({ e2eDaemonEnvironment: { PASEO_E2E_SUITE: "sidebar-no-project" } });

test.describe("Workspaces with no project", () => {
  let host: NoProjectHost;
  let project: SeededWorkspace | null = null;

  test.beforeEach(async () => {
    host = await connectNoProjectHost();
  });

  test.afterEach(async () => {
    await project?.cleanup();
    project = null;
    await host.close();
  });

  test("are found, opened, pinned, archived and restored from the sidebar", async ({ page }) => {
    const notes = await host.createWorkspace("Scratch notes");
    const spike = await host.createWorkspace("Parser spike");
    const agent = await host.startIdleAgent(notes, "Notes agent");

    await test.step("With no project at all, the sidebar lists them under No project", async () => {
      await gotoAppShell(page);
      await expectInNoProjectGroup(page, notes);
      await expectInNoProjectGroup(page, spike);
      await expect(page.getByTestId("sidebar-project-empty-state")).toHaveCount(0);
      await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
    });

    await test.step("A label filter that leaves only a pinned workspace keeps the Display menu", async () => {
      await host.addLabel(spike, "Later");
      await pinWorkspaceFromSidebar(page, spike.workspaceId);
      await filterSidebarByLabel(page, "Later");
      await expect(sidebarRow(page.getByTestId("sidebar-pinned-section"), spike)).toBeVisible();
      await expect(sidebarRow(page, notes)).toHaveCount(0);
      await expect(noProjectGroup(page)).toHaveCount(0);
      await expect(page.getByTestId("sidebar-workspaces-section-header")).toBeVisible();
      await expect(page.getByTestId("sidebar-project-empty-state")).toBeVisible();

      await clearSidebarLabelFilter(page);
      await expectInNoProjectGroup(page, notes);
      await pinWorkspaceFromSidebar(page, spike.workspaceId);
      await expectInNoProjectGroup(page, spike);
    });

    const neighbour =
      await test.step("A project added later sits below the No project group", async () => {
        const seeded = await seedWorkspace({
          repoPrefix: "no-project-neighbour-",
          title: "Neighbour",
        });
        project = seeded;
        const projectRow = page.locator('[data-testid^="sidebar-project-row-"]');
        await expect(projectRow).toHaveCount(1, { timeout: 30_000 });
        await expect(projectRow).toContainText(seeded.projectDisplayName);
        await expect(noProjectGroup(page)).not.toContainText(seeded.projectDisplayName);
        return seeded;
      });

    await test.step("Opening one resumes its agent, files and a terminal, with no project in the header", async () => {
      await sidebarRow(page, notes).click();
      await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
        notes.title,
        { timeout: 30_000 },
      );
      await expect(
        page.getByTestId("workspace-header-subtitle").filter({ visible: true }),
      ).toHaveCount(0);
      await expect(page.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible({
        timeout: 30_000,
      });
      const panel = await openCommandCenter(page);
      await createTerminalFromCommandCenter(page, panel);
    });

    await test.step("After git init, the open workspace shows its branch and files without a reload", async () => {
      await openChangesTreePanel(page);
      await expect(page.getByText("Not a git repository").filter({ visible: true })).toBeVisible({
        timeout: 30_000,
      });
      host.initGitRepository(notes);
      await openChangesPanel(page);
      await expectWorkspaceBranch(page, "main");
      await openFilesPanel(page);
      await expect(
        page.getByText("notes.md", { exact: true }).filter({ visible: true }),
      ).toBeVisible({ timeout: 30_000 });
      await copyBranchNameFromSidebar(page, notes.workspaceId, "main");
    });

    await test.step("The group folds to the open workspace and stays folded after reload", async () => {
      await toggleNoProjectGroup(page, false);
      await expect(sidebarRow(page, spike)).toHaveCount(0);
      await expect(sidebarRow(noProjectGroup(page), notes)).toBeVisible();

      await page.reload();
      await expectNoProjectGroupExpanded(page, false);
      await expect(sidebarRow(noProjectGroup(page), notes)).toBeVisible({ timeout: 30_000 });
      await expect(sidebarRow(page, spike)).toHaveCount(0);

      await toggleNoProjectGroup(page, true);
      await expectInNoProjectGroup(page, spike);
    });

    await test.step("Pinning moves a workspace to Pinned and unpinning brings it back", async () => {
      const pinned = page.getByTestId("sidebar-pinned-section");
      await pinWorkspaceFromSidebar(page, spike.workspaceId);
      await expect(sidebarRow(pinned, spike)).toBeVisible({ timeout: 30_000 });
      await expect(sidebarRow(noProjectGroup(page), spike)).toHaveCount(0);

      await pinWorkspaceFromSidebar(page, spike.workspaceId);
      await expectInNoProjectGroup(page, spike);
      await expect(pinned).toHaveCount(0);
    });

    await test.step("An empty workspace archives without asking, and Undo recreates its folder", async () => {
      const scratch = await host.createWorkspace("Empty scratch");
      await expectInNoProjectGroup(page, scratch);
      const dialogs = recordDialogs(page);
      await openFromSidebar(page, scratch);
      await pressArchiveShortcut(page);
      await expectWorkspaceAbsentFromSidebar(page, scratch.workspaceId);
      await expectDirectoryPresence(scratch.directory, false);
      expect(dialogs).toEqual([]);

      await undoButton(page).click();
      await expect(undoButton(page)).toHaveCount(0);
      await expectInNoProjectGroup(page, scratch);
      await expectDirectoryPresence(scratch.directory, true);
      expect(readdirSync(scratch.directory)).toEqual([]);
      page.removeAllListeners("dialog");
    });

    await test.step("A workspace with files asks first: Cancel keeps them, Archive deletes the folder, Undo brings back an empty one", async () => {
      await openFromSidebar(page, notes);
      const cancelled = await pressArchiveShortcutAnswering(page, "dismiss");
      expect(cancelled.message()).toContain(`Archive "${notes.title}"?`);
      expect(cancelled.message()).toContain("2 items in the folder will be permanently deleted");
      await expectInNoProjectGroup(page, notes);
      expect(readdirSync(notes.directory).sort()).toEqual([".git", "notes.md"]);

      await pressArchiveShortcutAnswering(page, "accept");
      await expectWorkspaceAbsentFromSidebar(page, notes.workspaceId);
      await expectDirectoryPresence(notes.directory, false);

      await undoButton(page).click();
      await expectInNoProjectGroup(page, notes);
      await expectDirectoryPresence(notes.directory, true);
      expect(readdirSync(notes.directory)).toEqual([]);
    });

    await test.step("An archived workspace shows in Archived without a project and restores with its folder", async () => {
      await openFromSidebar(page, notes);
      await pressArchiveShortcut(page);
      await expectWorkspaceAbsentFromSidebar(page, notes.workspaceId);
      await expectDirectoryPresence(notes.directory, false);

      await openArchivedTabFromSidebarFooter(page);
      const row = archivedResult(page, notes.workspaceId);
      await expectCommandCenterRowWithoutProject(row);
      await row.click();
      await unarchiveFromArchivedScreen(page);
      await expectInNoProjectGroup(page, notes);
      await expectDirectoryPresence(notes.directory, true);
    });

    await test.step("Command Center search finds it and opens it", async () => {
      await sidebarRow(page, spike).click();
      await openCommandCenterWithShortcut(page);
      const panel = page.getByTestId("command-center-panel");
      await panel.getByTestId("command-center-input").fill(notes.title);
      const row = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${notes.workspaceId}`,
      );
      await expectCommandCenterRowWithoutProject(row);
      await expect(row).not.toContainText(neighbour.projectDisplayName);
      await row.click();
      await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
        notes.title,
        { timeout: 30_000 },
      );
    });
  });
});
