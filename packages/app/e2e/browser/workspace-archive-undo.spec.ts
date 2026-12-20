import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { decodeWsTextFrame } from "../support/helpers/ws-frames";
import {
  archiveLocalWorkspaceFromDaemon,
  archiveWorkspaceFromDaemon,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { getServerId } from "../support/helpers/server-id";
import { expectWorkspaceAbsentFromSidebar } from "../support/helpers/sidebar";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { openArchivedWorkspaceFromSidebar } from "../support/helpers/workspace-recovery";
import {
  createMockIdleAgent,
  fetchAgentArchivedAt,
  openArchivedAgent,
  openWorkspaceWithAgents,
} from "../support/helpers/archive-tab";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo } from "../support/helpers/workspace";
import { getWorkspaceTabTestIds } from "../support/helpers/workspace-tabs";
import {
  archiveFromRowButton,
  createGatedTeardown,
  expectDirectoryPresence,
  expectHostWorkspaceSettledActive,
  holdNextArchiveRequest,
  outlastUndoWindow,
  pressArchiveShortcut,
  pressUndoShortcut,
  rowArchiveButton,
  undoButton,
  workspaceRow,
} from "../support/helpers/workspace-archive-undo";
import {
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

async function clearIndexedDbDatabases(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const dbs = (await indexedDB.databases?.()) ?? [];
    for (const db of dbs) {
      if (!db.name) continue;
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(db.name!);
        const done = () => resolve();
        req.addEventListener("success", done, { once: true });
        req.addEventListener("error", done, { once: true });
        req.addEventListener("blocked", done, { once: true });
      });
    }
  });
}

async function holdNextUnarchiveAgentRequest(page: Page): Promise<{
  waitForHeld(): Promise<void>;
  release(): void;
}> {
  let releaseHeld: (() => void) | null = null;
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const text = decodeWsTextFrame(message);
      if (text !== null && isUnarchiveAgentRequestMessage(text) && releaseHeld === null) {
        releaseHeld = () => {
          server.send(message);
        };
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => {
      ws.send(message);
    });
  });
  return {
    waitForHeld: () => expect.poll(() => releaseHeld !== null).toBe(true),
    release: () => {
      const release = releaseHeld;
      releaseHeld = null;
      release?.();
    },
  };
}

function isUnarchiveAgentRequestMessage(message: string): boolean {
  try {
    const parsed = JSON.parse(message) as { type?: string; message?: { type?: string } };
    const type = parsed.message?.type ?? parsed.type;
    return type === "agent.unarchive.request" || type === "refresh_agent_request";
  } catch {
    return false;
  }
}

