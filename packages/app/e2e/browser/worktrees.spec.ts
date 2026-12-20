import { execFileSync, execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, metroTest, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  createIdleAgent,
  createMockIdleAgent,
  fetchAgentArchivedAt,
} from "../support/helpers/archive-tab";
import {
  expectWorkspaceBranch,
  openChangesPanel,
  switchBranchFromChangesPanel,
} from "../support/helpers/branch-switcher";
import { buildCreateAgentPreferences, buildSeededHost } from "../support/helpers/daemon-registry";
import {
  getOrInstallDaemonWebSocketGate,
  type ClientRequestRouteHandle,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  startIsolatedHostDaemon,
  type IsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import {
  archiveLocalWorkspaceFromDaemon,
  archiveWorkspaceFromDaemon,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { connectSeedClient } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  archiveWorkspaceFromSidebar,
  clickArchiveWorkspaceMenuItem,
  expectWorkspaceAbsentFromSidebar,
  selectSidebarStatusGrouping,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  answerArchiveWarning,
  expectDirectoryPresence,
  pressArchiveShortcut,
  rowArchiveButton,
  undoButton,
  workspaceRow,
} from "../support/helpers/workspace-archive-undo";
import {
  expectCommittedFile,
  expectCommittedFileAfterReload,
  openArchivedWorkspaceFromSidebar,
  unarchiveFromArchivedScreen,
} from "../support/helpers/workspace-recovery";
import {
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";
import { buildHostAgentDetailRoute, buildHostWorkspaceRoute } from "@/utils/host-routes";

type SeedClient = Awaited<ReturnType<typeof connectSeedClient>>;
type WorktreeClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

const UNCOMMITTED_FILE_WARNING = "1 uncommitted file will be permanently deleted";

function gitActionsArchiveButton(page: Page) {
  return page.getByTestId("changes-primary-cta").and(page.getByLabel("Archive workspace"));
}

async function clickRowArchiveButton(page: Page, workspaceId: string): Promise<void> {
  await workspaceRow(page, workspaceId).hover();
  await rowArchiveButton(page, workspaceId).click();
}

function rowArchivePendingIndicator(page: Page, workspaceId: string) {
  return workspaceRow(page, workspaceId).getByTestId("workspace-archive-pending-indicator");
}

async function selectRows(page: Page, workspaceIds: readonly string[]): Promise<void> {
  const [first, ...rest] = workspaceIds;
  await workspaceRow(page, first).click({ modifiers: ["Shift"] });
  for (const workspaceId of rest) {
    await workspaceRow(page, workspaceId).click({ modifiers: ["ControlOrMeta"] });
  }
  await expect(page.getByTestId("workspace-selection-count")).toHaveText(
    `${workspaceIds.length} selected`,
  );
}

async function refreshCheckout(client: WorktreeClient, directory: string): Promise<void> {
  const refreshed = await client.checkoutRefresh(directory);
  if (!refreshed.success) {
    throw new Error(`Failed to refresh checkout for ${directory}`);
  }
}

async function seedUncommittedFile(
  client: WorktreeClient,
  worktreeDirectory: string,
): Promise<void> {
  await writeFile(path.join(worktreeDirectory, "DIRTY.md"), "# dirty\n");
  await refreshCheckout(client, worktreeDirectory);
}

function removeGitStatusFromDescriptors(value: unknown, workspaceId: string): number {
  if (Array.isArray(value)) {
    return value.reduce<number>(
      (count, item) => count + removeGitStatusFromDescriptors(item, workspaceId),
      0,
    );
  }
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  let count = 0;
  if (record.id === workspaceId && "workspaceDirectory" in record) {
    delete record.gitRuntime;
    record.diffStat = null;
    count += 1;
  }
  for (const child of Object.values(record)) {
    count += removeGitStatusFromDescriptors(child, workspaceId);
  }
  return count;
}

function isArchiveRequestForWorkspace(
  request: { workspaceId?: unknown; workspaceIds?: unknown },
  workspaceId: string,
): boolean {
  if (request.workspaceId === workspaceId) return true;
  return Array.isArray(request.workspaceIds) && request.workspaceIds.includes(workspaceId);
}

function countArchiveWorkspaceRequests(gate: DaemonWebSocketGate, workspaceId: string): number {
  return gate
    .getClientRequests("archive_workspace_request")
    .filter((request) => isArchiveRequestForWorkspace(request, workspaceId)).length;
}

async function stripWorkspaceGitStatusFromMessages(page: Page, workspaceId: string) {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  let descriptorRewrites = 0;
  gate.setServerMessageTransformer((message) => {
    const rewrites = removeGitStatusFromDescriptors(message, workspaceId);
    descriptorRewrites += rewrites;
    return rewrites > 0;
  });
  return {
    gate,
    descriptorRewrites: () => descriptorRewrites,
    archiveRequests: () => countArchiveWorkspaceRequests(gate, workspaceId),
  };
}

async function failArchiveInspectResponses(page: Page, workspaceId: string, errorMessage: string) {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  gate.setServerMessageTransformer((message) => {
    if (
      message.type === "workspace.archive.inspect.response" &&
      message.payload &&
      typeof message.payload === "object"
    ) {
      message.payload = {
        ...(message.payload as Record<string, unknown>),
        results: [],
        error: errorMessage,
      };
      return true;
    }
    return false;
  });
  return {
    archiveRequests: () => countArchiveWorkspaceRequests(gate, workspaceId),
  };
}

async function holdArchiveInspectRequest(page: Page, worktree: { workspaceId: string }) {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  let armed = false;
  const route: ClientRequestRouteHandle = gate.routeClientRequests((request) => {
    if (
      armed &&
      request.type === "workspace.archive.inspect.request" &&
      isArchiveRequestForWorkspace(request, worktree.workspaceId)
    ) {
      return "hold";
    }
    return null;
  }, "Held archive inspect request");
  return {
    arm: () => {
      armed = true;
    },
    waitForHeld: () => route.waitForHeldRequest(),
    archiveRequests: () => countArchiveWorkspaceRequests(gate, worktree.workspaceId),
    release: () => {
      route.release();
      route.remove();
    },
  };
}

async function cycleThemeAndWaitForSidebar(page: Page, workspaceId: string): Promise<void> {
  const rowBeforeThemeChange = await workspaceRow(page, workspaceId).elementHandle();
  if (!rowBeforeThemeChange) {
    throw new Error("The workspace row must be mounted before cycling the theme");
  }
  await page.keyboard.press("ControlOrMeta+Alt+t");
  await expect
    .poll(() => rowBeforeThemeChange.evaluate((element) => element.isConnected), {
      message: "the sidebar remounts after the theme changes",
    })
    .toBe(false);
}

async function cleanupWorktreeTestResources(input: {
  worktreeClient?: WorktreeClient;
  client?: SeedClient;
  createdWorktreeDirectories: Set<string>;
  createdProjectIds?: Set<string>;
  tempRepo?: { cleanup(): Promise<void> };
  daemon?: IsolatedHostDaemon;
}): Promise<void> {
  if (input.worktreeClient) {
    for (const directory of input.createdWorktreeDirectories) {
      await archiveWorkspaceFromDaemon(input.worktreeClient, directory).catch(() => undefined);
    }
    input.createdWorktreeDirectories.clear();
    if (input.createdProjectIds) {
      for (const projectId of input.createdProjectIds) {
        await input.worktreeClient.removeProject(projectId).catch(() => undefined);
      }
      input.createdProjectIds.clear();
    }
  }
  await input.client?.close().catch(() => undefined);
  await input.worktreeClient?.close().catch(() => undefined);
  await input.tempRepo?.cleanup().catch(() => undefined);
  await input.daemon?.close().catch(() => undefined);
}

async function openSidebarRow(page: Page, workspaceId: string): Promise<void> {
  await gotoAppShell(page);
  await waitForSidebarHydration(page);
  await waitForWorkspaceInSidebar(page, { serverId: getServerId(), workspaceId });
}

async function expectWorktreeKept(page: Page, worktree: { workspaceId: string }): Promise<void> {
  await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible({ timeout: 10_000 });
}

async function hostListsWorkspace(client: WorktreeClient, workspaceId: string): Promise<boolean> {
  const { entries } = await client.fetchWorkspaces();
  return entries.some((entry) => entry.id === workspaceId);
}

async function expectAgentUnarchived(client: SeedClient, agentId: string): Promise<void> {
  await expect.poll(() => fetchAgentArchivedAt(client, agentId)).toBeNull();
}

async function expectWorkspaceRemovedFromHost(
  client: WorktreeClient,
  workspaceId: string,
): Promise<void> {
  await expect.poll(() => hostListsWorkspace(client, workspaceId), { timeout: 30_000 }).toBe(false);
}

async function verifyPendingSpinnerInProjectGrouping(
  page: Page,
  worktree: { workspaceId: string },
): Promise<void> {
  const inspectRequest = await holdArchiveInspectRequest(page, worktree);
  await openSidebarRow(page, worktree.workspaceId);
  const row = workspaceRow(page, worktree.workspaceId);
  await expect(rowArchivePendingIndicator(page, worktree.workspaceId)).toHaveCount(0);
  await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();

  inspectRequest.arm();
  await clickRowArchiveButton(page, worktree.workspaceId);
  await inspectRequest.waitForHeld();
  try {
    await expect(rowArchivePendingIndicator(page, worktree.workspaceId)).toBeVisible();
    await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();
    await expect(row.getByTestId("workspace-status-indicator-loading")).toHaveCount(0);
    await expect(row.getByTestId("workspace-status-indicator-running")).toHaveCount(0);
    expect(inspectRequest.archiveRequests()).toBe(0);
  } finally {
    inspectRequest.release();
  }

  await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  await expect(undoButton(page)).toBeVisible();
}

async function verifyPendingSpinnerInStatusGrouping(
  page: Page,
  worktree: { workspaceId: string },
): Promise<void> {
  const inspectRequest = await holdArchiveInspectRequest(page, worktree);
  await openSidebarRow(page, worktree.workspaceId);
  await selectSidebarStatusGrouping(page);

  const doneRows = page.getByTestId("sidebar-status-group-rows-done");
  const statusRow = doneRows.getByTestId(
    `sidebar-workspace-row-${getServerId()}:${worktree.workspaceId}`,
  );
  await expect(statusRow).toBeVisible();
  await expect(statusRow.getByTestId("project-status-badge")).toHaveCount(0);

  inspectRequest.arm();
  await statusRow.hover();
  await rowArchiveButton(page, worktree.workspaceId).click();
  await inspectRequest.waitForHeld();
  try {
    await expect(statusRow.getByTestId("workspace-archive-pending-indicator")).toBeVisible();
    await expect(statusRow).toBeVisible();
    await expect(statusRow.getByTestId("project-status-badge")).toHaveCount(0);
  } finally {
    inspectRequest.release();
  }

  await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
}

async function verifyTeardownLeftFolderToast(
  page: Page,
  client: WorktreeClient,
  createdWorktreeDirectories: Set<string>,
): Promise<void> {
  const teardownRepo = await createTempGitRepo("wt-archive-left-", {
    paseoConfig: {
      worktree: {
        teardown: ["node -e \"console.error('teardown failed'); process.exit(1)\""],
      },
    },
  });
  try {
    await openProjectViaDaemon(client, teardownRepo.path);
    const worktree = await createWorktreeViaDaemon(client, {
      cwd: teardownRepo.path,
      slug: `archive-left-behind-${Date.now()}`,
    });
    createdWorktreeDirectories.add(worktree.workspaceDirectory);
    await openSidebarRow(page, worktree.workspaceId);

    await clickRowArchiveButton(page, worktree.workspaceId);

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expect(page.getByTestId("app-toast-message")).toContainText(
      `Workspace archived. Its folder is still on disk: ${worktree.workspaceDirectory}`,
    );
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);
  } finally {
    await teardownRepo.cleanup().catch(() => undefined);
  }
}

async function verifyRestoreFailureAndRetry(
  page: Page,
  repoPath: string,
  worktree: { workspaceId: string; workspaceDirectory: string },
  agentId: string,
): Promise<void> {
  const displacedProjectPath = `${repoPath}-temporarily-unavailable`;
  await rename(repoPath, displacedProjectPath);
  try {
    await page.getByTestId("workspace-recovery-action").click();
    await expect(page.getByTestId("workspace-recovery-error")).toHaveText(
      "The source repository needed to unarchive this workspace no longer exists.",
    );
    await expect(page.getByTestId("workspace-recovery-action")).toContainText("Retry");
    expect(existsSync(worktree.workspaceDirectory)).toBe(false);
  } finally {
    await rename(displacedProjectPath, repoPath);
  }

  await page.getByTestId("workspace-recovery-action").click();
  await expectDirectoryPresence(worktree.workspaceDirectory, true);
  await waitForWorkspaceInSidebar(page, {
    serverId: getServerId(),
    workspaceId: worktree.workspaceId,
  });
  await expect(
    page.getByTestId(`workspace-tab-agent_${agentId}`).filter({ visible: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
}

async function verifyUnrecoverableMissingWorkspace(
  page: Page,
  client: SeedClient,
  worktreeClient: WorktreeClient,
  createdProjectIds: Set<string>,
): Promise<void> {
  const secondRepo = await createTempGitRepo("wt-unrecoverable-");
  try {
    const project = await openProjectViaDaemon(worktreeClient, secondRepo.path);
    createdProjectIds.add(project.projectKey);
    const agent = await createIdleAgent(client, {
      cwd: project.workspaceDirectory,
      workspaceId: project.workspaceId,
      title: `unrecoverable-${randomUUID().slice(0, 8)}`,
    });
    await archiveLocalWorkspaceFromDaemon(worktreeClient, project.workspaceId);
    await client.refreshAgent(agent.id).catch(() => undefined);
    await expect.poll(() => fetchAgentArchivedAt(client, agent.id), { timeout: 30_000 }).toBeNull();

    const displacedProjectPath = `${secondRepo.path}-missing`;
    await rename(secondRepo.path, displacedProjectPath);
    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openArchivedWorkspaceFromSidebar(page, project.workspaceId);
      await expect(page.getByText("Workspace unavailable", { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(
        page.getByText(
          "The archived workspace directory no longer exists and cannot be recreated.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(page.getByTestId("workspace-recovery-action")).toHaveCount(0);
    } finally {
      await rename(displacedProjectPath, secondRepo.path);
    }
  } finally {
    await secondRepo.cleanup().catch(() => undefined);
  }
}

test.describe("Worktree archive and risk warnings", () => {
  let client: WorktreeClient;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const createdWorktreeDirectories = new Set<string>();

  test.describe.configure({ retries: 1, timeout: 120_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
    tempRepo = await createTempGitRepo("wt-archive-");
  });

  test.afterEach(async () => {
    await cleanupWorktreeTestResources({
      worktreeClient: client,
      createdWorktreeDirectories,
      tempRepo,
    });
  });

  async function createWorktree(slug: string, repoPath = tempRepo.path) {
    const project = await openProjectViaDaemon(client, repoPath);
    const worktree = await createWorktreeViaDaemon(client, {
      cwd: repoPath,
      slug: `${slug}-${Date.now()}`,
    });
    createdWorktreeDirectories.add(worktree.workspaceDirectory);
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);
    return { ...worktree, project };
  }

  async function openWorktreeWithInspectHeld(page: Page, slug: string) {
    const worktree = await createWorktree(slug);
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    inspectRequest.arm();
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), worktree.workspaceId));
    return { worktree, inspectRequest };
  }

  async function archiveWhileOpeningAnotherWorkspace(
    page: Page,
    slug: string,
    startArchive: (worktree: { workspaceId: string }) => Promise<void>,
  ): Promise<string> {
    const serverId = getServerId();
    const worktree = await createWorktree(slug);
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(serverId, worktree.workspaceId));

    inspectRequest.arm();
    await startArchive(worktree);
    await inspectRequest.waitForHeld();
    await workspaceRow(page, worktree.project.workspaceId).click();
    const openedRoute = buildHostWorkspaceRoute(serverId, worktree.project.workspaceId);
    await expectAppRoute(page, openedRoute);

    inspectRequest.release();
    await expect(undoButton(page)).toBeVisible();
    await expectWorkspaceRemovedFromHost(client, worktree.workspaceId);
    return openedRoute;
  }

  test("dirty sibling worktrees keep the directory until the last workspace is archived", async ({
    page,
  }) => {
    const serverId = getServerId();
    await openProjectViaDaemon(client, tempRepo.path);
    const first = await createWorktreeViaDaemon(client, {
      cwd: tempRepo.path,
      slug: `shared-archive-${Date.now()}`,
    });
    createdWorktreeDirectories.add(first.workspaceDirectory);

    const siblingPayload = await client.createWorkspace({
      source: { kind: "directory", path: first.workspaceDirectory },
      title: "Second workspace",
    });
    if (!siblingPayload.workspace) {
      throw new Error(siblingPayload.error ?? "Failed to create a workspace on the worktree");
    }
    const sibling = siblingPayload.workspace;
    expect(sibling.workspaceKind).toBe("worktree");
    expect(sibling.workspaceDirectory).toBe(first.workspaceDirectory);
    const dirtyFile = path.join(first.workspaceDirectory, "DIRTY.md");
    await writeFile(dirtyFile, "# dirty\n");

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await waitForWorkspaceInSidebar(page, { serverId, workspaceId: first.workspaceId });
    await waitForWorkspaceInSidebar(page, { serverId, workspaceId: sibling.id });

    const warnings: string[] = [];
    page.on("dialog", (dialog) => {
      warnings.push(dialog.message());
      void dialog.accept();
    });

    await clickArchiveWorkspaceMenuItem(page, first.workspaceId);
    await expectWorkspaceAbsentFromSidebar(page, first.workspaceId);
    expect(warnings).toEqual([]);
    expect(existsSync(dirtyFile)).toBe(true);
    await waitForWorkspaceInSidebar(page, { serverId, workspaceId: sibling.id });

    await clickArchiveWorkspaceMenuItem(page, sibling.id);
    await expect.poll(() => warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Archive "Second workspace"?`);
    expect(warnings[0]).toContain(UNCOMMITTED_FILE_WARNING);
    await expectWorkspaceAbsentFromSidebar(page, sibling.id);
    await expectDirectoryPresence(first.workspaceDirectory, false);
  });

  test("a dirty worktree warns on archive, respects Cancel, and deletes on confirm", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    await openSidebarRow(page, worktree.workspaceId);

    const cancelWarning = await answerArchiveWarning(page, "dismiss", () =>
      clickArchiveWorkspaceMenuItem(page, worktree.workspaceId),
    );
    expect(cancelWarning.type()).toBe("confirm");
    expect(cancelWarning.message()).toContain(`Archive "${worktree.workspaceName}"?`);
    expect(cancelWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorktreeKept(page, worktree);
    expect(await hostListsWorkspace(client, worktree.workspaceId)).toBe(true);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);

    const confirmWarning = await answerArchiveWarning(page, "accept", () =>
      clickArchiveWorkspaceMenuItem(page, worktree.workspaceId),
    );
    expect(confirmWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);
    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

  test("bulk archiving sibling workspaces asks once and sends nothing on Cancel", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-bulk");
    const sibling = await client.createWorkspace({
      source: { kind: "directory", path: worktree.workspaceDirectory },
      title: "Sibling workspace",
    });
    if (!sibling.workspace) throw new Error(sibling.error ?? "Failed to open a sibling workspace");
    const siblingId = sibling.workspace.id;
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    const gate = await getOrInstallDaemonWebSocketGate(page);
    await openSidebarRow(page, siblingId);
    await selectRows(page, [worktree.workspaceId, siblingId]);

    const cancelled = await answerArchiveWarning(page, "dismiss", () =>
      page.getByTestId("workspace-selection-archive").click(),
    );
    expect(cancelled.message()).toContain("Archive 2 workspaces?");
    expect(cancelled.message()).toContain(`${worktree.workspaceName}: ${UNCOMMITTED_FILE_WARNING}`);
    expect(cancelled.message()).toContain(`Sibling workspace: ${UNCOMMITTED_FILE_WARNING}`);
    await expectWorktreeKept(page, worktree);
    await expectWorktreeKept(page, { workspaceId: siblingId });
    expect(countArchiveWorkspaceRequests(gate, worktree.workspaceId)).toBe(0);

    await answerArchiveWarning(page, "accept", () =>
      page.getByTestId("workspace-selection-archive").click(),
    );
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expectWorkspaceAbsentFromSidebar(page, siblingId);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);
    expect(countArchiveWorkspaceRequests(gate, worktree.workspaceId)).toBe(1);
    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

  test("the row's archive button warns from the host while the row has no git status, and Cancel keeps the worktree", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-uncached");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    const relay = await stripWorkspaceGitStatusFromMessages(page, worktree.workspaceId);
    await openSidebarRow(page, worktree.workspaceId);
    expect(relay.descriptorRewrites()).toBeGreaterThan(0);

    const warning = await answerArchiveWarning(page, "dismiss", () =>
      clickRowArchiveButton(page, worktree.workspaceId),
    );
    expect(warning.message()).toContain(`Archive "${worktree.workspaceName}"?`);
    expect(warning.message()).toContain(UNCOMMITTED_FILE_WARNING);
    await expectWorktreeKept(page, worktree);
    await expect(rowArchivePendingIndicator(page, worktree.workspaceId)).toHaveCount(0);
    expect(relay.archiveRequests()).toBe(0);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);
  });

  test("a worktree holding only new files warns when the repository hides untracked files", async ({
    page,
  }) => {
    execSync("git config status.showUntrackedFiles no", { cwd: tempRepo.path, stdio: "ignore" });
    const untrackedWorktree = await createWorktree("archive-risk-untracked");
    await writeFile(path.join(untrackedWorktree.workspaceDirectory, "NEW.md"), "# new\n");
    await refreshCheckout(client, untrackedWorktree.workspaceDirectory);
    await openSidebarRow(page, untrackedWorktree.workspaceId);

    const untrackedWarning = await answerArchiveWarning(page, "dismiss", () =>
      clickRowArchiveButton(page, untrackedWorktree.workspaceId),
    );
    expect(untrackedWarning.message()).toContain(`Archive "${untrackedWorktree.workspaceName}"?`);
    expect(untrackedWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);
    await expectWorktreeKept(page, untrackedWorktree);
    expect(existsSync(path.join(untrackedWorktree.workspaceDirectory, "NEW.md"))).toBe(true);
  });

  test("the row shows a trailing archive spinner without changing Done status", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-pending");
    await verifyPendingSpinnerInProjectGrouping(page, worktree);
  });

  test("status grouping keeps the row in Done with no Working badge while archiving", async ({
    page,
  }) => {
    const statusWorktree = await createWorktree("archive-risk-status-pending");
    await verifyPendingSpinnerInStatusGrouping(page, statusWorktree);
  });

  test("a failed archive check shows its error and keeps the worktree", async ({ page }) => {
    const worktree = await createWorktree("archive-risk-read-failure");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    const inspectFailure = await failArchiveInspectResponses(
      page,
      worktree.workspaceId,
      "archive check failed",
    );
    await openSidebarRow(page, worktree.workspaceId);

    await clickRowArchiveButton(page, worktree.workspaceId);

    await expect(page.getByTestId("app-toast-message")).toHaveText("archive check failed");
    await expectWorktreeKept(page, worktree);
    expect(inspectFailure.archiveRequests()).toBe(0);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);
  });

  test("an archive that leaves the worktree folder behind says so on its toast", async ({
    page,
  }) => {
    await verifyTeardownLeftFolderToast(page, client, createdWorktreeDirectories);
  });

  test("opening another workspace while the host answers keeps it open after a row archive", async ({
    page,
  }) => {
    const rowOpenedRoute = await archiveWhileOpeningAnotherWorkspace(
      page,
      "archive-risk-switch-row",
      (worktree) => clickRowArchiveButton(page, worktree.workspaceId),
    );
    await expectAppRoute(page, rowOpenedRoute);
  });

  test("opening another workspace while the host answers keeps it open after a git actions archive", async ({
    page,
  }) => {
    const gitOpenedRoute = await archiveWhileOpeningAnotherWorkspace(
      page,
      "archive-risk-switch-git",
      () => gitActionsArchiveButton(page).click(),
    );
    await expectAppRoute(page, gitOpenedRoute);
  });

  test("the archive shortcut works in another workspace while an archive check is pending", async ({
    page,
  }) => {
    const { worktree, inspectRequest } = await openWorktreeWithInspectHeld(
      page,
      "archive-risk-switch-shortcut",
    );
    await pressArchiveShortcut(page);
    await inspectRequest.waitForHeld();
    try {
      const otherWorkspaceId = worktree.project.workspaceId;
      await workspaceRow(page, otherWorkspaceId).click();
      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), otherWorkspaceId));
      await pressArchiveShortcut(page);
      await expectWorkspaceRemovedFromHost(client, otherWorkspaceId);
    } finally {
      inspectRequest.release();
    }
    await expectWorkspaceRemovedFromHost(client, worktree.workspaceId);
  });

  test("the row button and shortcut send one archive for the same worktree", async ({ page }) => {
    const { worktree, inspectRequest } = await openWorktreeWithInspectHeld(
      page,
      "archive-risk-repeat-shortcut",
    );
    await clickRowArchiveButton(page, worktree.workspaceId);
    await inspectRequest.waitForHeld();
    try {
      await pressArchiveShortcut(page);
    } finally {
      inspectRequest.release();
    }
    await expectWorkspaceRemovedFromHost(client, worktree.workspaceId);
    expect(inspectRequest.archiveRequests()).toBe(1);
  });

  test("keeps the newly opened workspace after a theme change during an archive check", async ({
    page,
  }) => {
    const { worktree, inspectRequest } = await openWorktreeWithInspectHeld(
      page,
      "archive-risk-theme",
    );
    await pressArchiveShortcut(page);
    await inspectRequest.waitForHeld();
    const otherWorkspaceId = worktree.project.workspaceId;
    const otherRoute = buildHostWorkspaceRoute(getServerId(), otherWorkspaceId);
    try {
      await cycleThemeAndWaitForSidebar(page, otherWorkspaceId);
      await workspaceRow(page, otherWorkspaceId).click();
      await expectAppRoute(page, otherRoute);
    } finally {
      inspectRequest.release();
    }
    await expectWorkspaceRemovedFromHost(client, worktree.workspaceId);
    await expectAppRoute(page, otherRoute);
  });

  test("archiving the open worktree from its git actions navigates to /new", async ({ page }) => {
    const worktree = await createWorktree("archive-risk-git-redirect");
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), worktree.workspaceId));

    await gitActionsArchiveButton(page).click();

    await expect(page).toHaveURL(/\/new(?:\?|$)/);
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  });
});

test.describe("Worktree restore", () => {
  let client: SeedClient;
  let worktreeClient: WorktreeClient;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const createdWorktreeDirectories = new Set<string>();
  const createdProjectIds = new Set<string>();

  test.describe.configure({ timeout: 120_000 });

  test.beforeEach(async () => {
    client = await connectSeedClient();
    worktreeClient = await connectNewWorkspaceDaemonClient();
    tempRepo = await createTempGitRepo("wt-restore-");
  });

  test.afterEach(async () => {
    await cleanupWorktreeTestResources({
      worktreeClient,
      client,
      createdWorktreeDirectories,
      createdProjectIds,
      tempRepo,
    });
  });

  async function createArchivedMissingWorktree(
    prefix: string,
    options: { agentCount?: number; keepAgentsArchived?: boolean } = {},
  ) {
    const project = await openProjectViaDaemon(worktreeClient, tempRepo.path);
    createdProjectIds.add(project.projectKey);
    const worktree = await createWorktreeViaDaemon(worktreeClient, {
      cwd: tempRepo.path,
      slug: `${prefix}-${randomUUID().slice(0, 8)}`,
    });
    createdProjectIds.add(worktree.projectKey);
    createdWorktreeDirectories.add(worktree.workspaceDirectory);
    const agents: Awaited<ReturnType<typeof createIdleAgent>>[] = [];
    for (let index = 0; index < (options.agentCount ?? 1); index++) {
      agents.push(
        await createIdleAgent(client, {
          cwd: worktree.workspaceDirectory,
          workspaceId: worktree.workspaceId,
          title: `${prefix}-${randomUUID().slice(0, 8)}`,
        }),
      );
    }
    const agent = agents[0];
    if (!agent) throw new Error("Expected at least one archived-worktree agent");

    await archiveWorkspaceFromDaemon(worktreeClient, worktree.workspaceDirectory);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);

    if (options.keepAgentsArchived) {
      for (const archivedAgent of agents) {
        await expect
          .poll(() => fetchAgentArchivedAt(client, archivedAgent.id), { timeout: 30_000 })
          .not.toBeNull();
      }
    } else {
      await client.refreshAgent(agent.id).catch(() => undefined);
      await expect
        .poll(() => fetchAgentArchivedAt(client, agent.id), { timeout: 30_000 })
        .toBeNull();
    }
    expect(existsSync(worktree.workspaceDirectory)).toBe(false);

    return { agent, agents, worktree };
  }

  async function openArchivedWorkspace(page: Page, prefix: string) {
    const seeded = await createArchivedMissingWorktree(prefix);
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openArchivedWorkspaceFromSidebar(page, seeded.worktree.workspaceId);
    await expect(page.getByTestId("workspace-archived-name")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchive");
    await expect(page.getByTestId("workspace-archived-branch")).toContainText("Branch");
    return seeded;
  }

  async function openArchivedAgentBeforeWorkspaceHydration(page: Page, prefix: string) {
    const seeded = await createArchivedMissingWorktree(prefix);
    const workspaceRoute = buildHostWorkspaceRoute(getServerId(), seeded.worktree.workspaceId);
    const openAgent = encodeURIComponent(`agent:${seeded.agent.id}`);

    await page.goto(`${workspaceRoute}?open=${openAgent}`);
    await expect(page.getByTestId("workspace-archived-name")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchive");
    await expect(page.getByTestId("workspace-archived-branch")).toContainText("Branch");
    return seeded;
  }

  test("committed changes survive archive, restore, and page reload", async ({ page }) => {
    const worktree = await createWorktreeViaDaemon(worktreeClient, {
      cwd: tempRepo.path,
      slug: `restore-diff-${randomUUID().slice(0, 8)}`,
    });
    createdProjectIds.add(worktree.projectKey);
    createdWorktreeDirectories.add(worktree.workspaceDirectory);
    writeFileSync(path.join(worktree.workspaceDirectory, "restored-change.txt"), "preserved\n");
    execFileSync("git", ["add", "restored-change.txt"], {
      cwd: worktree.workspaceDirectory,
      stdio: "pipe",
    });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "Preserve restored diff"], {
      cwd: worktree.workspaceDirectory,
      stdio: "pipe",
    });
    const agent = await createIdleAgent(client, {
      cwd: worktree.workspaceDirectory,
      workspaceId: worktree.workspaceId,
      title: "Restore committed changes",
    });
    const route = `${buildHostWorkspaceRoute(getServerId(), worktree.workspaceId)}?open=${encodeURIComponent(`agent:${agent.id}`)}`;

    await page.goto(route);
    await expectCommittedFile(page, "restored-change.txt");

    await archiveWorkspaceFromSidebar(page, worktree.workspaceId);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);

    await page.goto(route);
    await unarchiveFromArchivedScreen(page);
    await expectCommittedFileAfterReload(page, "restored-change.txt");

    await page.getByRole("button", { name: /Commits/i }).click();
    await page.getByText("Preserve restored diff", { exact: true }).click();
    await expect(
      page.getByTestId("commit-diff-panel").filter({ visible: true }).getByTestId("diff-file-0"),
    ).toHaveAccessibleName("restored-change.txt, +1, -0");
  });

  test("opening an active agent navigates without restoring or unarchiving", async ({ page }) => {
    const serverId = getServerId();
    const project = await openProjectViaDaemon(worktreeClient, tempRepo.path);
    createdProjectIds.add(project.projectKey);
    const worktree = await createWorktreeViaDaemon(worktreeClient, {
      cwd: tempRepo.path,
      slug: `restore-inplace-${randomUUID().slice(0, 8)}`,
    });
    createdProjectIds.add(worktree.projectKey);
    createdWorktreeDirectories.add(worktree.workspaceDirectory);

    const agent = await createIdleAgent(client, {
      cwd: worktree.workspaceDirectory,
      workspaceId: worktree.workspaceId,
      title: `restore-inplace-${randomUUID().slice(0, 8)}`,
    });
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);
    expect(await fetchAgentArchivedAt(client, agent.id)).toBeNull();

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await page.goto(buildHostAgentDetailRoute(serverId, agent.id));

    await expect(
      page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Unarchive" })).toHaveCount(0);
    expect(await fetchAgentArchivedAt(client, agent.id)).toBeNull();
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);

    await page.getByTestId("sidebar-schedules").click();
    await expect(page).toHaveURL(/\/schedules$/, { timeout: 30_000 });
    await switchWorkspaceViaSidebar({ page, serverId, workspaceId: worktree.workspaceId });

    await expect(
      page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }).first(),
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByTestId(`workspace-deck-entry-${serverId}:${worktree.workspaceId}`),
    ).toHaveCount(1);
    expect(await fetchAgentArchivedAt(client, agent.id)).toBeNull();
  });

  test("opening a recoverable archived workspace shows explicit Unarchive without mutating it", async ({
    page,
  }) => {
    const inspected = await openArchivedWorkspace(page, "restore-ready");
    expect(await fetchAgentArchivedAt(client, inspected.agent.id)).toBeNull();
    expect(existsSync(inspected.worktree.workspaceDirectory)).toBe(false);
    await expect(
      worktreeClient.inspectWorkspaceRecovery(inspected.worktree.workspaceId),
    ).resolves.toMatchObject({ kind: "recoverable", action: "restore" });
  });

  test("explicit Unarchive shows loading, opens the recreated workspace, and switches branches", async ({
    page,
  }) => {
    const { agent, worktree } = await openArchivedAgentBeforeWorkspaceHydration(
      page,
      "restore-success",
    );
    await worktreeClient.fetchWorkspaces({ subscribe: {} });
    let updateTimeout: ReturnType<typeof setTimeout> | null = null;
    let unsubscribeSecondaryWorkspaceUpdate = () => {};
    const secondaryWorkspaceUpdate = new Promise<void>((resolve, reject) => {
      updateTimeout = setTimeout(
        () => reject(new Error("Secondary client did not receive the restored workspace")),
        30_000,
      );
      unsubscribeSecondaryWorkspaceUpdate = worktreeClient.on("workspace_update", (message) => {
        if (
          message.payload.kind === "upsert" &&
          message.payload.workspace.id === worktree.workspaceId
        ) {
          resolve();
        }
      });
    });

    try {
      await page.getByTestId("workspace-recovery-action").click();
      await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchiving...");
      await expectDirectoryPresence(worktree.workspaceDirectory, true);
      await secondaryWorkspaceUpdate;
      await waitForWorkspaceInSidebar(page, {
        serverId: getServerId(),
        workspaceId: worktree.workspaceId,
      });
      await expect(
        page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true }).first(),
      ).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("workspace-recovery-action")).toHaveCount(0);
      expect(await fetchAgentArchivedAt(client, agent.id)).toBeNull();
    } finally {
      unsubscribeSecondaryWorkspaceUpdate();
      if (updateTimeout) clearTimeout(updateTimeout);
    }

    const switchedBranch = `restored-live-${randomUUID().slice(0, 8)}`;
    execFileSync("git", ["branch", switchedBranch], { cwd: tempRepo.path, stdio: "pipe" });
    await openChangesPanel(page);
    await expectWorkspaceBranch(page, worktree.workspaceName);
    await switchBranchFromChangesPanel(page, {
      from: worktree.workspaceName,
      to: switchedBranch,
    });
    await expectWorkspaceBranch(page, switchedBranch);
    await expect(
      page.getByTestId("workspace-header-title").filter({ visible: true }).first(),
    ).toHaveText(switchedBranch, { timeout: 30_000 });
  });

  test("restores the workspace and all agents closed by its archive", async ({ page }) => {
    const { agents, worktree } = await createArchivedMissingWorktree("restore-agents", {
      agentCount: 2,
      keepAgentsArchived: true,
    });
    const [firstAgent, secondAgent] = agents;
    if (!firstAgent || !secondAgent) throw new Error("Expected two archived agents");

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openArchivedWorkspaceFromSidebar(page, worktree.workspaceId);

    await expect(page.getByTestId("workspace-archived-name")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("workspace-recovery-action").click();
    await expectDirectoryPresence(worktree.workspaceDirectory, true);
    const firstTab = page
      .getByTestId(`workspace-tab-agent_${firstAgent.id}`)
      .filter({ visible: true })
      .first();
    const secondTab = page
      .getByTestId(`workspace-tab-agent_${secondAgent.id}`)
      .filter({ visible: true })
      .first();
    await expect(firstTab).toBeVisible({ timeout: 30_000 });
    await expect(secondTab).toBeVisible({ timeout: 30_000 });
    await expectAgentUnarchived(client, firstAgent.id);
    await expectAgentUnarchived(client, secondAgent.id);
    await expect(page.getByRole("button", { name: "Unarchive" })).toHaveCount(0, {
      timeout: 30_000,
    });
    await expect
      .poll(async () => {
        const firstSelected = (await firstTab.getAttribute("aria-selected")) === "true";
        const secondSelected = (await secondTab.getAttribute("aria-selected")) === "true";
        return Number(firstSelected) + Number(secondSelected);
      })
      .toBe(1);
    const otherTab =
      (await firstTab.getAttribute("aria-selected")) === "true" ? secondTab : firstTab;

    await otherTab.click();
    await expect(otherTab).toHaveAttribute("aria-selected", "true", { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Unarchive" })).toHaveCount(0);
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable();
  });

  test("restores a branchless workspace so its archived agent can be used again", async ({
    page,
  }) => {
    const project = await openProjectViaDaemon(worktreeClient, tempRepo.path);
    createdProjectIds.add(project.projectKey);
    const backingWorktree = await createWorktreeViaDaemon(worktreeClient, {
      cwd: tempRepo.path,
      slug: `branchless-${randomUUID().slice(0, 8)}`,
    });
    createdProjectIds.add(backingWorktree.projectKey);
    createdWorktreeDirectories.add(backingWorktree.workspaceDirectory);

    execFileSync("git", ["switch", "--detach", "main"], {
      cwd: backingWorktree.workspaceDirectory,
      stdio: "pipe",
    });
    const originalHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: backingWorktree.workspaceDirectory,
      encoding: "utf8",
    }).trim();
    const created = await worktreeClient.createWorkspace({
      source: { kind: "directory", path: backingWorktree.workspaceDirectory },
      title: "Sample workspace",
    });
    if (!created.workspace) {
      throw new Error(created.error ?? "Could not create the branchless workspace");
    }
    const workspaceId = created.workspace.id;
    const agent = await createIdleAgent(client, {
      cwd: backingWorktree.workspaceDirectory,
      workspaceId,
      title: "Archived agent",
    });

    await archiveWorkspaceFromDaemon(worktreeClient, backingWorktree.workspaceDirectory, {
      scope: "worktree",
    });
    await expectDirectoryPresence(backingWorktree.workspaceDirectory, false);
    await expect.poll(() => fetchAgentArchivedAt(client, agent.id)).not.toBeNull();

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openArchivedWorkspaceFromSidebar(page, workspaceId);
    await expect(page.getByTestId("workspace-archived-name")).toBeVisible();
    await expect(page.getByTestId("workspace-archived-name")).toHaveText("Sample workspace");
    await expect(page.getByTestId("workspace-archived-branch")).toHaveCount(0);

    await page.getByTestId("workspace-recovery-action").click();
    await expectDirectoryPresence(backingWorktree.workspaceDirectory, true);
    await expect(page.getByTestId("workspace-recovery-action")).toHaveCount(0);
    await expectAgentUnarchived(client, agent.id);
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable();

    const restoredHead = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: backingWorktree.workspaceDirectory,
      encoding: "utf8",
    }).trim();
    expect(restoredHead).toBe(originalHead);
    expect(
      execFileSync("git", ["branch", "--show-current"], {
        cwd: backingWorktree.workspaceDirectory,
        encoding: "utf8",
      }).trim(),
    ).toBe("");
  });

  test("restore failure stays visible and permits a successful retry", async ({ page }) => {
    const { agent, worktree } = await openArchivedWorkspace(page, "restore-retry");
    await verifyRestoreFailureAndRetry(page, tempRepo.path, worktree, agent.id);
  });

  test("an unrecoverable missing workspace shows no misleading recovery action", async ({
    page,
  }) => {
    await verifyUnrecoverableMissingWorkspace(page, client, worktreeClient, createdProjectIds);
  });
});

metroTest.describe("Worktree restore after daemon restart", () => {
  const serverId = `srv_worktree_restart_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  let daemon: IsolatedHostDaemon;
  let client: SeedClient;
  let worktreeClient: WorktreeClient;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const createdWorktreeDirectories = new Set<string>();
  const createdProjectIds = new Set<string>();

  metroTest.describe.configure({ retries: 0, timeout: 180_000 });

  metroTest.beforeEach(async () => {
    daemon = await startIsolatedHostDaemon(serverId);
    client = await connectSeedClient({ port: daemon.port });
    worktreeClient = await connectNewWorkspaceDaemonClient({
      port: daemon.port,
      ownProjects: false,
    });
    tempRepo = await createTempGitRepo("wt-restart-");
  });

  metroTest.afterEach(async () => {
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

  metroTest(
    "after archiving a worktree and restarting the daemon, the archived workspace keeps the worktree branch (not main) and restores its committed changes",
    async ({ page }) => {
      const worktreeSlug = `restart-restore-${randomUUID().slice(0, 8)}`;

      const project = await openProjectViaDaemon(worktreeClient, tempRepo.path);
      createdProjectIds.add(project.projectKey);
      const worktree = await createWorktreeViaDaemon(worktreeClient, {
        cwd: tempRepo.path,
        slug: worktreeSlug,
      });
      createdProjectIds.add(worktree.projectKey);
      createdWorktreeDirectories.add(worktree.workspaceDirectory);

      writeFileSync(path.join(worktree.workspaceDirectory, "restart-change.txt"), "persisted\n");
      execFileSync("git", ["add", "restart-change.txt"], { cwd: worktree.workspaceDirectory });
      execFileSync("git", ["commit", "-m", "Survive restart"], {
        cwd: worktree.workspaceDirectory,
      });

      await createMockIdleAgent(client, {
        cwd: worktree.workspaceDirectory,
        workspaceId: worktree.workspaceId,
        title: `restart-restore-${randomUUID().slice(0, 8)}`,
      });
      expect(existsSync(worktree.workspaceDirectory)).toBe(true);

      await archiveWorkspaceFromDaemon(worktreeClient, worktree.workspaceDirectory);
      await expectDirectoryPresence(worktree.workspaceDirectory, false);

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
    },
  );
});
