import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import {
  createWsFrameAssembler,
  parseWsJsonFrame,
  sendWsFrames,
} from "../support/helpers/ws-frames";
import {
  archiveWorkspaceFromDaemon,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  openProjectViaDaemon,
} from "../support/helpers/new-workspace";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { getServerId } from "../support/helpers/server-id";
import {
  clickArchiveWorkspaceMenuItem,
  expectWorkspaceAbsentFromSidebar,
  openMobileAgentSidebar,
  selectSidebarStatusGrouping,
} from "../support/helpers/sidebar";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  answerArchiveWarning,
  pressArchiveShortcut,
  rowArchiveButton,
  undoButton,
  workspaceRow,
} from "../support/helpers/workspace-archive-undo";
import {
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";

type DaemonClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

const UNCOMMITTED_FILE_WARNING = "1 uncommitted file will be permanently deleted";

async function seedUncommittedFile(client: DaemonClient, worktreeDirectory: string): Promise<void> {
  await writeFile(path.join(worktreeDirectory, "DIRTY.md"), "# dirty\n");
  await refreshCheckout(client, worktreeDirectory);
}

async function refreshCheckout(client: DaemonClient, directory: string): Promise<void> {
  const refreshed = await client.checkoutRefresh(directory);
  if (!refreshed.success) {
    throw new Error(`Failed to refresh checkout for ${directory}`);
  }
}

// A clean Paseo worktree's primary git action in the workspace header is Archive.
function gitActionsArchiveButton(page: Page) {
  return page.getByTestId("changes-primary-cta").and(page.getByLabel("Archive workspace"));
}

async function clickRowArchiveButton(page: Page, workspaceId: string): Promise<void> {
  await workspaceRow(page, workspaceId).hover();
  await rowArchiveButton(page, workspaceId).click();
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

async function archiveSelectedRows(page: Page): Promise<void> {
  await page.getByTestId("workspace-selection-archive").click();
}

function rowArchivePendingIndicator(page: Page, workspaceId: string) {
  return workspaceRow(page, workspaceId).getByTestId("workspace-archive-pending-indicator");
}

async function cycleThemeAndWaitForSidebar(page: Page, workspaceId: string): Promise<void> {
  const rowBeforeThemeChange = await workspaceRow(page, workspaceId).elementHandle();
  if (!rowBeforeThemeChange)
    throw new Error("The workspace row must be mounted before cycling the theme");
  await page.keyboard.press("ControlOrMeta+Alt+t");
  await expect
    .poll(() => rowBeforeThemeChange.evaluate((element) => element.isConnected), {
      message: "the sidebar remounts after the theme changes",
    })
    .toBe(false);
}

interface SessionEnvelope {
  type?: unknown;
  message?: {
    type?: unknown;
    workspaceId?: unknown;
    workspaceIds?: unknown;
    payload?: Record<string, unknown>;
  };
}

function parseSessionEnvelope(message: string | Buffer): SessionEnvelope | null {
  return parseWsJsonFrame<SessionEnvelope>(message);
}

function isArchiveInspectRequestFor(
  request: SessionEnvelope["message"],
  workspaceId: string,
): boolean {
  return (
    request?.type === "workspace.archive.inspect.request" &&
    Array.isArray(request.workspaceIds) &&
    request.workspaceIds.includes(workspaceId)
  );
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

/**
 * Relays the app's connection to the daemon. Every workspace descriptor for `workspaceId` reaches
 * the app without git status, as the host sends it before its first checkout snapshot of the
 * worktree, so the sidebar row has nothing cached to warn from. `failArchiveInspectWith` turns the
 * host's archive inspect answer into that error.
 */
async function relayDaemon(
  page: Page,
  input: { workspaceId: string; failArchiveInspectWith?: string },
) {
  let descriptorRewrites = 0;
  let archiveRequests = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    const assembleServer = createWsFrameAssembler();
    browser.onMessage((message) => {
      const request = parseSessionEnvelope(message)?.message;
      if (
        request?.type === "archive_workspace_request" &&
        request.workspaceId === input.workspaceId
      ) {
        archiveRequests += 1;
      }
      server.send(message);
    });
    server.onMessage((raw) => {
      const assembled = assembleServer(raw);
      if (!assembled) return;
      if (assembled.text === null) {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      const envelope = parseSessionEnvelope(assembled.text);
      const response = envelope?.message;
      if (
        input.failArchiveInspectWith &&
        response?.type === "workspace.archive.inspect.response" &&
        response.payload
      ) {
        response.payload = {
          ...response.payload,
          results: [],
          error: input.failArchiveInspectWith,
        };
        browser.send(JSON.stringify(envelope));
        return;
      }
      if (!envelope || !assembled.text.includes(input.workspaceId)) {
        sendWsFrames(browser, assembled.frames);
        return;
      }
      descriptorRewrites += removeGitStatusFromDescriptors(envelope, input.workspaceId);
      browser.send(JSON.stringify(envelope));
    });
  });
  return {
    descriptorRewrites: () => descriptorRewrites,
    archiveRequests: () => archiveRequests,
  };
}

/**
 * Holds the app's next archive inspect request for the worktree once armed, so a test can act
 * while the archive waits for the host's answer.
 */
async function holdArchiveInspectRequest(page: Page, worktree: { workspaceId: string }) {
  let armed = false;
  let held: (() => void) | null = null;
  let archiveRequests = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => {
      const request = parseSessionEnvelope(message)?.message;
      if (
        request?.type === "archive_workspace_request" &&
        request.workspaceId === worktree.workspaceId
      ) {
        archiveRequests += 1;
      }
      if (armed && !held && isArchiveInspectRequestFor(request, worktree.workspaceId)) {
        held = () => server.send(message);
        return;
      }
      server.send(message);
    });
    server.onMessage((message) => browser.send(message));
  });
  return {
    arm: () => {
      armed = true;
    },
    waitForHeld: () => expect.poll(() => held !== null).toBe(true),
    archiveRequests: () => archiveRequests,
    release: () => {
      if (!held) throw new Error("No archive inspect request is held");
      held();
    },
  };
}

