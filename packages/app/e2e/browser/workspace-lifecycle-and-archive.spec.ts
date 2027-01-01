import { randomUUID } from "node:crypto";
import { buildHostAgentDetailRoute, buildHostWorkspaceRoute } from "@/utils/host-routes";
import { ARCHIVED_AGENTS_PREVIEW_LIMIT } from "@/archived-agents/limits";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { observeArchivedWorkspaces } from "../support/helpers/archive-head";
import {
  archiveAgentFromDaemon,
  closeActiveAgentWithShortcut,
  createMockIdleAgent,
  expectArchivedAgentFocused,
  fetchAgentArchivedAt,
  openArchivedAgent,
  openWorkspaceWithAgents,
  selectWorkspaceAgentTab,
} from "../support/helpers/archive-tab";
import {
  closeHeaderMenu,
  expandArchivedAgents,
  expectArchivedAgentsList,
  expectArchivedAgentsMenu,
  expectArchivedAgentsMenuEmpty,
  openArchivedAgentFromList,
  openArchivedAgentFromMenu,
  openArchivedAgentsFromCommandCenter,
  openArchivedAgentsMenu,
  reconnectWithFailingArchivedAgents,
  reopenArchivedAgentsMenu,
  scrollArchivedAgentsUntil,
  searchArchivedAgents,
  seedArchivedAgents,
  seedArchivedParentWithSubagents,
  showAllArchivedAgents,
} from "../support/helpers/archived-agents";
import { openCommandCenter, selectCommandCenterTab } from "../support/helpers/command-center";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectExplorerEntryVisible } from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import {
  archiveLocalWorkspaceFromDaemon,
  archiveWorkspaceFromDaemon,
  assertNewWorkspaceSidebarAndHeader,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openGlobalNewWorkspaceComposer,
  openProjectViaDaemon,
  selectNewWorkspaceProject,
  selectWorkspaceIsolation,
  submitNewWorkspaceEmpty,
} from "../support/helpers/new-workspace";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import {
  connectSeedClient,
  seedWorkspace,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  expectWorkspaceAbsentFromSidebar,
  openWorkspaceSidebarKebab,
  selectWorkspaceInSidebar,
  workspaceRowTestId,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";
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
  createAgentChatFromLauncher,
  createStandaloneTerminalFromLauncher,
  expectTerminalCwd,
  submitAgentChatAndExpectCwd,
} from "../support/helpers/workspace-lifecycle";
import { openArchivedWorkspaceFromSidebar } from "../support/helpers/workspace-recovery";
import {
  getWorkspaceTabTestIds,
  openFilesPanel,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import {
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";

function acceptNextDialogIfShown(page: Page): void {
  page.once("dialog", (dialog) => void dialog.accept());
}

async function archiveWorkspaceOutsideTheApp(workspace: SeededWorkspace): Promise<void> {
  const result = await workspace.client.archiveWorkspace(workspace.workspaceId);
  expect(result.error).toBeNull();
}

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

function fillerTitles(count: number, nonce: string): string[] {
  return Array.from({ length: count }, (_, index) => `Filler ${index} ${nonce}`);
}

async function readWorkspaceLabels(seeded: SeededWorkspace) {
  const workspaces = await seeded.client.fetchWorkspaces();
  for (const workspace of workspaces.entries) {
    if (workspace.id === seeded.workspaceId) return workspace.labels?.slice().sort();
  }
  return undefined;
}

async function installWorkspaceLabelMutationFailure(page: Page) {
  const gate = await installDaemonWebSocketGate(page);
  let failNextAssignment = false;
  let failNextUpdate = false;
  gate.routeClientRequests((request) => {
    if (failNextAssignment && request.type === "workspace.label.assignment.set.request") {
      failNextAssignment = false;
      return "refuse";
    }
    if (failNextUpdate && request.type === "workspace.label.update.request") {
      failNextUpdate = false;
      return "refuse";
    }
    return null;
  }, "Injected label mutation failure.");
  return {
    failNextAssignment() {
      failNextAssignment = true;
    },
    failNextUpdate() {
      failNextUpdate = true;
    },
  };
}

function labelRow(page: Page, name: string) {
  return page.getByTestId(`workspace-label-picker-row-${name}`);
}

async function expectAssigned(page: Page, name: string, assigned: boolean) {
  await expect(labelRow(page, name)).toHaveAttribute("aria-checked", String(assigned));
}

async function openWorkspaceLabels(page: Page, workspaceId: string) {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  await page.getByTestId(`sidebar-workspace-menu-labels-${serverId}:${workspaceId}`).click();
  await expect(page.getByTestId("workspace-label-picker-create")).toBeVisible();
}

async function createLabel(
  page: Page,
  input: { workspaceId: string; name: string; color: string },
) {
  await openWorkspaceLabels(page, input.workspaceId);
  await page.getByTestId("workspace-label-picker-create").click();
  await expect(page.getByTestId("workspace-label-picker-create-name")).toBeVisible();
  await page.getByTestId("workspace-label-picker-create-name").fill(input.name);
  await page.getByTestId(`workspace-label-swatch-${input.color}`).click();
  await expect(page.getByTestId(`workspace-label-picker-row-${input.name}`)).toBeHidden();
  await page.getByTestId("workspace-label-picker-create-submit").click();
  await expectAssigned(page, input.name, true);
  await page.keyboard.press("Escape");
}

async function fetchWorkspaceDescriptor(
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>,
  workspaceId: string,
) {
  const result = await client.fetchWorkspaces();
  return result.entries.find((entry) => entry.id === workspaceId);
}

async function archiveWorktreeQuietly(
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>,
  worktreePath: string,
): Promise<void> {
  await client.archivePaseoWorktree({ worktreePath }).catch(() => undefined);
}

async function createWorkspaceViaUi(
  page: Page,
  input: {
    project: { projectKey: string; projectDisplayName: string };
    isolation: "local" | "worktree" | null;
    previousWorkspaceId: string;
    client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  },
): Promise<{ workspaceId: string; workspaceName: string; workspaceDirectory: string }> {
  await openGlobalNewWorkspaceComposer(page);
  await selectNewWorkspaceProject(page, input.project);
  if (input.isolation !== null) {
    await selectWorkspaceIsolation(page, input.isolation);
  }
  await submitNewWorkspaceEmpty(page);

  return assertNewWorkspaceSidebarAndHeader(page, {
    serverId: getServerId(),
    client: input.client,
    previousWorkspaceId: input.previousWorkspaceId,
    projectDisplayName: input.project.projectDisplayName,
    assertSidebarRow: false,
    assertHeader: false,
  });
}

test.describe("Workspace lifecycle", () => {
  test("main checkout creates an agent chat and terminal in the project root", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(60_000);
    const workspace = await withWorkspace({ prefix: "lifecycle-main-" });
    await workspace.navigateTo();

    await test.step("submitting a draft creates an agent in the project root", async () => {
      await createAgentChatFromLauncher(page);
      await submitAgentChatAndExpectCwd(page, workspace);
    });

    await test.step("creates a terminal in the project root", async () => {
      await createStandaloneTerminalFromLauncher(page);
      await expectTerminalCwd(page, workspace.repoPath);
    });
  });

  test("worktree creates an agent chat and terminal in its directory", async ({
    page,
    withWorkspace,
  }) => {
    test.setTimeout(90_000);
    const workspace = await withWorkspace({ worktree: true, prefix: "lifecycle-wt-" });
    await workspace.navigateTo();

    await test.step("creates an agent chat", async () => {
      await createAgentChatFromLauncher(page);
    });

    await test.step("creates a terminal in the worktree", async () => {
      await createStandaloneTerminalFromLauncher(page);
      await expectTerminalCwd(page, workspace.repoPath);
    });
  });
});

test.describe("Workspace archive cache coherence", () => {
  test("an archived selected workspace cannot return from the durable cache", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-cache-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await selectWorkspaceInSidebar(page, workspace.workspaceId);
      await waitForWorkspaceInReplicaCache(page, workspace.workspaceId);

      await archiveWorkspaceOutsideTheApp(workspace);

      await expectWorkspaceAbsentFromSidebar(page, workspace.workspaceId);
      await expect(page.getByTestId("workspace-archived-name")).toBeVisible({
        timeout: 30_000,
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("a workspace archived elsewhere is listed as archived without asking the host", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "archive-head-" });
    const archive = observeArchivedWorkspaces(page);

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await archiveWorkspaceOutsideTheApp(workspace);
      await archive.expectPushed(workspace.workspaceId);

      const panel = await openCommandCenter(page);
      await selectCommandCenterTab(panel, "Archived");
      await expect(
        panel.getByTestId(`command-center-workspace-${getServerId()}:${workspace.workspaceId}`),
      ).toBeVisible();
      expect(archive.listRequests()).toBe(0);
    } finally {
      await workspace.cleanup();
    }
  });
});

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

  test("row archive button, undo shortcut, worktree recreation, and collapsed-sidebar shortcut toast", async ({
    page,
  }) => {
    const worktree = await seedWorktree(page, "archive-undo-journey");

    await test.step("hovering a workspace row reveals its archive button", async () => {
      await page.mouse.move(0, 0);
      await expect(rowArchiveButton(page, worktree.workspaceId)).toHaveCount(0);

      await workspaceRow(page, worktree.workspaceId).hover();
      await expect(rowArchiveButton(page, worktree.workspaceId)).toBeVisible();
    });

    await test.step("Cmd/Ctrl+Z without an archive to undo leaves the sidebar alone", async () => {
      await pressUndoShortcut(page);

      await expect(undoButton(page)).toHaveCount(0);
      await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
    });

    await test.step("Cmd/Ctrl+Z right after archiving keeps the worktree", async () => {
      await archiveFromRowButton(page, worktree.workspaceId);
      await pressUndoShortcut(page);

      await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
      await expect(undoButton(page)).toHaveCount(0);
      await expectHostWorkspaceSettledActive(client, worktree.workspaceId);
      await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible();
      await expectDirectoryPresence(worktree.workspaceDirectory, true);
    });

    await test.step("Undo after the worktree was removed recreates it", async () => {
      await archiveFromRowButton(page, worktree.workspaceId);
      await undoButton(page).hover();
      await expectDirectoryPresence(worktree.workspaceDirectory, false);
      await undoButton(page).click();

      await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible({ timeout: 30_000 });
      await expectDirectoryPresence(worktree.workspaceDirectory, true);
      await expectHostWorkspaceSettledActive(client, worktree.workspaceId);
    });

    await test.step("archiving by shortcut with the sidebar collapsed shows the toast over the app", async () => {
      await workspaceRow(page, worktree.workspaceId).click();
      await page.keyboard.press("ControlOrMeta+b");
      await expect(workspaceRow(page, worktree.workspaceId)).not.toBeInViewport();

      acceptNextDialogIfShown(page);
      await pressArchiveShortcut(page);

      const toast = page.getByTestId("workspace-archived-toast");
      await expect(toast).toBeInViewport();
      await expect(undoButton(page)).toBeVisible();
    });
  });

  test("an archive that fails after the sidebar was replaced still shows its error", async ({
    page,
  }) => {
    const archive = await holdNextArchiveRequest(page);
    const worktree = await seedWorktree(page, "archive-late-failure");

    await archiveFromRowButton(page, worktree.workspaceId);
    await archive.waitForHeld();
    await page.setViewportSize({ width: 400, height: 720 });
    await expect(undoButton(page)).toHaveCount(0);

    archive.releaseForUnknownWorkspace("workspace-the-daemon-never-had");

    await expect(page.getByTestId("app-toast-message")).toHaveText(
      "Workspace not found: workspace-the-daemon-never-had",
    );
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
      await clearIndexedDbDatabases(page);
      await page.reload();
      await waitForSidebarHydration(page);
      await openArchivedWorkspaceFromSidebar(page, project.workspaceId);
      await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchive", {
        timeout: 30_000,
      });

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

      const daemonGate = await installDaemonWebSocketGate(page);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await page.goto(buildHostAgentDetailRoute(getServerId(), agent1.id));
      const unarchiveBtn = page.getByRole("button", { name: "Unarchive", exact: true });
      await expect(unarchiveBtn).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByText("single-unarchive-turn-5", { exact: false }).first(),
      ).toBeVisible();

      daemonGate.holdNextClientRequest("agent.unarchive.request");
      await unarchiveBtn.click();
      await daemonGate.waitForHeldClientRequest();
      await expect(
        page.getByTestId("agent-unarchiving-callout").filter({ visible: true }),
      ).toBeVisible();
      daemonGate.releaseHeldClientRequest();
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

