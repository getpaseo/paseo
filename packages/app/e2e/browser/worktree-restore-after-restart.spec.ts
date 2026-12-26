import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  openArchivedWorkspaceFromSidebar,
  unarchiveFromArchivedScreen,
  expectCommittedFileAfterReload,
} from "../support/helpers/workspace-recovery";
import { expect, type Page } from "@playwright/test";
import { metroTest as test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import { buildCreateAgentPreferences, buildSeededHost } from "../support/helpers/daemon-registry";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import {
  archiveWorkspaceFromDaemon,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo } from "../support/helpers/workspace";
import { expectDirectoryPresence } from "../support/helpers/workspace-archive-undo";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import { cleanupWorktreeTestResources } from "../support/helpers/worktree-cleanup";

test.describe("Worktree restore after daemon restart", () => {
  const serverId = `srv_worktree_restart_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let daemon: IsolatedHostDaemon;
  let client: Awaited<ReturnType<typeof connectSeedClient>>;
  let worktreeClient: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const createdWorktreeDirectories = new Set<string>();
  const createdProjectIds = new Set<string>();

  test.describe.configure({ retries: 0, timeout: 180_000 });

  test.beforeEach(async () => {
    daemon = await startIsolatedHostDaemon(serverId);
    client = await connectSeedClient({ port: daemon.port });
    worktreeClient = await connectNewWorkspaceDaemonClient({
      port: daemon.port,
      ownProjects: false,
    });
    tempRepo = await createTempGitRepo("wt-restart-");
  });

  test.afterEach(async () => {
    await cleanupWorktreeTestResources({
      worktreeClient,
      client,
      createdWorktreeDirectories,
      createdProjectIds,
      tempRepo,
      daemon,
    });
  });

  async function seedBrowser(page: Page) {
    const nowIso = new Date().toISOString();
    await page.addInitScript(
      ({ host, preferences }) => {
        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
        localStorage.removeItem("@paseo:settings");
        localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
      },
      {
        host: buildSeededHost({
          serverId,
          endpoint: `127.0.0.1:${daemon.port}`,
          label: "restart daemon",
          nowIso,
        }),
        preferences: buildCreateAgentPreferences(),
      },
    );
  }

  test("after archiving a worktree and restarting the daemon, the archived workspace keeps the worktree branch (not main) and restores its committed changes", async ({
    page,
  }) => {
    // A paseo worktree is cut on its own branch named after the slug, and the
    // worktree workspace is displayed under the same name. These are the values
    // the archived entry and recovery view must show after restore — never "main".
    const worktreeSlug = `restart-restore-${randomUUID().slice(0, 8)}`;

    const project = await openProjectViaDaemon(worktreeClient, tempRepo.path);
    createdProjectIds.add(project.projectId);
    const worktree = await createWorktreeViaDaemon(worktreeClient, {
      cwd: tempRepo.path,
      slug: worktreeSlug,
    });
    createdProjectIds.add(worktree.projectId);
    createdWorktreeDirectories.add(worktree.workspaceDirectory);

    writeFileSync(join(worktree.workspaceDirectory, "restart-change.txt"), "persisted base\n");
    execFileSync("git", ["add", "restart-change.txt"], { cwd: worktree.workspaceDirectory });
    execFileSync("git", ["commit", "-m", "Survive restart"], { cwd: worktree.workspaceDirectory });

    await createMockIdleAgent(client, {
      cwd: worktree.workspaceDirectory,
      workspaceId: worktree.workspaceId,
      title: `restart-restore-${randomUUID().slice(0, 8)}`,
    });
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);

    // Archive through the default production path (no scope): the worktree dir is deleted.
    await archiveWorkspaceFromDaemon(worktreeClient, worktree.workspaceDirectory);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);

    // Restart this spec's daemon on the same home and port so it rebuilds all
    // workspace/agent links from persisted state without replacing the shared
    // Playwright daemon owned by global setup.
    await client.close().catch(() => undefined);
    await worktreeClient.close().catch(() => undefined);
    await daemon.restart();
    client = await connectSeedClient({ port: daemon.port });
    worktreeClient = await connectNewWorkspaceDaemonClient({
      port: daemon.port,
      ownProjects: false,
    });

    await seedBrowser(page);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openArchivedWorkspaceFromSidebar(page, worktree.workspaceId, serverId);

    await expect(page.getByTestId("workspace-archived-name")).toHaveText(worktree.workspaceName, {
      timeout: 30_000,
    });
    await expect(page.getByTestId("workspace-archived-branch")).toContainText(worktreeSlug, {
      timeout: 30_000,
    });
    await unarchiveFromArchivedScreen(page);
    await expectCommittedFileAfterReload(page, "restart-change.txt");
    await expectCommitDiff(page, "Survive restart", "restart-change.txt, +1, -0");
  });
});

async function expectCommitDiff(page: Page, subject: string, fileSummary: string): Promise<void> {
  await page.getByRole("button", { name: /Commits/i }).click();
  await page.getByText(subject, { exact: true }).click();
  // Diff file headers have no semantic role; their accessible names identify the file and counts.
  await expect(
    page.getByTestId("commit-diff-panel").filter({ visible: true }).getByTestId("diff-file-0"),
  ).toHaveAccessibleName(fileSummary);
}
