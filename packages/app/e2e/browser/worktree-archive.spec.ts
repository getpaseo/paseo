import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { runCommandCenterItem } from "../support/helpers/command-center";
import {
  getOrInstallDaemonWebSocketGate,
  type ClientRequest,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { getServerId } from "../support/helpers/server-id";
import {
  openMobileAgentSidebar,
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
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";
import { cleanupWorktreeTestResources } from "../support/helpers/worktree-cleanup";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

type WorktreeClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

const UNCOMMITTED_FILE_WARNING = "1 uncommitted file will be permanently deleted";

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

function isArchiveInspectRequestFor(request: ClientRequest, workspaceId: string): boolean {
  return (
    request.type === "workspace.archive.inspect.request" &&
    Array.isArray(request.workspaceIds) &&
    request.workspaceIds.includes(workspaceId)
  );
}

function countArchiveWorkspaceRequests(gate: DaemonWebSocketGate, workspaceId: string): number {
  return gate
    .getClientRequests("archive_workspace_request")
    .filter((request) => request.workspaceId === workspaceId).length;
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
  const route = gate.routeClientRequests((request) => {
    if (armed && isArchiveInspectRequestFor(request, worktree.workspaceId)) {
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
      armed = false;
      route.release();
      route.remove();
    },
  };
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

async function expectWorkspaceAbsentFromHost(
  client: WorktreeClient,
  workspaceId: string,
): Promise<void> {
  await expect.poll(() => hostListsWorkspace(client, workspaceId), { timeout: 30_000 }).toBe(false);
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

  async function createSiblingWorkspace(worktreeDirectory: string, title: string) {
    const sibling = await client.createWorkspace({
      source: { kind: "directory", path: worktreeDirectory },
      title,
    });
    if (!sibling.workspace) {
      throw new Error(sibling.error ?? "Failed to create a workspace on the worktree");
    }
    return sibling.workspace;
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
    const openedRoute = buildHostWorkspaceRoute(serverId, worktree.project.workspaceId);
    try {
      await workspaceRow(page, worktree.project.workspaceId).click();
      await expectAppRoute(page, openedRoute);
    } finally {
      inspectRequest.release();
    }
    await expect(undoButton(page)).toBeVisible();
    // The redirect runs before the archive request, so once the host has archived the worktree
    // any redirect has already happened.
    await expectWorkspaceAbsentFromHost(client, worktree.workspaceId);
    return openedRoute;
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

  test("a dirty managed worktree remains, with no warning, until its last workspace is archived", async ({
    page,
  }) => {
    const first = await createWorktree("shared-archive");
    const sibling = await createSiblingWorkspace(first.workspaceDirectory, "Second workspace");
    expect(sibling.workspaceKind).toBe("worktree");
    expect(sibling.workspaceDirectory).toBe(first.workspaceDirectory);

    const dirtyFile = path.join(first.workspaceDirectory, "DIRTY.md");
    await writeFile(dirtyFile, "# dirty\n");

    await openSidebarRow(page, first.workspaceId);
    await waitForWorkspaceInSidebar(page, { serverId: getServerId(), workspaceId: sibling.id });

    // The sibling keeps the worktree, so archiving the first workspace deletes nothing.
    const warnings: string[] = [];
    page.on("dialog", (dialog) => {
      warnings.push(dialog.message());
      void dialog.accept();
    });
    await clickArchiveWorkspaceMenuItem(page, first.workspaceId);

    await expectWorkspaceAbsentFromSidebar(page, first.workspaceId);
    expect(warnings).toEqual([]);
    expect(existsSync(dirtyFile)).toBe(true);
    await waitForWorkspaceInSidebar(page, { serverId: getServerId(), workspaceId: sibling.id });

    await clickArchiveWorkspaceMenuItem(page, sibling.id);

    await expect.poll(() => warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`Archive "Second workspace"?`);
    expect(warnings[0]).toContain(UNCOMMITTED_FILE_WARNING);
    await expectWorkspaceAbsentFromSidebar(page, sibling.id);
    await expectDirectoryPresence(first.workspaceDirectory, false);
    createdWorktreeDirectories.delete(first.workspaceDirectory);
  });

  test("a dirty worktree's archive lists the host's warning, Cancel keeps it, and Archive deletes it", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    await openSidebarRow(page, worktree.workspaceId);

    const firstWarning = await answerArchiveWarning(page, "dismiss", () =>
      clickArchiveWorkspaceMenuItem(page, worktree.workspaceId),
    );
    expect(firstWarning.type()).toBe("confirm");
    expect(firstWarning.message()).toContain(`Archive "${worktree.workspaceName}"?`);
    expect(firstWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorktreeKept(page, worktree);
    expect(await hostListsWorkspace(client, worktree.workspaceId)).toBe(true);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);

    const secondWarning = await answerArchiveWarning(page, "accept", () =>
      clickArchiveWorkspaceMenuItem(page, worktree.workspaceId),
    );
    expect(secondWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expectDirectoryPresence(worktree.workspaceDirectory, false);
    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

  async function archiveFromCompactHeader(page: Page) {
    await page.getByRole("button", { name: "Workspace actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archive workspace", exact: true }).click();
  }
  test("the compact workspace header confirms risky worktree archive", async ({ page }) => {
    const worktree = await createWorktree("archive-risk-header");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    await page.setViewportSize({ width: 390, height: 844 });
    const route = buildHostWorkspaceRoute(getServerId(), worktree.workspaceId);
    await page.goto(route);
    const openArchive = () => archiveFromCompactHeader(page);

    const warning = await answerArchiveWarning(page, "dismiss", openArchive);
    expect(warning.message()).toContain(UNCOMMITTED_FILE_WARNING);
    await expectAppRoute(page, route);
    expect(await hostListsWorkspace(client, worktree.workspaceId)).toBe(true);
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);

    await answerArchiveWarning(page, "accept", openArchive);
    await expect(page).toHaveURL(/\/new(?:\?|$)/);
    await expect.poll(() => hostListsWorkspace(client, worktree.workspaceId)).toBe(false);
    await expect.poll(() => existsSync(worktree.workspaceDirectory)).toBe(false);
    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

  test("the compact workspace header archive keeps a subsequently opened workspace active", async ({
    page,
  }) => {
    const serverId = getServerId();
    const worktree = await createWorktree("archive-risk-header-switch");
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(buildHostWorkspaceRoute(serverId, worktree.workspaceId));

    await page.getByRole("button", { name: "Workspace actions", exact: true }).click();
    await expect(
      page.getByRole("menuitem", { name: "Copy branch name", exact: true }),
    ).toBeVisible();
    inspectRequest.arm();
    await page.getByRole("menuitem", { name: "Archive workspace", exact: true }).click();
    await inspectRequest.waitForHeld();
    await openMobileAgentSidebar(page);
    await workspaceRow(page, worktree.project.workspaceId).click();
    const openedRoute = buildHostWorkspaceRoute(serverId, worktree.project.workspaceId);
    await expectAppRoute(page, openedRoute);

    inspectRequest.release();
    await expect.poll(() => hostListsWorkspace(client, worktree.workspaceId)).toBe(false);
    await expectAppRoute(page, openedRoute);
  });

  test("archiving every workspace of a dirty worktree together asks once, and Cancel sends nothing", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-bulk");
    const sibling = await createSiblingWorkspace(worktree.workspaceDirectory, "Sibling workspace");
    const siblingId = sibling.id;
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

  test("the row shows a trailing archive spinner without changing Done status", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-pending");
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
      // Leading status must stay done — never turn into the Working status ring.
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();
      await expect(row.getByTestId("workspace-status-indicator-loading")).toHaveCount(0);
      await expect(row.getByTestId("workspace-status-indicator-running")).toHaveCount(0);
      expect(inspectRequest.archiveRequests()).toBe(0);
    } finally {
      inspectRequest.release();
    }

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expect(undoButton(page)).toBeVisible();
  });

  test("status grouping keeps the row in its original group with no Working badge while archiving", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-status-pending");
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    await openSidebarRow(page, worktree.workspaceId);
    await selectSidebarStatusGrouping(page);

    const doneRows = page.getByTestId("sidebar-status-group-rows-done");
    const row = doneRows.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${worktree.workspaceId}`,
    );
    await expect(row).toBeVisible();
    await expect(row.getByTestId("project-status-badge")).toHaveCount(0);

    inspectRequest.arm();
    await row.hover();
    await rowArchiveButton(page, worktree.workspaceId).click();
    await inspectRequest.waitForHeld();
    try {
      await expect(row.getByTestId("workspace-archive-pending-indicator")).toBeVisible();
      // Must remain in the Done group and never gain a Working status ring badge.
      await expect(row).toBeVisible();
      await expect(row.getByTestId("project-status-badge")).toHaveCount(0);
    } finally {
      inspectRequest.release();
    }

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  });

  test("a worktree holding only new files warns when the repository hides untracked files", async ({
    page,
  }) => {
    execSync("git config status.showUntrackedFiles no", { cwd: tempRepo.path, stdio: "ignore" });
    const worktree = await createWorktree("archive-risk-untracked");
    await writeFile(path.join(worktree.workspaceDirectory, "NEW.md"), "# not yet added\n");
    await refreshCheckout(client, worktree.workspaceDirectory);
    await openSidebarRow(page, worktree.workspaceId);

    const warning = await answerArchiveWarning(page, "dismiss", () =>
      clickRowArchiveButton(page, worktree.workspaceId),
    );
    expect(warning.message()).toContain(`Archive "${worktree.workspaceName}"?`);
    expect(warning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorktreeKept(page, worktree);
    expect(existsSync(path.join(worktree.workspaceDirectory, "NEW.md"))).toBe(true);
  });

  test("a failed archive check shows its error and keeps the worktree", async ({ page }) => {
    const worktree = await createWorktree("archive-risk-read-failure");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    const relay = await failArchiveInspectResponses(
      page,
      worktree.workspaceId,
      "archive check failed",
    );
    await openSidebarRow(page, worktree.workspaceId);

    await clickRowArchiveButton(page, worktree.workspaceId);

    await expect(page.getByTestId("app-toast-message")).toHaveText("archive check failed");
    await expectWorktreeKept(page, worktree);
    expect(relay.archiveRequests()).toBe(0);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);
  });

  test("an archive that leaves the worktree folder behind says so on its toast", async ({
    page,
  }) => {
    const teardownRepo = await createTempGitRepo("wt-archive-left-", {
      paseoConfig: {
        worktree: { teardown: ["node -e \"console.error('teardown failed'); process.exit(1)\""] },
      },
    });
    try {
      const worktree = await createWorktree("archive-left-behind", teardownRepo.path);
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
  });

  test("opening another workspace while the host answers keeps it open after a row archive", async ({
    page,
  }) => {
    const openedRoute = await archiveWhileOpeningAnotherWorkspace(
      page,
      "archive-risk-switch-row",
      (worktree) => clickRowArchiveButton(page, worktree.workspaceId),
    );
    await expectAppRoute(page, openedRoute);
  });

  test("opening another workspace while the host answers keeps it open after a Command Center archive", async ({
    page,
  }) => {
    const openedRoute = await archiveWhileOpeningAnotherWorkspace(
      page,
      "archive-risk-switch-command",
      () => runCommandCenterItem(page, "Archive workspace"),
    );
    await expectAppRoute(page, openedRoute);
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
      await expectWorkspaceAbsentFromHost(client, otherWorkspaceId);
    } finally {
      inspectRequest.release();
    }
    await expectWorkspaceAbsentFromHost(client, worktree.workspaceId);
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

    await expectWorkspaceAbsentFromHost(client, worktree.workspaceId);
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

    await expectWorkspaceAbsentFromHost(client, worktree.workspaceId);
    await expectAppRoute(page, otherRoute);
  });

  test("archiving the open worktree from the Command Center leaves it for a new workspace", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-command-redirect");
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), worktree.workspaceId));

    await runCommandCenterItem(page, "Archive workspace");

    await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  });
});