test.describe("Workspace archived agents", () => {
  let client: Awaited<ReturnType<typeof connectSeedClient>>;
  let repo: { path: string; cleanup: () => Promise<void> };
  let projectId: string;
  let workspaceId: string;

  test.describe.configure({ timeout: 300_000 });

  test.beforeEach(async () => {
    repo = await createTempGitRepo("archived-agents-");
    client = await connectSeedClient();
    const created = await client.createWorkspace({
      source: { kind: "directory", path: repo.path },
    });
    if (!created.workspace) {
      throw new Error(created.error ?? `Failed to create workspace ${repo.path}`);
    }
    projectId = created.workspace.projectId;
    workspaceId = created.workspace.id;
  });

  test.afterEach(async () => {
    await client?.removeProject(projectId).catch(() => undefined);
    await client?.close().catch(() => undefined);
    await repo?.cleanup();
  });

  test("closed agents come back from the header menu and Command Center", async ({ page }) => {
    const nonce = randomUUID().slice(0, 6);
    const workspace = { cwd: repo.path, workspaceId };
    const quokka = await createMockIdleAgent(client, { ...workspace, title: `Quokka ${nonce}` });
    const pelican = await createMockIdleAgent(client, { ...workspace, title: `Pelican ${nonce}` });
    const marmot = await createMockIdleAgent(client, { ...workspace, title: `Marmot ${nonce}` });

    await test.step("a workspace with no archived agents says so", async () => {
      await openWorkspaceWithAgents(page, [quokka, pelican]);
      await openArchivedAgentsMenu(page);
      await expectArchivedAgentsMenuEmpty(page);
      await closeHeaderMenu(page);
    });

    await test.step("closed tabs are listed latest first", async () => {
      await closeActiveAgentWithShortcut(page, pelican.id);
      await selectWorkspaceAgentTab(page, quokka.id);
      await closeActiveAgentWithShortcut(page, quokka.id);
      await openArchivedAgentsMenu(page);
      await expectArchivedAgentsMenu(page, [quokka.title, pelican.title]);
    });

    await test.step("an agent archived while the menu is open joins it", async () => {
      await archiveAgentFromDaemon(client, marmot.id);
      await expectArchivedAgentsMenu(page, [marmot.title, quokka.title, pelican.title]);
    });

    await test.step("opening one brings back its tab, still archived", async () => {
      await openArchivedAgentFromMenu(page, pelican.title);
      await expectArchivedAgentFocused(page, pelican.id);
      expect(await fetchAgentArchivedAt(client, pelican.id)).not.toBeNull();
    });

    await test.step("Show all opens the Archived tab, lists archived agents first, and searches by title", async () => {
      await openArchivedAgentsMenu(page);
      const panel = await showAllArchivedAgents(page);
      await expect(panel.getByText("Archived agents", { exact: true })).toBeVisible();
      await expectArchivedAgentsList(panel, [marmot.title, quokka.title, pelican.title]);
      await searchArchivedAgents(panel, "Quokka");
      await expectArchivedAgentsList(panel, [quokka.title]);
      await openArchivedAgentFromList(panel, quokka.id);
      await expectArchivedAgentFocused(page, quokka.id);
    });

    await test.step("Show all lists every archived agent, reaching past its first page", async () => {
      await seedArchivedAgents(client, {
        ...workspace,
        titles: fillerTitles(50, nonce),
      });
      const panel = await openArchivedAgentsFromCommandCenter(page);
      await expandArchivedAgents(panel, ARCHIVED_AGENTS_PREVIEW_LIMIT);
      await scrollArchivedAgentsUntil(panel, pelican.id);
    });
  });

  test("the list stays through a failed refresh and catches up on the retry", async ({ page }) => {
    const nonce = randomUUID().slice(0, 6);
    const workspace = { cwd: repo.path, workspaceId };
    const [heron, otter] = await seedArchivedAgents(client, {
      ...workspace,
      titles: [`Heron ${nonce}`, `Otter ${nonce}`],
    });
    const gate = await installDaemonWebSocketGate(page);
    await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
    await waitForWorkspaceTabsVisible(page);
    await openArchivedAgentsMenu(page);
    await expectArchivedAgentsMenu(page, [otter.title, heron.title]);

    const refresh = await reconnectWithFailingArchivedAgents(page, gate);

    await test.step("the rows stay, with no load error", async () => {
      await reopenArchivedAgentsMenu(page, [otter.title, heron.title]);
      expect(await refresh.sawLoadError()).toBe(false);
    });

    await test.step("the retry brings in what was archived meanwhile", async () => {
      const [marmot] = await seedArchivedAgents(client, {
        ...workspace,
        titles: [`Marmot ${nonce}`],
      });
      await refresh.recover();
      await reopenArchivedAgentsMenu(page, [marmot.title, otter.title, heron.title]);
    });
  });

  test("subagents archived with their parent stay out of the list", async ({ page }) => {
    const nonce = randomUUID().slice(0, 6);
    const workspace = { cwd: repo.path, workspaceId };
    const standalone = await seedArchivedAgents(client, {
      ...workspace,
      titles: ["Write release notes", "Triage issues", "Bump deps", "Fix flaky test"].map(
        (title) => `${title} ${nonce}`,
      ),
    });
    const { parent, subagents } = await seedArchivedParentWithSubagents(client, {
      ...workspace,
      title: `Orchestrator ${nonce}`,
      subagentTitles: ["Write tests", "Review diff", "Update docs"].map(
        (title) => `${title} ${nonce}`,
      ),
    });
    expect(await fetchAgentArchivedAt(client, subagents[0].id)).not.toBeNull();
    const roots = [parent, ...standalone.toReversed()].map((agent) => agent.title);

    await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
    await waitForWorkspaceTabsVisible(page);

    await test.step("the menu fills its rows with agents that have no parent", async () => {
      await openArchivedAgentsMenu(page);
      await expectArchivedAgentsMenu(page, roots.slice(0, 5));
    });

    await test.step("Show all lists only them, with and without a search", async () => {
      const panel = await showAllArchivedAgents(page);
      await expectArchivedAgentsList(panel, roots);
      await searchArchivedAgents(panel, "Write");
      await expectArchivedAgentsList(panel, [standalone[0].title]);
    });
  });

  test("the phone header menu leads to the same list", async ({ page }) => {
    const nonce = randomUUID().slice(0, 6);
    const [heron, otter] = await seedArchivedAgents(client, {
      cwd: repo.path,
      workspaceId,
      titles: [`Heron ${nonce}`, `Otter ${nonce}`],
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));

    await test.step("the menu page lists them and opens one", async () => {
      await openArchivedAgentsMenu(page);
      await expectArchivedAgentsMenu(page, [otter.title, heron.title]);
      await openArchivedAgentFromMenu(page, heron.title);
      await expect(page.getByText("This agent is archived").filter({ visible: true })).toBeVisible({
        timeout: 30_000,
      });
    });

    await test.step("Show all opens the full list", async () => {
      await openArchivedAgentsMenu(page);
      const panel = await showAllArchivedAgents(page);
      await expectArchivedAgentsList(panel, [otter.title, heron.title]);
    });
  });
});

