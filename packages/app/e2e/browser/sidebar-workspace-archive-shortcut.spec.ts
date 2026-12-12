import { existsSync } from "node:fs";
import { test, expect, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { leaveSettings, openSidebarNavSettings } from "../support/helpers/sidebar-nav-settings";
import { getServerId } from "../support/helpers/server-id";
import { expectWorkspaceHeader } from "../support/helpers/workspace-ui";
import {
  createGatedTeardown,
  pressArchiveShortcut,
  workspaceRow,
} from "../support/helpers/workspace-archive-undo";

// The archive shortcut used to be registered by the sidebar row itself, so it did nothing whenever
// the row was unmounted. It now lives in a single always-mounted handler keyed on the active route
// selection, like the pin shortcut, so it works under any folded header.
// Returns the workspace route, so the test can assert archiving redirected off it.
async function openWorkspace(page: Page, workspaceId: string): Promise<string> {
  const row = workspaceRow(page, workspaceId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
  await expect(page).toHaveURL((url) => url.pathname.endsWith(`/workspace/${workspaceId}`), {
    timeout: 30_000,
  });
  return page.url();
}

async function collapseProjectSection(page: Page, project: SeededWorkspace): Promise<void> {
  const header = page
    .locator('[data-testid^="sidebar-project-row-"]')
    .filter({ hasText: project.projectDisplayName });
  await expect(header).toHaveCount(1, { timeout: 30_000 });

  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });
  // The open workspace's row stays under the folded header; nothing else does.
  await expect(workspaceRow(page, project.workspaceId)).toHaveCount(1);
}

async function collapseStatusGroupContaining(page: Page, workspaceId: string): Promise<void> {
  const rows = page
    .locator('[data-testid^="sidebar-status-group-rows-"]')
    .filter({ has: workspaceRow(page, workspaceId) });
  await expect(rows).toHaveCount(1, { timeout: 30_000 });

  const rowsTestId = await rows.getAttribute("data-testid");
  const bucket = rowsTestId?.replace("sidebar-status-group-rows-", "");
  expect(bucket).toBeTruthy();

  const header = page.getByTestId(`sidebar-status-group-${bucket}`);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });
  await expect(workspaceRow(page, workspaceId)).toHaveCount(1);
}

async function expectArchived(page: Page, workspace: SeededWorkspace, workspaceUrl: string) {
  await expect(page).not.toHaveURL(workspaceUrl);
  await expect
    .poll(async () => {
      const { entries } = await workspace.client.fetchWorkspaces();
      return entries.some((entry) => entry.id === workspace.workspaceId);
    })
    .toBe(false);
}

test.describe("Archive workspace shortcut", () => {
  test("opens the workspace above after opting in through Sidebar settings", async ({ page }) => {
    const project = await seedWorkspace({ repoPrefix: "archive-neighbor-", title: "Planning" });
    try {
      const ids = [project.workspaceId];
      for (const title of ["Implementation", "Review"]) {
        const { workspace, error } = await project.client.createWorkspace({
          source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
          title,
        });
        if (!workspace) throw new Error(error ?? "Failed to seed a workspace");
        ids.push(workspace.id);
      }

      await gotoAppShell(page);
      await openWorkspace(page, project.workspaceId);
      await openSidebarNavSettings(page);
      const toggle = page.getByRole("switch", { name: "Open a nearby workspace" });
      await expect(toggle).not.toBeChecked();
      await toggle.click();
      await expect(toggle).toBeChecked();
      await leaveSettings(page);
      await page.reload();

      const prefix = `sidebar-workspace-row-${getServerId()}:`;
      const rows = page.locator(ids.map((id) => `[data-testid="${prefix}${id}"]`).join(", "));
      await expect(rows).toHaveCount(3);
      const above = (await rows.first().getAttribute("data-testid"))?.slice(prefix.length);
      const middle = (await rows.nth(1).getAttribute("data-testid"))?.slice(prefix.length);
      if (!above || !middle) throw new Error("Missing workspace rows");
      const title = await page
        .getByTestId(`sidebar-workspace-title-${getServerId()}:${above}`)
        .innerText();
      await openWorkspace(page, middle);
      await pressArchiveShortcut(page);
      await expect(page).toHaveURL((url) => url.pathname.endsWith(`/workspace/${above}`));
      await expect(workspaceRow(page, middle)).toHaveCount(0);
      await expectWorkspaceHeader(page, { title, subtitle: project.projectDisplayName });
    } finally {
      await project.cleanup();
    }
  });

  test("archives the active workspace while its row is rendered without removing its local checkout", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-shortcut-expanded-" });

    try {
      await gotoAppShell(page);
      const workspaceUrl = await openWorkspace(page, workspace.workspaceId);

      await pressArchiveShortcut(page);

      await expectArchived(page, workspace, workspaceUrl);
      await expect(page).toHaveURL((url) => url.pathname === "/new");
      expect(existsSync(workspace.repoPath)).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });

  test("archives the active workspace while its project section is collapsed", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-shortcut-collapsed-" });

    try {
      await gotoAppShell(page);
      const workspaceUrl = await openWorkspace(page, workspace.workspaceId);
      await collapseProjectSection(page, workspace);

      await pressArchiveShortcut(page);

      await expectArchived(page, workspace, workspaceUrl);
    } finally {
      await workspace.cleanup();
    }
  });

  test("archives the active workspace while its status group is collapsed", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-shortcut-status-" });

    try {
      await gotoAppShell(page);
      const workspaceUrl = await openWorkspace(page, workspace.workspaceId);
      await selectSidebarStatusGrouping(page);
      await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
        timeout: 10_000,
      });
      await collapseStatusGroupContaining(page, workspace.workspaceId);

      await pressArchiveShortcut(page);

      await expectArchived(page, workspace, workspaceUrl);
    } finally {
      await workspace.cleanup();
    }
  });

  test("archives a different workspace while the first worktree is still tearing down", async ({
    page,
  }) => {
    const teardown = createGatedTeardown();
    const project = await seedWorkspace({
      repoPrefix: "archive-shortcut-teardown-",
      repo: { paseoConfig: teardown.paseoConfig },
    });
    const next = await seedWorkspace({ repoPrefix: "archive-shortcut-next-" });

    try {
      const { workspace: worktree, error } = await project.client.createWorkspace({
        source: {
          kind: "worktree",
          cwd: project.repoPath,
          worktreeSlug: "archive-shortcut-teardown",
        },
      });
      if (!worktree) throw new Error(error ?? "Could not seed the worktree");
      await gotoAppShell(page);

      await test.step("start the first archive and wait for its teardown", async () => {
        await openWorkspace(page, worktree.id);
        await pressArchiveShortcut(page);
        await teardown.expectStarted();
      });

      await test.step("archive the second workspace before the first archive finishes", async () => {
        const workspaceUrl = await openWorkspace(page, next.workspaceId);
        await pressArchiveShortcut(page);
        await expectArchived(page, next, workspaceUrl);
      });
    } finally {
      teardown.release();
      await project.cleanup();
      await next.cleanup();
    }
  });
});