test.describe("Workspace archive undo", () => {
  let client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const worktreeDirectories = new Set<string>();

  test.describe.configure({ timeout: 120_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
    tempRepo = await createTempGitRepo("archive-undo-");
  });

  test.afterEach(async () => {
    for (const directory of worktreeDirectories) {
      await archiveWorkspaceFromDaemon(client, directory).catch(() => undefined);
    }
    worktreeDirectories.clear();
    await client?.close().catch(() => undefined);
    await tempRepo?.cleanup().catch(() => undefined);
  });

  async function seedWorktree(page: Page, slug: string) {
    await openProjectViaDaemon(client, tempRepo.path);
    const worktree = await createWorktreeViaDaemon(client, {
      cwd: tempRepo.path,
      slug: `${slug}-${Date.now()}`,
    });
    worktreeDirectories.add(worktree.workspaceDirectory);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await waitForWorkspaceInSidebar(page, {
      serverId: getServerId(),
      workspaceId: worktree.workspaceId,
    });
    return worktree;
  }

  test("hovering a workspace row reveals its archive button", async ({ page }) => {
    const worktree = await seedWorktree(page, "archive-button-overlay");

    await page.mouse.move(0, 0);
    await expect(rowArchiveButton(page, worktree.workspaceId)).toHaveCount(0);

    await workspaceRow(page, worktree.workspaceId).hover();
    await expect(rowArchiveButton(page, worktree.workspaceId)).toBeVisible();
  });

  test("an archive that fails after the sidebar was replaced still shows its error", async ({
    page,
  }) => {
    const archive = await holdNextArchiveRequest(page);
    const worktree = await seedWorktree(page, "archive-late-failure");

    await archiveFromRowButton(page, worktree.workspaceId);
    await archive.waitForHeld();
    // Crossing the compact breakpoint swaps the sidebar, unmounting the toast's host.
    await page.setViewportSize({ width: 400, height: 720 });
    await expect(undoButton(page)).toHaveCount(0);

    archive.releaseForUnknownWorkspace("workspace-the-daemon-never-had");

    await expect(page.getByTestId("app-toast-message")).toHaveText(
      "Workspace not found: workspace-the-daemon-never-had",
    );
  });

  test("archiving by shortcut with the sidebar collapsed shows the toast over the app", async ({
    page,
  }) => {
    const worktree = await seedWorktree(page, "archive-toast-collapsed");
    await workspaceRow(page, worktree.workspaceId).click();
    await page.keyboard.press("ControlOrMeta+b");
    await expect(workspaceRow(page, worktree.workspaceId)).not.toBeInViewport();

    page.once("dialog", (dialog) => void dialog.accept());
    await pressArchiveShortcut(page);

    const toast = page.getByTestId("workspace-archived-toast");
    await expect(toast).toBeInViewport();
    await expect(undoButton(page)).toBeVisible();
  });

  test("Cmd/Ctrl+Z right after archiving keeps the worktree", async ({ page }) => {
    const worktree = await seedWorktree(page, "archive-undo-shortcut");

    await archiveFromRowButton(page, worktree.workspaceId);
    await pressUndoShortcut(page);

    await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
    await expect(undoButton(page)).toHaveCount(0);
    await expectHostWorkspaceSettledActive(client, worktree.workspaceId);
    // Once the host settled, any remove the canceled archive sent has already arrived.
    await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
    await expectDirectoryPresence(worktree.workspaceDirectory, true);
  });

  test("Undo after the worktree was removed recreates it", async ({ page }) => {
    const worktree = await seedWorktree(page, "archive-undo-recreate");

    await archiveFromRowButton(page, worktree.workspaceId);
    // Hovering the toast holds it, and with it the undo, open while the archive finishes.
    await undoButton(page).hover();
    await expectDirectoryPresence(worktree.workspaceDirectory, false);
    await undoButton(page).click();

    await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible({ timeout: 30_000 });
    await expectDirectoryPresence(worktree.workspaceDirectory, true);
    await expectHostWorkspaceSettledActive(client, worktree.workspaceId);
  });

  test("hovering Undo keeps the toast open past its deadline, and its close ends the undo", async ({
    page,
  }) => {
    await page.clock.install({ time: Date.now() });
    const worktree = await seedWorktree(page, "archive-undo-hold");

    await archiveFromRowButton(page, worktree.workspaceId);
    await page.getByTestId("workspace-archived-toast").hover({ position: { x: 8, y: 8 } });
    await undoButton(page).hover();
    await outlastUndoWindow(page);
    await expect(undoButton(page)).toBeVisible();

    await page.mouse.move(0, 0);
    await outlastUndoWindow(page);
    await expect(undoButton(page)).toHaveCount(0);

    // The toast took the undo with it.
    await pressUndoShortcut(page);
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  });

  test("opening the workspace while its undo is still running keeps its tabs", async ({ page }) => {
    const teardown = createGatedTeardown();
    const repo = await createTempGitRepo("archive-undo-tabs-", {
      paseoConfig: teardown.paseoConfig,
    });
    const seedClient = await connectSeedClient();
    try {
      await openProjectViaDaemon(client, repo.path);
      const worktree = await createWorktreeViaDaemon(client, {
        cwd: repo.path,
        slug: `archive-undo-tabs-${Date.now()}`,
      });
      worktreeDirectories.add(worktree.workspaceDirectory);
      const target = { cwd: worktree.workspaceDirectory, workspaceId: worktree.workspaceId };
      const agents = [
        await createMockIdleAgent(seedClient, { ...target, title: "first" }),
        await createMockIdleAgent(seedClient, { ...target, title: "second" }),
      ] as const;
      const preArchivedAgent = await createMockIdleAgent(seedClient, {
        ...target,
        title: "pre-archived",
      });
      await seedClient.archiveAgent(preArchivedAgent.id);
      await expect.poll(() => fetchAgentArchivedAt(seedClient, preArchivedAgent.id)).not.toBeNull();
      await openWorkspaceWithAgents(page, [agents[0], agents[1]]);
      const tabsBefore = await getWorkspaceTabTestIds(page);

      await archiveFromRowButton(page, worktree.workspaceId);
      // The archive has taken its agents down and now parks in teardown.
      await teardown.expectStarted();
      await undoButton(page).click();
      await workspaceRow(page, worktree.workspaceId).click();

      for (const agent of agents) {
        await expect(page.getByTestId(`workspace-tab-agent_${agent.id}`).first()).toBeVisible();
      }
      await expect(
        page.getByTestId("agent-unarchiving-callout").filter({ visible: true }),
      ).toHaveCount(1);
      await expect(page.getByRole("button", { name: "Unarchive", exact: true })).toHaveCount(0);

      // Opening an agent that was already archived before the workspace archive still shows
      // the manual Unarchive callout rather than claiming it is unarchiving with the workspace.
      await openArchivedAgent(page, { agentId: preArchivedAgent.id, inApp: true });
      await expect(page.getByTestId("agent-archived-callout")).toBeVisible();
      await expect(page.getByRole("button", { name: "Unarchive", exact: true })).toBeVisible();
      await expect(
        page.getByTestId("agent-unarchiving-callout").filter({ visible: true }),
      ).toHaveCount(0);

      await page.getByTestId(`workspace-tab-agent_${agents[0].id}`).first().click();
      await expect(
        page.getByTestId("agent-unarchiving-callout").filter({ visible: true }),
      ).toHaveCount(1);

      teardown.release();
      await expectHostWorkspaceSettledActive(client, worktree.workspaceId);
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
        timeout: 30_000,
      });
      await expect(page.getByTestId("agent-loading").filter({ visible: true })).toHaveCount(0);
      await expect
        .poll(() => getWorkspaceTabTestIds(page))
        .toEqual([...tabsBefore, `workspace-tab-agent_${preArchivedAgent.id}`]);
    } finally {
      teardown.release();
      await seedClient.close().catch(() => undefined);
      await repo.cleanup().catch(() => undefined);
    }
  });

  test("archives a restored workspace while its undo is queued", async ({ page }) => {
    const teardown = createGatedTeardown();
    const repo = await createTempGitRepo("archive-undo-archive-", {
      paseoConfig: teardown.paseoConfig,
    });

    try {
      await openProjectViaDaemon(client, repo.path);
      const worktree = await createWorktreeViaDaemon(client, {
        cwd: repo.path,
        slug: "archive-undo-archive",
      });
      worktreeDirectories.add(worktree.workspaceDirectory);
      await gotoAppShell(page);
      await archiveFromRowButton(page, worktree.workspaceId);
      await teardown.expectStarted();

      await undoButton(page).click();
      await workspaceRow(page, worktree.workspaceId).click();
      await expect(page).toHaveURL(new RegExp(`/workspace/${worktree.workspaceId}$`));

      await pressArchiveShortcut(page);
      await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
      teardown.release();
      await expectDirectoryPresence(worktree.workspaceDirectory, false);
    } finally {
      teardown.release();
      await repo.cleanup();
    }
  });

  test("Cmd/Ctrl+Z without an archive to undo leaves the sidebar alone", async ({ page }) => {
    const worktree = await seedWorktree(page, "archive-undo-none");

    await pressUndoShortcut(page);

    await expect(undoButton(page)).toHaveCount(0);
    await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
  });

  test("unarchiving a workspace with archived agents restores all agents and timeline history", async ({
    page,
  }) => {
    const seedClient = await connectSeedClient();
    const project = await openProjectViaDaemon(client, tempRepo.path);
    try {
      const agent1 = await createMockIdleAgent(seedClient, {
        cwd: project.workspaceDirectory,
        workspaceId: project.workspaceId,
        title: "Atomic restore agent 1",
      });
      const agent2 = await createMockIdleAgent(seedClient, {
        cwd: project.workspaceDirectory,
        workspaceId: project.workspaceId,
        title: "Atomic restore agent 2",
      });
      // Seed 25 turns so the archived conversation spans multiple timeline pages (hasOlder=true).
      for (let i = 0; i < 25; i += 1) {
        await seedClient.sendAgentMessage(
          agent1.id,
          `atomic-restore-turn-${i}: emit 1 coalesced agent stream updates`,
        );
        await seedClient.waitForFinish(agent1.id, 15_000);
      }

      await archiveLocalWorkspaceFromDaemon(client, project.workspaceId);
      await expect.poll(() => fetchAgentArchivedAt(seedClient, agent1.id)).not.toBeNull();
      await expect.poll(() => fetchAgentArchivedAt(seedClient, agent2.id)).not.toBeNull();

      await gotoAppShell(page);
      // Clear persisted replica IndexedDB so this tests a true cold restore.
      await clearIndexedDbDatabases(page);
      await page.reload();
      await waitForSidebarHydration(page);
      await openArchivedWorkspaceFromSidebar(page, project.workspaceId);
      await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchive", {
        timeout: 30_000,
      });

      // Verify the compact left sidebar opens above the recovery gate and receives clicks.
      const desktopViewport = page.viewportSize() ?? { width: 1280, height: 720 };
      await page.setViewportSize({ width: 390, height: 720 });
      await page.getByRole("button", { name: "Open menu", exact: true }).first().click();
      const sidebarMore = page.locator('[data-testid="sidebar-more"]:visible');
      await expect(sidebarMore).toBeVisible();
      await sidebarMore.click({ trial: true });
      await page.setViewportSize(desktopViewport);
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible();

      await page.getByTestId("workspace-recovery-action").click();
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
        timeout: 30_000,
      });
      await expect(
        page.getByText("atomic-restore-turn-24", { exact: false }).first(),
      ).toBeVisible();
      await expect(page.locator('[data-testid^="workspace-tab-"]:visible')).toHaveCount(2);
      await expect(
        page.getByTestId("agent-archived-callout").filter({ visible: true }),
      ).toHaveCount(0);
      await expect(page.getByTestId("agent-loading").filter({ visible: true })).toHaveCount(0);
      await expect(page.getByTestId("agent-initial-fill").filter({ visible: true })).toHaveCount(0);
    } finally {
      await client.removeProject(project.projectKey).catch(() => undefined);
      await seedClient.close().catch(() => undefined);
    }
  });

  test("unarchiving a single archived agent shows the unarchiving state and restores the composer", async ({
    page,
  }) => {
    const seedClient = await connectSeedClient();
    const project = await openProjectViaDaemon(client, tempRepo.path);
    try {
      const agent1 = await createMockIdleAgent(seedClient, {
        cwd: project.workspaceDirectory,
        workspaceId: project.workspaceId,
        title: "Single unarchive agent",
      });
      await createMockIdleAgent(seedClient, {
        cwd: project.workspaceDirectory,
        workspaceId: project.workspaceId,
        title: "Sibling active agent",
      });
      for (let i = 0; i < 6; i += 1) {
        await seedClient.sendAgentMessage(
          agent1.id,
          `single-unarchive-turn-${i}: emit 1 coalesced agent stream updates`,
        );
        await seedClient.waitForFinish(agent1.id, 15_000);
      }
      await seedClient.archiveAgent(agent1.id);
      await expect.poll(() => fetchAgentArchivedAt(seedClient, agent1.id)).not.toBeNull();

      // Hold `agent.unarchive.request` until the unarchiving callout is observed, then release it.
      const unarchiveGate = await holdNextUnarchiveAgentRequest(page);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await page.goto(buildHostAgentDetailRoute(getServerId(), agent1.id));
      const unarchiveBtn = page.getByRole("button", { name: "Unarchive", exact: true });
      await expect(unarchiveBtn).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByText("single-unarchive-turn-5", { exact: false }).first(),
      ).toBeVisible();

      await unarchiveBtn.click();
      await unarchiveGate.waitForHeld();
      await expect(
        page.getByTestId("agent-unarchiving-callout").filter({ visible: true }),
      ).toBeVisible();
      unarchiveGate.release();
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
        timeout: 30_000,
      });
      await expect(
        page.getByText("single-unarchive-turn-5", { exact: false }).first(),
      ).toBeVisible();
      await expect(page.getByTestId("agent-loading").filter({ visible: true })).toHaveCount(0);
    } finally {
      await client.removeProject(project.projectKey).catch(() => undefined);
      await seedClient.close().catch(() => undefined);
    }
  });
});