async function expectWorkspaceLabels(
  seeded: Awaited<ReturnType<typeof seedWorkspace>>,
  labels: string[],
) {
  await expect.poll(() => readWorkspaceLabels(seeded)).toEqual(labels);
}

async function toggleLabelFromWorkspaceHeader(page: Page, interaction: "click" | "tap") {
  const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-header-" });
  const label = { name: "Header label", color: "red" } as const;
  try {
    await seeded.client.setWorkspaceLabel({
      workspaceId: seeded.workspaceId,
      label,
      assigned: true,
    });
    await page.goto(buildHostWorkspaceRoute(getServerId(), seeded.workspaceId));
    await page.getByRole("button", { name: "Workspace actions", exact: true })[interaction]();
    await page.getByRole("menuitem", { name: "Labels", exact: true })[interaction]();
    await expectAssigned(page, label.name, true);

    const item = page.getByRole("menuitem", { name: label.name, exact: true });
    await item[interaction]();
    await expectAssigned(page, label.name, false);
    await expectWorkspaceLabels(seeded, []);

    await item[interaction]();
    await expectAssigned(page, label.name, true);
    await expectWorkspaceLabels(seeded, [label.name]);
  } finally {
    await seeded.cleanup();
  }
}

test.describe("Workspace labels", () => {
  test.describe.configure({ timeout: 180_000 });

  test("creates, multi-assigns, filters, groups, and edits against the daemon", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-" });
    const unlabelled = await seedWorkspace({ repoPrefix: "workspace-labels-unlabelled-" });
    try {
      await seeded.client.setWorkspaceLabel({
        workspaceId: seeded.workspaceId,
        label: { name: "Unused", color: "red" },
        assigned: true,
      });
      await seeded.client.setWorkspaceLabel({
        workspaceId: seeded.workspaceId,
        label: { name: "Unused", color: "red" },
        assigned: false,
      });
      const mutationFailure = await installWorkspaceLabelMutationFailure(page);
      await gotoAppShell(page);

      await test.step("keeps label filters reachable when no workspaces match", async () => {
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await page.getByTestId("sidebar-display-label-filter").click();
        await expect(page.getByTestId("sidebar-label-filter-clear")).toBeHidden();
        await page.getByTestId("sidebar-label-filter-option-Unused").click();

        await expect(page.getByText("No workspaces match", { exact: true })).toBeVisible();
        await expect(page.getByTestId("sidebar-project-empty-state")).toBeHidden();
        await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible();

        await expect(page.getByTestId("sidebar-label-filter-clear")).toBeVisible();
        await page.getByTestId("sidebar-label-filter-clear").click();
        await expect(page.getByTestId(workspaceRowTestId(seeded.workspaceId))).toBeVisible();

        await page.getByTestId("sidebar-label-filter-option-Unused").click();
        await page.keyboard.press("Escape");
        const clearRow = page
          .getByTestId("sidebar-filter-empty-state")
          .getByRole("button", { name: "Clear filters", exact: true });
        await expect(clearRow).toBeVisible();
        await clearRow.click();
        await expect(page.getByTestId("sidebar-filter-empty-state")).toBeHidden();
        await expect(page.getByTestId(workspaceRowTestId(seeded.workspaceId))).toBeVisible();
      });

      await createLabel(page, { workspaceId: seeded.workspaceId, name: "Urgent", color: "red" });
      await createLabel(page, {
        workspaceId: seeded.workspaceId,
        name: "Frontend",
        color: "sky",
      });

      await test.step("every press toggles and the picker stays open", async () => {
        await openWorkspaceLabels(page, seeded.workspaceId);
        await labelRow(page, "Urgent").click();
        await expectAssigned(page, "Urgent", false);
        await labelRow(page, "Frontend").click();
        await expectAssigned(page, "Frontend", false);
        await labelRow(page, "Urgent").click();
        await labelRow(page, "Frontend").click();
        await expectAssigned(page, "Urgent", true);
        await expectAssigned(page, "Frontend", true);
        await expect(page.getByTestId("workspace-label-picker-create")).toBeVisible();
        await page.keyboard.press("Escape");

        await expect.poll(readWorkspaceLabels.bind(null, seeded)).toEqual(["Frontend", "Urgent"]);
      });

      await test.step("a rejected assignment leaves the row alone and says why", async () => {
        await openWorkspaceLabels(page, seeded.workspaceId);
        mutationFailure.failNextAssignment();
        await labelRow(page, "Urgent").click();
        await expect(page.getByTestId("workspace-label-picker-error")).toContainText(
          "Injected label mutation failure.",
        );
        await expectAssigned(page, "Urgent", true);
        await page.keyboard.press("Escape");
      });

      await test.step("a label row filters on one press and clears on the next", async () => {
        const labelledRow = page.getByTestId(workspaceRowTestId(seeded.workspaceId));
        const unlabelledRow = page.getByTestId(workspaceRowTestId(unlabelled.workspaceId));
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await page.getByTestId("sidebar-display-label-filter").click();

        const urgent = page.getByTestId("sidebar-label-filter-option-Urgent");
        const frontend = page.getByTestId("sidebar-label-filter-option-Frontend");
        const unlabelledLabel = page.getByTestId("sidebar-label-filter-option-unlabelled");

        await urgent.click();
        await expect(urgent).toHaveAttribute("aria-checked", "true");
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeHidden();

        await urgent.click();
        await expect(urgent).toHaveAttribute("aria-checked", "false");
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();

        await unlabelledLabel.click();
        await expect(labelledRow).toBeHidden();
        await expect(unlabelledRow).toBeVisible();

        await urgent.click();
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();

        await page.getByTestId("sidebar-label-filter-clear").click();
        await expect(page.getByTestId("sidebar-filter-empty-state")).toBeHidden();
        await expect(page.getByTestId("sidebar-label-filter-clear")).toBeHidden();
        await expect(labelledRow).toBeVisible();
        await expect(unlabelledRow).toBeVisible();
        await expect(urgent).toHaveAttribute("aria-checked", "false");
        await expect(frontend).toHaveAttribute("aria-checked", "false");
        await expect(unlabelledLabel).toHaveAttribute("aria-checked", "false");

        await page.keyboard.press("Escape");
      });

      await test.step("editing a label is one operation and preserves its assignments", async () => {
        await page.getByTestId("sidebar-display-preferences-menu").click();
        await page.getByTestId("sidebar-display-label-filter").click();
        await page.getByTestId("sidebar-label-manage").click();
        await expect(page.getByText("Manage labels", { exact: true })).toBeVisible();

        await page.getByTestId("workspace-label-manager-search").fill("urg");
        await expect(page.getByTestId("workspace-label-manager-label-Frontend")).toBeHidden();
        await page.getByTestId("workspace-label-manager-search").fill("");
        await expect(page.getByTestId("workspace-label-manager-label-Frontend")).toBeVisible();

        await page.getByTestId("workspace-label-manager-label-Urgent").hover();
        await page.getByTestId("workspace-label-manager-edit-Urgent").click();
        await expect(page.getByRole("radio", { name: "Red" })).toBeChecked();
        await expect(page.getByRole("radio", { name: "Sky" })).not.toBeChecked();

        await page.getByTestId("workspace-label-manager-name").fill("Priority");
        await page.getByRole("radio", { name: "Amber" }).click();
        await expect(page.getByTestId("workspace-label-manager-save")).toBeVisible();

        mutationFailure.failNextUpdate();
        await page.getByTestId("workspace-label-manager-save").click();
        await expect(page.getByTestId("workspace-label-manager-error")).toContainText(
          "Injected label mutation failure.",
        );
        await expect(page.getByTestId("workspace-label-manager-name")).toHaveValue("Priority");
        await expect(page.getByRole("radio", { name: "Amber" })).toBeChecked();

        await page.getByTestId("workspace-label-manager-save").click();
        await expect(page.getByTestId("workspace-label-manager-label-Priority")).toBeVisible();
        await expect(page.getByTestId("workspace-label-manager-label-Urgent")).toBeHidden();
        await expect.poll(readWorkspaceLabels.bind(null, seeded)).toEqual(["Frontend", "Priority"]);
      });

      await test.step("a rejected creation keeps the draft and retries in place", async () => {
        await page.keyboard.press("Escape");
        await openWorkspaceLabels(page, seeded.workspaceId);
        await page.getByTestId("workspace-label-picker-create").click();
        await page.getByTestId("workspace-label-picker-create-name").fill("Retry");
        mutationFailure.failNextAssignment();
        await page.getByTestId("workspace-label-picker-create-submit").click();
        await expect(page.getByTestId("workspace-label-picker-error")).toContainText(
          "Injected label mutation failure.",
        );
        await expect(page.getByTestId("workspace-label-picker-create-name")).toHaveValue("Retry");

        await page.getByTestId("workspace-label-picker-create-submit").click();
        await expectAssigned(page, "Retry", true);
        await page.keyboard.press("Escape");
      });
    } finally {
      await unlabelled.cleanup();
      await seeded.cleanup();
    }
  });

  test("assigns and removes a label from the wide workspace header", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await toggleLabelFromWorkspaceHeader(page, "click");
  });

  test.describe("compact picker", () => {
    test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

    test("assigns and removes a label from the compact workspace header", async ({ page }) => {
      await toggleLabelFromWorkspaceHeader(page, "tap");
    });

    test("toggles in place and pushes the create page over the list", async ({ page }) => {
      const seeded = await seedWorkspace({ repoPrefix: "workspace-labels-touch-" });
      try {
        await seeded.client.setWorkspaceLabel({
          workspaceId: seeded.workspaceId,
          label: { name: "Touch", color: "red" },
          assigned: true,
        });
        await gotoAppShell(page);
        await page.getByRole("button", { name: "Open menu", exact: true }).click();
        await waitForSidebarHydration(page);

        const serverId = getServerId();
        await page.getByTestId(`sidebar-workspace-kebab-${serverId}:${seeded.workspaceId}`).click();
        await page
          .getByTestId(`sidebar-workspace-menu-labels-${serverId}:${seeded.workspaceId}`)
          .tap();
        await expectAssigned(page, "Touch", true);

        await labelRow(page, "Touch").tap();
        await expectAssigned(page, "Touch", false);
        await expect(page.getByTestId("workspace-label-picker-create")).toBeVisible();

        await page.getByTestId("workspace-label-picker-create").tap();
        await expect(page.getByTestId("workspace-label-picker-create-name")).toBeVisible();
        await expect(labelRow(page, "Touch")).toBeHidden();
        await page.getByTestId("workspace-label-picker-create-name").fill("Handheld");
        await page.getByTestId("workspace-label-swatch-emerald").tap();
        await page.getByTestId("workspace-label-picker-create-submit").tap();

        await expectAssigned(page, "Handheld", true);
        await expectAssigned(page, "Touch", false);
      } finally {
        await seeded.cleanup();
      }
    });
  });
});