test.describe("Workspace archive risk warning for worktree backing", () => {
  let client: DaemonClient;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  const createdWorktreeDirectories = new Set<string>();

  test.describe.configure({ retries: 1, timeout: 120_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
    tempRepo = await createTempGitRepo("wt-archive-risk-");
  });

  test.afterEach(async () => {
    for (const directory of createdWorktreeDirectories) {
      await archiveWorkspaceFromDaemon(client, directory).catch(() => undefined);
    }
    createdWorktreeDirectories.clear();
    await client?.close().catch(() => undefined);
    await tempRepo?.cleanup().catch(() => undefined);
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

  async function openSidebarRow(page: Page, workspaceId: string): Promise<void> {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await waitForWorkspaceInSidebar(page, { serverId: getServerId(), workspaceId });
  }

  async function expectWorktreeKept(page: Page, worktree: { workspaceId: string }) {
    await expect(workspaceRow(page, worktree.workspaceId)).toBeVisible({ timeout: 10_000 });
  }

  async function hostListsWorkspace(workspaceId: string): Promise<boolean> {
    const { entries } = await client.fetchWorkspaces();
    return entries.some((entry) => entry.id === workspaceId);
  }

  async function archiveFromCompactHeader(page: Page) {
    await page.getByRole("button", { name: "Workspace actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Archive workspace", exact: true }).click();
  }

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
    expect(await hostListsWorkspace(worktree.workspaceId)).toBe(true);
    expect(existsSync(path.join(worktree.workspaceDirectory, "DIRTY.md"))).toBe(true);

    const secondWarning = await answerArchiveWarning(page, "accept", () =>
      clickArchiveWorkspaceMenuItem(page, worktree.workspaceId),
    );
    expect(secondWarning.message()).toContain(UNCOMMITTED_FILE_WARNING);

    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expect
      .poll(() => existsSync(worktree.workspaceDirectory), { timeout: 30_000 })
      .toBe(false);

    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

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
    expect(await hostListsWorkspace(worktree.workspaceId)).toBe(true);
    expect(existsSync(worktree.workspaceDirectory)).toBe(true);

    await answerArchiveWarning(page, "accept", openArchive);
    await expect(page).toHaveURL(/\/new(?:\?|$)/);
    await expect.poll(() => hostListsWorkspace(worktree.workspaceId)).toBe(false);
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
    await expect.poll(() => hostListsWorkspace(worktree.workspaceId)).toBe(false);
    await expectAppRoute(page, openedRoute);
  });

  test("archiving every workspace of a dirty worktree together asks once, and Cancel sends nothing", async ({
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
    const relay = await relayDaemon(page, { workspaceId: worktree.workspaceId });
    await openSidebarRow(page, siblingId);
    await selectRows(page, [worktree.workspaceId, siblingId]);

    const cancelled = await answerArchiveWarning(page, "dismiss", () => archiveSelectedRows(page));
    expect(cancelled.message()).toContain("Archive 2 workspaces?");
    expect(cancelled.message()).toContain(`${worktree.workspaceName}: ${UNCOMMITTED_FILE_WARNING}`);
    expect(cancelled.message()).toContain(`Sibling workspace: ${UNCOMMITTED_FILE_WARNING}`);
    await expectWorktreeKept(page, worktree);
    await expectWorktreeKept(page, { workspaceId: siblingId });
    expect(relay.archiveRequests()).toBe(0);

    await answerArchiveWarning(page, "accept", () => archiveSelectedRows(page));
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
    await expectWorkspaceAbsentFromSidebar(page, siblingId);
    await expect
      .poll(() => existsSync(worktree.workspaceDirectory), { timeout: 30_000 })
      .toBe(false);
    expect(relay.archiveRequests()).toBe(1);
    createdWorktreeDirectories.delete(worktree.workspaceDirectory);
  });

  test("the row's archive button warns from the host while the row has no git status, and Cancel keeps the worktree", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-uncached");
    await seedUncommittedFile(client, worktree.workspaceDirectory);
    const relay = await relayDaemon(page, { workspaceId: worktree.workspaceId });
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

  test("the row shows a trailing archive spinner without changing status or shifting layout", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-pending");
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    await openSidebarRow(page, worktree.workspaceId);
    const row = workspaceRow(page, worktree.workspaceId);
    const title = page.getByTestId(
      `sidebar-workspace-title-${getServerId()}:${worktree.workspaceId}`,
    );
    await expect(rowArchivePendingIndicator(page, worktree.workspaceId)).toHaveCount(0);
    await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();

    const idleRowBox = await row.boundingBox();
    const idleTitleBox = await title.boundingBox();
    expect(idleRowBox).not.toBeNull();
    expect(idleTitleBox).not.toBeNull();

    inspectRequest.arm();
    await clickRowArchiveButton(page, worktree.workspaceId);
    await inspectRequest.waitForHeld();
    try {
      await expect(rowArchivePendingIndicator(page, worktree.workspaceId)).toBeVisible();
      // Leading status must stay done — never turn into the Working status ring.
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();
      await expect(row.getByTestId("workspace-status-indicator-loading")).toHaveCount(0);
      await expect(row.getByTestId("workspace-status-indicator-running")).toHaveCount(0);

      const archivingRowBox = await row.boundingBox();
      const archivingTitleBox = await title.boundingBox();
      expect(archivingRowBox).toEqual(idleRowBox);
      expect(archivingTitleBox).toEqual(idleTitleBox);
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
    const title = row.getByTestId(
      `sidebar-workspace-title-${getServerId()}:${worktree.workspaceId}`,
    );
    await expect(row).toBeVisible();
    await expect(row.getByTestId("project-status-badge")).toHaveCount(0);

    const idleRowBox = await row.boundingBox();
    const idleTitleBox = await title.boundingBox();
    expect(idleRowBox).not.toBeNull();
    expect(idleTitleBox).not.toBeNull();

    inspectRequest.arm();
    await row.hover();
    await rowArchiveButton(page, worktree.workspaceId).click();
    await inspectRequest.waitForHeld();
    try {
      await expect(row.getByTestId("workspace-archive-pending-indicator")).toBeVisible();
      // Must remain in the Done group and never gain a Working status ring badge.
      await expect(row).toBeVisible();
      await expect(row.getByTestId("project-status-badge")).toHaveCount(0);

      const archivingRowBox = await row.boundingBox();
      const archivingTitleBox = await title.boundingBox();
      expect(archivingRowBox).toEqual(idleRowBox);
      expect(archivingTitleBox).toEqual(idleTitleBox);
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
    const relay = await relayDaemon(page, {
      workspaceId: worktree.workspaceId,
      failArchiveInspectWith: "archive check failed",
    });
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

  // Archives the open worktree with `startArchive`, opens the project's main workspace while the
  // host's archive inspect answer is held, then lets the answer through.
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
    // The redirect runs before the archive request, so once the host has archived the worktree
    // any redirect has already happened.
    await expect
      .poll(() => hostListsWorkspace(worktree.workspaceId), { timeout: 30_000 })
      .toBe(false);
    return openedRoute;
  }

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

  test("opening another workspace while the host answers keeps it open after a git actions archive", async ({
    page,
  }) => {
    const openedRoute = await archiveWhileOpeningAnotherWorkspace(
      page,
      "archive-risk-switch-git",
      () => gitActionsArchiveButton(page).click(),
    );
    await expectAppRoute(page, openedRoute);
  });

  async function openWorktreeWithInspectHeld(page: Page, slug: string) {
    const worktree = await createWorktree(slug);
    const inspectRequest = await holdArchiveInspectRequest(page, worktree);
    inspectRequest.arm();
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), worktree.workspaceId));
    return { worktree, inspectRequest };
  }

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
      await expect.poll(() => hostListsWorkspace(otherWorkspaceId)).toBe(false);
    } finally {
      inspectRequest.release();
    }
    await expect.poll(() => hostListsWorkspace(worktree.workspaceId)).toBe(false);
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

    await expect.poll(() => hostListsWorkspace(worktree.workspaceId)).toBe(false);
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

    await expect.poll(() => hostListsWorkspace(worktree.workspaceId)).toBe(false);
    await expectAppRoute(page, otherRoute);
  });

  test("archiving the open worktree from its git actions leaves it for a new workspace", async ({
    page,
  }) => {
    const worktree = await createWorktree("archive-risk-git-redirect");
    await openSidebarRow(page, worktree.workspaceId);
    await workspaceRow(page, worktree.workspaceId).click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), worktree.workspaceId));

    await gitActionsArchiveButton(page).click();

    await expect.poll(() => new URL(page.url()).pathname).toBe("/new");
    await expectWorkspaceAbsentFromSidebar(page, worktree.workspaceId);
  });
});