test.describe("Workspace multiplicity creation flow", () => {
  let client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
  });

  test.afterEach(async () => {
    await client?.close().catch(() => undefined);
  });

  test("creates local and worktree workspaces on one git checkout", async ({ page }) => {
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "multiplicity-git-",
    });

    try {
      const project = {
        projectKey: seeded.projectKey,
        projectDisplayName: seeded.projectDisplayName,
      };

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await expect(page.getByTestId(workspaceRowTestId(seeded.workspaceId))).toBeVisible({
        timeout: 30_000,
      });

      const second =
        await test.step("two Local workspaces share one git checkout and both are independently selectable", async () => {
          const created = await createWorkspaceViaUi(page, {
            project,
            isolation: "local",
            previousWorkspaceId: seeded.workspaceId,
            client,
          });

          expect(created.workspaceId).not.toBe(seeded.workspaceId);
          expect(created.workspaceDirectory).toBe(seeded.workspaceDirectory);

          const firstRow = page.getByTestId(workspaceRowTestId(seeded.workspaceId));
          const secondRow = page.getByTestId(workspaceRowTestId(created.workspaceId));
          await expect(firstRow).toBeVisible({ timeout: 30_000 });
          await expect(secondRow).toBeVisible({ timeout: 30_000 });
          await expect(secondRow).toContainText(created.workspaceName);

          await gotoWorkspace(page, created.workspaceId);
          await openFilesPanel(page);
          await expect(page.getByTestId("file-explorer-tree-scroll")).toBeVisible({
            timeout: 30_000,
          });
          await expectExplorerEntryVisible(page, "README.md");

          await gotoWorkspace(page, seeded.workspaceId);
          await openFilesPanel(page);
          await expect(page.getByTestId("file-explorer-tree-scroll")).toBeVisible({
            timeout: 30_000,
          });
          await expectExplorerEntryVisible(page, "README.md");
          return created;
        });

      await test.step("New worktree isolation creates a worktree-backed workspace in a distinct directory", async () => {
        const worktree = await createWorkspaceViaUi(page, {
          project,
          isolation: "worktree",
          previousWorkspaceId: second.workspaceId,
          client,
        });

        await expect(page.getByTestId(workspaceRowTestId(worktree.workspaceId))).toBeVisible({
          timeout: 30_000,
        });
        expect(worktree.workspaceId).not.toBe(seeded.workspaceId);
        expect(worktree.workspaceDirectory).not.toBe(seeded.workspaceDirectory);

        const descriptor = await fetchWorkspaceDescriptor(client, worktree.workspaceId);
        expect(descriptor?.workspaceKind).toBe("worktree");

        await archiveWorktreeQuietly(client, worktree.workspaceDirectory);
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("two Local workspaces appear under the same non-git project", async ({ page }) => {
    const seeded: SeededWorkspace = await seedWorkspace({
      repoPrefix: "multiplicity-local-nongit-",
      git: false,
    });

    try {
      const project = {
        projectKey: seeded.projectKey,
        projectDisplayName: seeded.projectDisplayName,
      };

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await expect(
        page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(seeded.projectKey)}`),
      ).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(workspaceRowTestId(seeded.workspaceId))).toBeVisible({
        timeout: 30_000,
      });

      const second = await createWorkspaceViaUi(page, {
        project,
        isolation: null,
        previousWorkspaceId: seeded.workspaceId,
        client,
      });

      expect(second.workspaceId).not.toBe(seeded.workspaceId);
      expect(second.workspaceDirectory).toBe(seeded.workspaceDirectory);

      await expect(
        page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(seeded.projectKey)}`),
      ).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId(workspaceRowTestId(seeded.workspaceId))).toBeVisible({
        timeout: 30_000,
      });
      const secondRow = page.getByTestId(workspaceRowTestId(second.workspaceId));
      await expect(secondRow).toBeVisible({ timeout: 30_000 });
      await expect(secondRow).toContainText(second.workspaceName);
    } finally {
      await seeded.cleanup();
    }
  });
});
